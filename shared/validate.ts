// Run reconciliation: does the set of completed chunks cover exactly the requested range, and did
// anything get truncated or dropped on the way out?

import { describeCheck, describeLate } from './countCheck.js';
import { rowLimitApplies } from './limits.js';
import { leafChunks } from './chunking.js';
import { readOnlyQuery } from './jobs.js';
import { exportCleanQuery } from './query.js';
import type { Run } from './types.js';

export type CheckState = 'pass' | 'warn' | 'fail' | 'unknown';

export interface Check {
  id: string;
  label: string;
  state: CheckState;
  detail: string;
  /** Not turned on for this run (e.g. Verify counts off): left out of the run's verdict. */
  optional?: boolean;
  /** Undecided only because the run is waiting for its next stage (shown as Waiting, not Unknown). */
  waiting?: boolean;
}

export interface Gap {
  from: number;
  to: number;
}

export function findGapsAndOverlaps(run: Run): { gaps: Gap[]; overlaps: Gap[] } {
  const leaves = leafChunks(run.chunks);
  const gaps: Gap[] = [];
  const overlaps: Gap[] = [];
  let cursor = run.config.earliest;
  for (const c of leaves) {
    if (c.earliest > cursor) gaps.push({ from: cursor, to: c.earliest });
    if (c.earliest < cursor) overlaps.push({ from: c.earliest, to: Math.min(cursor, c.latest) });
    cursor = Math.max(cursor, c.latest);
  }
  if (cursor < run.config.latest) gaps.push({ from: cursor, to: run.config.latest });
  return { gaps, overlaps };
}

const n = (v: number) => v.toLocaleString();

