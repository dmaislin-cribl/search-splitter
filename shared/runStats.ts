// Totals for the Runs page: what each run searched, found, delivered and how it validated, kept in
// the run's summary (shared/store.ts summarize) so the page adds them up without reading every run.

import { leafChunks } from './chunking.js';
import type { DeliveryMode, Run, RunSummary } from './types.js';
import { runVerdict } from './validate.js';

export type RunVerdictKind = 'verified' | 'review' | 'unchecked' | 'no-send';

export interface RunStats {
  /** Leaf chunks, and how many finished or failed. */
  chunks: number;
  done: number;
  failed: number;
  /** Events the searches found (results kept, written or sent, per delivery). */
  found?: number;
  /** Events delivered (sent to Stream, written to a dataset, or sent from the Lake cache). */
  delivered?: number;
  dropped?: number;
  /** Events the source count matched, when the run counted the source again. */
  source?: number;
  /** Bytes and events the searches read, from job metrics; `measured` chunks reported it. */
  bytes?: number;
  scanned?: number;
  measured: number;
  /** Search time summed over finished chunks, ms. */
  searchMs: number;
  /** Seconds of data the run covers. */
  windowSec: number;
  /** Chunks re-run from Validation. */
  reruns: number;
  /** Validation outcome once the run finished. */
  verdict?: RunVerdictKind;
}

const FINISHED = new Set<Run['status']>(['completed', 'completed_with_errors', 'failed', 'canceled']);

export function runStats(run: Run): RunStats {
  const leaves = leafChunks(run.chunks);
  const s: RunStats = { chunks: leaves.length, done: 0, failed: 0, measured: 0, searchMs: 0, windowSec: Math.max(0, run.config.latest - run.config.earliest), reruns: 0 };
  const add = (k: 'found' | 'delivered' | 'dropped' | 'source' | 'bytes' | 'scanned', v: number | undefined) => {
    if (v !== undefined && Number.isFinite(v)) s[k] = (s[k] ?? 0) + v;
  };
  const d = run.config.delivery;
  for (const c of leaves) {
    if (c.status === 'completed') s.done++;
    if (c.status === 'failed') s.failed++;
    s.reruns += c.reruns ?? 0;
    add('found', c.eventCount);
    if (d === 'direct' || d === 'export') add('delivered', c.sentCount);
    add('dropped', c.droppedCount);
    add('source', c.check?.source);
    if (c.bytesRead !== undefined) { add('bytes', c.bytesRead); s.measured++; }
    add('scanned', c.eventsScanned);
    const start = c.startedAt ?? c.launchedAt;
    if (c.status === 'completed' && start && c.completedAt && c.completedAt > start) s.searchMs += c.completedAt - start;
  }
  if (d === 'lake') {
    if (run.cache?.verifyCount !== undefined) s.found = run.cache.verifyCount;
    if (run.cache?.send === 'completed' && run.cache.sendEvents !== undefined) s.delivered = run.cache.sendEvents;
  }
  if (FINISHED.has(run.status)) s.verdict = runVerdict(run).verdict;
  return s;
}

export type Period = 'day' | 'week' | 'month' | 'all';
export const PERIOD_MS: Record<Exclude<Period, 'all'>, number> = { day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000 };

export interface Totals {
  runs: number;
  /** Runs whose stats are known (older summaries may lack them until read again). */
  counted: number;
  chunks: number;
  done: number;
  failed: number;
  found: number;
  delivered: number;
  dropped: number;
  source: number;
  /** Runs that recounted the source, so `source` compares with `foundWhereCounted`. */
  sourceRuns: number;
  foundWhereCounted: number;
  bytes: number;
  scanned: number;
  measured: number;
  searchMs: number;
  windowSec: number;
  reruns: number;
  verdicts: Record<RunVerdictKind | 'running', number>;
  byDelivery: Partial<Record<DeliveryMode, { runs: number; found: number; delivered: number }>>;
  /** The slowest run by search time. */
  slowest?: { id: string; name: string; searchMs: number };
}

/** Adds up the runs created within `period` of `now`. `stats` overrides a summary's own (backfilled from the run). */
export function totals(sums: Array<Pick<RunSummary, 'id' | 'name' | 'createdAt' | 'delivery' | 'stats'>>, period: Period, now: number, stats: Map<string, RunStats> = new Map()): Totals {
  const t: Totals = {
    runs: 0, counted: 0, chunks: 0, done: 0, failed: 0, found: 0, delivered: 0, dropped: 0, source: 0, sourceRuns: 0, foundWhereCounted: 0,
    bytes: 0, scanned: 0, measured: 0, searchMs: 0, windowSec: 0, reruns: 0,
    verdicts: { verified: 0, review: 0, unchecked: 0, 'no-send': 0, running: 0 }, byDelivery: {},
  };
  const since = period === 'all' ? -Infinity : now - PERIOD_MS[period];
  for (const r of sums) {
    if (r.createdAt < since) continue;
    t.runs++;
    const s = stats.get(r.id) ?? r.stats;
    if (!s) continue;
    t.counted++;
    t.chunks += s.chunks; t.done += s.done; t.failed += s.failed;
    t.found += s.found ?? 0; t.delivered += s.delivered ?? 0; t.dropped += s.dropped ?? 0;
    if (s.source !== undefined) { t.source += s.source; t.sourceRuns++; t.foundWhereCounted += s.found ?? 0; }
    t.bytes += s.bytes ?? 0; t.scanned += s.scanned ?? 0; t.measured += s.measured;
    t.searchMs += s.searchMs; t.windowSec += s.windowSec; t.reruns += s.reruns;
    t.verdicts[s.verdict ?? 'running']++;
    const b = (t.byDelivery[r.delivery] ??= { runs: 0, found: 0, delivered: 0 });
    b.runs++; b.found += s.found ?? 0; b.delivered += s.delivered ?? 0;
    if (!t.slowest || s.searchMs > t.slowest.searchMs) t.slowest = { id: r.id, name: r.name, searchMs: s.searchMs };
  }
  return t;
}

/** Bytes as KB, MB, GB, TB (powers of 1,024, as Cribl shows them). */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`;
  const u = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

/** Seconds of data as days, hours or minutes. */
export function fmtSpan(sec: number): string {
  if (sec >= 2 * 86_400) return `${Math.round(sec / 86_400).toLocaleString()} days`;
  if (sec >= 2 * 3600) return `${Math.round(sec / 3600)} hours`;
  return `${Math.round(sec / 60)} minutes`;
}
