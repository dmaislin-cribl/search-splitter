// Restore from DDAA, then copy (Migrate from Splunk, Splunk Cloud only).
//
// Splunk Cloud's Dynamic Data Active Archive (DDAA) keeps expired buckets where nothing can search
// them. A restore brings a date range of one index back into the index itself, for exactly 30 days.
// Splunk's docs (Admin Manual 10.8, "Store expired Splunk Cloud Platform data in a Splunk-managed
// archive") describe it only in Splunk Web: Settings › Indexes › the index › Restore › date range ›
// Check size › email › Restore. Statuses: Pending, In progress, Success, Cleared, Expired, Failed. Up
// to 24 hours. Overlapping restores are refused. It needs the indexes_edit capability.
//
// Two ways to start it:
//   app     The wizard sends the calls Splunk Web makes (DDAA_ENDPOINTS) through the app's Splunk
//           connection. UNVERIFIED: Splunk documents no API for this, and no DDAA stack was available
//           to capture Splunk Web's requests, so the paths and fields are a best guess. They live in
//           this one place (and in the provider's endpoints in Cribl, which can be edited there).
//   splunk  The user restores in Splunk Web and ticks "I requested the restore".
// Either way the run waits the same way (shared/engine/restore.ts): before any chunk it counts the
// indexes over the run's range with `| tstats count` (documented, works on any Splunk), and copies once
// the count rose above what was there when the restore was asked for and held twice. The status call,
// when the connection has it, also ends the wait on Success, Failed, Expired or Cleared.

import { encodeSpl, type SplunkConfig } from './splunk.js';

/** What a run that restores first keeps (SplunkConfig.restore). Times are epoch seconds unless noted. */
export interface RestoreConfig {
  /** The archived indexes to restore (and copy). */
  indexes: string[];
  /** Who asked Splunk: the app (Restore button) or the user, in Splunk Web. */
  via: 'app' | 'splunk';
  /** Epoch ms the restore was asked for. */
  requestedAt: number;
  /** The tstats count over the run's range when the restore was asked for. Ready means above it. */
  baseline?: number;
  /** How often the run checks Splunk, in minutes. */
  pollMinutes: number;
  /** Give up after this many hours of waiting. */
  maxWaitHours: number;
  /** The dataset that runs one SPL search (the app connection's oneshot dataset). */
  countDataset: string;
  /** The DDAA status and clear datasets, when the connection has them. */
  statusDataset?: string;
  clearDataset?: string;
  /** Splunk's email when the restore is done (app restores only). */
  email?: string;
  /** Splunk's id for each index's restore, when the Restore call returned one (for Clear). */
  restoreIds?: Record<string, string>;
}

export type RestoreStatus = 'Pending' | 'In progress' | 'Success' | 'Cleared' | 'Expired' | 'Failed';

/** Where the wait is (Run.restore). */
export interface RestoreState {
  state: 'waiting' | 'ready' | 'failed';
  /** Epoch ms the wait started. */
  since: number;
  /** Epoch ms of the next check. */
  nextAt?: number;
  countJob?: string;
  /** One status search per index, when the connection has the status call. */
  statusJobs?: Record<string, string>;
  checks: number;
  lastCount?: number;
  /** Checks in a row with the same count above the baseline. */
  stable?: number;
  /** What the status call last said, per index, and Splunk's restore id when it gave one. */
  splunk?: Record<string, RestoreStatus>;
  ids?: Record<string, string>;
  readyAt?: number;
  /** How the wait ended: the count, Splunk's status, or the user (Start copying now). */
  readyBy?: 'count' | 'status' | 'user';
  error?: string;
  alerted?: { at: number; notified?: string[]; error?: string };
  /** The 30-day warning and the Clear reminder were logged. */
  expiryWarned?: boolean;
  clearReminded?: boolean;
  /** Clear restore was sent from the run page. */
  cleared?: { at: number; error?: string };
}

export const RESTORE_KEEP_DAYS = 30;
export const RESTORE_POLL_DEFAULT = 10;
export const RESTORE_WAIT_DEFAULT = 48;
/** Splunk: "the restoration process can take up to 24 hours". */
export const RESTORE_TYPICAL_HOURS = 24;
/** Warn when this many days of the 30 are gone and the run is still copying. */
export const RESTORE_WARN_DAYS = 25;
/** Two checks in a row with the same count. */
export const RESTORE_STABLE_CHECKS = 2;

