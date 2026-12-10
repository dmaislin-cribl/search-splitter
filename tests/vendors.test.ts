// Migrate from another tool (shared/vendors.ts): the catalog, the provider the app writes, the run's
// query, and (the part that breaks silently) that a query's text reaches the API unchanged.
import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import type { Run } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';
import { fillTimeTokens } from '../shared/query.ts';
import { jobQuery, pageQuery, pagedQuery, readSid, readStatus } from '../shared/splunk.ts';
import {
  CUSTOM_ID, DEDICATED, GENERIC, VENDORS, backendEndpoints, catalogBySignal, customStream, datasetIdFor, describeVendorConnect, encodeValue, jsString, kqlArg,
  providerId, resolve, vendorById, vendorDatasetBodies, vendorProblems, vendorProviderBody, vendorRunParts, vendorRunQuery, xsiamJobConfig,
  type Connection, type CustomEndpoint, type VendorConfig,
} from '../shared/vendors.ts';

/** The KQL arguments of a query, as Cribl reads them ('…' turns \\ into \ and \' into '). */
function kqlArgs(q: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of q.matchAll(/(\w+)='((?:\\.|[^'\\])*)'/g)) out[m[1]] = m[2].replace(/\\(.)/g, '$1');
  return out;
}

/** What Cribl does with an endpoint: ${name} replaced as text, then the body evaluated as JS. */
function criblBody(body: string, args: Record<string, string>): unknown {
  const text = body.replace(/\$\{(\w+)\}/g, (m, n: string) => (n in args ? args[n] : m));
  // eslint-disable-next-line no-new-func
  const v = new Function(`return (${text});`)() as unknown;
  if (typeof v !== 'string') return JSON.parse(JSON.stringify(v));
  try { return JSON.parse(v) as unknown; } catch { return v; }
}

const NASTY = 'a "quoted" \\path\\ `tick` ${x} it\'s 100% & more+';

function conn(vendor: string, backend?: string, values: Record<string, string> = {}, host = 'https://api.example.com'): Connection {
  const v = vendorById(vendor)!;
  const b = v.backends.find((x) => x.id === backend) ?? v.backends[0];
  return { vendor: v, backend: b, host, auth: b.auth[0], values };
}

describe('the catalog', () => {
  it('has the asked-for tools with their own goal, the rest under any API', () => {
    expect(DEDICATED.map((v) => v.id)).toEqual(['exabeam', 'grafana', 'elastic', 'datadog', 'databricks', 'xsiam']);
    expect(GENERIC.map((v) => v.id)).toEqual(['newrelic', 'sentinel', 'logscale', 'opensearch', 'graylog', 'jaeger', CUSTOM_ID]);
  });
  it('covers logs, metrics, traces, spans, events, alerts and audit', () => {
    const by = catalogBySignal();
    for (const s of ['logs', 'metrics', 'traces', 'spans', 'events', 'alerts', 'incidents', 'audit', 'rows'] as const) expect(by[s].length, s).toBeGreaterThan(0);
  });
  it('every stream has a transform that keeps the event\'s own time and drops the call\'s arguments', () => {
    for (const v of VENDORS) for (const b of v.backends) for (const s of b.streams) {
      if (s.async) continue;
      expect(s.transform, `${v.id}/${s.id}`).toMatch(/_time=iff\(_vt > 0, _vt, _time\)/);
      expect(s.transform, `${v.id}/${s.id}`).toMatch(/where isnull\(_vt\) or _vt < todouble\(latestTime\(\)\)/);
      expect(s.transform, `${v.id}/${s.id}`).toMatch(/project-away _vt, query, startTime, endTime/);
    }
  });
});

