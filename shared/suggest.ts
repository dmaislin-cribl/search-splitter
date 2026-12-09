// Suggests a chunk size from the total time range, and from an event count when one is available.

import type { ChunkUnit } from './chunking.js';
import { countChunks } from './chunking.js';

export interface SuggestInput {
  earliest: number;
  latest: number;
  /** Rows a single search may return. 0 means no limit is known. */
  rowLimit: number;
  maxChunks: number;
  maxConcurrency: number;
  /** Events the query matches over the whole range, if a count search ran (or was estimated from samples). */
  estimatedEvents?: number;
  /** Whether the row limit can cut events off for this delivery (shared/limits.ts). Defaults to true. */
  rowBound?: boolean;
  /** Busiest sampled slice divided by the average one (1 = even traffic). Shrinks chunks for row-bound runs. */
  peakFactor?: number;
  /** Seconds of searching per second of data, measured by the count or sample searches. */
  searchCost?: number;
  /** How much slower a chunk that writes (export, send) is than a count. */
  writeFactor?: number;
  /** Aim for each chunk's search to take about this long. */
  targetSearchSeconds?: number;
  /** A chunk is canceled after this long; chunks are sized to need at most half of it. */
  timeoutSeconds?: number;
  /** Most events the busiest chunk should hold, so a failed chunk never redoes a huge search, however
   * high the results limit is. Defaults to RETRY_EVENTS. */
  retryEvents?: number;
  /** The source is partitioned by this many seconds of time (a day = 86400, shared/partitions.ts).
   * A shorter chunk still lists and reads the whole partition, so chunks grow to it when no row or
   * timeout limit stops them. */
  partitionSeconds?: number;
  /** Share of the row limit the busiest chunk may fill. Defaults to ROW_LIMIT_HEADROOM. */
  rowShare?: number;
  /** The data source's own limit per request (RunConfig.sourceLimit, e.g. an API that returns at most
   * 3,000 events per call and can't page). It cuts events off whatever the delivery, so the busiest
   * chunk is kept at rowShare of it too. */
  sourceLimit?: number;
}

export type LimitedBy = 'rows' | 'source' | 'retry' | 'time' | 'timeout' | 'range' | 'maxChunks' | 'partition';

export interface Suggestion {
  amount: number;
  unit: ChunkUnit;
  seconds: number;
  chunks: number;
  concurrency: number;
  /** Expected events per chunk, when the count is known. */
  perChunk?: number;
  /** Expected search time of one chunk, in seconds, when the search cost is known. */
  chunkSearchSeconds?: number;
  /** Expected time for the whole run at the suggested concurrency, in seconds. */
  totalSeconds?: number;
  /** Data seconds processed per wall-clock second at the suggested concurrency. */
  replaySpeed?: number;
  /** Which limit set the size. */
  limitedBy: LimitedBy;
  /** Chunks the ideal size would need, when that is more than the maximum chunks per run. */
  neededChunks?: number;
  /** Set when no chunk size can meet the limits (for example Search only over far too many events). */
  problem?: string;
  /** Set when chunks stay shorter than the source's partitions, so several chunks read the same objects. */
  partitionNote?: string;
  reason: string;
}

/** Chunk sizes people recognize, smallest first. */
export const NICE_SIZES: { amount: number; unit: ChunkUnit; seconds: number }[] = [
  [1, 'minutes'], [5, 'minutes'], [10, 'minutes'], [15, 'minutes'], [30, 'minutes'],
  [1, 'hours'], [2, 'hours'], [3, 'hours'], [4, 'hours'], [6, 'hours'], [12, 'hours'],
  [1, 'days'], [2, 'days'], [7, 'days'],
].map(([amount, unit]) => ({
  amount: amount as number,
  unit: unit as ChunkUnit,
  seconds: (amount as number) * { minutes: 60, hours: 3600, days: 86400 }[unit as ChunkUnit],
}));

/** Without a count, aim for about this many chunks: small enough to retry cheaply, few enough to finish soon. */
export const TARGET_CHUNKS = 24;
/** With a count, fill each chunk to at most this share of the row limit, to absorb uneven traffic. */
export const ROW_LIMIT_HEADROOM = 0.5;