export type DdaaRole = 'ddaa_size' | 'ddaa_restore' | 'ddaa_status' | 'ddaa_clear';
export const DDAA_ROLES: DdaaRole[] = ['ddaa_size', 'ddaa_restore', 'ddaa_status', 'ddaa_clear'];

/** Arguments the DDAA endpoints take (filled per call in the KQL). */
export const DDAA_ARGS = { index: 'index', start: 'startTime', end: 'endTime', email: 'email', id: 'restoreId' } as const;

/**
 * The Splunk Web restore steps as REST calls on the search head's management port. UNVERIFIED (see
 * the top of this file): Splunk Web's index manager in Splunk Cloud runs through splunkd, so these
 * follow its index-manager path. Replace them here (and Update connection) once a capture exists.
 */
export function ddaaEndpoints(host: string) {
  const base = `${host}/services/cluster_blaster_indexes/sh_indexes_manager/\${index}/restore`;
  return [
    { role: 'ddaa_size' as const, method: 'GET' as const, url: `${base}/size?output_mode=json&earliest_time=\${startTime}&latest_time=\${endTime}`, dataField: '', note: 'Check size: how much the restore would bring back.' },
    { role: 'ddaa_restore' as const, method: 'POST_BODY' as const, url: base, body: '`output_mode=json&earliest_time=${startTime}&latest_time=${endTime}&email=${email}`', dataField: '', note: 'Restore: asks Splunk to restore the range into the index.' },
    { role: 'ddaa_status' as const, method: 'GET' as const, url: `${base}?output_mode=json&count=0`, dataField: 'entry', note: 'The index\'s restores and their status.' },
    { role: 'ddaa_clear' as const, method: 'POST_BODY' as const, url: `${base}/\${restoreId}/clear`, body: '`output_mode=json`', dataField: '', note: 'Clear: removes restored data before its 30 days end.' },
  ];
}

/** Splunk Cloud's stacks are *.splunkcloud.com (REST on 8089). */
export function isSplunkCloudHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return /\.splunkcloud\.com$/i.test(new URL(/^https?:\/\//i.test(host) ? host : `https://${host}`).hostname);
  } catch {
    return false;
  }
}

/** Splunk Web's Indexes page for the search head (same host, port 443). */
export function splunkWebIndexesUrl(host: string | undefined): string | undefined {
  if (!host) return undefined;
  try {
    const u = new URL(/^https?:\/\//i.test(host) ? host : `https://${host}`);
    return `https://${u.hostname}/en-US/manager/search/data/indexes`;
  } catch {
    return undefined;
  }
}

const splIndex = (v: string) => (/^[\w.:*-]+$/.test(v) ? v : JSON.stringify(v));
const kqlArg = (name: string, value: string) => `${name}='${value.replace(/'/g, '%27')}'`;
const ds = (id: string) => `dataset=${JSON.stringify(id)}`;

/** SPL that counts the indexes' events in the search's range from the index files: fast, no events read. */
export function restoreCountSpl(indexes: string[]): string {
  const idx = indexes.map((i) => `index=${splIndex(i)}`);
  return `| tstats count where ${idx.length > 1 ? `(${idx.join(' OR ')})` : idx[0] ?? 'index=*'}`;
}

/** The readiness count, through the oneshot dataset (time tokens filled with the run's range). */
export function restoreCountQuery(dataset: string, indexes: string[]): string {
  return `${ds(dataset)} query='${encodeSpl(restoreCountSpl(indexes)).replace(/'/g, '%27')}' startTime='{{earliest:epoch}}' endTime='{{latest:epoch}}' | summarize n=sum(tolong(count))`;
}

/** One DDAA call for one index. Time tokens are filled with the run's range. */
export function ddaaQuery(dataset: string, index: string, extra: { email?: string; restoreId?: string } = {}): string {
  const role = dataset.replace(/^.*_(ddaa_\w+)$/, '$1');
  const parts = [ds(dataset), kqlArg(DDAA_ARGS.index, index)];
  if (role !== 'ddaa_status' && role !== 'ddaa_clear') parts.push(`${DDAA_ARGS.start}='{{earliest:epoch}}'`, `${DDAA_ARGS.end}='{{latest:epoch}}'`);
  if (role === 'ddaa_restore') parts.push(kqlArg(DDAA_ARGS.email, extra.email ?? ''));
  if (role === 'ddaa_clear') parts.push(kqlArg(DDAA_ARGS.id, extra.restoreId ?? ''));
  return parts.join(' ');
}

/** Every key/value in a row, nested `entry[0].content` and flattened `content.x` alike. */
function flat(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const walk = (o: unknown, depth: number) => {
    if (!o || typeof o !== 'object' || depth > 4) return;
    if (Array.isArray(o)) { if (o.length) walk(o[0], depth + 1); return; }
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      const key = k.split('.').pop()!.toLowerCase();
      if (v && typeof v === 'object') walk(v, depth + 1);
      else if (!(key in out)) out[key] = v;
    }
  };
  walk(row, 0);
  return out;
}

