// How a Search dataset's objects are partitioned, read from its path template, and whether that is
// coarser than an hour. A search over a day-partitioned source (Amazon Security Lake writes
// .../eventDay=20230428/...) lists and reads every object of that day even for one hour, so the app
// offers to rewrite it into a Lake dataset, which Cribl Lake lays out by _time down to the hour.
// Pure, so the rules are tested.

import type { SearchDataset } from './api.js';
import { eventTimeStage, fieldRef, trimTrailingPipe } from './query.js';
import type { EventTime } from './types.js';

export type TimeUnit = 'none' | 'year' | 'month' | 'day' | 'hour' | 'minute';

const UNIT_RANK: Record<TimeUnit, number> = { none: 0, year: 1, month: 2, day: 3, hour: 4, minute: 5 };

export interface PartitionLayout {
  /** The finest time component in the path. */
  timeUnit: TimeUnit;
  /** Name of the time segment when it is key=value (eventDay), else undefined. */
  timeKey?: string;
  /** Field tokens and key=${field} segments, in path order (broad first). */
  fields: string[];
}

/** strftime directives by the unit they fix. %s / %Q are full timestamps (finer than a minute). */
const DIRECTIVE_UNIT: Record<string, TimeUnit> = {
  Y: 'year', y: 'year', G: 'year',
  m: 'month', b: 'month', B: 'month', h: 'month',
  d: 'day', e: 'day', j: 'day', F: 'day', D: 'day', x: 'day',
  H: 'hour', I: 'hour', k: 'hour', l: 'hour',
  M: 'minute', R: 'minute', T: 'minute', S: 'minute', s: 'minute', Q: 'minute', c: 'minute',
};

function finer(a: TimeUnit, b: TimeUnit): TimeUnit {
  return UNIT_RANK[b] > UNIT_RANK[a] ? b : a;
}

/** Reads a Cribl Search path template such as `/ext/${source}/region=${region}/eventDay=${_time:%Y%m%d}`. */
export function parsePartitionPath(path: string | undefined): PartitionLayout | undefined {
  if (!path || !path.trim()) return undefined;
  let timeUnit: TimeUnit = 'none';
  let timeKey: string | undefined;
  const fields: string[] = [];
  // Tokens are read across the whole path: a time token can hold slashes (${_time:%Y/%m/%d/%H}).
  for (const m of path.matchAll(/(?:([A-Za-z_][\w-]*)=)?\$\{([^}]*)\}/g)) {
    const [, outerKey, tok] = m;
    const time = /^_time:(.*)$/.exec(tok);
    if (time) {
      const fmt = time[1];
      for (const d of fmt.matchAll(/%([A-Za-z])/g)) {
        const u = DIRECTIVE_UNIT[d[1]];
        if (u) timeUnit = finer(timeUnit, u);
      }
      // ${_time:eventDay=%Y%m%d} or eventDay=${_time:%Y%m%d}; the finest one names the partition.
      timeKey = /^([A-Za-z_][\w-]*)=/.exec(fmt)?.[1] ?? outerKey ?? timeKey;
      continue;
    }
    const name = tok.split(':')[0].trim();
    if (/^[A-Za-z_]\w*$/.test(name) && name !== '_time' && !fields.includes(name)) fields.push(name);
  }
  return { timeUnit, timeKey, fields };
}

export interface PartitionAdvice {
  layout?: PartitionLayout;
  /** Partitioned by something coarser than an hour (or not by time at all). */
  coarse: boolean;
  /** Plain words: "Partitioned by day (eventDay), then source, region, accountId." */
  summary: string;
  /** Amazon Security Lake layout. */
  securityLake: boolean;
  /** A Cribl Lake dataset: _time is already each event's own time. */
  criblLake?: boolean;
  /** Event time field and unit to suggest for the rewrite. */
  eventTime?: EventTime;
  /** Lake Partitions to suggest for the new dataset (at most 3, broad first). */
  partitions: string[];
}

const UNIT_WORD: Record<TimeUnit, string> = {
  none: 'not by time', year: 'by year', month: 'by month', day: 'by day', hour: 'by hour', minute: 'by minute',
};

