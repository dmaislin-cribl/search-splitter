// KQL builders. Every user-supplied value that ends up inside a query string goes through `kqlString`
// (a JSON-quoted literal) or is validated against a strict identifier pattern first.

import { chunkSourceQuery } from './historySource.js';
import { isSplunkControl, pagedSourceQuery } from './splunk.js';
import { ENGINE_SIZES, type Chunk, type EventTags, type EventTime, type EventTimeUnit, type LakeLayout, type ExportTarget, type ExtraField, type Run, type RunConfig, type SendTarget } from './types.js';
import { tagsStage, validateTags } from './tags.js';

/** Lakehouse engine IDs. */
export const ENGINE_ID = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export const CUSTOM_URL_GROUP = '__url__';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GROUP_ID = /^[A-Za-z0-9_.-]+$/;
/** Lake and Search dataset ids: letters, digits, underscores and hyphens, starting with a letter or digit. */
export const DATASET_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,511}$/;
/** Field names the app writes itself in Lake mode. */
export const RESERVED_FIELDS = ['_time', 'sc_run', 'sc_try', 'sc_route'];

/** Field that marks a run's events for its Stream Route (shared/streamRouting.ts). */
export const MARKER_FIELD = 'sc_route';

/** The value of sc_route on the events of one send target: 'send' for a direct run, else the
 * destination id. */
export function markerFor(runId: string, key: string): string {
  return `${runId}_${key}`;
}

import { lakeOutputId } from './ids.js';
export { lakeOutputId };

/** Short stable hash (FNV-1a, 8 hex digits). */
export function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Identity of a reusable Route: the Worker Group and the set of Destinations (order ignored). */
export function sharedRouteKey(group: string, outputs: string[], pipeline?: string): string {
  // passthru keeps the key it had before Pipelines could be chosen, so existing reusable Routes match.
  const via = pipeline && pipeline !== 'passthru' ? `|${pipeline}` : '';
  return `shared_${shortHash(`${group || 'default'}|${[...outputs].sort().join(',')}${via}`)}`;
}

/** The sc_route value for one send target: per run and target, or the reusable Route's key. */
export function targetMarker(target: SendTarget, runId: string, key: string): string {
  const r = target.routing;
  return r?.mode === 'route' && r.reuse ? sharedRouteKey(target.group, r.outputs, r.pipeline) : markerFor(runId, key);
}

/** `extend sc_route=...` before a send that has routing set (route or manual mode); empty otherwise. */
export function markerStage(target: SendTarget, runId: string, key: string): string {
  return target.routing ? ` | extend ${MARKER_FIELD}=${kqlString(targetMarker(target, runId, key))}` : '';
}

export const kqlString = (value: string): string => JSON.stringify(value);

/** Strips a trailing pipe so another stage can be appended safely. */
export function trimTrailingPipe(query: string): string {
  return query.trim().replace(/\|\s*$/, '').trim();
}

/** Strips a leading pipe from a clause such as `| send`. */
export function trimLeadingPipe(clause: string): string {
  return clause.trim().replace(/^\|\s*/, '').trim();
}

/** True when the query's last stage is a `send` operator. */
export function endsWithSend(query: string): boolean {
  return /\|\s*send\b[^|]*$/i.test(query);
}

/**
 * Time tokens: `{{earliest}}` and `{{latest}}` in a query become the search's own time range when it
 * is created (every chunk, Test query, counts). For datasets that take the range as query arguments,
 * such as Generic HTTP API datasets, where Cribl doesn't pass the time picker on (SEARCH-15283):
 * `startTime='{{earliest}}' endTime='{{latest}}'`. Formats: `{{earliest}}` ISO 8601 in UTC to the
 * second (2026-11-09T12:34:24Z), `{{earliest:ms}}` ISO with milliseconds, `{{earliest:epoch}}` Unix
 * seconds, `{{earliest:epoch_ms}}` Unix milliseconds, `{{earliest:date}}` the UTC day (2026-11-09).
 */
const TIME_TOKEN = /\{\{\s*(earliest|latest)\s*(?::\s*(iso|ms|epoch|epoch_ms|date)\s*)?\}\}/gi;
const ANY_TOKEN = /\{\{\s*(earliest|latest)\b[^}]*\}\}/i;

export function hasTimeTokens(query: string): boolean {
  return ANY_TOKEN.test(query);
}