describe('values reach the API unchanged', () => {
  const cases: Array<[string, string | undefined, string, Record<string, string>, (b: never) => unknown]> = [
    ['exabeam', undefined, 'events', {}, (b: { filter: string }) => b.filter],
    ['datadog', undefined, 'logs', {}, (b: { filter: { query: string } }) => b.filter.query],
    ['datadog', undefined, 'spans', {}, (b: { data: { attributes: { filter: { query: string } } } }) => b.data.attributes.filter.query],
    ['elastic', undefined, 'search', { esIndex: 'logs-*' }, (b: { query: { bool: { filter: Array<{ query_string?: { query: string } }> } } }) => b.query.bool.filter[0].query_string!.query],
    ['logscale', undefined, 'query', { lsRepo: 'sandbox' }, (b: { queryString: string }) => b.queryString],
    ['sentinel', undefined, 'query', { laWorkspace: '00000000-0000-0000-0000-000000000000' }, (b: { query: string }) => b.query.replace(/ \| extend _ss_t=.*$/, '')],
  ];
  for (const [vendor, backend, stream, params, pick] of cases) {
    it(`${vendor} ${stream}: JSON body`, () => {
      const cfg: VendorConfig = { vendor, ...(backend ? { backend } : {}), backend: backend ?? vendorById(vendor)!.backends[0].id, stream, query: NASTY, params, provider: 'search_splitter_x' };
      const q = fillTimeTokens(vendorRunQuery(cfg), 1_700_000_000, 1_700_003_600);
      const { stream: s } = resolve(cfg);
      const body = criblBody(s!.body!, kqlArgs(q)) as never;
      expect(pick(body)).toBe(NASTY);
    });
  }
  it('Elastic: the window is in epoch ms and the time field is the one given', () => {
    const cfg: VendorConfig = { vendor: 'elastic', backend: 'es', stream: 'search', query: '', params: { esIndex: 'traces-apm*', esTimeField: 'event.created' }, provider: 'p' };
    const q = fillTimeTokens(vendorRunQuery(cfg), 1_700_000_000, 1_700_003_600);
    const body = criblBody(resolve(cfg).stream!.body!, kqlArgs(q)) as { query: { bool: { filter: Array<{ query_string?: { query: string }; range?: Record<string, { gte: string; lt: string }> }> } }; sort: unknown[] };
    expect(body.query.bool.filter[0].query_string!.query).toBe('*');
    expect(body.query.bool.filter[1].range!['event.created']).toMatchObject({ gte: '1700000000000', lt: '1700003600000' });
    expect(body.sort).toEqual([{ 'event.created': 'asc' }]);
    expect(kqlArgs(q).esIndex).toBe('traces-apm*');
  });
  it('New Relic: the NRQL sits in a GraphQL string', () => {
    const cfg: VendorConfig = { vendor: 'newrelic', backend: 'nerdgraph', stream: 'nrql', query: 'SELECT * FROM Log WHERE message = "x\\y"', params: { nrAccount: '123' }, provider: 'p' };
    const q = fillTimeTokens(vendorRunQuery(cfg), 1_700_000_000, 1_700_003_600);
    const body = criblBody(resolve(cfg).stream!.body!, kqlArgs(q)) as { query: string };
    expect(body.query).toBe('{ actor { account(id: 123) { nrql(query: "SELECT * FROM Log WHERE message = \\"x\\\\y\\" SINCE 1700000000000 UNTIL 1700003600000 LIMIT MAX", timeout: 120) { results } } } }');
  });
  it('XSIAM alerts: numbers for the window', () => {
    const cfg: VendorConfig = { vendor: 'xsiam', backend: 'api', stream: 'alerts', query: '', provider: 'p' };
    const q = fillTimeTokens(vendorRunQuery(cfg), 1_700_000_000, 1_700_003_600);
    const body = criblBody(resolve(cfg).stream!.body!, kqlArgs(q)) as { request_data: { filters: Array<{ value: number }>; search_to: number } };
    expect(body.request_data.filters.map((f) => f.value)).toEqual([1_700_000_000_000, 1_700_003_600_000]);
    expect(body.request_data.search_to).toBe(100);
  });
  it('Databricks: a table becomes SELECT *, filtered on the time column', () => {
    const cfg: VendorConfig = { vendor: 'databricks', backend: 'sql', stream: 'rows', query: 'main.sec.fw', params: { dbWarehouse: 'abc123', dbTimeColumn: 'event_time' }, provider: 'p' };
    const q = fillTimeTokens(vendorRunQuery(cfg), 1_700_000_000, 1_700_003_600);
    const body = criblBody(resolve(cfg).stream!.body!, kqlArgs(q)) as { warehouse_id: string; statement: string; row_limit: number; wait_timeout: string };
    expect(body.warehouse_id).toBe('abc123');
    expect(body.statement).toBe('SELECT to_json(struct(*)) AS _raw, CAST(unix_millis(CAST(event_time AS TIMESTAMP)) AS STRING) AS _t FROM (SELECT * FROM main.sec.fw) WHERE event_time >= timestamp_millis(1700000000000) AND event_time < timestamp_millis(1700003600000)');
    expect(body).toMatchObject({ row_limit: 20000, wait_timeout: '50s' });
  });
  it('Loki and Prometheus: a form body, percent-encoded', () => {
    const loki: VendorConfig = { vendor: 'grafana', backend: 'loki', stream: 'logs', query: '{app="web"} |= "a&b+c\'"', provider: 'p' };
    const q = fillTimeTokens(vendorRunQuery(loki), 1_700_000_000, 1_700_003_600);
    const form = new URLSearchParams(criblBody(resolve(loki).stream!.body!, kqlArgs(q)) as string);
    expect(form.get('query')).toBe('{app="web"} |= "a&b+c\'"');
    expect(form.get('start')).toBe('2023-11-14T22:13:20.000Z');
    expect(form.get('limit')).toBe('5000');
    const prom: VendorConfig = { vendor: 'grafana', backend: 'prometheus', stream: 'metrics', query: 'sum(rate(x[5m]))', params: {}, provider: 'p' };
    const pq = fillTimeTokens(vendorRunQuery(prom), 1_700_000_000, 1_700_003_600);
    const pf = new URLSearchParams(criblBody(resolve(prom).stream!.body!, kqlArgs(pq)) as string);
    expect([pf.get('query'), pf.get('start'), pf.get('end'), pf.get('step')]).toEqual(['sum(rate(x[5m]))', '1700000000', '1700003600', '60s']);
  });
  it('GET endpoints: the query is percent-encoded into the URL', () => {
    const cfg: VendorConfig = { vendor: 'datadog', backend: 'api', stream: 'metrics', query: 'avg:cpu{host:a b}', provider: 'p' };
    const args = kqlArgs(fillTimeTokens(vendorRunQuery(cfg), 1_700_000_000, 1_700_003_600));
    const url = resolve(cfg).stream!.path.replace(/\$\{(\w+)\}/g, (_m, n: string) => args[n]);
    expect(new URL(`https://x${url}`).searchParams.get('query')).toBe('avg:cpu{host:a b}');
    const j: VendorConfig = { vendor: 'jaeger', backend: 'query', stream: 'spans', query: 'checkout', provider: 'p' };
    expect(kqlArgs(fillTimeTokens(vendorRunQuery(j), 1_700_000_000, 1_700_003_600)).startTime).toBe('1700000000000000');
  });
  it('encodes for each place', () => {
    expect(encodeValue('a`b${c}\\', 'template')).toBe('a\\`b\\${c}\\\\');
    expect(encodeValue('a "b"', 'json')).toBe('a \\"b\\"');
    expect(encodeValue("it's a&b", 'form')).toBe('it%27s%20a%26b');
    expect(kqlArg('query', "it's \\")).toBe("query='it\\'s \\\\'");
    expect(jsString("Bearer a'b\\c")).toBe("'Bearer a\\'b\\\\c'");
  });
});