export function validateRun(run: Run): Check[] {
  const leaves = leafChunks(run.chunks);
  const checks: Check[] = [];
  const { gaps, overlaps } = findGapsAndOverlaps(run);

  checks.push({
    id: 'coverage',
    label: 'Chunks cover the whole time range',
    state: gaps.length || overlaps.length ? 'fail' : 'pass',
    detail:
      gaps.length || overlaps.length
        ? `${gaps.length} ${gaps.length === 1 ? 'gap' : 'gaps'} and ${overlaps.length} ${overlaps.length === 1 ? 'overlap' : 'overlaps'} found.`
        : `${n(leaves.length)} back-to-back windows, no gaps or overlaps.`,
  });

  const notDone = leaves.filter((c) => c.status !== 'completed');
  checks.push({
    id: 'completed',
    label: 'Every chunk completed',
    state: notDone.length ? (run.status === 'running' ? 'unknown' : 'fail') : 'pass',
    detail: notDone.length ? `${n(notDone.length)} of ${n(leaves.length)} not completed.` : `All ${n(leaves.length)} completed.`,
  });

  const counted = leaves.filter((c) => c.eventCount !== undefined || c.sentCount !== undefined);
  const truncated = leaves.filter((c) => c.maybeTruncated);
  const minimum = leaves.filter((c) => c.countIsMinimum);
  const splits = run.chunks.filter((c) => c.status === 'split').length;
  if (!rowLimitApplies(run.config)) {
    checks.push({
      id: 'row-limit',
      label: 'Row limit',
      state: minimum.length ? 'unknown' : 'pass',
      detail: minimum.length
        ? `The row limit doesn't cut off what this run writes, but ${n(minimum.length)} ${minimum.length === 1 ? 'chunk was' : 'chunks were'} counted from results the search job kept (tee=true), which stop at ${n(run.config.rowLimit)}. Those counts are minimums. Turn tee off, or tag the export, for exact counts.`
        : run.config.delivery === 'lake'
          ? 'Does not apply: export to lake writes every event, and the cache is counted directly.'
          : 'Does not apply: the export writes every event, and only the results a search job keeps are capped.',
    });
  } else checks.push({
    id: 'row-limit',
    label: 'No chunk reached the row limit',
    state: truncated.length ? 'fail' : counted.length < leaves.length ? 'unknown' : 'pass',
    detail: truncated.length
      ? `${n(truncated.length)} ${truncated.length === 1 ? 'chunk' : 'chunks'} returned ${n(run.config.rowLimit)} events or more and may be incomplete. Re-run with a smaller chunk size${run.config.delivery === 'direct' || run.config.delivery === 'export' ? '' : ' or turn on auto-split'}.`
      : counted.length < leaves.length
        ? `Cribl did not report a count for ${n(leaves.length - counted.length)} ${leaves.length - counted.length === 1 ? 'chunk' : 'chunks'}.`
        : `All counts are under ${n(run.config.rowLimit)}${splits ? ` (${n(splits)} ${splits === 1 ? 'chunk was' : 'chunks were'} split automatically)` : ''}.`,
  });

  if (run.config.delivery === 'direct') {
    const dropped = leaves.reduce((s, c) => s + (c.droppedCount ?? 0), 0);
    const sent = leaves.reduce((s, c) => s + (c.sentCount ?? 0), 0);
    const reported = leaves.filter((c) => c.sentCount !== undefined).length;
    checks.push({
      id: 'dropped',
      label: 'No events dropped by send',
      state: dropped ? 'fail' : reported < leaves.length ? 'unknown' : 'pass',
      detail: `${n(sent)} delivered, ${n(dropped)} dropped${reported < leaves.length ? `; ${n(leaves.length - reported)} ${leaves.length - reported === 1 ? "chunk" : "chunks"} reported no send metrics` : ''}.`,
    });
  }

  if (run.config.delivery === 'export' && run.config.export) {
    const t = run.config.export;
    const dropped = leaves.reduce((s, c) => s + (c.droppedCount ?? 0), 0);
    if (leaves.some((c) => c.droppedCount !== undefined)) {
      checks.push({
        id: 'dropped',
        label: 'No events dropped by export',
        state: dropped ? 'fail' : 'pass',
        detail: `${n(dropped)} dropped${dropped ? '. Cribl drops events that do not fit the dataset (for example wrong field types).' : '.'}`,
      });
    }
    const c = run.cache;
    if (t.tag && c) {
      const tags = leaves.map((x) => x.cacheTag).filter((x): x is string => !!x);
      checks.push({
        id: 'duplicates',
        label: 'No duplicate events from retried attempts',
        state: c.verify !== 'completed' ? 'unknown' : c.superseded ? 'warn' : 'pass',
        detail:
          c.verify !== 'completed'
            ? 'Counted after every chunk finishes.'
            : c.superseded
              ? `${n(c.superseded)} events in ${t.datasetId} come from attempts that were retried. To read only the final attempts, use: ${exportCleanQuery(t.datasetId, run.id, c.supersededTags ?? [], tags)}`
              : `${n(c.verifyCount ?? 0)} events in ${t.datasetId}, all from the final attempt of each chunk.`,
      });
    } else {
      checks.push({
        id: 'duplicates',
        label: 'No duplicate events from retried attempts',
        state: leaves.some((x) => (x.tries ?? x.attempts) > 1) ? 'warn' : 'pass',
        detail: leaves.some((x) => (x.tries ?? x.attempts) > 1)
          ? 'Some chunks were retried. Without tags, events from a failed attempt cannot be told apart in the dataset.'
          : 'No chunk was retried.',
      });
    }
  }

  if (run.config.delivery === 'lake' && run.cache) {
    const c = run.cache;
    const cached = c.verifyCount;
    checks.push({
      id: 'cache-vs-sent',
      label: 'Everything in the cache was sent',
      state:
        c.send !== 'completed' || cached === undefined || c.sendEvents === undefined
          ? 'unknown'
          : c.sendDropped
            ? 'fail'
            : c.sendEvents === cached
              ? 'pass'
              : c.sendEvents < cached
                ? 'fail' // fewer delivered than cached: the send was cut short
                : 'warn',
      waiting: c.send !== 'completed' && c.send !== 'failed',
      detail:
        c.send !== 'completed'
          ? run.status === 'waiting_to_send' && !c.sendRequested
            ? `Waiting for you: the cache is complete and checked, and nothing is delivered until you choose ${run.config.lake?.destinations?.length ? 'Deliver' : 'Send to Stream'} at the top of the run.`
            : c.send === 'running' || c.sendRequested
              ? 'Delivering now. Checked when delivery finishes.'
              : c.send === 'failed'
                ? 'Delivery failed. See the Lake cache card on the Chunks tab.'
                : 'Checked after the cache is delivered.'
          : `Cache: ${cached === undefined ? '?' : n(cached)}. Delivered: ${c.sendEvents === undefined ? '?' : n(c.sendEvents)}. Dropped: ${n(c.sendDropped ?? 0)}.`,
    });
  }
  const cc = run.countCheck;
  checks.push({
    id: 'source-counts',
    label: "Each chunk's events match the source",
    optional: !run.config.verifyCounts,
    state: !run.config.verifyCounts
      ? 'unknown'
      : !cc || cc.state === 'pending' || cc.state === 'running'
        ? 'unknown'
        : cc.state === 'failed'
          ? 'warn'
          : cc.mismatched?.length
            ? 'fail'
            : cc.unknown
              ? 'warn'
              : 'pass',
    detail: !run.config.verifyCounts
      ? 'Not checked. Turn on Verify counts against the source in New run to count each chunk at the source and compare.'
      : !cc
        ? 'Runs after the chunks finish.'
        : cc.state === 'pending' || cc.state === 'running'
          ? 'Counting the source for each chunk…'
          : cc.state === 'failed'
            ? 'The count searches failed, so nothing could be compared.'
            : describeCheck(cc),
  });
  const lc = run.lateCheck;
  if (run.config.lateRecountMinutes || lc) {
    checks.push({
      id: 'late-data',
      label: 'No data arrived after the chunks ran',
      state: !lc || lc.state === 'pending' || lc.state === 'running' ? 'unknown' : lc.state === 'failed' ? 'warn' : lc.grew?.length ? 'fail' : 'pass',
      detail: !lc
        ? `Counted again ${run.config.lateRecountMinutes} minutes after the run finishes.`
        : lc.state === 'pending'
          ? `Counts each chunk again at ${new Date(lc.dueAt).toISOString().replace('T', ' ').slice(0, 16)} UTC.`
          : lc.state === 'running'
            ? 'Counting each chunk again…'
            : lc.state === 'failed'
              ? 'The recount searches failed, so late data could not be checked.'
              : describeLate(lc),
    });
  }
  return checks;
}

