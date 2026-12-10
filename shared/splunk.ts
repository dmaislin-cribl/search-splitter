// Migrate from Splunk: read a Splunk search head through Generic HTTP API datasets (SPL pass-through).
//
// Two ways, both through providers the user creates in Cribl (SPLUNK_RECIPE):
//   oneshot  one dataset (POST /services/search/jobs, exec_mode=oneshot). One call per chunk returns
//            the chunk's events, at most Splunk's maxresultrows (50,000 by default), so chunks are
//            sized under that limit (RunConfig.sourceLimit) and a chunk that hits it is split.
//   paged    three datasets on one provider: create a search job (returns its sid), read the job's
//            status (isDone, resultCount) and read its results a page at a time (offset, count).
//            No limit per chunk, and Splunk's resultCount proves the chunk complete. The engine runs
//            the phases (shared/engine/chunks.ts): job -> wait -> page, page, ...
// DDSS and SmartStore archives on S3 are ordinary datasets (S3 provider, Splunk partitioning) and
// need nothing here.
//
// Checked live (2026-12-09, Cribl Cloud): `project-away` of fields an event doesn't have is fine, and
// `coalesce(todouble(_splunk_time), _time)` turns Splunk's epoch string into the event's own _time.
// Splunk's earliest_time is inclusive and latest_time exclusive, like each chunk's window.

import type { Chunk, RunConfig } from './types.js';
import { kqlArg, templateValue, xsiamCleanup, XSIAM_LIMIT } from './vendors.js';
import { ddaaEndpoints, type DdaaRole, type RestoreConfig } from './ddaa.js';

export type SplunkMode = 'oneshot' | 'paged';

/** The provider's argument names (the recipe's defaults). */
export interface SplunkParams {
  spl: string;
  start: string;
  end: string;
  sid: string;
  offset: string;
  count: string;
}

export const SPLUNK_PARAMS: SplunkParams = { spl: 'query', start: 'startTime', end: 'endTime', sid: 'sid', offset: 'offset', count: 'count' };

export interface SplunkConfig {
  /** Whose search jobs: Splunk (default) or Cortex XSIAM's XQL (shared/vendors.ts), which starts a
   * query, waits for it and returns at most 1,000 results in one read (no offsets). */
  api?: 'xsiam';
  mode: SplunkMode;
  /** SPL without a time range, for example `search index=fw sourcetype=pan:traffic`. */
  spl: string;
  /** oneshot: the dataset that runs the search. paged: the dataset that creates the search job. */
  dataset: string;
  /** paged: the dataset that reads a job's status (isDone, resultCount). Without it the job is
   * created with exec_mode=blocking and assumed done once created, and nothing is counted. */
  statusDataset?: string;
  /** paged: the dataset that reads a page of a job's results. */
  resultsDataset?: string;
  /** paged: events per page (Splunk's maxresultrows caps it, 50,000 by default). */
  pageSize?: number;
  /** Argument names, when the providers use other names than SPLUNK_PARAMS. */
  params?: Partial<SplunkParams>;
  /** Splunk Cloud: restore the range from DDAA first, then copy (shared/ddaa.ts). */
  restore?: RestoreConfig;
}

/** Where a paged chunk is (Chunk.splunk). A new try always starts again at 'job'. */
export interface SplunkChunk {
  phase: 'job' | 'wait' | 'page';
  sid?: string;
  /** Offset of the page being read. */
  offset?: number;
  /** Splunk's resultCount for the job, when the status dataset reports it. */
  expected?: number;
  /** Pages read so far, and their Cribl jobs (newest last, at most 50 kept). */
  pages?: number;
  jobs?: string[];
  /** What the finished pages delivered, added up. */
  total?: { events?: number; sent?: number; dropped?: number; written?: number; bytes?: number; scanned?: number };
  /** Epoch ms the job phase finished, for the wait timeout. */
  since?: number;
  /** The next launch is a retry of the current page (deliveries that can't re-send earlier pages). */
  retry?: boolean;
}