describe('the provider the app writes', () => {
  it('quotes every header value (Cribl evaluates them) and keeps to its own ids', () => {
    const body = vendorProviderBody(conn('datadog', undefined, { apiKey: 'k1', appKey: 'k2' }, 'https://api.datadoghq.eu'));
    expect(body).toMatchObject({ id: 'search_splitter_datadog', type: 'api_http', authenticationMethod: 'none', paginationMethod: 'none' });
    expect(body.availableEndpoints.map((e) => e.name)).toEqual(['logs', 'spans', 'metrics', 'events', 'audit']);
    for (const e of body.availableEndpoints) {
      expect(e.headers).toContainEqual({ name: 'DD-API-KEY', value: "'k1'" });
      expect(e.headers).toContainEqual({ name: 'DD-APPLICATION-KEY', value: "'k2'" });
      for (const h of e.headers) expect(h.value).toMatch(/^'.*'$/);
    }
    expect(body.availableEndpoints[0]).toMatchObject({ method: 'POST_BODY', url: 'https://api.datadoghq.eu/api/v2/logs/events/search', dataField: 'data' });
    expect(body.availableEndpoints[0].headers).toContainEqual({ name: 'Content-Type', value: "'application/json'" });
    for (const v of VENDORS) for (const b of v.backends) expect(providerId(v, b)).toMatch(/^search_splitter_/);
  });
  it('Exabeam and Sentinel sign in with Cribl\'s login authentication', () => {
    const ex: Record<string, unknown> = vendorProviderBody(conn('exabeam', undefined, { clientId: 'id1', clientSecret: 's1' }, 'https://api.us-east.exabeam.cloud'));
    expect(ex).toMatchObject({ authenticationMethod: 'login', loginUrl: '`https://api.us-east.exabeam.cloud/auth/v1/token`', username: 'id1', password: 's1', tokenAttribute: 'access_token', authorizationHeader: 'Authorization', authorizeExpression: '`Bearer ${token}`' });
    expect(criblBody(ex.postBody as string, { username: 'id1', password: 's1' })).toEqual({ grant_type: 'client_credentials', client_id: 'id1', client_secret: 's1' });
    const sn: Record<string, unknown> = vendorProviderBody(conn('sentinel', undefined, { tenant: 't-1', clientId: 'c', clientSecret: 's' }, 'https://api.loganalytics.io'));
    expect(sn.loginUrl).toBe('`https://login.microsoftonline.com/t-1/oauth2/v2.0/token`');
    expect(criblBody(sn.postBody as string, { username: 'c', password: 's' })).toBe('grant_type=client_credentials&client_id=c&client_secret=s&scope=https%3A%2F%2Fapi.loganalytics.io%2F.default');
  });
  it('one dataset per endpoint; Grafana gets a provider per part; XSIAM adds the XQL status and results', () => {
    expect(vendorDatasetBodies(conn('grafana', 'loki')).map((d) => d.id)).toEqual(['search_splitter_grafana_loki_logs']);
    expect(vendorDatasetBodies(conn('xsiam', undefined, { key: 'k', keyId: '7' })).map((d) => d.id)).toEqual([
      'search_splitter_xsiam_xql', 'search_splitter_xsiam_alerts', 'search_splitter_xsiam_incidents', 'search_splitter_xsiam_audit', 'search_splitter_xsiam_xql_status', 'search_splitter_xsiam_xql_results',
    ]);
    const lines = describeVendorConnect(conn('grafana', 'loki'), false, []);
    expect(lines[0]).toMatch(/Create a Generic HTTP API provider, search_splitter_grafana_loki, that calls Grafana at https:\/\/api.example.com \(1 endpoint\)/);
  });
  it('Custom: the endpoint the user described, under its own name', () => {
    const c: CustomEndpoint = { url: '/v2/logs?from=${startTime}&to=${endTime}&q=${query}', method: 'GET', dataField: 'items', time: 'epoch_ms', timeField: 'ts', timeUnit: 'auto', limit: 500 };
    const v = vendorById(CUSTOM_ID)!;
    expect(providerId(v, v.backends[0], 'Acme Logs!')).toBe('search_splitter_api_acme_logs');
    expect(backendEndpoints(v.backends[0], 'https://api.acme.io', c)).toEqual([{ name: 'events', method: 'GET', url: 'https://api.acme.io/v2/logs?from=${startTime}&to=${endTime}&q=${query}', dataField: 'items' }]);
    const parts = vendorRunParts({ vendor: CUSTOM_ID, backend: 'custom', stream: 'events', query: 'level:error', provider: 'search_splitter_api_acme', custom: c });
    expect(parts.query).toBe(`dataset="search_splitter_api_acme_events" query='level%3Aerror' startTime='{{earliest:epoch_ms}}' endTime='{{latest:epoch_ms}}'${customStream(c).transform}`);
    expect(parts.sourceLimit).toBe(500);
    expect(customStream({ ...c, url: '/v2/logs?from=${startTime}&to=${endTime}' }).query).toBeUndefined();
  });
});