/** A search time (Unix seconds, ISO, `now`, or relative like -24h or -7d) as Unix seconds. */
export function searchTimeSeconds(t: number | string, nowMs = Date.now()): number {
  if (typeof t === 'number') return t;
  const s = t.trim();
  if (/^now$/i.test(s)) return Math.floor(nowMs / 1000);
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  const rel = s.match(/^-(\d+)\s*(s|m|h|d|w)$/i);
  if (rel) return Math.floor(nowMs / 1000) - Number(rel[1]) * { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800 }[rel[2].toLowerCase() as 's']!;
  const ms = Date.parse(s);
  if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  throw new Error(`Can't fill {{earliest}} or {{latest}}: the time "${s}" isn't one the app reads. Use Unix seconds, ISO, now, or -24h.`);
}

function formatTime(sec: number, fmt: string | undefined): string {
  switch ((fmt ?? 'iso').toLowerCase()) {
    case 'epoch':
      return String(Math.floor(sec));
    case 'epoch_ms':
      return String(Math.round(sec * 1000));
    case 'ms':
      return new Date(sec * 1000).toISOString();
    case 'date':
      return new Date(sec * 1000).toISOString().slice(0, 10);
    default:
      return new Date(Math.floor(sec) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
}

/** Fills `{{earliest}}` and `{{latest}}` with the search's time range. A query without tokens is returned unchanged. */
export function fillTimeTokens(query: string, earliest: number | string, latest: number | string, nowMs = Date.now()): string {
  if (!hasTimeTokens(query)) return query;
  const e = searchTimeSeconds(earliest, nowMs);
  const l = searchTimeSeconds(latest, nowMs);
  const out = query.replace(TIME_TOKEN, (_m, which: string, fmt?: string) => formatTime(which.toLowerCase() === 'earliest' ? e : l, fmt));
  const left = out.match(ANY_TOKEN);
  if (left) throw new Error(`Unknown time token ${left[0]}. Use {{earliest}}, {{latest}}, or add :ms, :epoch, :epoch_ms or :date.`);
  return out;
}

const FIXED_TIME_ARG_ALL = /\b([A-Za-z_][\w]*)(\s*=\s*)(["'\u2018\u2019\u201c\u201d])\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?(["'\u2018\u2019\u201c\u201d])/g;
const START_NAME = /start|from|begin|since|after|earliest|min/i;
const END_NAME = /end|to$|until|before|latest|max|stop/i;

/**
 * Replaces fixed date arguments with time tokens: startTime='2026-11-09T12:34:24Z' becomes
 * startTime='{{earliest}}'. The name decides which end (start, from, since… or end, to, until…);
 * otherwise the first date is the start and the next the end. Curly quotes become straight ones.
 */
export function withTimeTokens(query: string): string {
  let n = 0;
  return query.replace(FIXED_TIME_ARG_ALL, (_m, name: string, eq: string) => {
    const which = END_NAME.test(name) && !START_NAME.test(name) ? 'latest' : START_NAME.test(name) ? 'earliest' : n === 0 ? 'earliest' : 'latest';
    n++;
    return `${name}${eq}'{{${which}}}'`;
  });
}

/** A query argument set to a fixed date, such as startTime='2026-11-09T12:34:24Z'. */
const FIXED_TIME_ARG = /\b([A-Za-z_][\w]*)\s*=\s*["'\u2018\u2019\u201c\u201d]\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

/** KQL that reads the search's own range: `earliestTime()` / `latestTime()`. They follow each chunk's window. */
export function usesSearchTime(query: string): boolean {
  return /\b(earliestTime|latestTime)\s*\(/.test(query);
}

const KQL_EXAMPLE = "let startISO = strftime(earliestTime(), '%Y-%m-%dT%H:%M:%SZ'); then | where startTime == startISO";

/** Cribl's type for Generic HTTP API datasets. */
export const HTTP_DATASET_TYPE = 'api_http';

export interface TimeArgAdvice {
  level: 'info' | 'warning';
  message: string;
  /** The query with fixed dates turned into tokens, when that rewrite applies. */
  fix?: string;
}

/**
 * Advice for Generic HTTP API datasets, the one case where the time range doesn't reach the data
 * source (Cribl keeps earliest/latest for the time picker and doesn't substitute them into the
 * request, SEARCH-15283). Other datasets (S3, Lake, Lakehouse…) get nothing: the job's range is enough.
 */
export function httpTimeAdvice(query: string, datasets: { id: string; type?: string }[]): TimeArgAdvice | undefined {
  const http = datasets.filter((d) => d.type === HTTP_DATASET_TYPE).map((d) => d.id);
  if (!http.length) return undefined;
  const names = http.join(', ');
  const what = http.length > 1 ? `${names} are Generic HTTP API datasets` : `${names} is a Generic HTTP API dataset`;
  if (usesSearchTime(query)) {
    return { level: 'info', message: `${what}. The query reads earliestTime() and latestTime(), which follow each search's own window, so every chunk asks the API for its own slice; Test query uses the first chunk's window.` };
  }
  if (hasTimeTokens(query)) {
    return { level: 'info', message: `${what}. Each search fills {{earliest}} and {{latest}} with its own window, so every chunk asks the API for its own slice; Test query uses the first chunk's window.` };
  }
  const fixed = query.match(FIXED_TIME_ARG);
  if (fixed) {
    const fix = withTimeTokens(query);
    return {
      level: 'warning',
      message: `${what}, and the query sets ${fixed[1]} to a fixed date. Cribl doesn't pass the time range on to the API, so every chunk would ask for that same range and keep only the events inside its own window, and Test query finds nothing when the two don't overlap. Use {{earliest}} and {{latest}} instead, for example ${fixed[1]}='{{earliest}}', or compute the dates with earliestTime() and latestTime() (${KQL_EXAMPLE}).`,
      ...(fix !== query ? { fix } : {}),
    };
  }
  return {
    level: 'info',
    message: `${what}. Cribl doesn't fill the API's own time arguments from the time range. If the API takes a time range, pass it one of two ways: with KQL (${KQL_EXAMPLE}), which also works in Cribl Search, or with tokens, startTime='{{earliest}}' endTime='{{latest}}', which the app fills for each search (formats :epoch, :epoch_ms, :ms, :date).`,
  };
}

export interface QueryIssue {
  level: 'error' | 'warning';
  message: string;
}

/** Static checks on the user's query before a run starts. */
export function checkQuery(query: string, delivery: RunConfig['delivery']): QueryIssue[] {
  const q = query.trim();
  const issues: QueryIssue[] = [];
  if (!q) {
    issues.push({ level: 'error', message: 'Enter a KQL query.' });
    return issues;
  }
  if (/\b(earliest|latest)\s*=/i.test(q)) {
    issues.push({
      level: 'warning',
      message: 'The query sets earliest or latest. Each chunk supplies its own time range, so remove these.',
    });
  }
  try {
    fillTimeTokens(q, 0, 1);
  } catch (e) {
    issues.push({ level: 'error', message: (e as Error).message });
  }
  if (endsWithSend(q) && delivery !== 'search') {
    issues.push({
      level: 'error',
      message: 'Remove the send operator from the query. The app adds it from the Delivery settings.',
    });
  }
  if (endsWithSend(q) && delivery === 'search') {
    issues.push({
      level: 'warning',
      message: 'This query sends data itself. Retried chunks can deliver events twice. Choose Direct to Stream or Lake cache instead.',
    });
  }
  if (/\|\s*export\b/i.test(q) && delivery === 'export') {
    issues.push({ level: 'error', message: 'Remove the export operator from the query. The app adds it from the Delivery settings.' });
  }
  if (/\|\s*(export|limit|take)\b/i.test(q) && delivery === 'lake') {
    issues.push({ level: 'warning', message: 'The Lake cache adds its own export stage. Avoid export, limit or take in the query.' });
  }
  return issues;
}

export function validateExtraField(field: ExtraField): string | undefined {
  if (!IDENTIFIER.test(field.name)) return `"${field.name}" is not a valid field name. Use letters, digits and underscores.`;
  if (RESERVED_FIELDS.includes(field.name)) return `"${field.name}" is reserved by the app.`;
  return undefined;
}

/** Most Destinations one run's Route (through its Output Router) can deliver to. */
export const MAX_ROUTED_OUTPUTS = 10;

export function validateSendTarget(target: SendTarget): string | undefined {
  if (target.group === CUSTOM_URL_GROUP) {
    const url = (target.url ?? '').trim();
    if (!url) return 'Enter the ingest URL of your Cribl HTTP Source.';
    if (!/^https?:\/\/[^\s"]+$/i.test(url)) return 'Enter a full URL such as https://in.example.com:10200 (no spaces or quotes).';
    if (target.routing?.mode === 'route') return 'Routing to Destinations needs a Worker Group. With a custom URL, choose "I\'ll set up Stream myself".';
    return undefined;
  }
  if (target.group && target.group !== 'default' && !GROUP_ID.test(target.group)) return 'The Worker Group id contains invalid characters.';
  const r = target.routing;
  if (r?.mode === 'route') {
    if (!r.outputs.length) return 'Choose at least one Stream Destination or add a Cribl Lake dataset, or choose "I\'ll set up Stream myself".';
    if (r.outputs.length > MAX_ROUTED_OUTPUTS) return `Choose at most ${MAX_ROUTED_OUTPUTS} Stream Destinations.`;
    if (new Set(r.outputs).size !== r.outputs.length) return 'A Stream Destination is listed twice.';
    if (r.outputs.some((o) => !/^[A-Za-z0-9_.:-]+$/.test(o))) return 'A Stream Destination id contains invalid characters.';
    for (const l of r.lakeOutputs ?? []) {
      if (!DATASET_ID.test(l.datasetId)) return `"${l.datasetId}" is not a valid Lake dataset name (letters, digits, _ and -).`;
      if (!r.outputs.includes(lakeOutputId(l.datasetId))) return `The Lake Destination for ${l.datasetId} is missing from the Destinations.`;
      if (l.create && !(l.create.retentionDays >= 1 && l.create.retentionDays <= 3650)) return `Retention for the new Lake dataset ${l.datasetId} must be 1 to 3650 days.`;
      const layoutErr = validateLakeLayout(l.create);
      if (layoutErr) return `${l.datasetId}: ${layoutErr}`;
    }
    if (new Set((r.lakeOutputs ?? []).map((l) => l.datasetId)).size !== (r.lakeOutputs ?? []).length) return 'The same Lake dataset is listed twice.';
    if (!['remove', 'disable', 'keep'].includes(r.cleanup)) return 'Choose what happens to the Route when the run ends.';
    if (r.pipeline !== undefined && !/^[A-Za-z0-9_.:-]{1,512}$/.test(r.pipeline)) return 'The Pipeline id contains invalid characters.';
  }
  return undefined;
}

/** A new Lake dataset's format and Lake Partitions (at most 3 distinct field names). */
export function validateLakeLayout(l: LakeLayout | undefined): string | undefined {
  if (!l) return undefined;
  if (l.format !== undefined && l.format !== 'json' && l.format !== 'parquet') return 'Choose Parquet or JSON for the new Lake dataset.';
  const p = l.partitions ?? [];
  if (p.length > 3) return 'A Lake dataset takes at most 3 Lake Partitions.';
  if (new Set(p).size !== p.length) return 'A Lake Partition is listed twice.';
  for (const f of p) {
    if (!IDENTIFIER.test(f)) return `"${f}" is not a valid Lake Partition field. Use letters, digits and underscores.`;
    if (f === '_time') return 'Lake datasets are already partitioned by _time; choose other fields as Lake Partitions.';
  }
  return undefined;
}

export function validateExportTarget(t: ExportTarget): string | undefined {
  if (!t.datasetId.trim()) return `Choose the ${t.kind === 'lake' ? 'Lake' : 'Search'} dataset to export to.`;
  if (!DATASET_ID.test(t.datasetId)) return 'Dataset IDs can contain only letters, digits, underscores and hyphens.';
  if (t.create?.suffix && t.datasetId.length > 501) return 'The dataset ID is too long to add the date and hour; shorten it to 501 characters or turn the suffix off.';
  if (t.kind === 'lake' && t.lakeId && !DATASET_ID.test(t.lakeId)) return 'The Lake ID contains invalid characters.';
  if (t.create && !(t.create.retentionDays >= 1)) return 'Retention must be at least one day.';
  if (t.create && t.kind === 'lake') {
    const err = validateLakeLayout(t.create);
    if (err) return err;
  }
  if (t.create && t.kind === 'search') {
    if (!t.create.engineId?.trim()) return 'Choose the lakehouse engine for the new dataset, or create one.';
    if (!ENGINE_ID.test(t.create.engineId)) return 'Engine IDs start with a letter and contain only letters, digits and underscores.';
    if (t.create.engineId === 'main') return 'The engine ID main is reserved.';
    if (t.create.newEngine && !(ENGINE_SIZES as readonly string[]).includes(t.create.newEngine.tierSize)) return 'Choose a size for the new engine.';
    if (t.create.retentionDays > 3650) return 'Search datasets keep data for at most 10 years (3650 days).';
  }
  if (t.create?.newEngine && t.kind !== 'search') return 'Only Search dataset exports can create an engine.';
  return undefined;
}

export function exportClause(t: ExportTarget): string {
  const err = validateExportTarget(t);
  if (err) throw new Error(err);
  return `export to ${t.kind} ${t.datasetId}${t.tee ? ' tee=true' : ''}`;
}

export function sendClause(target: SendTarget): string {
  const tee = target.tee ? ' tee=true' : '';
  if (target.group === CUSTOM_URL_GROUP) return `send${tee} ${kqlString((target.url ?? '').trim())}`;
  if (!target.group || target.group === 'default') return `send${tee}`;
  if (!GROUP_ID.test(target.group)) throw new Error(`Invalid Worker Group id: ${target.group}`);
  return `send${tee} group=${target.group}`;
}

// Cribl KQL rejects exponent literals (1e3 is a parse error), so these are written out.
const EVENT_TIME_DIVISOR: Record<Exclude<EventTimeUnit, 'auto'>, string> = { s: '1', ms: '1000', us: '1000000', ns: '1000000000' };

/** A field reference that also works for names KQL treats as words (time, type, count): ['time']. */
export function fieldRef(name: string): string {
  return `['${name}']`;
}

export function validateEventTime(et: EventTime): string | undefined {
  if (!IDENTIFIER.test(et.field)) return `"${et.field}" is not a valid field name. Use letters, digits and underscores.`;
  if (et.field === '_time') return 'Choose the field that holds the event\u2019s own time, not _time.';
  if (!['auto', 's', 'ms', 'us', 'ns'].includes(et.unit)) return 'Choose the unit of the event time field.';
  return undefined;
}

/**
 * `extend _time=...` from the event's own epoch field. auto reads each value's size: above 1e17 is
 * nanoseconds, 1e14 microseconds, 1e11 milliseconds, else seconds (1e11 s is the year 5138).
 * An event without the field keeps its _time.
 */
export function eventTimeStage(et: EventTime): string {
  const err = validateEventTime(et);
  if (err) throw new Error(err);
  const v = `todouble(${fieldRef(et.field)})`;
  const div = et.unit === 'auto'
    ? `iff(${v} > 100000000000000000, 1000000000, iff(${v} > 100000000000000, 1000000, iff(${v} > 100000000000, 1000, 1)))`
    : EVENT_TIME_DIVISOR[et.unit];
  const value = div === '1' ? v : `${v} / ${div}`;
  return `extend _time=iff(isnotnull(${v}), ${value}, _time)`;
}

function withExtraFields(query: string, fields: ExtraField[], tags?: EventTags, eventTime?: EventTime): string {
  let q = query;
  if (eventTime) q = `${trimTrailingPipe(q)} | ${eventTimeStage(eventTime)}`;
  if (fields.length) {
    for (const f of fields) {
      const err = validateExtraField(f);
      if (err) throw new Error(err);
    }
    q = `${trimTrailingPipe(q)} | extend ${fields.map((f) => `${f.name}=${kqlString(f.value)}`).join(', ')}`;
  }
  const t = tagsStage(tags);
  if (t) {
    const err = validateTags(tags!);
    if (err) throw new Error(err);
    q = `${trimTrailingPipe(q)} | ${t}`;
  }
  return q;
}

/** `set max_results_per_search=N; ` for runs that set their own results limit. */
export function resultsLimitPrefix(maxResults: number | undefined): string {
  if (maxResults === undefined) return '';
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 10_000_000) throw new Error('The results limit must be a whole number from 1 to 10,000,000.');
  return `set max_results_per_search=${maxResults}; `;
}

/** The query one chunk runs. */
export function chunkQuery(config: RunConfig, runId: string, cacheTag?: string, chunk?: Pick<Chunk, 'sourceJobId' | 'splunk'>): string {
  // Migrate from Splunk, paged: creating the chunk's Splunk job or reading its status delivers nothing.
  if (chunk && isSplunkControl(config, chunk)) return pagedSourceQuery(config, chunk);
  return resultsLimitPrefix(config.maxResults) + chunkStages(config, runId, cacheTag, chunk);
}

function chunkStages(config: RunConfig, runId: string, cacheTag?: string, chunk?: Pick<Chunk, 'sourceJobId' | 'splunk'>): string {
  const base = withExtraFields(chunkSourceQuery(config, chunk), config.extraFields, config.tags, config.eventTime);
  switch (config.delivery) {
    case 'search':
      return base;
    case 'direct':
      if (!config.send) throw new Error('Direct to Stream needs a send target.');
      return `${trimTrailingPipe(base)}${markerStage(config.send, runId, 'send')} | ${sendClause(config.send)}`;
    case 'lake': {
      if (!config.lake || !cacheTag) throw new Error('Lake cache runs need a dataset and a cache tag.');
      let exportStage = trimLeadingPipe(config.lake.exportClause).replaceAll('{dataset}', config.lake.datasetId);
      if (config.lake.tee && !/\btee\s*=/i.test(exportStage)) exportStage = `${trimTrailingPipe(exportStage)} tee=true`;
      return `${trimTrailingPipe(base)} | extend sc_run=${kqlString(runId)}, sc_try=${kqlString(cacheTag)} | ${exportStage}`;
    }
    case 'export': {
      if (!config.export) throw new Error('Export runs need a dataset.');
      if (config.export.tag && !cacheTag) throw new Error('Tagged exports need an attempt tag.');
      const tags = config.export.tag ? ` | extend sc_run=${kqlString(runId)}, sc_try=${kqlString(cacheTag!)}` : '';
      return `${trimTrailingPipe(base)}${tags} | ${exportClause(config.export)}`;
    }
  }
}

/** One event describing how a run finished, sent to Stream: `print ... | send ...`. */
export function alertQuery(run: Pick<Run, 'id' | 'status' | 'config' | 'chunks' | 'finishedAt'>, target: { group: string; url?: string }): string {
  const leaves = run.chunks.filter((c) => c.status !== 'split');
  const done = leaves.filter((c) => c.status === 'completed').length;
  const failed = leaves.filter((c) => c.status === 'failed').length;
  const fields = [
    `sourcetype=${kqlString('search_splitter:alert')}`,
    `run_id=${kqlString(run.id)}`,
    `run_name=${kqlString(run.config.name)}`,
    `status=${kqlString(run.status)}`,
    `delivery=${kqlString(run.config.delivery)}`,
    `chunks=${leaves.length}`,
    `chunks_completed=${done}`,
    `chunks_failed=${failed}`,
    `message=${kqlString(`Search Splitter run "${run.config.name}" finished ${run.status.replaceAll('_', ' ')}: ${done} of ${leaves.length} chunks completed${failed ? `, ${failed} failed` : ''}.`)}`,
  ];
  return `print ${fields.join(', ')} | ${sendClause({ group: target.group, url: target.url, tee: false })}`;
}

/** True when a chunk writes events somewhere as it runs, so an interrupted or partly failed attempt
 * may already have delivered some of them. */
export function writesAsItRuns(delivery: RunConfig['delivery']): boolean {
  return delivery === 'direct' || delivery === 'export';
}

/** Export runs: counts every attempt this run wrote, so the app can count each chunk exactly and
 * report events left behind by retried attempts. */
export function exportCountQuery(datasetId: string, runId: string): string {
  return `cribl dataset=${kqlString(datasetId)} | where sc_run == ${kqlString(runId)} | summarize n=count() by sc_try`;
}

/** KQL that reads an export run's events without those written by retried attempts. Excluding the
 * few superseded attempts keeps the query short; with very many, it lists the final ones instead. */
export function exportCleanQuery(datasetId: string, runId: string, supersededTags: string[], finalTags: string[]): string {
  const base = `dataset=${kqlString(datasetId)} | where sc_run == ${kqlString(runId)}`;
  if (supersededTags.length && supersededTags.length <= finalTags.length) {
    return `${base} | where sc_try !in (${supersededTags.map(kqlString).join(', ')})`;
  }
  return `${base}${cacheTagFilter(finalTags)}`;
}

/** Restricts cache reads to the attempts that produced each chunk's final data, so retried or split
 * chunks are never counted or sent twice. */
export function cacheTagFilter(tags: string[]): string {
  if (!tags.length) return ' | where false';
  return ` | where sc_try in (${tags.map(kqlString).join(', ')})`;
}

export function verifyQuery(datasetId: string, tags: string[]): string {
  return `cribl dataset=${kqlString(datasetId)}${cacheTagFilter(tags)} | summarize n=count() by sc_try`;
}

export function finalSendQuery(datasetId: string, tags: string[], target: SendTarget, maxResults?: number, runId?: string): string {
  // One search sends the whole cache, so it carries the run's results limit like every chunk does.
  const marker = runId ? markerStage(target, runId, 'send') : '';
  return `${resultsLimitPrefix(maxResults)}cribl dataset=${kqlString(datasetId)}${cacheTagFilter(tags)} | project-away sc_run, sc_try${marker} | ${sendClause(target)}`;
}

/** Preview: first or last N events of the query over one window. */
export function previewQuery(query: string, which: 'first' | 'last', n: number): string {
  return `${trimTrailingPipe(query)} | sort by _time ${which === 'first' ? 'asc' : 'desc'} | limit ${Math.max(1, Math.floor(n))}`;
}

export function newCacheTag(runId: string, chunkId: string, attempt: number): string {
  return `${runId}-${chunkId}-${attempt}`;
}

/** Counts what the query matches, for the chunk suggestion. Runs once over the whole range. */
export function countQuery(query: string): string {
  return `${trimTrailingPipe(query)} | summarize events=count()`;
}

/** Counts events and adds up their _raw length, for sizing estimates. */
export function sizeQuery(query: string): string {
  return `${trimTrailingPipe(query)} | summarize events=count(), bytes=sum(strlen(_raw))`;
}

/** Tabular operators that must follow a pipe; anything else at the start is an implicit search filter. */
const LEADING_OPERATOR = /^(where|summarize|extend|project|project-away|project-rename|limit|take|sort|order|top|count|distinct|parse|mv-expand|join|union|lookup|render|timestats|bin)\b/i;

/**
 * Points `query` at `datasetId`: replaces the first dataset="…" (or dataset=name) term, or adds one
 * at the start. `where status >= 500` becomes `dataset="x" | where status >= 500`; an implicit filter
 * such as `status >= 500` becomes `dataset="x" status >= 500`.
 */
const DS_VALUE = String.raw`("(?:[^"\\]|\\.)*"|[A-Za-z0-9_*-]+)`;
/** `(dataset="a" or dataset="b" …)`, the form Cribl Search uses to read several datasets in one search. */
const DS_GROUP = new RegExp(String.raw`\(\s*dataset\s*=\s*${DS_VALUE}(?:\s+or\s+dataset\s*=\s*${DS_VALUE})+\s*\)`, 'i');

const unquote = (v: string) => (v.startsWith('"') ? (JSON.parse(v) as string) : v);

/** Every dataset a query's leading dataset term names: one, or several in an `or` group. */
export function datasetsInQuery(query: string): string[] {
  const group = query.match(DS_GROUP)?.[0];
  if (group) return [...group.matchAll(new RegExp(String.raw`dataset\s*=\s*${DS_VALUE}`, 'gi'))].map((m) => unquote(m[1]));
  const one = query.match(new RegExp(String.raw`\bdataset\s*=\s*${DS_VALUE}`, 'i'));
  return one ? [unquote(one[1])] : [];
}

/** Points `query` at the given datasets, replacing whatever dataset term it had: one id gives
 * dataset="a", several give (dataset="a" or dataset="b"), none removes the term. */
export function withDatasets(query: string, ids: string[]): string {
  const unique = [...new Set(ids.filter(Boolean))];
  const term = unique.length === 1 ? `dataset=${kqlString(unique[0])}` : unique.length ? `(${unique.map((id) => `dataset=${kqlString(id)}`).join(' or ')})` : '';
  const single = new RegExp(String.raw`\bdataset\s*=\s*${DS_VALUE}`, 'i');
  const existing = DS_GROUP.test(query) ? DS_GROUP : single.test(query) ? single : undefined;
  if (existing) {
    const out = query.replace(existing, () => term);
    return term ? out : out.replace(/\s{2,}/g, ' ').trim();
  }
  const q = query.trim();
  if (!term) return q;
  if (!q) return term;
  if (q.startsWith('|')) return `${term} ${q}`;
  return LEADING_OPERATOR.test(q) ? `${term} | ${q}` : `${term} ${q}`;
}

export function withDataset(query: string, datasetId: string): string {
  return withDatasets(query, [datasetId]);
}
