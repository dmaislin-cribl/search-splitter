// Migrate from another tool (New run goals: Exabeam, Grafana, Elastic, Datadog, Databricks, Cortex
// XSIAM, and "any API"). One catalog: per tool, how to reach it (host, sign-in), and per kind of data
// (logs, metrics, traces, spans, events, alerts…) the API call that returns one chunk's window. Connect
// creates the app's own Generic HTTP API provider (search_splitter_<tool>) and one dataset per call;
// the run's query is `dataset=… query='…' startTime='{{earliest…}}' endTime='{{latest…}}' | <transform>`.
// Splunk has its own module (shared/splunk.ts); XSIAM's XQL is asynchronous and runs on Splunk's
// job + pages engine (SplunkConfig.api = 'xsiam').
//
// How Cribl's Generic HTTP provider treats what we write (Cribl source, HttpApiReader.ts and
// httputils.ts, and the real providers in a workspace, read 2026-12-10):
//   - Header values are JavaScript expressions: a literal must be quoted ('Bearer abc'). jsString().
//   - The query's arguments replace ${name} in the URL and body as text, before the body (a JS
//     expression) is evaluated. Bodies here are JSON.stringify({...}) with values in template literals,
//     like the real Exabeam provider, so a value only needs \ ` and ${ escaped (templateValue); in a
//     form body or URL it is percent-encoded instead.
//   - Each argument also lands on every event as a field: the transform projects them away.
// Checked live (2026-12-10, read-only print): mv-expand, todouble(todatetime(iso)) = epoch seconds,
// ['sort'][0], todouble(latestTime()) = the search's end, `@'…'` can't hold a quote, 1e9 isn't a literal.
// Not run against the vendors themselves: each panel says to use Test query before a big run.

import type { SplunkConfig } from './splunk.js';

export type Signal = 'logs' | 'metrics' | 'traces' | 'spans' | 'events' | 'alerts' | 'incidents' | 'audit' | 'rows';

export const SIGNAL_LABEL: Record<Signal, string> = {
  logs: 'Logs', metrics: 'Metrics', traces: 'Traces', spans: 'Spans', events: 'Events', alerts: 'Alerts', incidents: 'Incidents and cases', audit: 'Audit logs', rows: 'Table rows',
};

/** How the app fills the time arguments (shared/query.ts formatTime), and µs as ms + "000". */
export type TimeFormat = 'iso' | 'ms' | 'epoch' | 'epoch_ms' | 'epoch_us';

/** Where an argument's value goes, so it can be written safely there. */
export type Encoding = 'template' | 'graphql' | 'form' | 'url' | 'json';

export interface Field {
  key: string;
  label: string;
  placeholder?: string;
  help?: string;
  secret?: boolean;
  optional?: boolean;
  default?: string;
  /** A fixed list (a region, a site). */
  options?: Array<{ id: string; label: string }>;
  /** Checked before Connect or a run; returns the problem. */
  check?: (v: string) => string | undefined;
}

/** A provider argument besides query and the time range (an index, a warehouse…). */
export interface Param extends Field {
  encode?: Encoding;
}

export interface AuthMethod {
  id: string;
  label: string;
  fields: Field[];
  /** Plain header values (quoted for Cribl when the provider is written). */
  headers?: (v: Record<string, string>) => Array<{ name: string; value: string }>;
  /** Cribl's login authentication: the app's call that returns a token, then `Bearer <token>`. */
  login?: (v: Record<string, string>, host: string) => LoginAuth;
}

export interface LoginAuth {
  loginUrl: string;
  /** JS expression: a template literal with ${username} and ${password}. */
  postBody: string;
  username: string;
  password: string;
  tokenAttribute: string;
  contentType: 'json' | 'form';
}

export interface Stream {
  id: string;
  signal: Signal;
  label: string;
  /** What the user types, in the tool's own language. */
  query?: { label: string; placeholder: string; help: string; default?: string; encode: Encoding; wrap?: (q: string) => string };
  params?: Param[];
  method: 'GET' | 'POST_BODY';
  /** Path after the host, with ${query} ${startTime} ${endTime} and the params. */
  path: string;
  body?: string;
  form?: boolean;
  accept?: string;
  dataField: string;
  time: TimeFormat;
  /** KQL stages after the dataset: the event's own time, then tidy-up. */
  transform: string;
  /** Most events one call returns (RunConfig.sourceLimit), when the API caps a call and can't page. */
  limit?: number;
  note: string;
  /** Asynchronous: runs on the job + pages engine (Cortex XSIAM XQL). */
  async?: 'xsiam';
}

export interface Backend {
  id: string;
  label: string;
  host: Field & { normalize: (v: string) => { host?: string; error?: string } };
  auth: AuthMethod[];
  streams: Stream[];
  /** Asynchronous streams need more than one endpoint: the job, its status, its results. */
  extraEndpoints?: (host: string) => EndpointSpec[];
}

export interface Vendor {
  id: string;
  name: string;
  /** For the goal tile. */
  description: string;
  backends: Backend[];
  docs: string;
  /** Listed under "Migrate from another tool (any API)" instead of having its own goal. */
  generic?: boolean;
}

export interface EndpointSpec {
  name: string;
  method: 'GET' | 'POST_BODY';
  url: string;
  body?: string;
  dataField?: string;
  form?: boolean;
  accept?: string;
}

// ---- writing values safely ------------------------------------------------------------------------