describe('the run', () => {
  it('Datadog logs: the query, the per-call limit', () => {
    const parts = vendorRunParts({ vendor: 'datadog', backend: 'api', stream: 'logs', query: 'service:web', provider: 'search_splitter_datadog' });
    expect(parts.query).toMatch(/^dataset="search_splitter_datadog_logs" query='service:web' startTime='\{\{earliest:ms\}\}' endTime='\{\{latest:ms\}\}' \| extend _vt=todouble\(todatetime\(tostring\(attributes.timestamp\)\)\)/);
    expect(parts.sourceLimit).toBe(5000);
    expect(parts.splunk).toBeUndefined();
  });
  it('says what is missing', () => {
    expect(vendorProblems({ vendor: 'databricks', backend: 'sql', stream: 'rows', query: '', params: { dbWarehouse: 'w-1', dbTimeColumn: '' }, provider: '' })).toEqual([
      'Migrate from Databricks: connect to Databricks first (step 1 of the panel).',
      'Migrate from Databricks: enter the Table or SELECT.',
      'Migrate from Databricks: The warehouse ID: letters and digits.',
      'Migrate from Databricks: enter the time column.',
    ]);
    expect(vendorProblems({ vendor: 'datadog', backend: 'api', stream: 'logs', query: '', provider: 'p' })).toEqual([]);
    expect(vendorProblems({ vendor: CUSTOM_ID, backend: 'custom', stream: 'events', query: '', provider: 'p', custom: { url: '/x', method: 'GET', dataField: '', time: 'iso' } })[0]).toMatch(/\$\{startTime\} and \$\{endTime\}/);
  });
  it('XSIAM XQL runs as a job: start the query, wait, read the results once', () => {
    const cfg: VendorConfig = { vendor: 'xsiam', backend: 'api', stream: 'xql', query: 'dataset = xdr_data | filter x = "a`b"', provider: 'search_splitter_xsiam' };
    const s = xsiamJobConfig(cfg);
    expect(s).toMatchObject({ api: 'xsiam', mode: 'paged', dataset: 'search_splitter_xsiam_xql', statusDataset: 'search_splitter_xsiam_xql_status', resultsDataset: 'search_splitter_xsiam_xql_results' });
    const parts = vendorRunParts(cfg);
    expect(parts.splunk).toEqual(s);
    expect(parts.query).toBe(pagedQuery(s));
    const jq = fillTimeTokens(jobQuery(s), 1_700_000_000, 1_700_003_600);
    const body = criblBody(resolve(cfg).stream!.body!, kqlArgs(jq)) as { request_data: { query: string; timeframe: { from: number; to: number } } };
    expect(body.request_data).toMatchObject({ query: 'dataset = xdr_data | filter x = "a`b"', timeframe: { from: 1_700_000_000_000, to: 1_700_003_600_000 } });
    expect(pageQuery(s, 'Q1', 1000, 1000)).toMatch(/^dataset="search_splitter_xsiam_xql_results" sid='Q1' \| extend _time=/);
    expect(readSid([{ reply: 'abc_inv' }])).toBe('abc_inv');
    expect(readStatus([{ status: 'PENDING' }])).toEqual({ done: false });
    expect(readStatus([{ status: 'SUCCESS', number_of_results: 42 }])).toEqual({ done: true, resultCount: 42 });
    expect(readStatus([{ status: 'FAIL', error: { message: 'bad XQL' } }])).toMatchObject({ done: true, failed: 'bad XQL' });
  });
  it('ids for datasets follow the provider', () => {
    expect(datasetIdFor('search_splitter_elastic', 'search')).toBe('search_splitter_elastic_search');
  });
});

