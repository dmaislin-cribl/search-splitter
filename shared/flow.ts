// Keeping a run moving when Cribl Search slows down. Every export, and any send that needs
// post-processing, goes through the Search coordinator, so many chunks at once can queue behind one
// node. Three engine safeguards, plus a diagnosis, all pure here (the engine calls them):
//
// * Stall detection: a running chunk whose job metrics stop moving for stallMinutes is canceled
//   and retried where that is safe (split in half if it stalls again).
// * Throughput tuning: parallel searches at a time starts at about half the run's setting and climbs one at a
//   time while events delivered per minute keep rising; when one more chunk adds less than
//   FLOW_GAIN, it steps back and holds, then probes again later.
// * Launch gap: chunks start at least launchGapSeconds apart.
// * Diagnosis: rerun one slow chunk's window as a count-only search (no export or send) and
//   compare the times, to tell a slow source from slow delivery.

import { leafChunks } from './chunking.js';
import { readOnlyQuery } from './jobs.js';
import { centralizingStages } from './optimize.js';
import { chunkQuery, trimTrailingPipe } from './query.js';
import type { Chunk, Run, RunConfig } from './types.js';

export const DEFAULT_STALL_MINUTES = 15;
export const DEFAULT_LAUNCH_GAP_SECONDS = 10;
/** How often a running chunk's job metrics are read. */
export const PROGRESS_SAMPLE_MS = 60_000;
/** A limit is measured for at least this long, and longer when chunks take longer. */
export const FLOW_MIN_WINDOW_MS = 5 * 60_000;
export const FLOW_MAX_WINDOW_MS = 30 * 60_000;
/** One more chunk at a time must raise events per minute by at least this share to be kept. */
export const FLOW_GAIN = 0.1;
/** After stepping back, hold this long before trying one more again. */
export const FLOW_HOLD_MS = 15 * 60_000;

// ---------------------------------------------------------------- stall detection

/** Records a metrics read. Any change in the counters is progress. */
export function recordProgress(c: Chunk, value: number, out: number, now: number): void {
  const prev = c.progress;
  if (!prev || value !== prev.value) c.progress = { at: now, value, out, changedAt: now };
  else c.progress = { ...prev, at: now, out };
}

/** A chunk's metrics are first read once it has run this long: most chunks finish sooner, and on
 * the server-side engine every call counts against its 25 a minute (1.3.21). */
export const PROGRESS_FIRST_MS = 2 * 60_000;

/** Whether to read this chunk's metrics now. */
export function progressDue(c: Chunk, now: number): boolean {
  if (!c.progress) return now - (c.startedAt ?? 0) >= PROGRESS_FIRST_MS;
  return now - c.progress.at >= PROGRESS_SAMPLE_MS;
}

/**
 * How many chunks the launch gap lets start now: one per gap since the last launch, so a step
 * that comes a minute after the last launch can fill every free slot (the server-side engine
 * steps about once a minute), while a busy browser engine still starts them a gap apart.
 */
export function launchAllowance(gapMs: number, lastLaunchAt: number | undefined, now: number): number {
  if (!gapMs || !lastLaunchAt) return Infinity;
  return Math.floor((now - lastLaunchAt) / gapMs);
}

/**
 * A running chunk is stalled when its metrics were read and have not changed for stallMinutes. A
 * chunk whose metrics Cribl never reports is never called stalled (the chunk timeout still applies).
 */
export function isStalled(c: Chunk, stallMinutes: number | undefined, now: number): boolean {
  if (!stallMinutes || stallMinutes <= 0 || !c.progress) return false;
  return now - c.progress.changedAt >= stallMinutes * 60_000;
}

// ---------------------------------------------------------------- throughput tuning

/** Events delivered by the run's finished chunks so far. */
export function movedEvents(run: Run): number {
  return leafChunks(run.chunks).reduce((n, c) => n + (c.status === 'completed' ? c.eventCount ?? c.sentCount ?? 0 : 0), 0);
}

/** How long to measure a limit: 1.5 × the average chunk's run time, within the min and max windows. */
export function flowWindowMs(run: Run): number {
  const done = leafChunks(run.chunks).filter((c) => c.status === 'completed' && c.startedAt && c.completedAt);
  if (!done.length) return FLOW_MIN_WINDOW_MS;
  const avg = done.reduce((n, c) => n + (c.completedAt! - c.startedAt!), 0) / done.length;
  return Math.min(FLOW_MAX_WINDOW_MS, Math.max(FLOW_MIN_WINDOW_MS, avg * 1.5));
}

export const flowStartLimit = (concurrency: number): number => Math.max(1, Math.ceil(concurrency / 2));

/**
 * Updates the run's throughput tuning and returns its limit on parallel searches at a time (never above
 * config.concurrency), plus a log line when the limit changed. `pending` = chunks are waiting to
 * launch; without them there is nothing to measure, so the window restarts.
 */