const num = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number.isFinite(Number(v)) ? Number(v) : undefined);

export interface RestoreSize {
  bytes?: number;
  /** Splunk's own words, when it says something (a warning about size, say). */
  message?: string;
  /** Splunk says it is too large to restore at once. */
  tooLarge?: boolean;
}

/** The Check size answer, whatever the field names (bytes, size, size_gb, estimated_size_mb…). */
export function readRestoreSize(rows: Record<string, unknown>[]): RestoreSize | undefined {
  for (const r of rows) {
    const f = flat(r);
    let bytes: number | undefined;
    for (const [k, v] of Object.entries(f)) {
      const n = num(v);
      if (n === undefined || !/(byte|size)/.test(k)) continue;
      bytes = /gb\b|_gb|gb$/.test(k) ? n * 1024 ** 3 : /mb\b|_mb|mb$/.test(k) ? n * 1024 ** 2 : /kb\b|_kb|kb$/.test(k) ? n * 1024 : n;
      break;
    }
    const message = [f.message, f.warning, f.text, f.error].find((v) => typeof v === 'string' && v.trim()) as string | undefined;
    const tooLarge = [f.too_large, f.toolarge, f.exceeds_limit, f.exceeded].some((v) => v === true || v === 'true' || v === 1 || v === '1') || (!!message && /too large|exceed/i.test(message));
    if (bytes !== undefined || message) return { ...(bytes !== undefined ? { bytes } : {}), ...(message ? { message } : {}), ...(tooLarge ? { tooLarge } : {}) };
  }
  return undefined;
}