/** By default the busiest chunk holds at most this many events, so retrying one stays cheap even when
 * the results limit allows 10,000,000. */
export const RETRY_EVENTS = 1_000_000;

/** Default target for one chunk's search: long enough to be efficient, short enough to retry cheaply. */
export const TARGET_SEARCH_SECONDS = 600;
/** Writing (export, send) costs more than counting; assume this until a real chunk is measured. */
export const DEFAULT_WRITE_FACTOR = 2;

const fmtDur = (sec: number): string => {
  if (sec < 1.5) return '1 second';
  if (sec < 90) return `${Math.round(sec)} seconds`;
  if (sec < 5400) return `${Math.round(sec / 60)} minutes`;
  if (sec < 172_800) return `${Math.round(sec / 3600)} hours`;
  return `${Math.round(sec / 86_400)} days`;
};
const sizeLabel = (p: { amount: number; unit: ChunkUnit }) => `${p.amount} ${p.amount === 1 ? p.unit.slice(0, -1) : p.unit}`;
/** "10-minute", for "10-minute chunks". */
export const sizeAdjective = (p: { amount: number; unit: ChunkUnit }) => `${p.amount}-${p.unit.slice(0, -1)}`;

export function suggestChunking(input: SuggestInput): Suggestion | undefined {
  const range = input.latest - input.earliest;
  if (!(range > 0)) return undefined;

  const counted = input.estimatedEvents !== undefined && input.estimatedEvents > 0;
  const rate = counted ? input.estimatedEvents! / range : 0; // events per second of data
  const rowBound = input.rowBound ?? true;
  const peak = Math.max(1, input.peakFactor ?? 1);
  const cost = input.searchCost && input.searchCost > 0 ? input.searchCost * Math.max(1, input.writeFactor ?? 1) : undefined;
  const target = input.targetSearchSeconds ?? TARGET_SEARCH_SECONDS;

  // The largest chunk (in seconds of data) each limit allows; the smallest wins.
  const limits: { by: LimitedBy; seconds: number }[] = [];
  const rowShare = input.rowShare ?? ROW_LIMIT_HEADROOM;
  const retryEvents = input.retryEvents ?? RETRY_EVENTS;
  if (counted && rowBound && input.rowLimit > 0) limits.push({ by: 'rows', seconds: (input.rowLimit * rowShare) / (rate * peak) });
  const srcLimit = input.sourceLimit && input.sourceLimit > 0 ? input.sourceLimit : 0;
  if (counted && srcLimit) limits.push({ by: 'source', seconds: (srcLimit * rowShare) / (rate * peak) });
  if (counted && retryEvents > 0) limits.push({ by: 'retry', seconds: retryEvents / (rate * peak) });
  if (cost) limits.push({ by: 'time', seconds: target / cost });
  if (cost && input.timeoutSeconds) limits.push({ by: 'timeout', seconds: (input.timeoutSeconds * 0.5) / cost });
  if (!limits.length) limits.push({ by: 'range', seconds: range / TARGET_CHUNKS });
  const tightest = limits.reduce((a, b) => (b.seconds < a.seconds ? b : a));
  let limitedBy: LimitedBy = tightest.by;
  const ideal = tightest.seconds;

  // Largest recognizable size that is no bigger than the ideal (never below one minute).
  let pick = NICE_SIZES[0];
  for (const sz of NICE_SIZES) if (sz.seconds <= ideal) pick = sz;
  // Never suggest a chunk longer than the range itself.
  while (pick !== NICE_SIZES[0] && pick.seconds > range) pick = NICE_SIZES[NICE_SIZES.indexOf(pick) - 1];

  let problem: string | undefined;
  if (ideal < NICE_SIZES[0].seconds) {
    if (tightest.by === 'source') {
      problem = `Even 1-minute chunks would average about ${Math.round(rate * 60).toLocaleString()} events, more than the data source's ${srcLimit.toLocaleString()} per request allows. Narrow the query so the API returns less per call.`;
    } else if (tightest.by === 'rows') {
      problem = `Even 1-minute chunks would average about ${Math.round(rate * 60).toLocaleString()} events, more than the ${input.rowLimit.toLocaleString()}-row limit allows. Summarize the data, or export it to a dataset instead of keeping the results in Search.`;
    } else if (tightest.by === 'timeout') {
      problem = `Even 1-minute chunks would take about ${fmtDur(60 * cost!)} to search, close to the ${fmtDur(input.timeoutSeconds!)} chunk timeout. Narrow the query or raise "Cancel a chunk after".`;
    }
  }

  // Too many chunks: grow the size, but never past what the row limit or the timeout allows.
  const ceiling = Math.min(...limits.filter((l) => l.by === 'rows' || l.by === 'source' || l.by === 'timeout').map((l) => l.seconds), Infinity);
  let chunks = countChunks(input.earliest, input.latest, pick.seconds);
  let neededChunks: number | undefined;
  if (chunks > input.maxChunks) {
    neededChunks = chunks;
    while (chunks > input.maxChunks && pick !== NICE_SIZES[NICE_SIZES.length - 1]) {
      const next = NICE_SIZES[NICE_SIZES.indexOf(pick) + 1];
      // Rows: auto-split can still break up chunks, as before. Timeout: never risk a canceled chunk.
      if (limits.some((l) => l.by === 'timeout' || l.by === 'source') && next.seconds > ceiling) break;
      pick = next;
      chunks = countChunks(input.earliest, input.latest, pick.seconds);
      limitedBy = 'maxChunks';
    }
    neededChunks = chunks > input.maxChunks ? chunks : undefined;
  }

  // A source partitioned by day: shorter chunks each list (and read) the whole day.
  let partitionNote: string | undefined;
  const part = input.partitionSeconds;
  if (part && pick.seconds < part && range >= part) {
    const blocker = limits.find((l) => (l.by === 'rows' || l.by === 'source' || l.by === 'timeout') && l.seconds < part);
    const whole = NICE_SIZES.find((s) => s.seconds === part);
    if (!blocker && whole && countChunks(input.earliest, input.latest, whole.seconds) <= input.maxChunks) {
      pick = whole;
      chunks = countChunks(input.earliest, input.latest, pick.seconds);
      limitedBy = 'partition';
    } else {
      const unit = part === 86_400 ? 'day' : fmtDur(part);
      partitionNote = `The source is partitioned by ${unit}, so each ${sizeAdjective(pick)} chunk lists that whole ${unit} of objects: about ${Math.round(part / pick.seconds)} chunks read the same objects.`;
    }
  }

  const chunkSearchSeconds = cost ? pick.seconds * cost : undefined;
  // Long runs use every allowed slot; short ones stay gentle on Cribl Search.
  const gentle = Math.max(1, Math.min(4, input.maxConcurrency, chunks));
  const longRun = chunkSearchSeconds !== undefined && (Math.ceil(chunks / gentle) * chunkSearchSeconds) > 86_400;
  const concurrency = longRun ? Math.max(1, Math.min(input.maxConcurrency, chunks)) : gentle;
  const totalSeconds = chunkSearchSeconds !== undefined ? Math.ceil(chunks / concurrency) * chunkSearchSeconds : undefined;
  const replaySpeed = cost ? concurrency / cost : undefined;
  const perChunk = counted ? Math.ceil(rate * pick.seconds) : undefined;
  const label = sizeAdjective(pick);

  const parts: string[] = [];
  if (counted) parts.push(`About ${input.estimatedEvents!.toLocaleString()} events match, so ${label} chunks average ${perChunk!.toLocaleString()} events.`);
  else if (input.estimatedEvents === 0) parts.push(`No events matched, so ${label} chunks keep the run short.`);
  if (limitedBy === 'rows') parts.push(`That keeps each chunk at ${rowShare === 0.5 ? 'half' : `${Math.round(rowShare * 100)}% of`} the ${input.rowLimit.toLocaleString()}-row limit${peak > 1.2 ? `, allowing for busy periods ${peak.toFixed(1)}× the average` : ''}.`);
  if (limitedBy === 'source') parts.push(`That keeps each chunk at ${rowShare === 0.5 ? 'half' : `${Math.round(rowShare * 100)}% of`} the data source's ${srcLimit.toLocaleString()} events per request${peak > 1.2 ? `, allowing for busy periods ${peak.toFixed(1)}× the average` : ''}, so the API doesn't cut chunks off.`);
  if (limitedBy === 'retry') parts.push(`That keeps the busiest chunk under about ${retryEvents.toLocaleString()} events, so a failed chunk redoes at most that much${rowBound && input.rowLimit > retryEvents ? `, even though the ${input.rowLimit.toLocaleString()} results limit would allow bigger chunks` : ''}.`);
  if (limitedBy === 'time') parts.push(`Each chunk should take about ${fmtDur(chunkSearchSeconds!)} to search.`);
  if (limitedBy === 'timeout') parts.push(`Each chunk should take about ${fmtDur(chunkSearchSeconds!)}, half the chunk timeout.`);
  if (limitedBy === 'range') parts.push(`${label} chunks split the range into about ${TARGET_CHUNKS} searches.`);
  if (limitedBy === 'partition') parts.push(`The source is partitioned by day, so ${label} chunks read each day's objects once instead of listing the whole day for every shorter chunk.`);
  if (partitionNote) parts.push(partitionNote);
  if (limitedBy === 'maxChunks') parts.push(`Larger than ideal to stay within ${input.maxChunks.toLocaleString()} chunks${chunkSearchSeconds ? `; each should take about ${fmtDur(chunkSearchSeconds)}` : ''}.${rowBound ? ' Auto-split can break up chunks that still hit the limit.' : ''}`);
  if (totalSeconds !== undefined) parts.push(`With ${concurrency} at a time the run should take about ${fmtDur(totalSeconds)}.`);
  if (neededChunks) parts.push(`It needs about ${neededChunks.toLocaleString()} chunks, more than the ${input.maxChunks.toLocaleString()} allowed per run. Split it into several runs (for example ${Math.ceil(neededChunks / input.maxChunks)} runs over consecutive parts of the range), raise "Maximum chunks per run" in Settings, or narrow the query.`);

  return { amount: pick.amount, unit: pick.unit, seconds: pick.seconds, chunks, concurrency, perChunk, chunkSearchSeconds, totalSeconds, replaySpeed, limitedBy, neededChunks, problem, partitionNote, reason: parts.join(' ') };
}