/** A JS string literal (Cribl evaluates header values and some auth fields as expressions). */
export function jsString(v: string): string {
  return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n')}'`;
}

/** A value that lands inside a template literal of a body expression. */
export const templateValue = (v: string) => v.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');

/** A value that lands inside a GraphQL string, inside a template literal. */
export const graphqlValue = (v: string) => templateValue(v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' '));

/** A value inside a JSON string of a plain JSON body (Custom). */
export const jsonValue = (v: string) => JSON.stringify(v).slice(1, -1);

export function encodeValue(v: string, e: Encoding): string {
  switch (e) {
    case 'template': return templateValue(v);
    case 'graphql': return graphqlValue(v);
    case 'json': return jsonValue(v);
    case 'form':
    case 'url': return encodeURIComponent(v).replace(/'/g, '%27');
  }
}

/** A KQL string argument: '…' turns \\ into \ and \' into ' (checked live). */
export const kqlArg = (name: string, v: string) => `${name}='${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

function timeToken(which: 'earliest' | 'latest', f: TimeFormat): string {
  return f === 'epoch_us' ? `{{${which}:epoch_ms}}000` : f === 'iso' ? `{{${which}}}` : `{{${which}:${f}}}`;
}

// ---- transforms (KQL) -----------------------------------------------------------------------------

const ARGS = ['query', 'startTime', 'endTime'];

/** The event's own time from `expr`, kept when the event has none, and nothing at or after the chunk's end. */
export function timeStage(expr: string, unit: 'iso' | 's' | 'ms' | 'us' | 'ns' | 'auto'): string {
  const v = unit === 'iso' ? `todouble(todatetime(tostring(${expr})))` : `todouble(${expr})`;
  const scaled = unit === 'auto'
    ? `iff(${v} > 100000000000000000, ${v} / 1000000000.0, iff(${v} > 100000000000000, ${v} / 1000000.0, iff(${v} > 100000000000, ${v} / 1000.0, ${v})))`
    : unit === 'ms' ? `${v} / 1000.0` : unit === 'us' ? `${v} / 1000000.0` : unit === 'ns' ? `${v} / 1000000000.0` : v;
  return `extend _vt=${scaled} | where isnull(_vt) or _vt < todouble(latestTime()) | extend _time=iff(_vt > 0, _vt, _time)`;
}

const away = (fields: string[]) => `project-away ${[...new Set(['_vt', ...ARGS, ...fields])].join(', ')}`;

// ---- hosts ----------------------------------------------------------------------------------------

/** https://host[:port][/path], no trailing slash. */
export function normalizeUrl(input: string, opts: { example: string; defaultPort?: string; keepPath?: boolean }): { host?: string; error?: string } {
  let t = input.trim();
  if (!t) return { error: `Enter the address, for example ${opts.example}.` };
  if (/^http:\/\//i.test(t)) return { error: 'Use https: Cribl Cloud calls the API over the internet.' };
  if (!/^https:\/\//i.test(t)) t = `https://${t}`;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return { error: `That isn't an address. Enter it like ${opts.example}.` };
  }
  if (!u.hostname.includes('.')) return { error: `Enter the full host name, for example ${opts.example}.` };
  const port = u.port || opts.defaultPort;
  const path = opts.keepPath ? u.pathname.replace(/\/+$/, '') : '';
  return { host: `https://${u.hostname}${port ? `:${port}` : ''}${path}` };
}

const required = (what: string) => (v: string) => (v.trim() ? undefined : `Enter ${what}.`);
const ident = (what: string) => (v: string) => (/^[A-Za-z_][\w.`]*$/.test(v.trim()) ? undefined : `${what} must be a column name (letters, digits, _ and dots).`);

const bearer = (label: string, help: string): AuthMethod => ({
  id: 'bearer', label, fields: [{ key: 'token', label, secret: true, help, check: required('the token') }],
  headers: (v) => [{ name: 'Authorization', value: `Bearer ${v.token.trim()}` }],
});

function base64(s: string): string {
  let bin = '';
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
}

const basic = (userLabel = 'User', passLabel = 'Password', help?: string): AuthMethod => ({
  id: 'basic', label: `${userLabel} and ${passLabel.toLowerCase()}`,
  fields: [{ key: 'user', label: userLabel, check: required(userLabel.toLowerCase()) }, { key: 'password', label: passLabel, secret: true, help, check: required(passLabel.toLowerCase()) }],
  headers: (v) => [{ name: 'Authorization', value: `Basic ${base64(`${v.user.trim()}:${v.password}`)}` }],
});

const NONE: AuthMethod = { id: 'none', label: 'No sign-in', fields: [] };

// ---- the catalog ----------------------------------------------------------------------------------

const EXABEAM_REGIONS = ['us-west', 'us-east', 'ca', 'eu', 'ch', 'uk', 'sg', 'jp', 'au'].map((r) => ({ id: r, label: `api.${r}.exabeam.cloud` }));

const exabeamSearch = (id: string, signal: Signal, label: string, path: string, timeField: string, note: string, example: string): Stream => ({
  id, signal, label, method: 'POST_BODY', path,
  body: 'JSON.stringify({filter: `${query}`, fields: ["*"], startTime: `${startTime}`, endTime: `${endTime}`, limit: 3000})',
  dataField: 'rows', time: 'iso', limit: 3000,
  query: { label: 'Exabeam filter', placeholder: example, help: 'An Exabeam search filter, as in Search. Leave the time out: each chunk passes its own.', encode: 'template' },
  transform: ` | ${timeStage(timeField, 'auto')} | ${away([])}`,
  note,
});

const EXABEAM: Vendor = {
  id: 'exabeam', name: 'Exabeam', docs: 'https://developers.exabeam.com/exabeam/reference/search',
  description: 'Copy events, alerts and cases out of Exabeam New-Scale (Search and Threat Center APIs), chunk by chunk. Each call returns at most 3,000, so busy chunks are split.',
  backends: [{
    id: 'api', label: 'Exabeam New-Scale',
    host: { key: 'host', label: 'Region', options: EXABEAM_REGIONS, default: 'us-west', normalize: (v) => (v ? { host: `https://api.${v}.exabeam.cloud` } : { error: 'Choose your region.' }) },
    auth: [{
      id: 'oauth', label: 'API key (client ID and secret)',
      fields: [
        { key: 'clientId', label: 'API key ID', help: 'Settings › API Keys › Add API Key in Exabeam.', check: required('the API key ID') },
        { key: 'clientSecret', label: 'API secret', secret: true, check: required('the API secret') },
      ],
      login: (v, host) => ({
        loginUrl: `${host}/auth/v1/token`,
        postBody: '`{"grant_type": "client_credentials", "client_id": "${username}", "client_secret": "${password}"}`',
        username: v.clientId.trim(), password: v.clientSecret, tokenAttribute: 'access_token', contentType: 'json',
      }),
    }],
    streams: [
      exabeamSearch('events', 'logs', 'Events (Search API)', '/search/v2/events', 'approxLogTime', 'POST /search/v2/events: at most 3,000 events per call.', 'm_collector_type:"Webhook" AND activity_type:"authentication"'),
      exabeamSearch('alerts', 'alerts', 'Alerts (Threat Center)', '/threat-center/v1/search/alerts', 'alertCreationTimestamp', 'POST /threat-center/v1/search/alerts: at most 3,000 per call.', 'priority:"HIGH"'),
      exabeamSearch('cases', 'incidents', 'Cases (Threat Center)', '/threat-center/v1/search/cases', 'caseCreationTimestamp', 'POST /threat-center/v1/search/cases: at most 3,000 per call.', 'stage:"OPEN"'),
    ],
  }],
};

const DD_SITES = ['datadoghq.com', 'us3.datadoghq.com', 'us5.datadoghq.com', 'datadoghq.eu', 'ap1.datadoghq.com', 'ap2.datadoghq.com', 'ddog-gov.com'].map((s) => ({ id: s, label: s }));

const ddSearch = (id: string, signal: Signal, label: string, path: string, limit: number, wrapData: boolean, timeField: string, example: string): Stream => {
  const inner = `filter: {query: \`\${query}\`, from: \`\${startTime}\`, to: \`\${endTime}\`}, page: {limit: ${limit}}, sort: "timestamp"`;
  return {
    id, signal, label, method: 'POST_BODY', path,
    body: wrapData ? `JSON.stringify({data: {type: "search_request", attributes: {${inner}}}})` : `JSON.stringify({${inner}})`,
    dataField: 'data', time: 'ms', limit,
    query: { label: 'Datadog search query', placeholder: example, help: 'Datadog search syntax, as in the Explorer. * for everything.', default: '*', encode: 'template' },
    transform: ` | ${timeStage(timeField, 'iso')} | ${away([])}`,
    note: `POST ${path}: at most ${limit.toLocaleString('en-US')} per call.`,
  };
};

const DATADOG: Vendor = {
  id: 'datadog', name: 'Datadog', docs: 'https://docs.datadoghq.com/api/latest/',
  description: 'Copy logs, spans, metrics, events and audit logs out of Datadog through its API, chunk by chunk, sized under each API\'s limit per call.',
  backends: [{
    id: 'api', label: 'Datadog',
    host: { key: 'host', label: 'Site', options: DD_SITES, default: 'datadoghq.com', help: 'The site in your Datadog URL (app.datadoghq.eu is datadoghq.eu).', normalize: (v) => (v ? { host: `https://api.${v}` } : { error: 'Choose your Datadog site.' }) },
    auth: [{
      id: 'keys', label: 'API key and application key',
      fields: [
        { key: 'apiKey', label: 'API key', secret: true, help: 'Organization Settings › API Keys.', check: required('the API key') },
        { key: 'appKey', label: 'Application key', secret: true, help: 'Organization Settings › Application Keys. Its scopes must read what you copy (logs_read_data, apm_read…).', check: required('the application key') },
      ],
      headers: (v) => [{ name: 'DD-API-KEY', value: v.apiKey.trim() }, { name: 'DD-APPLICATION-KEY', value: v.appKey.trim() }],
    }],
    streams: [
      ddSearch('logs', 'logs', 'Logs', '/api/v2/logs/events/search', 5000, false, 'attributes.timestamp', 'service:web status:error'),
      ddSearch('spans', 'spans', 'Spans (APM)', '/api/v2/spans/events/search', 1000, true, 'attributes.start_timestamp', 'service:checkout env:prod'),
      {
        id: 'metrics', signal: 'metrics', label: 'Metrics (timeseries points)', method: 'GET',
        path: '/api/v1/query?from=${startTime}&to=${endTime}&query=${query}', dataField: 'series', time: 'epoch',
        query: { label: 'Metrics query', placeholder: 'avg:system.cpu.user{*} by {host}', help: 'A Datadog metrics query. Each point becomes an event with its value and the series\' tags.', encode: 'url' },
        transform: ` | mv-expand p=pointlist | extend _vt=todouble(p[0]) / 1000.0, value=todouble(p[1]) | where isnull(_vt) or _vt < todouble(latestTime()) | extend _time=iff(_vt > 0, _vt, _time) | ${away(['pointlist', 'p'])}`,
        note: 'GET /api/v1/query: the points at the rollup Datadog picks for the window (smaller chunks give finer points).',
      },
      ddSearch('events', 'events', 'Events', '/api/v2/events/search', 1000, false, 'attributes.timestamp', 'source:alert'),
      ddSearch('audit', 'audit', 'Audit Trail', '/api/v2/audit/events/search', 1000, false, 'attributes.timestamp', '@evt.name:Request'),
    ],
  }],
};

const esStream = (indexDefault: string): Stream => ({
  id: 'search', signal: 'logs', label: 'Documents in an index (logs, traces, metrics)', method: 'POST_BODY', path: '/${esIndex}/_search',
  body: 'JSON.stringify({size: 10000, track_total_hits: false, query: {bool: {filter: [{query_string: {query: `${query}`}}, {range: {[`${esTimeField}`]: {gte: `${startTime}`, lt: `${endTime}`, format: "epoch_millis"}}}]}}, sort: [{[`${esTimeField}`]: "asc"}]})',
  dataField: 'hits.hits', time: 'epoch_ms', limit: 10000,
  query: { label: 'Query string', placeholder: 'service.name:checkout AND log.level:error', help: 'Lucene query string syntax. * for everything in the index.', default: '*', encode: 'template' },
  params: [
    { key: 'esIndex', label: 'Index or pattern', default: indexDefault, help: 'logs-* for logs, traces-apm* for APM traces and spans, metrics-* for metrics, or any index or alias.', check: (v) => (/^[^\s/\\?#"<>|,]+$/.test(v.trim()) ? undefined : 'An index name or pattern, without spaces.'), encode: 'url' },
    { key: 'esTimeField', label: 'Time field', default: '@timestamp', help: 'The date field each document is filed under.', check: required('the time field'), encode: 'template' },
  ],
  transform: ` | ${timeStage("['sort'][0]", 'ms')} | ${away(['esIndex', 'esTimeField', 'sort', '_score'])}`,
  note: 'POST /<index>/_search: at most 10,000 hits per call (index.max_result_window). Each document is kept under _source.',
});

const ELASTIC: Vendor = {
  id: 'elastic', name: 'Elastic', docs: 'https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-search',
  description: 'Copy Elasticsearch or Elastic Cloud indexes (logs, APM traces and spans, metrics) chunk by chunk through the _search API, at most 10,000 documents per call.',
  backends: [{
    id: 'es', label: 'Elasticsearch',
    host: { key: 'host', label: 'Elasticsearch endpoint', placeholder: 'my-deployment.es.us-east-1.aws.elastic.cloud', help: 'Elastic Cloud: Manage deployment › Copy endpoint. Self-managed: https://host:9200.', normalize: (v) => normalizeUrl(v, { example: 'es.example.com:9200' }) },
    auth: [
      { id: 'apikey', label: 'API key', fields: [{ key: 'apiKey', label: 'API key (encoded)', secret: true, help: 'Kibana › Stack Management › API keys › Create (the Encoded value). It needs read on the indexes.', check: required('the API key') }], headers: (v) => [{ name: 'Authorization', value: `ApiKey ${v.apiKey.trim()}` }] },
      basic(),
      bearer('Bearer token', 'An OAuth or service token.'),
    ],
    streams: [esStream('logs-*')],
  }],
};

const OPENSEARCH: Vendor = {
  id: 'opensearch', name: 'OpenSearch', generic: true, docs: 'https://docs.opensearch.org/latest/api-reference/search-apis/search/',
  description: 'OpenSearch or Amazon OpenSearch Service indexes through _search.',
  backends: [{ ...ELASTIC.backends[0], id: 'os', label: 'OpenSearch', host: { ...ELASTIC.backends[0].host, label: 'OpenSearch endpoint', placeholder: 'search-logs.us-east-1.es.amazonaws.com', help: 'The domain endpoint. Fine-grained access control with a user and password (SigV4-only domains can\'t be reached this way).' }, auth: [basic(), bearer('Bearer token', 'A token your domain accepts.')], streams: [esStream('logs-*')] }],
};

const grafanaAuth = (what: string): AuthMethod[] => [
  basic('User (instance ID)', 'Access policy token', `Grafana Cloud: the ${what} instance ID and a token with ${what === 'Loki' ? 'logs' : what === 'Tempo' ? 'traces' : 'metrics'}:read.`),
  bearer('Bearer token', 'Self-hosted behind an auth proxy, or a service account token.'),
  NONE,
];

const tenantNote = 'Multi-tenant Loki, Mimir or Tempo: put the tenant in the address as ?tenant=… is not supported; use a proxy or a single-tenant endpoint.';

const GRAFANA: Vendor = {
  id: 'grafana', name: 'Grafana', docs: 'https://grafana.com/docs/loki/latest/reference/loki-http-api/',
  description: 'Copy Loki logs, Prometheus or Mimir metrics and Tempo traces (Grafana Cloud or self-hosted) chunk by chunk through their HTTP APIs.',
  backends: [
    {
      id: 'loki', label: 'Loki (logs)',
      host: { key: 'host', label: 'Loki URL', placeholder: 'logs-prod-006.grafana.net', help: `Grafana Cloud: My Account › Loki › Details (URL). ${tenantNote}`, normalize: (v) => normalizeUrl(v, { example: 'logs-prod-006.grafana.net', keepPath: true }) },
      auth: grafanaAuth('Loki'),
      streams: [{
        id: 'logs', signal: 'logs', label: 'Log lines', method: 'POST_BODY', path: '/loki/api/v1/query_range', form: true,
        body: '`query=${query}&start=${startTime}&end=${endTime}&limit=5000&direction=forward`',
        dataField: 'data.result', time: 'ms', limit: 5000,
        query: { label: 'LogQL', placeholder: '{service_name="checkout"} |= "error"', help: 'A LogQL log query (a stream selector, then filters). Each line becomes an event with _raw and its labels.', encode: 'form' },
        transform: ` | mv-expand v=values | extend _raw=tostring(v[1]), labels=stream | extend _vt=todouble(tostring(v[0])) / 1000000000.0 | where isnull(_vt) or _vt < todouble(latestTime()) | extend _time=iff(_vt > 0, _vt, _time) | ${away(['values', 'v', 'stream'])}`,
        note: 'POST /loki/api/v1/query_range: at most 5,000 lines per call (max_entries_limit_per_query).',
      }],
    },
    {
      id: 'prometheus', label: 'Prometheus or Mimir (metrics)',
      host: { key: 'host', label: 'Prometheus URL', placeholder: 'prometheus-prod-13-prod-us-east-0.grafana.net/api/prom', help: 'Grafana Cloud: My Account › Prometheus › Details (URL, with /api/prom). Self-hosted: https://prometheus.example.com.', normalize: (v) => normalizeUrl(v, { example: 'prometheus.example.com', keepPath: true }) },
      auth: grafanaAuth('Prometheus'),
      streams: [{
        id: 'metrics', signal: 'metrics', label: 'Metric samples', method: 'POST_BODY', path: '/api/v1/query_range', form: true,
        body: '`query=${query}&start=${startTime}&end=${endTime}&step=${promStep}`',
        dataField: 'data.result', time: 'epoch',
        query: { label: 'PromQL', placeholder: 'rate(http_requests_total{job="api"}[5m])', help: 'Each sample becomes an event with value and the series\' labels under metric.', encode: 'form' },
        params: [{ key: 'promStep', label: 'Step', default: '60s', help: 'Seconds between samples (60s, 5m). At most 11,000 samples per series per call, so keep chunks under step × 11,000.', check: (v) => (/^\d+(\.\d+)?[smhd]?$/.test(v.trim()) ? undefined : 'A duration like 60s or 5m.'), encode: 'form' }],
        transform: ` | mv-expand v=values | extend _vt=todouble(v[0]), value=todouble(tostring(v[1])) | where isnull(_vt) or _vt < todouble(latestTime()) | extend _time=iff(_vt > 0, _vt, _time) | ${away(['values', 'v', 'promStep'])}`,
        note: 'POST /api/v1/query_range. The end sample of each chunk is left to the next chunk, so none is copied twice.',
      }],
    },
    {
      id: 'tempo', label: 'Tempo (traces)',
      host: { key: 'host', label: 'Tempo URL', placeholder: 'tempo-prod-04-prod-us-east-0.grafana.net/tempo', help: 'Grafana Cloud: My Account › Tempo › Details (URL). Self-hosted: https://tempo.example.com:3200.', normalize: (v) => normalizeUrl(v, { example: 'tempo.example.com:3200', keepPath: true }) },
      auth: grafanaAuth('Tempo'),
      streams: [{
        id: 'traces', signal: 'traces', label: 'Traces found by TraceQL (with their matching spans)', method: 'GET',
        path: '/api/search?q=${query}&start=${startTime}&end=${endTime}&limit=1000&spss=1000', dataField: 'traces', time: 'epoch', limit: 1000,
        query: { label: 'TraceQL', placeholder: '{ resource.service.name = "checkout" }', help: 'Each trace becomes an event with its matching spans (spanSets). { } for every trace.', default: '{ }', encode: 'url' },
        transform: ` | ${timeStage('startTimeUnixNano', 'ns')} | ${away([])}`,
        note: 'GET /api/search: at most 1,000 traces per call; spans are those TraceQL matched (up to 1,000 per trace).',
      }],
    },
  ],
};

const dbWrap = (q: string) => {
  const t = q.trim().replace(/;+\s*$/, '');
  return /^\s*(select|with)\b/i.test(t) ? t : `SELECT * FROM ${t}`;
};

const DATABRICKS: Vendor = {
  id: 'databricks', name: 'Databricks', docs: 'https://docs.databricks.com/api/workspace/statementexecution/executestatement',
  description: 'Copy a Databricks table or query (Delta, Unity Catalog) chunk by chunk through a SQL warehouse, each row as one JSON event.',
  backends: [{
    id: 'sql', label: 'Databricks SQL',
    host: { key: 'host', label: 'Workspace URL', placeholder: 'dbc-a1b2c3d4-e5f6.cloud.databricks.com', help: 'The address you open Databricks at.', normalize: (v) => normalizeUrl(v, { example: 'dbc-a1b2c3d4-e5f6.cloud.databricks.com' }) },
    auth: [bearer('Personal access token', 'Settings › Developer › Access tokens. It must be able to use the warehouse and read the table.')],
    streams: [{
      id: 'rows', signal: 'rows', label: 'Rows of a table or query', method: 'POST_BODY', path: '/api/2.0/sql/statements/',
      body: 'JSON.stringify({warehouse_id: `${dbWarehouse}`, statement: `SELECT to_json(struct(*)) AS _raw, CAST(unix_millis(CAST(${dbTimeColumn} AS TIMESTAMP)) AS STRING) AS _t FROM (${query}) WHERE ${dbTimeColumn} >= timestamp_millis(${startTime}) AND ${dbTimeColumn} < timestamp_millis(${endTime})`, wait_timeout: "50s", on_wait_timeout: "CANCEL", format: "JSON_ARRAY", disposition: "INLINE", row_limit: 20000})',
      dataField: '', time: 'epoch_ms', limit: 20000,
      query: { label: 'Table or SELECT', placeholder: 'main.security.firewall_logs', help: 'A table (catalog.schema.table) or a SELECT. The app adds the time filter on the time column.', encode: 'template', wrap: dbWrap },
      params: [
        { key: 'dbWarehouse', label: 'SQL warehouse ID', placeholder: '1234567890abcdef', help: 'SQL Warehouses › your warehouse › Connection details (the last part of the HTTP path).', check: (v) => (/^[A-Za-z0-9]+$/.test(v.trim()) ? undefined : 'The warehouse ID: letters and digits.'), encode: 'template' },
        { key: 'dbTimeColumn', label: 'Time column', placeholder: 'event_time', help: 'The timestamp column each chunk filters on.', check: ident('The time column'), encode: 'template' },
      ],
      transform: ` | mv-expand r=result.data_array | where isnotnull(r) | extend _raw=tostring(r[0]), _vt=todouble(tostring(r[1])) / 1000.0 | where isnull(_vt) or _vt < todouble(latestTime()) | extend _time=iff(_vt > 0, _vt, _time) | ${away(['r', 'result', 'manifest', 'status', 'statement_id', 'dbWarehouse', 'dbTimeColumn'])}`,
      note: 'POST /api/2.0/sql/statements: one statement per chunk, at most 20,000 rows (row_limit), and it must finish within 50 seconds or it is cancelled and returns nothing: keep chunks small and use Test query.',
    }],
  }],
};

const xsiamFilter = (field: string) => `filters: [{field: "${field}", operator: "gte", value: Number(\`\${startTime}\`)}, {field: "${field}", operator: "lte", value: Number(\`\${endTime}\`)}]`;
const xsiamList = (id: string, signal: Signal, label: string, path: string, field: string, dataField: string, timeField: string): Stream => ({
  id, signal, label, method: 'POST_BODY', path,
  body: `JSON.stringify({request_data: {${xsiamFilter(field)}, search_from: 0, search_to: 100, sort: {field: "${field}", keyword: "asc"}}})`,
  dataField, time: 'epoch_ms', limit: 100,
  transform: ` | ${timeStage(timeField, 'ms')} | ${away([])}`,
  note: `POST ${path}: at most 100 per call, so busy chunks are split.`,
});

export const XSIAM_LIMIT = 1000;

const XSIAM: Vendor = {
  id: 'xsiam', name: 'Cortex XSIAM', docs: 'https://cortex-panw.stoplight.io/docs/cortex-xsiam-1/',
  description: 'Copy Cortex XSIAM (or XDR) datasets with XQL, plus alerts, incidents and audit logs, chunk by chunk through the public API.',
  backends: [{
    id: 'api', label: 'Cortex XSIAM',
    host: { key: 'host', label: 'API URL', placeholder: 'api-mytenant.xdr.us.paloaltonetworks.com', help: 'Settings › Configurations › API Keys › Copy API URL.', normalize: (v) => normalizeUrl(v, { example: 'api-mytenant.xdr.us.paloaltonetworks.com' }) },
    auth: [{
      id: 'standard', label: 'Standard API key',
      fields: [
        { key: 'key', label: 'API key', secret: true, help: 'A Standard key (Advanced keys sign each call, which a Generic HTTP provider can\'t do).', check: required('the API key') },
        { key: 'keyId', label: 'API key ID', help: 'The ID column next to the key.', check: (v) => (/^\d+$/.test(v.trim()) ? undefined : 'The key ID is a number.') },
      ],
      headers: (v) => [{ name: 'Authorization', value: v.key.trim() }, { name: 'x-xdr-auth-id', value: v.keyId.trim() }],
    }],
    streams: [
      {
        id: 'xql', signal: 'logs', label: 'XQL query (any dataset: xdr_data, firewall logs…)', method: 'POST_BODY', path: '/public_api/v1/xql/start_xql_query/', async: 'xsiam',
        body: 'JSON.stringify({request_data: {query: `${query}`, tenants: [], timeframe: {from: Number(`${startTime}`), to: Number(`${endTime}`)}}})',
        dataField: '', time: 'epoch_ms', limit: XSIAM_LIMIT,
        query: { label: 'XQL', placeholder: 'dataset = xdr_data | filter event_type = ENUM.PROCESS', help: 'An XQL query without a time filter. XSIAM returns at most 1,000 results per query this way, so chunks that find more are split.', encode: 'template' },
        transform: '',
        note: 'Starts an XQL query per chunk, waits for it (get_query_results), then reads its results: at most 1,000 per chunk.',
      },
      xsiamList('alerts', 'alerts', 'Alerts', '/public_api/v1/alerts/get_alerts_multi_events/', 'creation_time', 'reply.alerts', 'creation_time'),
      xsiamList('incidents', 'incidents', 'Incidents', '/public_api/v1/incidents/get_incidents/', 'creation_time', 'reply.incidents', 'creation_time'),
      xsiamList('audit', 'audit', 'Management audit logs', '/public_api/v1/audits/management_logs/', 'timestamp', 'reply.data', 'AUDIT_INSERT_TIME'),
    ],
    extraEndpoints: (host) => [
      { name: 'xql_status', method: 'POST_BODY', url: `${host}/public_api/v1/xql/get_query_results/`, body: 'JSON.stringify({request_data: {query_id: `${sid}`, pending_flag: true, limit: 1, format: "json"}})', dataField: 'reply' },
      { name: 'xql_results', method: 'POST_BODY', url: `${host}/public_api/v1/xql/get_query_results/`, body: `JSON.stringify({request_data: {query_id: \`\${sid}\`, pending_flag: false, limit: ${XSIAM_LIMIT}, format: "json"}})`, dataField: 'reply.results.data' },
    ],
  }],
};

// ---- other tools (the "any API" goal) -------------------------------------------------------------

const NEWRELIC: Vendor = {
  id: 'newrelic', name: 'New Relic', generic: true, docs: 'https://docs.newrelic.com/docs/apis/nerdgraph/examples/nerdgraph-nrql-tutorial/',
  description: 'Logs, spans, metrics and events with NRQL through NerdGraph.',
  backends: [{
    id: 'nerdgraph', label: 'New Relic NerdGraph',
    host: { key: 'host', label: 'Region', options: [{ id: 'https://api.newrelic.com', label: 'US (api.newrelic.com)' }, { id: 'https://api.eu.newrelic.com', label: 'EU (api.eu.newrelic.com)' }], default: 'https://api.newrelic.com', normalize: (v) => (v ? { host: v } : { error: 'Choose the region.' }) },
    auth: [{ id: 'key', label: 'User key', fields: [{ key: 'key', label: 'User API key (NRAK-…)', secret: true, help: 'API keys › Create a key › User.', check: required('the user key') }], headers: (v) => [{ name: 'API-Key', value: v.key.trim() }] }],
    streams: [{
      id: 'nrql', signal: 'events', label: 'NRQL (Log, Span, Metric, Transaction…)', method: 'POST_BODY', path: '/graphql',
      body: 'JSON.stringify({query: `{ actor { account(id: ${nrAccount}) { nrql(query: "${query} SINCE ${startTime} UNTIL ${endTime} LIMIT MAX", timeout: 120) { results } } } }`})',
      dataField: 'data.actor.account.nrql.results', time: 'epoch_ms', limit: 5000,
      query: { label: 'NRQL', placeholder: "SELECT * FROM Log WHERE service.name = 'checkout'", help: 'Without SINCE, UNTIL or LIMIT: the app adds them per chunk. FROM Log, Span, Metric (raw), Transaction or any event type.', encode: 'graphql' },
      params: [{ key: 'nrAccount', label: 'Account ID', placeholder: '1234567', check: (v) => (/^\d+$/.test(v.trim()) ? undefined : 'The account ID is a number.'), encode: 'template' }],
      transform: ` | ${timeStage('timestamp', 'ms')} | ${away(['nrAccount'])}`,
      note: 'POST /graphql (nrql): at most 5,000 results per call (LIMIT MAX).',
    }],
  }],
};

const SENTINEL: Vendor = {
  id: 'sentinel', name: 'Microsoft Sentinel (Log Analytics)', generic: true, docs: 'https://learn.microsoft.com/en-us/azure/azure-monitor/logs/api/overview',
  description: 'Any Log Analytics table (SecurityEvent, SigninLogs, CommonSecurityLog…) with KQL through the query API.',
  backends: [{
    id: 'la', label: 'Log Analytics',
    host: { key: 'host', label: 'Cloud', options: [{ id: 'https://api.loganalytics.io', label: 'Azure public (api.loganalytics.io)' }, { id: 'https://api.loganalytics.us', label: 'Azure Government (api.loganalytics.us)' }], default: 'https://api.loganalytics.io', normalize: (v) => (v ? { host: v } : { error: 'Choose the cloud.' }) },
    auth: [{
      id: 'app', label: 'App registration (client credentials)',
      fields: [
        { key: 'tenant', label: 'Tenant ID', check: required('the tenant ID') },
        { key: 'clientId', label: 'Client ID', check: required('the client ID') },
        { key: 'clientSecret', label: 'Client secret', secret: true, help: 'The app needs the Log Analytics Reader role on the workspace.', check: required('the client secret') },
      ],
      login: (v, host) => ({
        loginUrl: `https://login.microsoftonline.${host.endsWith('.us') ? 'us' : 'com'}/${v.tenant.trim()}/oauth2/v2.0/token`,
        postBody: `\`grant_type=client_credentials&client_id=\${username}&client_secret=\${password}&scope=${encodeURIComponent(`${host}/.default`)}\``,
        username: v.clientId.trim(), password: v.clientSecret, tokenAttribute: 'access_token', contentType: 'form',
      }),
    }],
    streams: [{
      id: 'query', signal: 'logs', label: 'A table or KQL query', method: 'POST_BODY', path: '/v1/workspaces/${laWorkspace}/query',
      body: 'JSON.stringify({query: `${query} | extend _ss_t=TimeGenerated | project _raw=tostring(pack_all()), _ss_t`, timespan: `${startTime}/${endTime}`})',
      dataField: 'tables', time: 'iso', limit: 500000,
      query: { label: 'Table or KQL', placeholder: 'SecurityEvent | where EventID == 4625', help: 'A Log Analytics query without a time filter (the chunk\'s window is the timespan). Each row becomes one JSON event in _raw.', encode: 'template' },
      params: [{ key: 'laWorkspace', label: 'Workspace ID', placeholder: '00000000-0000-0000-0000-000000000000', check: (v) => (/^[0-9a-f-]{36}$/i.test(v.trim()) ? undefined : 'The workspace ID is a GUID.'), encode: 'url' }],
      transform: ` | mv-expand r=rows | where isnotnull(r) | extend _raw=tostring(r[0]) | ${timeStage('r[1]', 'iso')} | ${away(['rows', 'columns', 'name', 'r', 'laWorkspace'])}`,
      note: 'POST /v1/workspaces/<id>/query: at most 500,000 rows and 64 MB per call; keep chunks small for busy tables.',
    }],
  }],
};

const LOGSCALE: Vendor = {
  id: 'logscale', name: 'CrowdStrike Falcon LogScale', generic: true, docs: 'https://library.humio.com/logscale-api/api-search-query.html',
  description: 'A LogScale (Humio) repository with a query, synchronously.',
  backends: [{
    id: 'api', label: 'Falcon LogScale',
    host: { key: 'host', label: 'LogScale URL', placeholder: 'cloud.us.humio.com', normalize: (v) => normalizeUrl(v, { example: 'cloud.us.humio.com', keepPath: true }) },
    auth: [bearer('API token', 'A personal or repository API token that can search the repository.')],
    streams: [{
      id: 'query', signal: 'logs', label: 'Events in a repository', method: 'POST_BODY', path: '/api/v1/repositories/${lsRepo}/query', accept: 'application/json',
      body: 'JSON.stringify({queryString: `${query}`, start: Number(`${startTime}`), end: Number(`${endTime}`), isLive: false})',
      dataField: '', time: 'epoch_ms',
      query: { label: 'LogScale query', placeholder: '#type=accesslog statuscode>=500', help: 'A LogScale query without a time range. * for every event.', default: '*', encode: 'template' },
      params: [{ key: 'lsRepo', label: 'Repository', placeholder: 'sandbox', check: required('the repository'), encode: 'url' }],
      transform: ` | ${timeStage("['@timestamp']", 'ms')} | ${away(['lsRepo'])}`,
      note: 'POST /api/v1/repositories/<repo>/query: the whole window in one call.',
    }],
  }],
};

const GRAYLOG: Vendor = {
  id: 'graylog', name: 'Graylog', generic: true, docs: 'https://go2docs.graylog.org/current/setting_up_graylog/rest_api.html',
  description: 'Messages with a Graylog search query (universal absolute search).',
  backends: [{
    id: 'api', label: 'Graylog',
    host: { key: 'host', label: 'Graylog URL', placeholder: 'graylog.example.com', normalize: (v) => normalizeUrl(v, { example: 'graylog.example.com', keepPath: true }) },
    auth: [{ id: 'token', label: 'Access token', fields: [{ key: 'token', label: 'Access token', secret: true, help: 'Your user › Edit tokens.', check: required('the token') }], headers: (v) => [{ name: 'Authorization', value: `Basic ${base64(`${v.token.trim()}:token`)}` }] }, basic()],
    streams: [{
      id: 'messages', signal: 'logs', label: 'Messages', method: 'GET', accept: 'application/json',
      path: '/api/search/universal/absolute?query=${query}&from=${startTime}&to=${endTime}&limit=10000&sort=timestamp%3Aasc', dataField: 'messages', time: 'ms', limit: 10000,
      query: { label: 'Search query', placeholder: 'source:fw01 AND action:deny', help: 'Graylog search syntax. * for everything.', default: '*', encode: 'url' },
      transform: ` | ${timeStage('message.timestamp', 'iso')} | ${away(['index', 'decoration_stats', 'highlight_ranges'])}`,
      note: 'GET /api/search/universal/absolute: at most 10,000 messages per call.',
    }],
  }],
};

const JAEGER: Vendor = {
  id: 'jaeger', name: 'Jaeger', generic: true, docs: 'https://www.jaegertracing.io/docs/latest/apis/',
  description: 'Traces of one service, each span as an event (query service HTTP API).',
  backends: [{
    id: 'query', label: 'Jaeger query',
    host: { key: 'host', label: 'Jaeger query URL', placeholder: 'jaeger.example.com:16686', normalize: (v) => normalizeUrl(v, { example: 'jaeger.example.com:16686', keepPath: true }) },
    auth: [NONE, bearer('Bearer token', 'When the query service sits behind a proxy that asks for one.')],
    streams: [{
      id: 'spans', signal: 'spans', label: 'Spans of a service', method: 'GET', path: '/api/traces?service=${query}&start=${startTime}&end=${endTime}&limit=1000',
      dataField: 'data', time: 'epoch_us',
      query: { label: 'Service', placeholder: 'checkout', help: 'The service whose traces to copy (one per run).', encode: 'url' },
      transform: ` | mv-expand span=spans | where isnotnull(span) | ${timeStage('span.startTime', 'us')} | ${away(['spans'])}`,
      note: 'GET /api/traces: at most 1,000 traces per call (an internal API, stable in practice).',
    }],
  }],
};

// ---- custom ---------------------------------------------------------------------------------------

export interface CustomEndpoint {
  url: string;
  method: 'GET' | 'POST_JSON' | 'POST_FORM';
  body?: string;
  dataField: string;
  time: TimeFormat;
  timeField?: string;
  timeUnit?: 'auto' | 'iso';
  limit?: number;
}

export const CUSTOM_ID = 'custom';

/** The Custom tool's endpoint, from what the user filled in (url holds the host too). */
export function customStream(c: CustomEndpoint): Stream {
  const enc: Encoding = /\$\{query\}/.test(c.url) || c.method === 'GET' ? 'url' : c.method === 'POST_FORM' ? 'form' : 'json';
  const usesQuery = /\$\{query\}/.test(`${c.url} ${c.body ?? ''}`);
  const field = c.timeField?.trim();
  const fieldRef = field ? field.split('.').map((p, i) => (/^[A-Za-z_]\w*$/.test(p) ? (i ? `.${p}` : p) : `['${p.replace(/'/g, '')}']`)).join('') : '';
  return {
    id: 'events', signal: 'events', label: 'Custom endpoint', method: c.method === 'GET' ? 'GET' : 'POST_BODY', path: '', form: c.method === 'POST_FORM',
    ...(c.method !== 'GET' ? { body: c.method === 'POST_FORM' ? `\`${(c.body ?? '').replace(/`/g, '\\`')}\`` : c.body ?? '' } : {}),
    dataField: c.dataField.trim(), time: c.time, ...(c.limit ? { limit: c.limit } : {}),
    ...(usesQuery ? { query: { label: 'Query', placeholder: 'level:error', help: 'Fills ${query} in the endpoint or body.', encode: enc } } : {}),
    transform: field ? ` | ${timeStage(fieldRef, c.timeUnit ?? 'auto')} | ${away([])}` : ` | ${away([])}`,
    note: 'Your endpoint.',
  };
}

const CUSTOM: Vendor = {
  id: CUSTOM_ID, name: 'Another API (custom)', generic: true, docs: 'https://docs.cribl.io/search/set-up-http-dataset/',
  description: 'Any HTTPS API that returns JSON for a time range: give its address, body and where the events are.',
  backends: [{
    id: 'custom', label: 'Custom API',
    host: { key: 'host', label: 'Base URL', placeholder: 'api.example.com', help: 'Scheme and host; the path is in the endpoint below.', normalize: (v) => normalizeUrl(v, { example: 'api.example.com', keepPath: true }) },
    auth: [
      NONE,
      bearer('Bearer token', 'Sent as Authorization: Bearer <token>.'),
      basic(),
      { id: 'header', label: 'An API key header', fields: [{ key: 'headerName', label: 'Header name', placeholder: 'X-API-Key', check: (v) => (/^[A-Za-z0-9-]+$/.test(v.trim()) ? undefined : 'A header name: letters, digits and dashes.') }, { key: 'headerValue', label: 'Header value', secret: true, check: required('the header value') }], headers: (v) => [{ name: v.headerName.trim(), value: v.headerValue }] },
      {
        id: 'oauth', label: 'OAuth client credentials',
        fields: [{ key: 'tokenUrl', label: 'Token URL', placeholder: 'https://auth.example.com/oauth/token', check: (v) => (/^https:\/\/\S+\.\S+/.test(v.trim()) ? undefined : 'An https token URL.') }, { key: 'clientId', label: 'Client ID', check: required('the client ID') }, { key: 'clientSecret', label: 'Client secret', secret: true, check: required('the client secret') }, { key: 'scope', label: 'Scope (optional)', optional: true }],
        login: (v) => ({
          loginUrl: v.tokenUrl.trim(),
          postBody: `\`grant_type=client_credentials&client_id=\${username}&client_secret=\${password}${v.scope?.trim() ? `&scope=${encodeURIComponent(v.scope.trim())}` : ''}\``,
          username: v.clientId.trim(), password: v.clientSecret, tokenAttribute: 'access_token', contentType: 'form',
        }),
      },
    ],
    streams: [],
  }],
};

export const VENDORS: Vendor[] = [EXABEAM, GRAFANA, ELASTIC, DATADOG, DATABRICKS, XSIAM, NEWRELIC, SENTINEL, LOGSCALE, OPENSEARCH, GRAYLOG, JAEGER, CUSTOM];

/** Tools with their own goal in New run (the rest are under "any API"). */
export const DEDICATED = VENDORS.filter((v) => !v.generic);
export const GENERIC = VENDORS.filter((v) => v.generic);

export const vendorById = (id: string | undefined) => VENDORS.find((v) => v.id === id);

/** What "any API" knows, by kind of data (Help and the agent list it). */
export function catalogBySignal(): Record<Signal, string[]> {
  const out = Object.fromEntries(Object.keys(SIGNAL_LABEL).map((k) => [k, [] as string[]])) as Record<Signal, string[]>;
  for (const v of VENDORS) for (const b of v.backends) for (const s of b.streams) out[s.signal].push(`${v.name}${v.backends.length > 1 ? ` ${b.label.replace(/ \(.*\)$/, '')}` : ''}: ${s.label}`);
  return out;
}

// ---- ids, the provider and its datasets -----------------------------------------------------------

export const VENDOR_PREFIX = 'search_splitter_';

export function providerId(v: Vendor, b: Backend, customName?: string): string {
  if (v.id === CUSTOM_ID) return `${VENDOR_PREFIX}api_${slug(customName || 'custom')}`;
  return v.backends.length > 1 ? `${VENDOR_PREFIX}${v.id}_${b.id}` : `${VENDOR_PREFIX}${v.id}`;
}

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'custom';

export const datasetIdFor = (provider: string, endpoint: string) => `${provider}_${endpoint}`;

/** Every endpoint of a backend at a host (the streams, then an async query's status and results). */
export function backendEndpoints(b: Backend, host: string, custom?: CustomEndpoint): EndpointSpec[] {
  const streams = custom ? [customStream(custom)] : b.streams;
  const list: EndpointSpec[] = streams.map((s) => ({
    name: s.id, method: s.method, url: custom ? `${host}${custom.url.startsWith('/') ? '' : '/'}${custom.url}` : `${host}${s.path}`,
    ...(s.body !== undefined ? { body: s.body } : {}), ...(s.dataField ? { dataField: s.dataField } : {}), ...(s.form ? { form: true } : {}), ...(s.accept ? { accept: s.accept } : {}),
  }));
  return [...list, ...(b.extraEndpoints?.(host) ?? [])];
}

export interface Connection {
  vendor: Vendor;
  backend: Backend;
  host: string;
  auth: AuthMethod;
  values: Record<string, string>;
  custom?: CustomEndpoint;
  customName?: string;
}

/** What's wrong with the sign-in fields, if anything. */
export function authProblems(a: AuthMethod, values: Record<string, string>): string[] {
  return a.fields.flatMap((f) => (f.optional && !values[f.key]?.trim() ? [] : f.check ? [f.check(values[f.key] ?? '')].filter((x): x is string => !!x) : []));
}

/** The provider the app creates or updates. Header values are quoted: Cribl evaluates them. */
export function vendorProviderBody(c: Connection) {
  const headers = c.auth.headers?.(c.values) ?? [];
  const login = c.auth.login?.(c.values, c.host);
  const id = providerId(c.vendor, c.backend, c.customName);
  return {
    id,
    type: 'api_http',
    description: `${c.vendor.name}${c.vendor.backends.length > 1 ? ` ${c.backend.label}` : ''} at ${c.host}, created by Search Splitter (Migrate from ${c.vendor.name}).`,
    paginationMethod: 'none',
    ...(login
      ? {
        authenticationMethod: 'login',
        loginUrl: `\`${login.loginUrl.replace(/`/g, '\\`')}\``,
        username: login.username,
        password: login.password,
        postBody: login.postBody,
        tokenAttribute: login.tokenAttribute,
        authorizationHeader: 'Authorization',
        authorizeExpression: '`Bearer ${token}`',
        authenticationHeaders: [{ name: 'Content-Type', value: jsString(login.contentType === 'json' ? 'application/json' : 'application/x-www-form-urlencoded') }],
      }
      : { authenticationMethod: 'none' }),
    availableEndpoints: backendEndpoints(c.backend, c.host, c.custom).map((e) => ({
      name: e.name,
      method: e.method,
      url: e.url,
      ...(e.body !== undefined ? { body: e.body } : {}),
      ...(e.dataField ? { dataField: e.dataField } : {}),
      headers: [
        ...(e.method === 'POST_BODY' ? [{ name: 'Content-Type', value: jsString(e.form ? 'application/x-www-form-urlencoded' : 'application/json') }] : []),
        ...(e.accept ? [{ name: 'Accept', value: jsString(e.accept) }] : []),
        ...headers.map((h) => ({ name: h.name, value: jsString(h.value) })),
      ],
    })),
  };
}