// ---- Chunk by chunk, and the run's verdict ---------------------------------------------------------

export type Verdict = 'verified' | 'review' | 'unchecked';

export interface ChunkVerdict {
  id: string;
  verdict: Verdict;
  /** Plain reasons; empty when the counts agree. */
  reasons: string[];
}

/** What one chunk's evidence says: counted, not cut off, nothing dropped, matching the source. */
export function chunkVerdicts(run: Run): ChunkVerdict[] {
  const d = run.config.delivery;
  const mismatched = new Set(run.countCheck?.mismatched ?? []);
  const grew = new Map((run.lateCheck?.grew ?? []).map((g) => [g.id, g]));
  const finished = run.status !== 'running' && run.status !== 'paused' && run.status !== 'waiting_to_send';
  return leafChunks(run.chunks).map((c) => {
    const review: string[] = [];
    const missing: string[] = [];
    if (c.status !== 'completed') {
      (finished ? review : missing).push(finished ? `Did not complete (${c.status}).` : 'Not finished yet.');
    } else {
      if (c.maybeTruncated) review.push(`Reached the row limit (${n(run.config.rowLimit)}), so it may be incomplete.`);
      if (c.droppedCount) review.push(`${n(c.droppedCount)} events dropped by ${d === 'export' ? 'export' : 'send'}.`);
      if (mismatched.has(c.id)) review.push(`The source count (${c.check?.source === undefined ? '?' : n(c.check.source)}) differs from what was ${d === 'lake' ? 'cached' : d === 'search' ? 'found' : 'delivered'}.`);
      const g = grew.get(c.id);
      if (g) review.push(`Gained ${n(g.after - g.before)} events after it ran (late data).`);
      if (d === 'direct' && c.sentCount === undefined) missing.push('Cribl reported no send metrics. Try Refresh counts from Cribl.');
      else if (d === 'export' && c.sentCount === undefined && c.eventCount === undefined) missing.push('Cribl reported no export statistics. Try Refresh counts from Cribl.');
      else if (d === 'lake' && c.eventCount === undefined) missing.push(run.cache?.verify === 'completed' ? 'Not counted in the cache.' : 'Counted in the cache once every chunk is saved.');
      else if (d === 'search' && c.eventCount === undefined) missing.push('Cribl reported no result count. Try Refresh counts from Cribl.');
      if (c.countIsMinimum) missing.push('The count is a minimum (the job kept only part of the results).');
    }
    return { id: c.id, verdict: review.length ? 'review' : missing.length ? 'unchecked' : 'verified', reasons: [...review, ...missing] };
  });
}

