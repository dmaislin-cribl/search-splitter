// Field profiling from a sample of events, and a builder for `summarize` stages.

import { kqlString, trimTrailingPipe } from './query.js';

export type FieldType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null';

export interface FieldProfile {
  name: string;
  /** Types seen, most common first. */
  types: FieldType[];
  /** Events in the sample that have the field. */
  present: number;
  /** present / sample size, 0-1. */
  coverage: number;
  /** Distinct values seen (capped at DISTINCT_CAP; `distinctCapped` says when it was reached). */
  distinct: number;
  distinctCapped: boolean;
  top: { value: string; count: number }[];
  /** Suggested role in a summarize: a numeric measure, a low-cardinality dimension, or neither. */
  role: 'measure' | 'dimension' | 'other';
}

export const DISTINCT_CAP = 1_000;
const TOP_N = 5;

function typeOf(v: unknown): FieldType {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return 'number';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'object') return 'object';
  // Numbers often arrive as strings from text formats.
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return 'number';
  return 'string';
}

/** Profiles top-level fields across a sample of events. */
export function profileFields(rows: Record<string, unknown>[]): FieldProfile[] {
  const acc = new Map<string, { types: Map<FieldType, number>; present: number; values: Map<string, number> }>();
  for (const row of rows) {
    for (const [name, v] of Object.entries(row)) {
      let a = acc.get(name);
      if (!a) acc.set(name, (a = { types: new Map(), present: 0, values: new Map() }));
      const t = typeOf(v);
      a.types.set(t, (a.types.get(t) ?? 0) + 1);
      if (t === 'null') continue;
      a.present++;
      const key = typeof v === 'string' ? v : JSON.stringify(v);
      if (a.values.has(key) || a.values.size < DISTINCT_CAP) a.values.set(key, (a.values.get(key) ?? 0) + 1);
    }
  }
  const n = rows.length || 1;
  return [...acc.entries()]
    .map(([name, a]) => {
      const types = [...a.types.entries()].filter(([t]) => t !== 'null').sort((x, y) => y[1] - x[1]).map(([t]) => t);
      const top = [...a.values.entries()].sort((x, y) => y[1] - x[1]).slice(0, TOP_N).map(([value, count]) => ({ value: value.length > 120 ? `${value.slice(0, 119)}…` : value, count }));
      const distinct = a.values.size;
      const main = types[0];
      const role: FieldProfile['role'] =
        name.startsWith('_') ? 'other'
        : main === 'number' && distinct > 20 ? 'measure'
        : (main === 'string' || main === 'boolean' || main === 'number') && distinct <= Math.max(50, a.present * 0.2) ? 'dimension'
        : 'other';
      return { name, types: types.length ? types : (['null'] as FieldType[]), present: a.present, coverage: a.present / n, distinct, distinctCapped: distinct >= DISTINCT_CAP, top, role };
    })
    .sort((x, y) => y.coverage - x.coverage || x.name.localeCompare(y.name));
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A field reference that is safe in KQL: bare when it is an identifier, otherwise bracket-quoted. */
export function fieldRef(name: string): string {
  return IDENTIFIER.test(name) ? name : `[${kqlString(name)}]`;
}

export type AggFn = 'count' | 'dcount' | 'sum' | 'avg' | 'min' | 'max';

export interface Aggregation {
  fn: AggFn;
  /** Not used by count. */
  field?: string;
}

export interface SummarizeSpec {
  aggregations: Aggregation[];
  by: string[];
  /** Also group by time, in seconds (`bin(_time, Ns)`). */
  timeBinSeconds?: number;
}

/** Aggregations whose per-chunk results can be added up to a total for the whole range. */
export const ADDITIVE: AggFn[] = ['count', 'sum', 'min', 'max'];

function aggExpr(a: Aggregation): string {
  if (a.fn === 'count') return 'count=count()';
  if (!a.field) throw new Error(`${a.fn} needs a field.`);
  const alias = `${a.fn}_${a.field.replace(/[^A-Za-z0-9_]/g, '_')}`;
  return `${alias}=${a.fn}(${fieldRef(a.field)})`;
}

export function summarizeStage(spec: SummarizeSpec): string {
  if (!spec.aggregations.length) throw new Error('Choose at least one aggregation.');
  const by = [
    ...(spec.timeBinSeconds ? [`_time=bin(_time, ${Math.max(1, Math.floor(spec.timeBinSeconds))}s)`] : []),
    ...spec.by.map(fieldRef),
  ];
  return `summarize ${spec.aggregations.map(aggExpr).join(', ')}${by.length ? ` by ${by.join(', ')}` : ''}`;
}

export function withSummarize(query: string, spec: SummarizeSpec): string {
  return `${trimTrailingPipe(query)} | ${summarizeStage(spec)}`;
}

/** The query that samples a dataset for profiling. */
export function sampleQuery(datasetId: string, n: number): string {
  return `dataset=${kqlString(datasetId)} | limit ${Math.max(1, Math.floor(n))}`;
}

// ---- Choosing the fields that reach the destination ---------------------------------------------

/** Splits a query into its pipe stages, ignoring pipes inside strings, brackets and parentheses. */
export function splitStages(query: string): string[] {
  const stages: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < query.length; i++) {
    const ch = query[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === '|' && depth === 0) {
      stages.push(query.slice(start, i).trim());
      start = i + 1;
    }
  }
  stages.push(query.slice(start).trim());
  return stages;
}