export function vendorDatasetBodies(c: Connection): Array<{ id: string; type: string; provider: string; enabledEndpoints: string[]; description: string }> {
  const pid = providerId(c.vendor, c.backend, c.customName);
  return backendEndpoints(c.backend, c.host, c.custom).map((e) => ({
    id: datasetIdFor(pid, e.name), type: 'api_http', provider: pid, enabledEndpoints: [e.name],
    description: `${c.vendor.name} ${e.name} at ${c.host} (Search Splitter).`,
  }));
}

/** Lines for the Connect confirmation. */
export function describeVendorConnect(c: Connection, providerExists: boolean, existing: string[]): string[] {
  const pid = providerId(c.vendor, c.backend, c.customName);
  const ds = vendorDatasetBodies(c).map((d) => d.id);
  const missing = ds.filter((id) => !existing.includes(id));
  const secret = c.auth.login ? 'The client secret is stored in the provider\'s login settings' : c.auth.fields.length ? 'The key or token is stored in the provider\'s headers' : 'No sign-in is stored';
  return [
    providerExists
      ? `Update the Generic HTTP API provider ${pid} to call ${c.host} with the sign-in you gave.`
      : `Create a Generic HTTP API provider, ${pid}, that calls ${c.vendor.name} at ${c.host} (${ds.length} endpoint${ds.length === 1 ? '' : 's'}).`,
    missing.length ? `Create ${missing.length === 1 ? 'the dataset' : `${missing.length} datasets`} on it: ${missing.join(', ')}.` : 'Its datasets already exist.',
    `${secret}, in Cribl, like any provider's key. The app keeps no copy.`,
    `Nothing is read from ${c.vendor.name} until you test or start a run. Nothing of yours is changed or deleted.`,
  ];
}

