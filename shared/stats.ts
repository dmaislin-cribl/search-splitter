// Live run statistics for the UI: progress, throughput, ETA, a time-range timeline and grouped
// failures. Pure functions of a run document, so they are tested without a browser.

import { leafChunks } from './chunking.js';
import type { Chunk, ChunkStatus, Run } from './types.js';

export type TimelineStatus = 'completed' | 'running' | 'pending' | 'failed' | 'canceled' | 'truncated';

export interface RunStats {
  total: number;
  completed: number;
  running: number;
  pending: number;
  failed: number;
  canceled: number;
  /** Retried at least once. */
  retried: number;
  truncated: number;
  /** 0-1. */
  fraction: number;
  events?: number;
  /** Events per minute over the run's active time so far. */
  eventsPerMinute?: number;
  /** Median duration of completed chunks. */
  typicalChunkMs?: number;
  /** Estimated time left, while the run is still running. */
  etaMs?: number;
  elapsedMs: number;
  /** Estimated length of the whole run (time so far plus time left), or its actual length once finished. */
  totalMs?: number;
}

const median = (xs: number[]): number | undefined => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function chunkEvents(c: Chunk): number | undefined {
  return c.sentCount ?? c.eventCount;
}

export function runStats(run: Run, now: number): RunStats {
  const leaves = leafChunks(run.chunks);
  const by = (s: ChunkStatus[]) => leaves.filter((c) => s.includes(c.status)).length;
  const completed = by(['completed']);
  const running = by(['running', 'launching']);
  const pending = by(['pending']);
  const failed = by(['failed']);
  const canceled = by(['canceled']);
  const total = leaves.length;

  let events: number | undefined = run.cache?.sendEvents ?? run.cache?.verifyCount;
  if (events === undefined) {
    for (const c of leaves) {
      const n = chunkEvents(c);
      if (n !== undefined) events = (events ?? 0) + n;
    }
  }

  const start = run.startedAt ?? run.createdAt;
  const end = run.finishedAt ?? now;
  const elapsedMs = Math.max(0, end - start);
  const durations = leaves
    .filter((c) => c.status === 'completed' && c.startedAt && c.completedAt)
    .map((c) => c.completedAt! - c.startedAt!);
  const typicalChunkMs = median(durations);

  let etaMs: number | undefined;
  const remaining = running + pending;
  if ((run.status === 'running' || run.status === 'paused') && remaining > 0 && typicalChunkMs !== undefined) {
    const slots = Math.max(1, run.config.concurrency);
    // Running chunks finish in about half a typical chunk on average; the rest go in waves.
    const waves = Math.ceil(pending / slots);
    etaMs = Math.round(waves * typicalChunkMs + (running ? typicalChunkMs / 2 : 0));
  }
  // Before any chunk finishes, fall back to the estimate New run made.
  if (etaMs === undefined && (run.status === 'running' || run.status === 'paused') && run.estimate?.totalSeconds !== undefined && total > 0) {
    etaMs = Math.round(run.estimate.totalSeconds * 1000 * (remaining / total));
  }
  const workingMs = run.status === 'paused' && run.pausedAt ? Math.max(0, run.pausedAt - start) : elapsedMs;
  const totalMs = etaMs !== undefined ? workingMs + etaMs : run.finishedAt ? elapsedMs : run.estimate?.totalSeconds !== undefined ? run.estimate.totalSeconds * 1000 : undefined;

  return {
    total,
    completed,
    running,
    pending,
    failed,
    canceled,
    retried: leaves.filter((c) => (c.tries ?? c.attempts) > 1).length,
    truncated: leaves.filter((c) => c.maybeTruncated).length,
    fraction: total ? completed / total : 0,
    events,
    eventsPerMinute: events !== undefined && elapsedMs > 30_000 ? Math.round((events / elapsedMs) * 60_000) : undefined,
    typicalChunkMs,
    etaMs,
    totalMs,
    elapsedMs,
  };
}

/** How serious a status is when several chunks share one timeline segment. */
const SEVERITY: Record<TimelineStatus, number> = { failed: 5, truncated: 4, running: 3, canceled: 2, pending: 1, completed: 0 };

export function timelineStatus(c: Chunk): TimelineStatus {
  if (c.status === 'completed') return c.maybeTruncated ? 'truncated' : 'completed';
  if (c.status === 'running' || c.status === 'launching') return 'running';
  if (c.status === 'failed') return 'failed';
  if (c.status === 'canceled') return 'canceled';
  return 'pending';
}

export interface Segment {
  from: number;
  to: number;
  status: TimelineStatus;
  /** Chunks the segment stands for. */
  chunks: number;
  /** Ids of the chunks, for filtering (capped). */
  ids: string[];
}

/**
 * The run's time range as at most `max` segments, each the worst status of the chunks inside it,
 * so 1,000 chunks still draw as a readable strip and a single failure is never hidden.
 */
export function timeline(run: Run, max = 120): Segment[] {
  const leaves = [...leafChunks(run.chunks)].sort((a, b) => a.earliest - b.earliest);
  if (!leaves.length) return [];
  if (leaves.length <= max) {
    return leaves.map((c) => ({ from: c.earliest, to: c.latest, status: timelineStatus(c), chunks: 1, ids: [c.id] }));
  }
  const { earliest, latest } = run.config;
  const width = (latest - earliest) / max;
  const segs: Segment[] = Array.from({ length: max }, (_, i) => ({
    from: Math.round(earliest + i * width),
    to: Math.round(earliest + (i + 1) * width),
    status: 'completed' as TimelineStatus,
    chunks: 0,
    ids: [],
  }));
  for (const c of leaves) {
    const mid = (c.earliest + c.latest) / 2;
    const seg = segs[Math.min(max - 1, Math.max(0, Math.floor((mid - earliest) / width)))];
    const st = timelineStatus(c);
    if (!seg.chunks || SEVERITY[st] > SEVERITY[seg.status]) seg.status = st;
    seg.chunks++;
    if (seg.ids.length < 50) seg.ids.push(c.id);
  }
  return segs.filter((s) => s.chunks > 0);
}

export interface FailureGroup {
  reason: string;
  chunks: string[];
}

/** Groups failed chunks by cause, stripping attempt numbers and job ids so like errors merge. */
export function failureGroups(run: Run): FailureGroup[] {
  const groups = new Map<string, string[]>();
  for (const c of leafChunks(run.chunks)) {
    if (c.status !== 'failed') continue;
    const reason = (c.error ?? 'Unknown error')
      .replace(/^Attempt \d+ failed: /, '')
      .replace(/ Retrying\.$/, '')
      .replace(/\b\d{10,}\.[A-Za-z0-9]+\b/g, '<job>')
      .trim();
    const key = reason.length > 160 ? `${reason.slice(0, 159)}…` : reason;
    groups.set(key, [...(groups.get(key) ?? []), c.id]);
  }
  return [...groups.entries()].map(([reason, chunks]) => ({ reason, chunks })).sort((a, b) => b.chunks.length - a.chunks.length);
}