/** Splunk's status words, from any casing or spelling (in_progress, INPROGRESS, Succeeded…). */
export function normalizeRestoreStatus(v: unknown): RestoreStatus | undefined {
  const s = String(v ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  if (!s) return undefined;
  if (/^(pending|queued|requested|scheduled)$/.test(s)) return 'Pending';
  if (/^(inprogress|running|restoring|started)$/.test(s)) return 'In progress';
  if (/^(success|succeeded|successful|complete|completed|done|restored)$/.test(s)) return 'Success';
  if (/^(cleared|clearing|deleted|removed)$/.test(s)) return 'Cleared';
  if (/^expired$/.test(s)) return 'Expired';
  if (/^(failed|failure|error|canceled|cancelled)$/.test(s)) return 'Failed';
  return undefined;
}

export interface RestoreEntry {
  status?: RestoreStatus;
  id?: string;
  earliest?: number;
  latest?: number;
}

/** A Restore or status answer: one entry per restore, with its status, id and range when given. */
export function readRestores(rows: Record<string, unknown>[]): RestoreEntry[] {
  const out: RestoreEntry[] = [];
  for (const r of rows) {
    const f = flat(r);
    const status = normalizeRestoreStatus(f.status ?? f.state ?? f.restore_status ?? f.restorestatus);
    const idv = f.restore_id ?? f.restoreid ?? f.id ?? f.name ?? f.sid;
    const id = typeof idv === 'string' || typeof idv === 'number' ? String(idv) : undefined;
    const time = (v: unknown) => { const n = num(v); if (n !== undefined) return n > 1e12 ? Math.floor(n / 1000) : n; const ms = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined; };
    const earliest = time(f.earliest_time ?? f.earliest ?? f.start_time ?? f.start);
    const latest = time(f.latest_time ?? f.latest ?? f.end_time ?? f.end);
    if (status || id) out.push({ ...(status ? { status } : {}), ...(id ? { id } : {}), ...(earliest !== undefined ? { earliest } : {}), ...(latest !== undefined ? { latest } : {}) });
  }
  return out;
}

/** The status that matters for the run's range: the entry covering it, else the newest one listed. */
export function statusForRange(entries: RestoreEntry[], earliest: number, latest: number): RestoreEntry | undefined {
  const covering = entries.filter((e) => e.earliest !== undefined && e.latest !== undefined && e.earliest < latest && e.latest > earliest);
  return covering[covering.length - 1] ?? entries[entries.length - 1];
}

/** Ready: the count rose above the baseline and held for RESTORE_STABLE_CHECKS checks. */
export function countSaysReady(baseline: number, prev: number | undefined, count: number, stable: number): { ready: boolean; stable: number } {
  if (count <= baseline) return { ready: false, stable: 0 };
  const next = prev === count ? stable + 1 : 1;
  return { ready: next >= RESTORE_STABLE_CHECKS, stable: next };
}

/** When restored data goes away: 30 days after it became searchable (or was asked for, as a floor). */
export function restoreExpiresAt(readyAtMs: number): number {
  return readyAtMs + RESTORE_KEEP_DAYS * 86_400_000;
}

/** Another run already asked to restore some of these indexes over an overlapping range in the last 30
 * days. Splunk refuses an overlapping restore, so the second one isn't needed (or won't start). */
export interface RestoreOverlap {
  runId: string;
  runName: string;
  indexes: string[];
  requestedAt: number;
}

export function overlappingRestores(
  runs: Array<{ id: string; name: string; earliest: number; latest: number; restore?: { indexes: string[]; requestedAt: number } }>,
  indexes: string[],
  earliest: number,
  latest: number,
  nowMs: number,
  exceptId?: string,
): RestoreOverlap[] {
  const out: RestoreOverlap[] = [];
  for (const r of runs) {
    const rc = r.restore;
    if (!rc || r.id === exceptId) continue;
    if (nowMs - rc.requestedAt > RESTORE_KEEP_DAYS * 86_400_000) continue;
    if (!(r.earliest < latest && r.latest > earliest)) continue;
    const shared = rc.indexes.filter((i) => indexes.includes(i));
    if (shared.length) out.push({ runId: r.id, runName: r.name, indexes: shared, requestedAt: rc.requestedAt });
  }
  return out;
}

/** Problems before a restore run can start (validateSetup). */
export function restoreProblems(s: SplunkConfig, range: { earliest: number; latest: number }, nowMs: number): string[] {
  const rc = s.restore;
  if (!rc) return [];
  const out: string[] = [];
  if (!rc.indexes.length) out.push('Restore from DDAA: pick the archived indexes to restore (What to copy).');
  if (!rc.requestedAt) out.push('Restore from DDAA: press Restore in the walkthrough, or restore in Splunk Web and tick "I requested the restore".');
  if (!rc.countDataset) out.push('Restore from DDAA: connect to Splunk first, so the run can check when the restore is done.');
  if (range.latest * 1000 > nowMs) out.push('Restore from DDAA: archived data is in the past, so end the time range before now.');
  if (!(rc.pollMinutes >= 1)) out.push('Restore from DDAA: check Splunk at least every 1 minute or more.');
  if (!(rc.maxWaitHours >= 1)) out.push('Restore from DDAA: wait at least 1 hour for the restore.');
  return out;
}

/** The indexes in an SPL search (index=x, index="x"), for own-SPL runs. */
export function indexesInSpl(spl: string): string[] {
  const out: string[] = [];
  for (const m of spl.matchAll(/\bindex\s*=\s*(?:"([^"]+)"|([\w.:*-]+))/gi)) {
    const v = m[1] ?? m[2];
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

export const formatBytes = (b: number) => {
  const u = ['bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${i ? v.toFixed(v >= 10 ? 0 : 1) : Math.round(v)} ${u[i]}`;
};