// ---- the run --------------------------------------------------------------------------------------

/** RunConfig.vendor: enough to rebuild the panel and the query. */
export interface VendorConfig {
  vendor: string;
  backend: string;
  stream: string;
  /** In the tool's own language. */
  query: string;
  params?: Record<string, string>;
  /** The provider (its id is the dataset prefix). Empty until connected. */
  provider: string;
  custom?: CustomEndpoint;
}

export function resolve(cfg: Pick<VendorConfig, 'vendor' | 'backend' | 'stream' | 'custom'>): { vendor?: Vendor; backend?: Backend; stream?: Stream } {
  const vendor = vendorById(cfg.vendor);
  const backend = vendor?.backends.find((b) => b.id === cfg.backend) ?? vendor?.backends[0];
  const stream = cfg.custom ? customStream(cfg.custom) : backend?.streams.find((s) => s.id === cfg.stream) ?? backend?.streams[0];
  return { vendor, backend, stream };
}

export function streamParams(s: Stream, values: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries((s.params ?? []).map((p) => [p.key, (values[p.key] ?? p.default ?? '').trim()]));
}

/** The run's query: the dataset, the arguments (each written for where it lands), the transform. */
export function vendorRunQuery(cfg: VendorConfig): string {
  const { stream } = resolve(cfg);
  if (!stream) throw new Error(`Unknown tool ${cfg.vendor}.`);
  const ds = datasetIdFor(cfg.provider, stream.id);
  const q = stream.query ? (stream.query.wrap ? stream.query.wrap(cfg.query) : cfg.query.trim()) || stream.query.default || '' : '';
  const args = [
    ...(stream.query ? [kqlArg('query', encodeValue(q, stream.query.encode))] : []),
    ...Object.entries(streamParams(stream, cfg.params)).map(([k, v]) => kqlArg(k, encodeValue(v, stream.params!.find((p) => p.key === k)!.encode ?? 'template'))),
    `startTime='${timeToken('earliest', stream.time)}'`,
    `endTime='${timeToken('latest', stream.time)}'`,
  ];
  return `dataset=${JSON.stringify(ds)} ${args.join(' ')}${stream.transform}`;
}