// ---- Estimating from samples -----------------------------------------------------------------

/** Ranges up to this long are counted in full; longer ones are sampled. */
export const FULL_COUNT_MAX_SECONDS = 86_400;
export const SAMPLE_COUNT = 6;
export const SAMPLE_SECONDS = 600;

/** `count` short windows spread evenly across the range (centred in equal parts), so busy and quiet
 * periods are both represented. Each is at most `sliceSeconds` long. */
export function sampleWindows(earliest: number, latest: number, count = SAMPLE_COUNT, sliceSeconds = SAMPLE_SECONDS): { earliest: number; latest: number }[] {
  const range = latest - earliest;
  if (!(range > 0) || count < 1) return [];
  const part = range / count;
  const len = Math.max(1, Math.min(sliceSeconds, Math.floor(part)));
  return Array.from({ length: count }, (_, i) => {
    const start = Math.floor(earliest + part * i + (part - len) / 2);
    return { earliest: start, latest: start + len };
  });
}

export interface Sample {
  /** Seconds of data the sample covered. */
  seconds: number;
  events: number;
  /** Total _raw length, when the query keeps _raw. */
  bytes?: number;
  /** How long the sample search took to run. */
  searchSeconds?: number;
}

export interface Estimate {
  /** Matching events per second of data. */
  rate: number;
  /** Estimated events over the whole range. */
  events: number;
  /** Estimated bytes of _raw over the whole range. */
  bytes?: number;
  /** Busiest sample's rate divided by the average rate. */
  peak: number;
  /** Seconds of searching per second of data. */
  cost?: number;
  /** Share of the range the samples covered (1 for a full count). */
  coverage: number;
}

