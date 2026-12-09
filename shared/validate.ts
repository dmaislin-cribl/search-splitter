// Run reconciliation: does the set of completed chunks cover exactly the requested range, and did
// anything get truncated or dropped on the way out?

import { ARRIVAL_SETTLE_MS, LAKE_ARRIVAL_MIN_SECONDS, arrivalApplies, arrivalState, arrivalWaitSeconds, describeArrival, stagedLakeOutputs, waitText } from './arrival.js';
import { describeCheck, describeLate } from './countCheck.js';
import { retrySafe, rowLimitApplies } from './limits.js';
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

  if (run.config.sourceLimit) {
    const capped = leaves.filter((c) => c.sourceCapped);
    const lim = n(run.config.sourceLimit);
    checks.push({
      id: 'source-limit',
      label: "No chunk reached the data source's limit",
      state: capped.length ? 'fail' : counted.length < leaves.length ? 'unknown' : 'pass',
      detail: capped.length
        ? `${n(capped.length)} ${capped.length === 1 ? 'chunk' : 'chunks'} returned ${lim} events, the API's limit per request, so the API probably cut ${capped.length === 1 ? 'it' : 'them'} off. ${retrySafe(run) ? 'They are already at the minimum chunk size: narrow the query.' : 'Re-run them with smaller chunks (this delivery may send duplicates for the part already sent).'}`
        : counted.length < leaves.length
          ? `Not every chunk has a count yet.`
          : `Every chunk returned fewer than ${lim} events. Only what the query kept is counted, so a filter after the dataset can hide a cut-off call.`,
    });
  }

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
  const ac = run.arrivalCheck;
  if (arrivalApplies(run.config) || ac || (run.config.lakeArrivalCheck === false && stagedLakeOutputs(run.config).length)) {
    const off = run.config.lakeArrivalCheck === false && !ac;
    const finished = run.status !== 'running' && run.status !== 'paused' && run.status !== 'waiting_to_send';
    checks.push({
      id: 'lake-arrival',
      label: 'Events arrived in Lake',
      optional: off,
      state: off ? 'unknown' : arrivalState(ac),
      waiting: !off && (!ac ? !finished : ac.state === 'pending' || ac.state === 'running'),
      detail: off
        ? `Not checked. Stream stages events for ${stagedLakeOutputs(run.config).join(', ')} and writes them to Lake about ${waitText(LAKE_ARRIVAL_MIN_SECONDS)} after the last send; search the dataset after that.`
        : !ac
          ? finished
            ? 'Nothing was sent to the Lake Destination, so there is nothing to count.'
            : `Counted in Lake at least ${waitText(arrivalWaitSeconds(run.config))} after the last send, once Stream has closed its staged files.`
          : ac.state === 'pending'
            ? `Waiting for Stream to close its staged files: counts the run's events in Lake at ${new Date(ac.dueAt).toISOString().replace('T', ' ').slice(0, 19)} UTC (${waitText(ac.waitSeconds)} after the last send).`
            : ac.state === 'running'
              ? `Counting the run's events in Lake once a minute until they are all there (up to ${ARRIVAL_SETTLE_MS / 60_000} minutes)…`
              : describeArrival(ac),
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
      if (c.sourceCapped) review.push(`Reached the data source's limit per request (${n(run.config.sourceLimit ?? 0)}), so the API probably cut it off.`);
      else if (c.maybeTruncated) review.push(`Reached the row limit (${n(run.config.rowLimit)}), so it may be incomplete.`);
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

// ---- Re-running chunks from Validation ------------------------------------------------------------

export interface RerunAdvice {
  /** Chunks that can be re-run (finished or failed leaf chunks). */
  ids: string[];
  /** False when the re-run would be refused (a Lake cache already sent) or nothing qualifies. */
  allowed: boolean;
  /** Re-running delivers events these chunks already delivered. */
  duplicates: boolean;
  title: string;
  text: string;
}

/**
 * What re-running these chunks does to the data. Search only and an unsent Lake cache are safe
 * (a new job replaces the old; the cache reads only the new attempt's tag). Direct and Export to
 * a dataset deliver the chunks' events again, so the destination gets duplicates. A Lake cache that
 * was already sent can't be re-run in place: sending again would send every chunk twice.
 */
export function rerunAdvice(run: Run, chunkIds: string[]): RerunAdvice {
  const want = new Set(chunkIds);
  const pick = leafChunks(run.chunks).filter((c) => want.has(c.id) && (c.status === 'completed' || c.status === 'failed' || c.status === 'canceled'));
  const ids = pick.map((c) => c.id);
  const which = ids.length === 1 ? `chunk ${ids[0]}` : `${ids.length} chunks`;
  if (!ids.length) return { ids, allowed: false, duplicates: false, title: 'Nothing to re-run', text: 'Only finished, failed or stopped chunks can be re-run.' };
  const d = run.config.delivery;
  const delivered = pick.reduce((n, c) => n + (c.sentCount ?? (d === 'direct' || d === 'export' ? c.eventCount ?? 0 : 0)), 0);
  const anyDone = pick.some((c) => c.status === 'completed');
  if (d === 'lake' && run.cache?.send === 'completed') {
    return { ids, allowed: false, duplicates: true, title: 'Can\'t re-run: the cache was already sent', text: `This run already sent its Lake cache. Re-running ${which} would need the whole cache sent again, which delivers every chunk a second time. Start a new run for just this window instead (Run this window again).` };
  }
  if (d === 'search' || d === 'lake') {
    return {
      ids, allowed: true, duplicates: false,
      title: `Re-run ${which}?`,
      text: d === 'search'
        ? `Each chunk runs its search again; the new job replaces the old one (the old job stays in Search history as an earlier attempt). Nothing is sent anywhere, so there are no duplicates.`
        : `Each chunk searches its window again into the Lake cache with a new attempt tag. The cache is counted again and only the new attempt is sent when you deliver, so there are no duplicates. The run waits for Deliver as before.`,
    };
  }
  const where = d === 'export' ? `the dataset ${run.config.export?.datasetId ?? ''}`.trim() : 'the Stream Destination';
  return {
    ids, allowed: true, duplicates: anyDone,
    title: anyDone ? `Re-run ${which}? This sends duplicates` : `Re-run ${which}?`,
    text: anyDone
      ? `These chunks already ${d === 'export' ? 'wrote' : 'sent'} ${delivered ? `${delivered.toLocaleString()} events` : 'their events'} to ${where}. Re-running searches the same windows and ${d === 'export' ? 'writes' : 'sends'} those events again, so ${where} gets them twice. Cribl can't take back what was delivered. Re-run only if the first attempt delivered nothing or you will remove the duplicates (for example, deduplicate on a field, or delete the window from the destination first). The Validation counts then show the new attempt only.`
      : `These chunks didn't finish. They may have ${d === 'export' ? 'written' : 'sent'} part of their events before failing, so ${where} can get some events twice. Check the destination for this window before you re-run.`,
  };
}

/** A run's log as plain text, oldest first, for download: time, level, chunk and message. */
export function logText(run: Pick<Run, 'log' | 'config' | 'id'>, chunkId?: string): string {
  const lines = run.log.filter((l) => !chunkId || l.chunkId === chunkId).map((l) => `${new Date(l.at).toISOString()}\t${l.level.toUpperCase()}\t${l.chunkId ?? '-'}\t${l.message}`);
  return [`# ${run.config.name} (${run.id})${chunkId ? `, chunk ${chunkId}` : ''}`, 'time\tlevel\tchunk\tmessage', ...lines, ''].join('\n');
}