/** XSIAM XQL: the job + pages settings (shared/splunk.ts with api 'xsiam'). */
export function xsiamJobConfig(cfg: VendorConfig): SplunkConfig {
  const p = cfg.provider;
  return {
    api: 'xsiam', mode: 'paged', spl: cfg.query.trim(),
    dataset: p ? datasetIdFor(p, 'xql') : '', statusDataset: p ? datasetIdFor(p, 'xql_status') : undefined, resultsDataset: p ? datasetIdFor(p, 'xql_results') : '',
    pageSize: XSIAM_LIMIT,
  };
}

/** What the run needs from the vendor settings: its query, the per-call limit, or the job settings. */
export function vendorRunParts(cfg: VendorConfig): { query: string; sourceLimit?: number; splunk?: SplunkConfig } {
  const { stream } = resolve(cfg);
  if (stream?.async === 'xsiam') {
    const s = xsiamJobConfig(cfg);
    return { query: `dataset=${JSON.stringify(s.resultsDataset ?? '')}${xsiamCleanup()}`, splunk: s, sourceLimit: XSIAM_LIMIT };
  }
  return { query: vendorRunQuery(cfg), ...(stream?.limit ? { sourceLimit: stream.limit } : {}) };
}

/** XQL results carry _time in epoch ms. */
export const xsiamCleanup = () => ` | extend _time=iff(todouble(_time) > 100000000000, todouble(_time) / 1000.0, todouble(_time)) | project-away sid`;