/** Scales sample counts up to the whole range: rate = events / seconds sampled, total = rate × range. */
export function estimateFromSamples(samples: Sample[], rangeSeconds: number): Estimate | undefined {
  const ok = samples.filter((x) => x.seconds > 0 && Number.isFinite(x.events));
  if (!ok.length || !(rangeSeconds > 0)) return undefined;
  const seconds = ok.reduce((a, x) => a + x.seconds, 0);
  const events = ok.reduce((a, x) => a + x.events, 0);
  const rate = events / seconds;
  const peak = rate > 0 ? Math.max(...ok.map((x) => x.events / x.seconds)) / rate : 1;
  const sized = ok.filter((x) => x.bytes !== undefined && x.bytes > 0);
  const sizedEvents = sized.reduce((a, x) => a + x.events, 0);
  const bytesPerEvent = sizedEvents ? sized.reduce((a, x) => a + x.bytes!, 0) / sizedEvents : undefined;
  const timed = ok.filter((x) => x.searchSeconds !== undefined && x.searchSeconds >= 0);
  const cost = timed.length ? timed.reduce((a, x) => a + x.searchSeconds!, 0) / timed.reduce((a, x) => a + x.seconds, 0) : undefined;
  const total = Math.round(rate * rangeSeconds);
  return {
    rate,
    events: total,
    bytes: bytesPerEvent !== undefined ? Math.round(total * bytesPerEvent) : undefined,
    peak: Math.max(1, peak),
    cost,
    coverage: Math.min(1, seconds / rangeSeconds),
  };
}