export function tuneFlow(run: Run, now: number, pending: boolean): { limit: number; message?: string } {
  const max = run.config.concurrency;
  if (!run.config.tuneConcurrency || max < 2) {
    delete run.flow;
    return { limit: max };
  }
  const moved = movedEvents(run);
  if (!run.flow) {
    run.flow = { limit: flowStartLimit(max), since: now, movedAtStart: moved, rates: {} };
    return { limit: run.flow.limit, message: `Throughput tuning: starting at ${run.flow.limit} of up to ${max} parallel searches at a time, adding one while events per minute keep rising.` };
  }
  const f = run.flow;
  if (f.limit > max) f.limit = max;
  const restart = () => {
    f.since = now;
    f.movedAtStart = moved;
  };
  if (!pending) {
    restart();
    return { limit: f.limit };
  }
  const elapsed = now - f.since;
  const finished = leafChunks(run.chunks).filter((c) => c.status === 'completed' && (c.completedAt ?? 0) > f.since).length;
  if (elapsed < flowWindowMs(run) || (finished < 2 && elapsed < FLOW_MAX_WINDOW_MS)) return { limit: f.limit };

  const L = f.limit;
  const rate = (moved - f.movedAtStart) / (elapsed / 60_000);
  f.rates[L] = rate;
  restart();
  const fmt = (n: number) => Math.round(n).toLocaleString();

  if (f.holdUntil && now < f.holdUntil) return { limit: L };
  if (f.holdUntil) {
    delete f.holdUntil;
    if (L < max) {
      delete f.rates[L + 1];
      f.limit = L + 1;
      return { limit: f.limit, message: `Throughput tuning: trying ${f.limit} parallel searches at a time again.` };
    }
    return { limit: L };
  }
  const prev = f.rates[L - 1];
  if (prev !== undefined && rate < prev * (1 + FLOW_GAIN)) {
    f.limit = L - 1;
    f.holdUntil = now + FLOW_HOLD_MS;
    return {
      limit: f.limit,
      message: `Throughput tuning: ${L} parallel searches at a time delivered ${fmt(rate)} events a minute, no more than ${L - 1} (${fmt(prev)}), so Cribl Search looks saturated (often the coordinator that every export goes through). Running ${L - 1} at a time; trying more again in ${FLOW_HOLD_MS / 60_000} minutes.`,
    };
  }
  if (L < max) {
    f.limit = L + 1;
    return { limit: f.limit, message: `Throughput tuning: ${L} at a time delivered ${fmt(rate)} events a minute${prev !== undefined ? ` (${fmt(prev)} with ${L - 1})` : ''}; trying ${L + 1}.` };
  }
  return { limit: L };
}

// ---------------------------------------------------------------- diagnosis

/** The chunk's search without its export or send, counting what it reads. Writes nothing. */
export function diagnosisQuery(config: RunConfig, runId: string, chunk?: Pick<Chunk, 'sourceJobId'>): string {
  return `${trimTrailingPipe(readOnlyQuery(chunkQuery(config, runId, `${runId}-diagnose`, chunk)).query)} | summarize events=count()`;
}

/** The finished chunk that took longest, the best one to diagnose. */
export function slowestChunk(run: Run): Chunk | undefined {
  return leafChunks(run.chunks)
    .filter((c) => c.status === 'completed' && c.startedAt && c.completedAt)
    .sort((a, b) => b.completedAt! - b.startedAt! - (a.completedAt! - a.startedAt!))[0];
}

export type DiagnosisVerdict = 'delivery' | 'source' | 'both';

export interface Diagnosis {
  runId: string;
  chunkId: string;
  jobId?: string;
  at: number;
  /** How long the chunk took in the run, and how long reading the same window took alone. */
  chunkMs: number;
  readMs: number;
  events?: number;
  verdict: DiagnosisVerdict;
  summary: string;
  advice: string[];
}

/**
 * Compares the chunk's time in the run with the time to read the same window without delivering
 * it. Reading took at most half as long: delivery (the export or send stage, which runs on the
 * coordinator for exports) is the slow part. Reading took 80% or more: the source is.
 */
export function diagnose(input: { runId: string; chunkId: string; jobId?: string; at: number; chunkMs: number; readMs: number; events?: number; delivery: RunConfig['delivery']; query?: string }): Diagnosis {
  const { chunkMs, readMs, delivery } = input;
  const share = readMs / Math.max(1, chunkMs);
  const s = (ms: number) => {
    const [n, unit] = ms < 90_000 ? [Math.max(1, Math.round(ms / 1000)), 'second'] : [Math.round(ms / 60_000), 'minute'];
    return `${n} ${unit}${n === 1 ? '' : 's'}`;
  };
  const verdict: DiagnosisVerdict = share <= 0.5 ? 'delivery' : share >= 0.8 ? 'source' : 'both';
  const gathers = centralizingStages(input.query ?? '');
  const what = delivery === 'search' ? 'keeping the results' : delivery === 'direct' ? 'sending' : 'exporting';
  const summary =
    verdict === 'delivery'
      ? `Reading the window took ${s(readMs)}; the chunk took ${s(chunkMs)}. About ${Math.round((1 - share) * 100)}% of the time went to ${what}, not to reading the data.`
      : verdict === 'source'
        ? `Reading the window alone took ${s(readMs)} of the chunk's ${s(chunkMs)}. Reading the data is the slow part, not ${what} it.`
        : `Reading the window took ${s(readMs)} of the chunk's ${s(chunkMs)}: both reading and ${what} take a real share of the time.`;
  const advice =
    verdict === 'source'
      ? [
          'Use smaller chunks, or fewer at a time if the source throttles.',
          'Filter as early as possible and keep only the fields you need (| project).',
          'For Lake and S3 datasets, check the partitioning and Dataset Intelligence so less data is scanned.',
        ]
      : [
          delivery !== 'direct'
            ? 'Every export goes through the Search coordinator. Sending to a Stream Worker Group (Direct to Stream) runs on the executors in parallel, and Stream can write to Lake or S3.'
            : gathers.length
              ? `Remove ${gathers.join(', ')} before send, or do it in Stream: it makes Cribl gather every event on the coordinator first, so one node sends them all.`
              : 'Check that the Stream Worker Group keeps up: when its HTTP Source or a destination pushes back, every send slows down.',
          'Run fewer parallel searches at a time, or turn on throughput tuning so the run finds the number that moves the most events.',
          'Start parts or other runs staggered instead of all at once.',
        ];
  return { runId: input.runId, chunkId: input.chunkId, jobId: input.jobId, at: input.at, chunkMs, readMs, events: input.events, verdict, summary, advice };
}