/** Most Lake Partitions a Lake dataset takes (Cribl's MAX_ACCELERATED_FIELDS_COUNT). */
export const MAX_LAKE_PARTITIONS = 3;

/** Path fields that are usually many-valued, so poor Lake Partitions. */
const HIGH_CARDINALITY = /^(account_?id|accountid|host(name)?|ip|src_?ip|dest_?ip|user(name)?|id|uid|guid|file|path)$/i;

export function partitionAdvice(ds: Pick<SearchDataset, 'type' | 'provider' | 'lakehouse'> & { path?: string; bucket?: string }): PartitionAdvice {
  const kind = `${ds.type ?? ''} ${ds.provider ?? ''}`;
  if (ds.lakehouse) return { coarse: false, summary: 'Lakehouse dataset: indexed by time.', securityLake: false, partitions: [] };
  if (/cribl_lake/i.test(kind) && !ds.path) {
    return { coarse: false, summary: 'Cribl Lake dataset: partitioned by hour.', securityLake: false, criblLake: true, partitions: [] };
  }
  const layout = parsePartitionPath(ds.path);
  const securityLake = /^aws-security-data-lake-/i.test(ds.bucket ?? '') || /eventDay=/i.test(ds.path ?? '') || /security.?lake/i.test(kind);
  if (!layout) {
    if (!securityLake) return { coarse: false, summary: 'Partitioning not known.', securityLake, partitions: [] };
    return {
      coarse: true,
      summary: 'Amazon Security Lake: partitioned by day (eventDay).',
      securityLake,
      eventTime: { field: 'time', unit: 'ms' },
      partitions: ['region'],
    };
  }
  const coarse = UNIT_RANK[layout.timeUnit] < UNIT_RANK.hour;
  const unit = `${UNIT_WORD[layout.timeUnit]}${layout.timeKey ? ` (${layout.timeKey})` : ''}`;
  const summary = `Partitioned ${unit}${layout.fields.length ? `, then ${layout.fields.join(', ')}` : ''}.`;
  return {
    layout,
    coarse,
    summary,
    securityLake,
    eventTime: coarse ? (securityLake ? { field: 'time', unit: 'ms' } : undefined) : undefined,
    partitions: layout.fields.filter((f) => !HIGH_CARDINALITY.test(f)).slice(0, MAX_LAKE_PARTITIONS),
  };
}

/** Seconds of one partition, for chunk alignment (day = 86400). Undefined for hour and finer. */
export function partitionSeconds(unit: TimeUnit): number | undefined {
  return unit === 'day' ? 86_400 : undefined;
}


// ---- Checking the event time before a run ------------------------------------------------------

/** Events the check reads from the start of the range. */
export const EVENT_TIME_CHECK_EVENTS = 10_000;

/**
 * Counts, over a sample, how many hours the events fall in before and after the rewrite. `_orig` is
 * the _time the source gave them; a day-partitioned source often gives every event the same one.
 */
export function eventTimeCheckQuery(query: string, et: EventTime): string {
  const q = trimTrailingPipe(query);
  const f = `todouble(${fieldRef(et.field)})`;
  return `${q} | limit ${EVENT_TIME_CHECK_EVENTS} | extend sc_orig=_time | ${eventTimeStage(et)} | summarize events=count(), with_field=countif(isnotnull(${f})), hours=dcount(bin(_time, 1h)), orig_hours=dcount(bin(sc_orig, 1h)), first=min(_time), last=max(_time)`;
}

export interface EventTimeCheck {
  level: 'success' | 'warning' | 'danger';
  text: string;
}

const iso = (sec: number) => new Date(sec * 1000).toISOString().replace('.000Z', 'Z').replace('T', ' ');

