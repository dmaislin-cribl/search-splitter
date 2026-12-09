// Generic HTTP API datasets: what their provider's endpoint takes, and whether a query passes it.
// A provider's endpoint (URL, body, headers, data field) holds `${param}` variables that a search
// fills from its own arguments (`param='value'`, or `| where param == value`). Cribl doesn't fill
// them from the time range (SEARCH-15283), and refuses `${earliest}`/`${latest}` outright.
//
// Why it matters (checked live 2026-12-09 on PoetryDB): events with no time of their own get the
// search window's end as _time. So a query that doesn't pass the API its time arguments makes every
// chunk fetch the same events, and each copy lands in its own chunk: N chunks deliver N copies.
// When the events do carry a time, the copies outside each window are dropped instead.
// Pure, for tests (tests/httpProvider.test.ts).

import { kqlString } from './query.js';

export interface HttpEndpoint {
  name: string;
  url?: string;
  method?: string;
  body?: string;
  dataField?: string;
  headers?: { name?: string; value?: string }[];
}

export interface HttpProvider {
  id: string;
  endpoints: HttpEndpoint[];
}

export interface HttpParam {
  name: string;
  /** start or end of a time range, judged by the name. */
  time?: 'start' | 'end';
  /** Cribl keeps earliest and latest for the time picker and refuses them in a provider. */
  reserved?: boolean;
}

/** A provider as Cribl returns it (GET /m/default_search/search/dataset-providers/:id). */
export function readProvider(raw: unknown): HttpProvider | undefined {
  const o = raw as { id?: unknown; availableEndpoints?: unknown } | undefined;
  if (!o || typeof o.id !== 'string') return undefined;
  const eps = Array.isArray(o.availableEndpoints) ? o.availableEndpoints : [];
  return {
    id: o.id,
    endpoints: eps
      .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
      .map((e) => ({
        name: String(e.name ?? ''),
        url: typeof e.url === 'string' ? e.url : undefined,
        method: typeof e.method === 'string' ? e.method : undefined,
        body: typeof e.body === 'string' ? e.body : undefined,
        dataField: typeof e.dataField === 'string' ? e.dataField : undefined,
        headers: Array.isArray(e.headers) ? (e.headers as { name?: string; value?: string }[]) : undefined,
      })),
  };
}

const START = /start|from|since|after|begin|earliest|^min/i;
const END = /end|^to$|_to$|To$|until|before|latest|^max|stop/;
const TIMEISH = /time|date|start|end|from|^to$|_to$|To$|until|since|after|before|earliest|latest|period|epoch|^ts$|day/i;

function classify(name: string): HttpParam {
  const reserved = /^(earliest|latest)$/i.test(name);
  if (!TIMEISH.test(name)) return { name, ...(reserved ? { reserved } : {}) };
  const end = END.test(name) && !START.test(name);
  const start = START.test(name);
  const time = end ? 'end' : start ? 'start' : undefined;
  return { name, ...(time ? { time } : {}), ...(reserved ? { reserved } : {}) };
}

/** The `${param}` variables the endpoints use (the dataset's enabled endpoints when given). */
export function endpointParams(p: HttpProvider, enabled?: string[]): HttpParam[] {
  const eps = enabled?.length ? p.endpoints.filter((e) => enabled.includes(e.name)) : p.endpoints;
  const text = eps.flatMap((e) => [e.url, e.body, e.dataField, ...(e.headers ?? []).map((h) => h.value)]).filter(Boolean).join('\n');
  const names = [...new Set([...text.matchAll(/\$\{\s*([A-Za-z_][\w.]*)\s*\}/g)].map((m) => m[1]))];
  return names.map(classify);
}

/** True when the query gives `name` a value: `name='…'`, `name="…"`, `name=…` or `| where name == …`. */
export function setsParam(query: string, name: string): boolean {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w.])${n}\\s*==?\\s*\\S`).test(query);
}

export interface ProviderAdvice {
  level: 'info' | 'warning';
  message: string;
  /** The query with the missing time arguments added as tokens. */
  fix?: string;
  params: HttpParam[];
  missing: string[];
}

/** Cribl fails the search outright when the query leaves a provider variable unset (live, 2026-12-09). */
function unsetText(names: string[]): string {
  return `The query doesn't set ${names.join(' and ')}, so Cribl fails the search ("must be set to exact values by Provider"). Add ${names.map((n) => `${n}='…'`).join(' ')} with the value the API needs.`;
}