export const SPLUNK_PAGE_DEFAULT = 10_000;
export const SPLUNK_PAGE_MAX = 50_000;
/** Splunk's default maxresultrows: the most a oneshot call returns. */
export const SPLUNK_ONESHOT_LIMIT = 50_000;
/** Splunk fields that only mean something inside Splunk. */
export const SPLUNK_INTERNAL_FIELDS = ['_bkt', '_cd', '_si', '_serial', '_indextime', '_sourcetype', '_subsecond', '_eventtype_color', 'splunk_server', 'splunk_server_group', 'punct', 'linecount', 'timestartpos', 'timeendpos', 'date_hour', 'date_mday', 'date_minute', 'date_month', 'date_second', 'date_wday', 'date_year', 'date_zone'];
/** The SPL copy of each event's time (epoch), kept as a number in Splunk's JSON. */
export const SPLUNK_TIME_FIELD = '_splunk_time';

export const params = (s: Pick<SplunkConfig, 'params'>): SplunkParams => ({ ...SPLUNK_PARAMS, ...s.params });

/** The tool whose jobs these are, for messages. */
export const jobTool = (s: Pick<SplunkConfig, 'api'> | undefined) => (s?.api === 'xsiam' ? 'XSIAM' : 'Splunk');
const isXsiam = (s: Pick<SplunkConfig, 'api'> | undefined) => s?.api === 'xsiam';

/** Events per page, never above what the page job keeps when the row limit applies. */
export function pageSize(s: Pick<SplunkConfig, 'pageSize' | 'api'>, rowCap?: number): number {
  // XSIAM reads a query's results in one call (no offsets): the page is its limit.
  if (isXsiam(s)) return XSIAM_LIMIT;
  const p = Math.min(SPLUNK_PAGE_MAX, Math.max(1, Math.floor(s.pageSize ?? SPLUNK_PAGE_DEFAULT)));
  return rowCap && rowCap > 0 ? Math.min(p, rowCap) : p;
}

/** SPL for one search: a leading `search` when it starts with terms, and the time copy appended. */
export function splForSearch(spl: string): string {
  let s = spl.trim().replace(/^\|\s*/, '| ');
  if (!/^(search\b|\|)/i.test(s)) s = `search ${s}`;
  if (new RegExp(`\\b${SPLUNK_TIME_FIELD}\\b`).test(s)) return s;
  return `${s} | eval ${SPLUNK_TIME_FIELD}=_time`;
}

/** SPL to count what `spl` finds (verify counts and sizing). */
export function splForCount(spl: string): string {
  let s = spl.trim();
  if (!/^(search\b|\|)/i.test(s)) s = `search ${s}`;
  return `${s} | stats count`;
}

/**
 * SPL as a provider argument. It goes into a form body as is, so the characters that change a form
 * value are encoded (`%` `&` `+`), and `'` too, so the value can sit in single quotes in KQL.
 * Splunk decodes them; spaces, `|`, `=` and `"` reach Splunk unchanged (seen working live).
 */