/** Plain words for the check's one row, given the window it searched. */
export function explainEventTimeCheck(row: Record<string, unknown> | undefined, et: EventTime, earliest: number, latest: number): EventTimeCheck {
  const n = (k: string) => Number(row?.[k] ?? 0);
  const events = n('events');
  if (!row || !events) return { level: 'warning', text: 'No events in the first part of the range, so the event time could not be checked. Try a range that has data.' };
  const withField = n('with_field');
  if (!withField) return { level: 'danger', text: `None of ${events.toLocaleString()} sampled events has a numeric ${et.field}. Choose the field that holds each event's time.` };
  const first = n('first');
  const last = n('last');
  const hours = n('hours');
  const orig = n('orig_hours');
  const missing = events - withField;
  const span = `Sampled events span ${hours.toLocaleString()} hour${hours === 1 ? '' : 's'} (${iso(first)} to ${iso(last)})`;
  const was = orig < hours ? `, where the source put them in ${orig.toLocaleString()}` : '';
  const gaps = missing ? ` ${missing.toLocaleString()} of ${events.toLocaleString()} have no ${et.field} and keep their time.` : '';
  // Allow a day either side: the sample is the source's first partition.
  if (last < earliest - 86_400 || first > latest + 86_400) {
    return { level: 'danger', text: `${span}, outside the run's range. Check the unit of ${et.field}.${gaps}` };
  }
  if (hours <= 1 && events > 1) return { level: 'warning', text: `${span}${was}. Every sampled event lands in one hour; check that ${et.field} is each event's own time.${gaps}` };
  return { level: 'success', text: `${span}${was}. Each is written to its own hour.${gaps}` };
}

/** A short label for a table cell: "By day", "By hour", or "" when not known. */
export function partitionLabel(a: PartitionAdvice): string {
  if (a.layout) return a.layout.timeUnit === 'none' ? 'Not by time' : `By ${a.layout.timeUnit}`;
  if (a.securityLake) return 'By day';
  if (/Lakehouse/.test(a.summary)) return 'Indexed';
  if (/Cribl Lake/.test(a.summary)) return 'By hour';
  return '';
}


// ---- Picking the partition time field from an example event -------------------------------------

/** Reads one event from the start of the range, to list its fields. */
export function exampleEventQuery(query: string): string {
  return `${trimTrailingPipe(query)} | limit 1`;
}

export interface ExampleField {
  name: string;
  /** The value as shown (clipped). */
  value: string;
  /** Seconds since 1970 when the value is an epoch number in a plausible range, else undefined. */
  epochSeconds?: number;
  /** The unit that value was read in. */
  unit?: 's' | 'ms' | 'us' | 'ns';
}

/** An epoch number in seconds, ms, µs or ns that falls between 1990 and 2100. */
export function readEpoch(v: unknown): { seconds: number; unit: 's' | 'ms' | 'us' | 'ns' } | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{9,19}(\.\d+)?$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const [div, unit] = n > 1e17 ? [1e9, 'ns' as const] : n > 1e14 ? [1e6, 'us' as const] : n > 1e11 ? [1e3, 'ms' as const] : [1, 's' as const];
  const seconds = n / div;
  return seconds >= 631_152_000 && seconds <= 4_102_444_800 ? { seconds, unit } : undefined;
}

/** The example event's top-level fields, epoch-number ones first. Cribl's own fields (cribl_*, _raw...) are left out. */
export function exampleFields(row: Record<string, unknown> | undefined): ExampleField[] {
  if (!row) return [];
  const out: ExampleField[] = [];
  for (const [name, v] of Object.entries(row)) {
    if (name === '_time' || name === '_raw' || name.startsWith('cribl') || name.startsWith('sc_') || !/^[A-Za-z_]\w*$/.test(name)) continue;
    const text = typeof v === 'string' ? v : JSON.stringify(v);
    const e = readEpoch(v);
    out.push({ name, value: text.length > 60 ? `${text.slice(0, 57)}…` : text, epochSeconds: e?.seconds, unit: e?.unit });
  }
  return out.sort((a, b) => Number(b.epochSeconds !== undefined) - Number(a.epochSeconds !== undefined) || a.name.localeCompare(b.name));
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The Lake folder an event at this time is written to: 2023/04/28/14 (UTC, %Y/%m/%d/%H). */
export function hourPath(seconds: number): string {
  const d = new Date(seconds * 1000);
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${pad(d.getUTCHours())}`;
}

/** The day folder of the same time: 2023/04/28 (%Y/%m/%d). */
export function dayPath(seconds: number): string {
  return hourPath(seconds).split('/').slice(0, 3).join('/');
}