/** Problems for validateSetup. */
export function vendorProblems(cfg: VendorConfig): string[] {
  const { vendor, stream } = resolve(cfg);
  if (!vendor || !stream) return [`Migrate from another tool: unknown tool "${cfg.vendor}".`];
  const who = `Migrate from ${vendor.name}`;
  const out: string[] = [];
  if (!cfg.provider) out.push(`${who}: connect to ${vendor.name} first (step 1 of the panel).`);
  if (stream.query && !stream.query.default && !cfg.query.trim()) out.push(`${who}: enter the ${stream.query.label}.`);
  for (const p of stream.params ?? []) {
    const v = (cfg.params?.[p.key] ?? p.default ?? '').trim();
    const err = !v && !p.optional ? `enter the ${p.label.toLowerCase()}` : v && p.check ? p.check(v) : undefined;
    if (err) out.push(`${who}: ${err.replace(/\.$/, '')}.`);
  }
  if (cfg.custom) {
    const c = cfg.custom;
    if (!c.url.trim()) out.push(`${who}: enter the endpoint path.`);
    if (!/\$\{startTime\}/.test(`${c.url} ${c.body ?? ''}`) || !/\$\{endTime\}/.test(`${c.url} ${c.body ?? ''}`)) out.push(`${who}: put \${startTime} and \${endTime} in the endpoint or body, so each chunk asks for its own window.`);
  }
  return out;
}

/**
 * The run's query in the source tool's own language (SPL, XQL, LogQL…), for the Basic view of a migration
 * run's query; undefined when the run is plain KQL. The Advanced view is RunConfig.query.
 */
export function sourceQueryOf(c: { splunk?: { spl: string; api?: 'xsiam' }; vendor?: VendorConfig }): { label: string; text: string } | undefined {
  if (c.vendor) {
    const r = resolve(c.vendor);
    if (!r.stream?.query) return undefined;
    return { label: `${r.vendor?.name ?? 'Tool'}: ${r.stream.query.label}`, text: c.vendor.query.trim() || r.stream.query.default || '' };
  }
  if (c.splunk?.spl) return { label: c.splunk.api === 'xsiam' ? 'Cortex XSIAM: XQL query' : 'Splunk search (SPL)', text: c.splunk.spl };
  return undefined;
}