export interface RunVerdict {
  verdict: Verdict | 'no-send';
  title: string;
  text: string;
  verified: number;
  total: number;
}

/** One line for the whole run: nothing lost, something to look at, or not enough evidence yet. */
export function runVerdict(run: Run, checks = validateRun(run), chunks = chunkVerdicts(run)): RunVerdict {
  const verified = chunks.filter((c) => c.verdict === 'verified').length;
  const base = { verified, total: chunks.length };
  const counted = checks.filter((c) => !c.optional);
  if (counted.some((c) => c.state === 'fail') || chunks.some((c) => c.verdict === 'review')) {
    return { ...base, verdict: 'review', title: 'Some evidence needs review', text: 'At least one check or chunk failed. See the checks and the chunks marked Needs review below.' };
  }
  const complete = !counted.some((c) => c.state === 'unknown') && chunks.every((c) => c.verdict === 'verified');
  if (run.config.delivery === 'search') {
    return complete
      ? { ...base, verdict: 'no-send', title: 'Every window was searched', text: 'This run has no send step, so only the time coverage, completion and row-limit checks apply. They all passed.' }
      : { ...base, verdict: 'unchecked', title: 'Not fully verified', text: 'Some evidence is not available yet. A run that is unfinished, or whose counts Cribl did not report, cannot be fully verified.' };
  }
  return complete
    ? { ...base, verdict: 'verified', title: 'No dropped data found', text: 'Every window is covered, every chunk completed, no row limit was reached, and the counts agree.' }
    : { ...base, verdict: 'unchecked', title: 'Not fully verified', text: 'Some evidence is not available yet. A run that is unfinished, or whose statistics Cribl did not report, cannot be fully verified.' };
}

/** Chunks whose missing counts Refresh counts from Cribl can read again from their search jobs. */
export function refreshableChunks(run: Run): string[] {
  const d = run.config.delivery;
  return leafChunks(run.chunks)
    .filter((c) => c.status === 'completed' && !!c.jobId)
    .filter((c) => (d === 'direct' ? c.sentCount === undefined : d === 'export' ? c.sentCount === undefined && c.eventCount === undefined : d === 'search' ? c.eventCount === undefined : false))
    .map((c) => c.id);
}

// ---- First and last events of a chunk ----------------------------------------------------------------

/** Rows read at each end of a chunk's window. */
export const EDGE_ROWS = 5;

/**
 * The two read-only searches behind "first and last events": the run's query over the chunk's
 * window, with any send or export stage removed, sorted by _time each way.
 */
export function edgeQueries(query: string): { first: string; last: string } {
  const base = readOnlyQuery(query).query;
  return { first: `${base} | sort by _time asc | limit ${EDGE_ROWS}`, last: `${base} | sort by _time desc | limit ${EDGE_ROWS}` };
}

/** _time of a result row in epoch seconds (Cribl returns seconds, sometimes as a string or with ms). */
export function rowTime(r: Record<string, unknown> | undefined): number | undefined {
  const v = r?._time;
  const t = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(t)) return undefined;
  return t > 1e11 ? t / 1000 : t;
}

export type EdgeVerdict =
  | { state: 'inside' | 'outside'; earliest: number; latest: number }
  | { state: 'empty' }
  | { state: 'no-time' };

/** Do the window's earliest and latest events fall inside it (start included, end excluded)? */
export function edgeVerdict(first: Record<string, unknown>[], last: Record<string, unknown>[], from: number, to: number): EdgeVerdict {
  if (!first.length && !last.length) return { state: 'empty' };
  const times = [...first, ...last].map(rowTime);
  if (times.some((t) => t === undefined)) return { state: 'no-time' };
  const ts = times as number[];
  const earliest = Math.min(...ts);
  const latest = Math.max(...ts);
  return { state: earliest >= from && latest < to ? 'inside' : 'outside', earliest, latest };
}