const PROJECT_STAGE = /^project\s+/i;

/** Splits a project list on top-level commas. */
function splitList(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(list.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(list.slice(start).trim());
  return out.filter(Boolean);
}

/** The field names kept by a final `| project …` stage, or undefined if the query has none. */
export function projectedFields(query: string): string[] | undefined {
  const stages = splitStages(trimTrailingPipe(query));
  const last = stages[stages.length - 1];
  if (stages.length < 2 || !PROJECT_STAGE.test(last)) return undefined;
  return splitList(last.replace(PROJECT_STAGE, '')).map((item) => {
    const bracket = item.match(/^\[\s*("(?:[^"\\]|\\.)*")\s*\]$/);
    if (bracket) return JSON.parse(bracket[1]) as string;
    return item;
  });
}

/**
 * Ends the query with `| project <fields>` so only those fields reach the destination, replacing a
 * final project stage the picker added before. With no fields, removes that stage.
 */
export function withProject(query: string, fields: string[]): string {
  let base = trimTrailingPipe(query);
  if (projectedFields(base)) {
    const stages = splitStages(base);
    base = stages.slice(0, -1).join(' | ');
  }
  if (!fields.length) return base;
  return `${base} | project ${fields.map(fieldRef).join(', ')}`;
}

// ---- Fields per dataset, with renaming ----------------------------------------------------------
//
// The Fields panel describes what the destination receives as a list of output fields, each filled
// from a field of every dataset the query reads (or not sent for that dataset). The query ends with
//   | extend source_ip=case(dataset=="fw", src_ip, dataset=="proxy", source_ip, dynamic(null)), …
//   | project _time, source_ip, …
// A field that every dataset sends under its own name needs no extend. With one dataset, a rename is
// `extend new=old`. Events carry `dataset` until a stage such as summarize or project drops it, so
// after one of those every output takes a single source field for all datasets.

/** One field the destination receives, and the field of each dataset that fills it. */
export interface FieldMap {
  out: string;
  /** Dataset -> its field that fills `out`; missing = not sent from that dataset. */
  from: Record<string, string | undefined>;
}

/**
 * Choosing fields after sending every field: the first rows added bring _time with them, first in the
 * list, so events keep their original time at the destination. Later changes are left alone, so the
 * user can remove _time again.
 */
/** The rows Fields opens with: what the query already sends, else just _time, so a chosen list
 * always keeps each event's original time (the user can still remove it, or Clear all). */
export function initialFieldMaps(existing: FieldMap[], rowFor: (name: string) => FieldMap): FieldMap[] {
  return existing.length ? existing : [rowFor('_time')];
}

export function withTimeFirst(before: FieldMap[], after: FieldMap[], rowFor: (name: string) => FieldMap): FieldMap[] {
  if (before.length || !after.length) return after;
  if (after.some((m) => m.out === '_time' || Object.values(m.from).includes('_time'))) return after;
  return [rowFor('_time'), ...after];
}

const REF = String.raw`(?:\[\s*"(?:[^"\\]|\\.)*"\s*\]|[A-Za-z_][A-Za-z0-9_.]*)`;
const DS_EQ = String.raw`dataset\s*==\s*("(?:[^"\\]|\\.)*")`;
const CASE_ITEM = new RegExp(String.raw`^(${REF})\s*=\s*case\(\s*((?:${DS_EQ}\s*,\s*${REF}\s*,\s*)+)dynamic\(null\)\s*\)$`, 'i');
const IFF_ITEM = new RegExp(String.raw`^(${REF})\s*=\s*iff\(\s*((?:${DS_EQ}\s*(?:or\s+)?)+)\s*,\s*(${REF})\s*,\s*dynamic\(null\)\s*\)$`, 'i');
const COPY_ITEM = new RegExp(String.raw`^(${REF})\s*=\s*(${REF})$`);

function refName(ref: string): string {
  const b = ref.match(/^\[\s*("(?:[^"\\]|\\.)*")\s*\]$/);
  return b ? (JSON.parse(b[1]) as string) : ref;
}

type Source = { all?: string; per?: Record<string, string> };

/** The `extend` stage written by `withFieldMaps` (or the older iff form), parsed; undefined for anything else. */
function parseMapStage(stage: string): Record<string, Source> | undefined {
  if (!/^extend\s+/i.test(stage)) return undefined;
  const items = splitList(stage.replace(/^extend\s+/i, ''));
  const out: Record<string, Source> = {};
  for (const item of items) {
    let m = CASE_ITEM.exec(item);
    if (m) {
      const per: Record<string, string> = {};
      for (const x of m[2].matchAll(new RegExp(String.raw`${DS_EQ}\s*,\s*(${REF})\s*,`, 'gi'))) per[JSON.parse(x[1]) as string] = refName(x[2]);
      out[refName(m[1])] = { per };
      continue;
    }
    m = IFF_ITEM.exec(item);
    if (m && m[1] === m[m.length - 1]) {
      const per: Record<string, string> = {};
      for (const x of m[2].matchAll(new RegExp(DS_EQ, 'gi'))) per[JSON.parse(x[1]) as string] = refName(m[1]);
      out[refName(m[1])] = { per };
      continue;
    }
    m = COPY_ITEM.exec(item);
    if (m) {
      out[refName(m[1])] = { all: refName(m[2]) };
      continue;
    }
    return undefined;
  }
  return items.length ? out : undefined;
}

/** True when an earlier stage drops the `dataset` field, so fields can't be filled per dataset. */
export function losesDatasetField(query: string): boolean {
  const stages = splitStages(trimTrailingPipe(query));
  let end = stages.length;
  if (projectedFields(query)) end--;
  if (end - 1 >= 1 && parseMapStage(stages[end - 1])) end--;
  return stages.slice(1, end).some((s) => /^(summarize|project|project-keep|distinct|top|timestats|count)\b/i.test(s));
}

/** The query without the stages `withFieldMaps` adds (final project, and its extend). */
function stripMaps(query: string): string[] {
  let stages = splitStages(trimTrailingPipe(query));
  if (projectedFields(query)) {
    stages = stages.slice(0, -1);
    if (stages.length >= 2 && parseMapStage(stages[stages.length - 1])) stages = stages.slice(0, -1);
  }
  return stages;
}

/** The field maps a query describes: from `withFieldMaps` output, or a plain final project (same name everywhere). */
export function fieldMapsFromQuery(query: string, datasets: string[]): FieldMap[] {
  const outs = projectedFields(query);
  if (!outs) return [];
  const stages = splitStages(trimTrailingPipe(query));
  const parsed = stages.length >= 3 ? parseMapStage(stages[stages.length - 2]) : undefined;
  return outs.map((out) => {
    const src = parsed?.[out];
    const from: Record<string, string | undefined> = {};
    for (const d of datasets) from[d] = src?.per ? src.per[d] : (src?.all ?? out);
    return { out, from };
  });
}

/** Problems that stop the maps being applied. */
export function fieldMapErrors(maps: FieldMap[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const m of maps) {
    const name = m.out.trim();
    if (!name) errors.push('Every field needs a name to send it as.');
    else if (seen.has(name)) errors.push(`"${name}" is used for two fields. Give each a different name.`);
    seen.add(name);
  }
  return [...new Set(errors)];
}

/**
 * Ends the query so the destination receives exactly `maps`, replacing what this added before.
 * `datasets` are every dataset the query reads. With no maps, removes those stages.
 */
export function withFieldMaps(query: string, maps: FieldMap[], datasets: string[]): string {
  const base = stripMaps(query).join(' | ');
  const used = maps.filter((m) => m.out.trim() && datasets.some((d) => m.from[d]));
  if (!used.length) return base;
  const perDataset = datasets.length > 1 && !losesDatasetField(base);
  const items: string[] = [];
  for (const m of used) {
    const out = m.out.trim();
    if (perDataset) {
      const srcs = datasets.filter((d) => m.from[d]);
      if (srcs.length === datasets.length && srcs.every((d) => m.from[d] === out)) continue;
      items.push(`${fieldRef(out)}=case(${srcs.map((d) => `dataset==${kqlString(d)}, ${fieldRef(m.from[d]!)}`).join(', ')}, dynamic(null))`);
    } else {
      const src = datasets.map((d) => m.from[d]).find(Boolean)!;
      if (src !== out) items.push(`${fieldRef(out)}=${fieldRef(src)}`);
    }
  }
  return `${base}${items.length ? ` | extend ${items.join(', ')}` : ''} | project ${used.map((m) => fieldRef(m.out.trim())).join(', ')}`;
}

// ---- Suggesting fields that mean the same thing -----------------------------------------------------

const SYNONYMS: Record<string, string> = {
  src: 'source', source: 'source', orig: 'source', client: 'source',
  dst: 'dest', dest: 'dest', destination: 'dest', resp: 'dest', server: 'dest',
  ip: 'ip', addr: 'ip', address: 'ip', ipaddr: 'ip', ipaddress: 'ip',
  user: 'user', username: 'user', usr: 'user', uid: 'user', account: 'user', login: 'user',
  host: 'host', hostname: 'host', computer: 'host', computername: 'host', device: 'host',
  port: 'port', pt: 'port', prt: 'port',
  msg: 'message', message: 'message',
  sev: 'severity', severity: 'severity', level: 'severity', priority: 'severity',
  proto: 'protocol', protocol: 'protocol',
  act: 'action', action: 'action', disposition: 'action',
  bytes: 'bytes', size: 'bytes', len: 'bytes', length: 'bytes',
};

/** A name reduced to its meaning, e.g. src_ip, sourceIP, source.ip -> "source ip". */
export function fieldMeaning(name: string): string {
  const words = name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .flatMap((w) => {
      if (SYNONYMS[w]) return [SYNONYMS[w]];
      // srcip, dstport, sourceaddress
      for (const [k, v] of Object.entries(SYNONYMS)) {
        if (k.length > 1 && w.startsWith(k) && SYNONYMS[w.slice(k.length)]) return [v, SYNONYMS[w.slice(k.length)]];
      }
      return [w];
    });
  return words.join(' ');
}

export interface MappingSuggestion {
  out: string;
  from: Record<string, string>;
}

/**
 * Fields in different datasets whose names differ but mean the same, e.g. src_ip (fw) and
 * source_ip (proxy). Only one field per dataset, at least two datasets, and not already identical.
 */
export function suggestMappings(fields: Record<string, string[]>): MappingSuggestion[] {
  const groups = new Map<string, Record<string, string>>();
  for (const [d, names] of Object.entries(fields)) {
    const byMeaning = new Map<string, string[]>();
    for (const n of names) {
      if (n.startsWith('_') || n === 'dataset') continue;
      const k = fieldMeaning(n);
      byMeaning.set(k, [...(byMeaning.get(k) ?? []), n]);
    }
    for (const [k, ns] of byMeaning) {
      if (ns.length !== 1) continue;
      groups.set(k, { ...(groups.get(k) ?? {}), [d]: ns[0] });
    }
  }
  const out: MappingSuggestion[] = [];
  for (const from of groups.values()) {
    const names = Object.values(from);
    if (names.length < 2 || new Set(names).size < 2) continue;
    // Prefer the name already used most, then the longest (most descriptive).
    const count = (n: string) => names.filter((x) => x === n).length;
    const best = [...names].sort((a, b) => count(b) - count(a) || b.length - a.length || a.localeCompare(b))[0];
    out.push({ out: best, from });
  }
  return out.sort((a, b) => a.out.localeCompare(b.out));
}