// ---- engine: XSIAM XQL on the job + pages engine -----------------------------------------------


describe('engine: XSIAM XQL', () => {
  const cfgV: VendorConfig = { vendor: 'xsiam', backend: 'api', stream: 'xql', query: 'dataset = xdr_data', provider: 'search_splitter_xsiam' };
  function setup(found: (earliest: number, latest: number) => number) {
    const cribl = new FakeCribl();
    const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
    const api = new CriblApi(f, '/api/v1');
    const store = new RunStore(new KvStore(f, '/api/v1'));
    let clock = 1_700_000_000_000;
    const parts = vendorRunParts(cfgV);
    const run = createRun(config({ delivery: 'search', rowLimit: 50_000, earliest: 0, latest: 7200, chunkSeconds: 7200, minChunkSeconds: 60, query: parts.query, splunk: parts.splunk, vendor: cfgV }), 'browser', 'r1', clock);
    const seen = { starts: 0, reads: 0 };
    cribl.planner = (j) => {
      if (/^dataset="search_splitter_xsiam_xql" /.test(j.query)) { seen.starts++; return { final: 'completed', rows: [{ reply: `Q${seen.starts}` }] }; }
      if (/^dataset="search_splitter_xsiam_xql_status"/.test(j.query)) return { final: 'completed', rows: [{ status: 'SUCCESS', number_of_results: found(j.earliest, j.latest) }] };
      if (/^dataset="search_splitter_xsiam_xql_results"/.test(j.query)) { seen.reads++; const n = found(j.earliest, j.latest); return { final: 'completed', count: n, sent: n, dropped: 0 }; }
      return { final: 'completed', count: 0 };
    };
    const until = async (pred: (r: Run) => boolean) => {
      let r: Run | undefined;
      for (let i = 0; i < 600; i++) {
        r = await driveRun('r1', { api, store, engine: 'browser', now: () => clock });
        if (r && pred(r)) return r;
        clock += 5_000;
      }
      throw new Error(`not met; last ${r?.status}`);
    };
    return { store, run, seen, until };
  }
  it('starts the query, waits, reads the results once and checks the count', async () => {
    const t = setup(() => 640);
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0]).toMatchObject({ status: 'completed', eventCount: 640, check: { source: 640 } });
    expect(t.seen).toEqual({ starts: 1, reads: 1 });
    expect(done.log.some((l) => /XSIAM XQL query Q1 started/.test(l.message))).toBe(true);
    expect(done.log.some((l) => /XSIAM finished the query: 640 events; reading them in one call/.test(l.message))).toBe(true);
  });
  it('splits a chunk whose query found more than 1,000, before reading it', async () => {
    // 1,500 over two hours, 750 per hour.
    const t = setup((e, l) => Math.round(((l - e) / 7200) * 1500));
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    const finished = done.chunks.filter((c) => c.status === 'completed');
    expect(done.chunks[0].status).toBe('split');
    expect(finished.map((c) => c.eventCount)).toEqual([750, 750]);
    expect(t.seen.reads).toBe(2);
  });
});

describe('sourceQueryOf', () => {
  it('gives the tool query for migration runs and nothing for plain KQL', async () => {
    const { sourceQueryOf } = await import('../shared/vendors');
    expect(sourceQueryOf({ splunk: { spl: 'index=_internal' } })).toEqual({ label: 'Splunk search (SPL)', text: 'index=_internal' });
    expect(sourceQueryOf({ splunk: { spl: 'dataset = xdr_data', api: 'xsiam' } })?.label).toContain('XQL');
    expect(sourceQueryOf({ vendor: { vendor: 'datadog', backend: 'api', stream: 'logs', query: 'service:web', provider: '' } })).toEqual({ label: 'Datadog: Datadog search query', text: 'service:web' });
    expect(sourceQueryOf({ vendor: { vendor: 'datadog', backend: 'api', stream: 'logs', query: '', provider: '' } })?.text).toBe('*');
    expect(sourceQueryOf({})).toBeUndefined();
  });
});