export function encodeSpl(spl: string): string {
  return spl.replace(/%/g, '%25').replace(/&/g, '%26').replace(/\+/g, '%2B').replace(/'/g, '%27');
}

export function decodeSpl(value: string): string {
  return value.replace(/%27/gi, "'").replace(/%2B/gi, '+').replace(/%26/gi, '&').replace(/%25/gi, '%');
}

const arg = (name: string, value: string) => `${name}='${value.replace(/'/g, '%27')}'`;
const ds = (id: string) => `dataset=${JSON.stringify(id)}`;

/** Turns Splunk's events into ordinary ones: their own _time, without Splunk's internal fields. */
export function cleanupStage(): string {
  return ` | extend _time=coalesce(todouble(${SPLUNK_TIME_FIELD}), _time) | project-away ${[SPLUNK_TIME_FIELD, ...SPLUNK_INTERNAL_FIELDS].join(', ')}`;
}

/** oneshot: the run's query. Time arguments are tokens, filled per chunk. */
export function oneshotQuery(s: SplunkConfig): string {
  const p = params(s);
  return `${ds(s.dataset)} ${arg(p.spl, encodeSpl(splForSearch(s.spl)))} ${p.start}='{{earliest:epoch}}' ${p.end}='{{latest:epoch}}'${cleanupStage()}`;
}

/** paged: the run's query (what each page searches before the delivery stages). Shown to the user. */
export function pagedQuery(s: SplunkConfig): string {
  if (isXsiam(s)) return `${ds(s.resultsDataset ?? '')}${xsiamCleanup()}`;
  return `${ds(s.resultsDataset ?? '')}${cleanupStage()}`;
}

/** The query a run stores for its Splunk mode. */
export function splunkRunQuery(s: SplunkConfig): string {
  return s.mode === 'paged' ? pagedQuery(s) : oneshotQuery(s);
}

/** paged, phase job: creates the Splunk search job for the chunk's window. */
export function jobQuery(s: SplunkConfig): string {
  if (isXsiam(s)) return `${ds(s.dataset)} ${kqlArg('query', templateValue(s.spl.trim()))} startTime='{{earliest:epoch_ms}}' endTime='{{latest:epoch_ms}}'`;
  const p = params(s);
  return `${ds(s.dataset)} ${arg(p.spl, encodeSpl(splForSearch(s.spl)))} ${p.start}='{{earliest:epoch}}' ${p.end}='{{latest:epoch}}'`;
}

/** paged, phase wait: the job's status. */
export function statusQuery(s: SplunkConfig, sid: string): string {
  return `${ds(s.statusDataset ?? '')} ${arg(params(s).sid, sid)}`;
}

/** paged, phase page: one page of the job's results, then the run's stages (cleanup included). */
export function pageQuery(s: SplunkConfig, sid: string, offset: number, size: number): string {
  if (isXsiam(s)) return `${ds(s.resultsDataset ?? '')} ${arg('sid', sid)}${xsiamCleanup()}`;
  const p = params(s);
  return `${ds(s.resultsDataset ?? '')} ${arg(p.sid, sid)} ${p.offset}='${offset}' ${p.count}='${size}'${cleanupStage()}`;
}

/**
 * The row limit, when it caps what a page's job keeps: then a page must not be bigger, or a full page
 * would look like the last one. Same rule as limits.ts rowLimitApplies (kept here so the imports
 * don't loop): Search only, Direct to Stream, and exports to Lakehouse with tee=true.
 */
export function pageRowCap(config: Pick<RunConfig, 'delivery' | 'export' | 'rowLimit'>): number | undefined {
  const d = config.delivery;
  const applies = d === 'search' || d === 'direct' || (d === 'export' && config.export?.kind === 'search' && !!config.export.tee);
  return applies && config.rowLimit > 0 ? config.rowLimit : undefined;
}

/** Events per page for this run. */
export function runPageSize(config: Pick<RunConfig, 'splunk' | 'delivery' | 'export' | 'rowLimit'>): number {
  return pageSize(config.splunk ?? {}, pageRowCap(config));
}

/** What a paged chunk searches now, before the run's delivery stages (historySource.chunkSourceQuery). */
export function pagedSourceQuery(config: Pick<RunConfig, 'splunk' | 'delivery' | 'export' | 'rowLimit'>, c: Pick<Chunk, 'splunk'>): string {
  const s = config.splunk!;
  const st = c.splunk;
  if (st?.phase === 'job' || !st) return jobQuery(s);
  if (!st.sid) throw new Error('A Splunk page needs the search job id (sid) first.');
  if (st.phase === 'wait') return statusQuery(s, st.sid);
  return pageQuery(s, st.sid, st.offset ?? 0, runPageSize(config));
}

/** The chunk's next search only finds Splunk's job or its status: no delivery stages around it. */
export function isSplunkControl(config: Pick<RunConfig, 'splunk'>, c: Pick<Chunk, 'splunk'>): boolean {
  return config.splunk?.mode === 'paged' && (!c.splunk || c.splunk.phase !== 'page');
}

/**
 * oneshot: the count query for verify counts, late recounts and sizing. Splunk counts (`| stats count`),
 * so a chunk capped at maxresultrows isn't counted as complete. Paged runs count with the job's
 * resultCount instead (their job dataset returns only a sid).
 */
export function splunkCountQuery(s: SplunkConfig): string {
  const p = params(s);
  return `${ds(s.dataset)} ${arg(p.spl, encodeSpl(splForCount(s.spl)))} ${p.start}='{{earliest:epoch}}' ${p.end}='{{latest:epoch}}' | summarize n=sum(tolong(count))`;
}

/** The sid in the job phase's result (`{"sid": "…"}`), wherever the provider put it. */
export function readSid(rows: Record<string, unknown>[]): string | undefined {
  for (const r of rows) {
    // Splunk: {sid} or an entry; XSIAM start_xql_query: {reply: "<query id>"}.
    const v = r.sid ?? (r.entry as { name?: unknown }[] | undefined)?.[0]?.name ?? r.name ?? r.reply;
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

export interface SplunkJobStatus {
  done: boolean;
  failed?: string;
  resultCount?: number;
  eventCount?: number;
}

/** The status phase's result: an `entry` row (`content.isDone`, `content.resultCount`), flattened or not. */
export function readStatus(rows: Record<string, unknown>[]): SplunkJobStatus | undefined {
  for (const r0 of rows) {
    const entry = Array.isArray(r0.entry) ? (r0.entry[0] as Record<string, unknown>) : r0;
    const c = (entry?.content as Record<string, unknown> | undefined) ?? entry ?? {};
    const get = (k: string) => c[k] ?? (r0 as Record<string, unknown>)[`content.${k}`] ?? (r0 as Record<string, unknown>)[k];
    // XSIAM get_query_results (data field reply): {status: PENDING|SUCCESS|FAIL, number_of_results}.
    const xs = String(get('status') ?? '').toUpperCase();
    if (/^(PENDING|SUCCESS|PARTIAL_SUCCESS|FAIL|FAILED|CANCELED|CANCELLED)$/.test(xs)) {
      const n = Number(get('number_of_results'));
      const bad = /^(FAIL|FAILED|CANCELED|CANCELLED)$/.test(xs);
      const err = (get('error') as { message?: string } | string | undefined);
      return { done: xs !== 'PENDING', ...(bad ? { failed: (typeof err === 'string' ? err : err?.message) || `XSIAM reports the query ${xs.toLowerCase()}.` } : {}), ...(Number.isFinite(n) ? { resultCount: n } : {}) };
    }
    const state = String(get('dispatchState') ?? '').toUpperCase();
    const isDone = get('isDone');
    if (isDone === undefined && !state) continue;
    const num = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number.isFinite(Number(v)) ? Number(v) : undefined);
    const failed = state === 'FAILED' || isTrue(get('isFailed')) ? String((get('messages') as unknown[] | undefined)?.map((m) => (m as { text?: string }).text ?? '').filter(Boolean).join(' ') || 'Splunk reports the search job failed.') : undefined;
    return { done: isTrue(isDone) || state === 'DONE' || !!failed, ...(failed ? { failed } : {}), resultCount: num(get('resultCount')), eventCount: num(get('eventCount')) };
  }
  return undefined;
}

const isTrue = (v: unknown) => v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true';

/** What each endpoint is for: the run's three phases, oneshot, and the index list for the wizard. */
export type SplunkEndpointRole = 'oneshot' | 'job' | 'status' | 'results' | 'indexes' | DdaaRole;

export interface SplunkEndpoint {
  role: SplunkEndpointRole;
  /** The endpoint's name in the provider, and the suffix of its dataset id. */
  name: string;
  /** Cribl's method value: GET, or POST_BODY (shown as "POST with Body"). */
  method: 'GET' | 'POST_BODY';
  url: string;
  body?: string;
  dataField: string;
  /** For the recipe: which mode uses it. */
  mode: string;
  note: string;
}

const FORM = 'Content-Type: application/x-www-form-urlencoded';

/** The Splunk REST endpoints the app uses, for a search head such as https://splunk.example.com:8089. */
export function splunkEndpoints(host = 'https://<search-head>:8089', ddaa = false): SplunkEndpoint[] {
  return [
    { role: 'oneshot', name: 'oneshot', mode: 'oneshot', method: 'POST_BODY', url: `${host}/services/search/jobs`, body: '`search=${query}&exec_mode=oneshot&output_mode=json&count=0&earliest_time=${startTime}&latest_time=${endTime}`', dataField: 'results', note: `${FORM}. One call per chunk, at most 50,000 events (maxresultrows).` },
    { role: 'job', name: 'job', mode: 'job + pages', method: 'POST_BODY', url: `${host}/services/search/jobs`, body: '`search=${query}&exec_mode=normal&output_mode=json&earliest_time=${startTime}&latest_time=${endTime}&timeout=86400`', dataField: '', note: `${FORM}. Starts the job and returns its sid. Without a status dataset use exec_mode=blocking.` },
    { role: 'status', name: 'status', mode: 'job + pages', method: 'GET', url: `${host}/services/search/v2/jobs/\${sid}?output_mode=json`, dataField: 'entry', note: 'Optional: isDone and resultCount, so each chunk is checked against Splunk\'s own count.' },
    { role: 'results', name: 'results', mode: 'job + pages', method: 'GET', url: `${host}/services/search/v2/jobs/\${sid}/results?output_mode=json&offset=\${offset}&count=\${count}`, dataField: 'results', note: 'One page of the job\'s results.' },
    { role: 'indexes', name: 'indexes', mode: 'indexes', method: 'GET', url: `${host}/services/data/indexes?output_mode=json&count=0`, dataField: 'entry', note: 'The indexes you can search, with event counts and dates (the wizard\'s index list).' },
    // Splunk Cloud only: the DDAA restore calls (unverified, shared/ddaa.ts).
    ...(ddaa ? ddaaEndpoints(host).map((e) => ({ ...e, name: e.role, mode: 'ddaa' })) : []),
  ];
}

/** The provider recipe for setting it up by hand (the run's endpoints, not the index list). */
export function splunkRecipe(host?: string): Array<{ dataset: string; mode: string; method: string; url: string; body?: string; dataField: string; note: string }> {
  return splunkEndpoints(host)
    .filter((e) => e.role !== 'indexes' && e.mode !== 'ddaa')
    .map((e) => ({ dataset: `splunk_${e.name}`, mode: e.mode, method: e.method === 'GET' ? 'GET' : 'POST with Body', url: e.url, ...(e.body ? { body: e.body } : {}), dataField: e.dataField, note: e.note }));
}

/** A Generic HTTP provider endpoint that calls Splunk's search API. */
export function isSplunkUrl(url: string | undefined): boolean {
  return !!url && /\/services\/search\/(v2\/)?jobs\b/i.test(url);
}

/** Problems with a Splunk setup, for validateSetup. */
export function splunkProblems(s: SplunkConfig, opts: { verifyCounts?: boolean } = {}): string[] {
  const out: string[] = [];
  if (isXsiam(s)) {
    if (!s.spl.trim()) out.push('Migrate from Cortex XSIAM: enter the XQL query.');
    if (/\b(timeframe|_time\s*(>|<|>=|<=)|config\s+timeframe)/i.test(s.spl)) out.push('Migrate from Cortex XSIAM: take the time filter out of the XQL. Each chunk passes its own window.');
    if (!s.dataset || !s.resultsDataset) out.push('Migrate from Cortex XSIAM: connect to XSIAM first (step 1 of the panel).');
    return out;
  }
  if (!s.spl.trim()) out.push('Migrate from Splunk: choose what to copy (one or more indexes, or your own Splunk search).');
  if (/\b(earliest|latest)\s*=/i.test(s.spl)) out.push('Migrate from Splunk: take earliest= and latest= out of the SPL. Each chunk passes its own window.');
  if (!s.dataset) out.push('Migrate from Splunk: connect to Splunk (or, under Advanced, choose your own Splunk datasets).');
  if (s.mode === 'paged' && s.dataset) {
    if (!s.resultsDataset) out.push('Migrate from Splunk: choose the dataset that reads the job\'s results.');
    if (opts.verifyCounts && !s.statusDataset) out.push('Migrate from Splunk: Verify counts needs the status dataset (it reads Splunk\'s resultCount).');
    if (s.pageSize !== undefined && (s.pageSize < 1 || s.pageSize > SPLUNK_PAGE_MAX)) out.push(`Migrate from Splunk: page size must be 1 to ${SPLUNK_PAGE_MAX.toLocaleString('en-US')}.`);
  }
  return out;
}

/** oneshot sizing: Splunk's count as `events` (lib/measure.ts reads that field). */
export function splunkSizeQuery(s: SplunkConfig): string {
  return splunkCountQuery(s).replace(/\| summarize n=sum\(tolong\(count\)\)$/, '| summarize events=sum(tolong(count))');
}

interface Runner {
  runAndWait(query: string, earliest: number, latest: number, limit: number, timeoutMs?: number, pollMs?: number): Promise<{ rows: Record<string, unknown>[]; total?: number }>;
}

/**
 * Test query for a paged run: creates the Splunk job for the window, waits for it (status dataset),
 * then reads the first `limit` events. Leaves the Splunk job to expire on its own (its timeout).
 */
export async function testPaged(api: Runner, s: SplunkConfig, earliest: number, latest: number, limit = 20, waitMs = 120_000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<{ rows: Record<string, unknown>[]; sid: string; expected?: number }> {
  const job = await api.runAndWait(jobQuery(s), earliest, latest, 5, waitMs);
  const sid = readSid(job.rows);
  const tool = jobTool(s);
  if (!sid) throw new Error(isXsiam(s) ? `XSIAM didn't return a query id from ${s.dataset}. Check the API URL, the key and its ID, and the XQL (job rows: ${JSON.stringify(job.rows[0] ?? {}).slice(0, 300)}).` : `Splunk didn't return a search job id (sid) from ${s.dataset}. Check that its endpoint creates a job (POST /services/search/jobs, output_mode=json, no data field).`);
  let expected: number | undefined;
  if (s.statusDataset) {
    const t0 = Date.now();
    for (;;) {
      const st = readStatus((await api.runAndWait(statusQuery(s, sid), earliest, latest, 5, waitMs)).rows);
      if (!st) throw new Error(`Could not read the ${tool} job's status from ${s.statusDataset}${isXsiam(s) ? '' : ' (it should return the job\'s entry: isDone, resultCount)'}.`);
      if (st.failed) throw new Error(`${tool}: ${st.failed}`);
      if (st.done) { expected = st.resultCount; break; }
      if (Date.now() - t0 > waitMs) throw new Error(`${tool}'s ${isXsiam(s) ? 'query' : 'search job'} ${sid} is still running after ${Math.round(waitMs / 1000)} seconds.`);
      await sleep(3000);
    }
  }
  const page = await api.runAndWait(pageQuery(s, sid, 0, limit), earliest, latest, limit, waitMs);
  return { rows: page.rows, sid, ...(expected !== undefined ? { expected } : {}) };
}