/** 1536 -> "1.5 KB", using powers of 1024. */
export function fmtBytes(n: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

// ---- Chunk options -------------------------------------------------------------------------------

export type ChunkOption = {
  amount: number;
  unit: ChunkUnit;
  seconds: number;
  label: string;
  chunks: number;
  perChunk?: number;
  chunkSearchSeconds?: number;
  totalSeconds?: number;
  /** Plain-language outcome, e.g. "Safe", "Over the row limit". */
  verdict: 'recommended' | 'ok' | 'slow' | 'risky' | 'blocked';
  note: string;
};

/**
 * Several chunk sizes around the recommendation (two smaller, two larger), with what to expect from
 * each, so the trade-off is visible: more, smaller chunks retry cheaply and stay under limits; fewer,
 * larger ones finish with less overhead but risk the row limit or the chunk timeout.
 */
export function chunkOptions(input: SuggestInput, concurrency: number, recommended?: Suggestion): ChunkOption[] {
  const range = input.latest - input.earliest;
  if (!(range > 0)) return [];
  const rec = recommended ?? suggestChunking(input);
  if (!rec) return [];
  const idx = NICE_SIZES.findIndex((sz) => sz.seconds === rec.seconds);
  const out: ChunkOption[] = [];
  for (let i = Math.max(0, idx - 2); i <= Math.min(NICE_SIZES.length - 1, idx + 2); i++) {
    const sz = NICE_SIZES[i];
    if (sz.seconds > range && i !== idx) continue;
    out.push(evaluateChunkSize(input, sz, concurrency, rec));
  }
  return out;
}

/**
 * What to expect from one chunk size (any size, not only the recognizable ones), judged against the
 * recommendation: searches, events and time per chunk, the whole run, a verdict and a note.
 */
export function evaluateChunkSize(
  input: SuggestInput,
  size: { amount: number; unit: ChunkUnit; seconds: number },
  concurrency: number,
  rec: Suggestion,
): ChunkOption {
  const range = input.latest - input.earliest;
  const counted = input.estimatedEvents !== undefined && input.estimatedEvents > 0;
  const rate = counted && range > 0 ? input.estimatedEvents! / range : 0;
  const peak = Math.max(1, input.peakFactor ?? 1);
  const cost = input.searchCost && input.searchCost > 0 ? input.searchCost * Math.max(1, input.writeFactor ?? 1) : undefined;
  const rowBound = input.rowBound ?? true;
  const sec = size.seconds;
  const chunks = countChunks(input.earliest, input.latest, sec);
  const perChunk = counted ? Math.ceil(rate * sec) : undefined;
  const chunkSearchSeconds = cost ? sec * cost : undefined;
  const slots = Math.max(1, Math.min(concurrency, chunks));
  const totalSeconds = chunkSearchSeconds !== undefined ? Math.ceil(chunks / slots) * chunkSearchSeconds : undefined;
  let verdict: ChunkOption['verdict'] = sec === rec.seconds ? 'recommended' : 'ok';
  const notes: string[] = [];
  if (chunks > input.maxChunks) {
    verdict = 'blocked';
    notes.push(`More than the ${input.maxChunks.toLocaleString()} chunks allowed per run`);
  }
  if (rowBound && input.rowLimit > 0 && perChunk !== undefined && perChunk * peak >= input.rowLimit) {
    if (verdict !== 'blocked') verdict = 'risky';
    notes.push('Busy periods will reach the row limit and may be cut off');
  }
  if (input.sourceLimit && perChunk !== undefined && perChunk * peak >= input.sourceLimit) {
    if (verdict !== 'blocked') verdict = 'risky';
    notes.push(`Busy periods will reach the data source's ${input.sourceLimit.toLocaleString()} per request and be cut off`);
  }
  if (input.timeoutSeconds && chunkSearchSeconds !== undefined && chunkSearchSeconds > input.timeoutSeconds * 0.8) {
    if (verdict !== 'blocked') verdict = 'risky';
    notes.push('Chunks may be canceled by the chunk timeout');
  }
  if (verdict === 'ok' && sec < rec.seconds) notes.push('More searches; each failure costs less to retry');
  if (verdict === 'ok' && sec > rec.seconds) {
    if (chunkSearchSeconds !== undefined && chunkSearchSeconds > (input.targetSearchSeconds ?? TARGET_SEARCH_SECONDS) * 2) {
      verdict = 'slow';
      notes.push('Long searches; a failure means redoing a lot');
    } else notes.push('Fewer searches, less overhead');
  }
  if (verdict === 'recommended' && !notes.length) notes.push('Best balance of the limits');
  return { amount: size.amount, unit: size.unit, seconds: sec, label: sizeLabel(size), chunks, perChunk, chunkSearchSeconds, totalSeconds, verdict, note: notes.join('. ') + '.' };
}

/**
 * Plain sentences for the estimate box about the size actually chosen: what each chunk holds and
 * takes, the whole run, the risks, and how it compares with the recommendation.
 */
export function describeChunkSize(input: SuggestInput, option: ChunkOption, concurrency: number, rec: Suggestion): string[] {
  const lines: string[] = [];
  const adj = sizeAdjective(option);
  const limit = input.rowLimit;
  const rowBound = (input.rowBound ?? true) && limit > 0;
  const peak = Math.max(1, input.peakFactor ?? 1);
  if (option.perChunk !== undefined) {
    let s = `${adj} chunks average ${option.perChunk.toLocaleString()} events each`;
    if (rowBound) {
      const share = option.perChunk / limit;
      const busy = Math.round(option.perChunk * peak);
      s += share >= 1
        ? `, more than the ${limit.toLocaleString()}-row limit, so most chunks will be cut off at ${limit.toLocaleString()}.`
        : busy >= limit
          ? ` (${Math.round(share * 100)}% of the ${limit.toLocaleString()}-row limit), but busy periods reach about ${busy.toLocaleString()} and will be cut off.`
          : ` (${Math.round(share * 100)}% of the ${limit.toLocaleString()}-row limit${peak > 1.2 ? `; busy periods about ${busy.toLocaleString()}` : ''}).`;
    } else s += '.';
    lines.push(s);
  } else if (input.estimatedEvents === 0) {
    lines.push('No events matched, so every chunk should finish quickly.');
  }
  const src = input.sourceLimit;
  if (src && option.perChunk !== undefined) {
    const busy = Math.round(option.perChunk * peak);
    lines.push(option.perChunk >= src
      ? `That is more than the data source's ${src.toLocaleString()} events per request, so the API will cut most chunks off.`
      : busy >= src
        ? `Busy periods reach about ${busy.toLocaleString()}, over the data source's ${src.toLocaleString()} per request, so those chunks will be cut off.`
        : `The busiest chunk stays under the data source's ${src.toLocaleString()} per request (about ${busy.toLocaleString()}).`);
  }
  if (option.chunkSearchSeconds !== undefined) {
    const timeout = input.timeoutSeconds;
    lines.push(`Each search should take about ${fmtDur(option.chunkSearchSeconds)}${timeout ? ` (chunks are canceled after ${fmtDur(timeout)})` : ''}. With ${concurrency} at a time the run should take about ${fmtDur(option.totalSeconds!)}.`);
  }
  if (option.chunks > input.maxChunks) {
    lines.push(`That is ${option.chunks.toLocaleString()} chunks, more than the ${input.maxChunks.toLocaleString()} allowed per run, so the run can't start. Choose a larger size, or split the range into several runs.`);
  }
  if (option.verdict !== 'recommended') {
    const recAdj = sizeAdjective(rec);
    const cmp =
      option.seconds < rec.seconds
        ? `${Math.round(option.chunks / Math.max(1, rec.chunks) * 10) / 10}× as many searches as the recommended ${recAdj} chunks (${rec.chunks.toLocaleString()}); each is smaller and cheaper to retry, but there is more overhead.`
        : `${rec.chunks.toLocaleString()} searches with the recommended ${recAdj} chunks, against ${option.chunks.toLocaleString()} now; fewer searches finish with less overhead, but a failed chunk redoes more.`;
    lines.push(cmp);
  }
  return lines;
}

/** The next recognizable chunk size smaller (-1) or larger (+1) than `seconds`. */
export function stepChunkSize(seconds: number, dir: -1 | 1): { amount: number; unit: ChunkUnit; seconds: number } {
  if (dir > 0) return NICE_SIZES.find((sz) => sz.seconds > seconds) ?? NICE_SIZES[NICE_SIZES.length - 1];
  return [...NICE_SIZES].reverse().find((sz) => sz.seconds < seconds) ?? NICE_SIZES[0];
}

export { fmtDur as fmtEstimate };

// ---- Presets ------------------------------------------------------------------------------------

export type PresetId = 'safer' | 'balanced' | 'faster';

export interface ChunkPreset {
  id: PresetId;
  title: string;
  /** One sentence on what this choice trades. */
  blurb: string;
  suggestion: Suggestion;
}

const PRESET_TUNING: Record<PresetId, { retry: number; target: number; rowShare: number }> = {
  safer: { retry: 0.25, target: 0.25, rowShare: 0.25 },
  balanced: { retry: 1, target: 1, rowShare: ROW_LIMIT_HEADROOM },
  faster: { retry: 4, target: 3, rowShare: 0.8 },
};

/**
 * Three recommended sizes: Safer (small chunks, cheap retries), Balanced (the default) and Faster
 * (fewer, bigger searches, still inside the row limit and half the timeout). A preset that lands on
 * the same size as Balanced moves one size smaller or larger when that is still safe, or is left out.
 */
export function chunkPresets(input: SuggestInput): ChunkPreset[] {
  const tune = (id: PresetId): SuggestInput => {
    const t = PRESET_TUNING[id];
    return {
      ...input,
      retryEvents: (input.retryEvents ?? RETRY_EVENTS) * t.retry,
      targetSearchSeconds: (input.targetSearchSeconds ?? TARGET_SEARCH_SECONDS) * t.target,
      rowShare: t.rowShare,
    };
  };
  const balanced = suggestChunking(input);
  if (!balanced) return [];
  const out: ChunkPreset[] = [];
  const range = input.latest - input.earliest;
  const nudge = (id: 'safer' | 'faster', s: Suggestion | undefined): Suggestion | undefined => {
    if (!s) return undefined;
    if (id === 'safer' ? s.seconds < balanced.seconds : s.seconds > balanced.seconds) return s;
    const step = stepChunkSize(balanced.seconds, id === 'safer' ? -1 : 1);
    if (step.seconds === balanced.seconds || step.seconds > range) return undefined;
    const o = evaluateChunkSize(tune(id), step, balanced.concurrency, balanced);
    if (o.verdict === 'blocked' || o.verdict === 'risky') return undefined;
    return { ...s, amount: step.amount, unit: step.unit, seconds: step.seconds, chunks: o.chunks, perChunk: o.perChunk, chunkSearchSeconds: o.chunkSearchSeconds, totalSeconds: o.totalSeconds, reason: `${sizeAdjective(step)} chunks, one size ${id === 'safer' ? 'smaller' : 'larger'} than Balanced (${sizeAdjective(balanced)}): ${o.note}` };
  };
  const safer = nudge('safer', suggestChunking(tune('safer')));
  const faster = nudge('faster', suggestChunking(tune('faster')));
  const redo = (s: Suggestion) =>
    s.perChunk !== undefined
      ? `A failed chunk redoes about ${Math.round(s.perChunk * Math.max(1, input.peakFactor ?? 1)).toLocaleString()} events${s.chunkSearchSeconds ? ` (${fmtDur(s.chunkSearchSeconds)})` : ''} at most.`
      : s.chunkSearchSeconds
        ? `A failed chunk redoes about ${fmtDur(s.chunkSearchSeconds)} of searching.`
        : '';
  if (safer && safer.chunks <= input.maxChunks)
    out.push({ id: 'safer', title: 'Safer', blurb: `More, smaller searches; each retry is cheap and nothing comes near a limit. ${redo(safer)}`.trim(), suggestion: safer });
  out.push({ id: 'balanced', title: 'Balanced', blurb: `The default: room under every limit, without needless searches. ${redo(balanced)}`.trim(), suggestion: balanced });
  if (faster && !faster.neededChunks)
    out.push({ id: 'faster', title: 'Faster', blurb: `Fewer, bigger searches with less overhead; a failure redoes more. ${redo(faster)}`.trim(), suggestion: faster });
  return out;
}

/**
 * The chunk size that gives about `events` events per chunk at `rate` events per second, in whole
 * minutes (whole hours or days when that is exact), clipped to [1 minute, range]. `busiest` is the
 * busiest period's multiple of the average, used to say what the biggest chunks hold.
 */
export function sizeForEvents(
  events: number,
  rate: number,
  range: number,
  busiest = 1,
): { amount: number; unit: ChunkUnit; seconds: number; chunks: number; perChunk: number; busiestPerChunk: number } | undefined {
  if (!(events > 0) || !(rate > 0) || !(range > 0)) return undefined;
  let minutes = Math.max(1, Math.round(events / rate / 60));
  minutes = Math.min(minutes, Math.max(1, Math.ceil(range / 60)));
  // Long chunks: snap to 5 minutes (over an hour) or 15 minutes (over a day) so the windows read well.
  if (minutes > 1440) minutes = Math.round(minutes / 15) * 15;
  else if (minutes > 60) minutes = Math.round(minutes / 5) * 5;
  const seconds = minutes * 60;
  const unit: ChunkUnit = minutes % 1440 === 0 ? 'days' : minutes % 60 === 0 ? 'hours' : 'minutes';
  const amount = unit === 'days' ? minutes / 1440 : unit === 'hours' ? minutes / 60 : minutes;
  const perChunk = Math.round(rate * seconds);
  return { amount, unit, seconds, chunks: Math.ceil(range / seconds), perChunk, busiestPerChunk: Math.round(perChunk * Math.max(1, busiest)) };
}

/** Events per second seen by a run's finished chunks, or undefined before any reported a count. */
export function observedRate(chunks: { status: string; earliest: number; latest: number; eventCount?: number; sentCount?: number }[]): { rate: number; busiest: number } | undefined {
  const done = chunks.filter((c) => c.status === 'completed' && (c.sentCount ?? c.eventCount) !== undefined && c.latest > c.earliest);
  if (!done.length) return undefined;
  const seconds = done.reduce((a, c) => a + (c.latest - c.earliest), 0);
  const events = done.reduce((a, c) => a + (c.sentCount ?? c.eventCount)!, 0);
  const rate = events / seconds;
  if (!(rate > 0)) return undefined;
  const peak = Math.max(...done.map((c) => (c.sentCount ?? c.eventCount)! / (c.latest - c.earliest)));
  return { rate, busiest: peak / rate };
}