/** Adds `name='{{earliest}}'`-style arguments right after the dataset term. */
export function withTimeArgs(query: string, datasetId: string, params: HttpParam[]): string {
  const args = params.map((p) => `${p.name}='{{${p.time === 'end' ? 'latest' : 'earliest'}}}'`).join(' ');
  if (!args) return query;
  const term = new RegExp(String.raw`\bdataset\s*=\s*(${kqlString(datasetId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|${datasetId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\b)`, 'i');
  const m = query.match(term);
  if (!m || m.index === undefined) return `${query.trim()} ${args}`;
  const at = m.index + m[0].length;
  return `${query.slice(0, at)} ${args}${query.slice(at)}`;
}

/**
 * What a query must pass the provider. Time arguments first: missing ones are a warning with a fix;
 * an endpoint with no time argument at all means every chunk fetches the same events.
 */
export function providerAdvice(query: string, ds: { id: string; enabledEndpoints?: string[] }, p: HttpProvider): ProviderAdvice {
  const params = endpointParams(p, ds.enabledEndpoints);
  const missing = params.filter((x) => !x.reserved && !setsParam(query, x.name)).map((x) => x.name);
  const time = params.filter((x) => x.time && !x.reserved);
  const reserved = params.filter((x) => x.reserved).map((x) => `\${${x.name}}`);
  const takes = params.length ? `Its endpoint takes ${params.map((x) => `${x.name}${x.time ? ` (${x.time} time)` : ''}`).join(', ')}.` : 'Its endpoint takes no arguments, so no time range either:';
  const head = `${ds.id} is a Generic HTTP API dataset (provider ${p.id}). ${takes}`;
  if (reserved.length) {
    return { level: 'warning', params, missing, message: `${head} It uses ${reserved.join(' and ')}, which Cribl refuses for a provider ("must be set to exact values by Provider"). Rename them in the provider, for example \${startTime} and \${endTime}, then pass them with {{earliest}} and {{latest}}.` };
  }
  if (!time.length) {
    return {
      level: 'warning', params, missing,
      message: `${head}${params.length ? ' None of them is a time range, so' : ''} every chunk calls the API the same way and gets the same events. Events without a time of their own are stamped with their chunk's end, so each chunk delivers another copy. Use one chunk for the whole range, or add time parameters to the provider.${missing.length ? ` ${unsetText(missing)}` : ''}`,
    };
  }
  const missingTime = time.filter((x) => missing.includes(x.name));
  if (missingTime.length) {
    const fix = withTimeArgs(query, ds.id, missingTime);
    return {
      level: 'warning', params, missing, fix,
      message: `${head} The query doesn't pass ${missingTime.map((x) => x.name).join(' and ')}, so every chunk asks the API for the same range: events without a time of their own come back once per chunk, and events with one are dropped outside each window. Pass ${missingTime.map((x) => `${x.name}='{{${x.time === 'end' ? 'latest' : 'earliest'}}}'`).join(' ')}, or compute them with earliestTime() and latestTime().${missing.length > missingTime.length ? ` ${unsetText(missing.filter((m) => !missingTime.some((t) => t.name === m)))}` : ''}`,
    };
  }
  return {
    level: missing.length ? 'warning' : 'info', params, missing,
    message: `${head} The query passes the time range (${time.map((x) => x.name).join(', ')}), so each chunk asks for its own window.${missing.length ? ` ${unsetText(missing)}` : ''}`,
  };
}

/** Test query: every event stamped with the window's end means the API's events carry no time of their own. */
export function stampedWithWindowEnd(rows: Record<string, unknown>[], latest: number): boolean {
  if (!rows.length) return false;
  return rows.every((r) => {
    const t = Number(r._time);
    return Number.isFinite(t) && Math.abs((t > 1e11 ? t / 1000 : t) - latest) <= 1;
  });
}
