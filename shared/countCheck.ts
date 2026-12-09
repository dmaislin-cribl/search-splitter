// Verify counts against the source: after a run's chunks finish (and its own destination counts
// settle), count what the query matches in each chunk's window and compare it with what the chunk
// delivered. The engine step lives in engine.ts (checkCounts); the comparison rules live here.
//
// Delivered count per delivery:
//   lake            exact count of the chunk's attempt tag in the cache dataset
//   export, tagged  exact count of the chunk's attempt tag in the destination dataset
//   export, untagged what the export reported writing (job statistics), not re-read from the dataset
//   direct          what the send operator reported delivering
//   search          the results the chunk's job kept

import { chunkSourceQuery } from './historySource.js';
import { trimTrailingPipe } from './query.js';
import { splunkCountQuery } from './splunk.js';
import type { Chunk, CountCheck, LateCheck, Run } from './types.js';

/** Counting one chunk's window. The user's query as written, without export/send, tags or fields. */
export function sourceCountQuery(query: string): string {
  return `${trimTrailingPipe(query)} | summarize n=count()`;
}

/**
 * The count search for one chunk's window. Migrate from Splunk counts with Splunk (`| stats count`),
 * since a oneshot call stops at maxresultrows; paged runs take Splunk's resultCount from the job
 * instead (Chunk.check.source), so they never get here when the status dataset is set.
 */
export function chunkCountQuery(config: Run['config'], c: Chunk): string {
  if (config.splunk) {
    if (config.splunk.mode === 'paged') throw new Error('Counting a Splunk job + pages run needs its status dataset, which reports Splunk\'s own count.');
    return splunkCountQuery(config.splunk);
  }
  return sourceCountQuery(chunkSourceQuery(config, c));
}

/** How many times a count search is tried before the chunk's check gives up. */
export const CHECK_TRIES = 3;

/** What the chunk delivered, and whether that number can be compared exactly. */
export function deliveredCount(run: Pick<Run, 'config'>, c: Chunk): { n?: number; exact: boolean; how: string } {
  const d = run.config.delivery;
  if (d === 'direct') return { n: c.sentCount, exact: c.sentCount !== undefined, how: 'sent to Stream' };
  if (d === 'lake') return { n: c.eventCount, exact: c.eventCount !== undefined, how: 'in the cache' };
  if (d === 'export') {
    const tagged = !!run.config.export?.tag;
    return { n: c.eventCount, exact: c.eventCount !== undefined && !c.countIsMinimum, how: tagged ? 'in the dataset' : 'reported written' };
  }
  return { n: c.eventCount, exact: c.eventCount !== undefined && !c.maybeTruncated, how: 'kept in the job' };
}

/** Compares every checked chunk. Pure: the engine stores the result on run.countCheck. */
export function compareCounts(run: Pick<Run, 'config'>, chunks: Chunk[]): Omit<CountCheck, 'state' | 'then' | 'startedAt'> {
  let checked = 0;
  let matched = 0;
  let missing = 0;
  let extra = 0;
  let unknown = 0;
  const mismatched: string[] = [];
  for (const c of chunks) {
    if (c.status !== 'completed') continue;
    const src = c.check?.source;
    const got = deliveredCount(run, c);
    if (src === undefined || !got.exact || got.n === undefined) {
      unknown++;
      continue;
    }
    checked++;
    if (got.n === src) matched++;
    else {
      mismatched.push(c.id);
      if (src > got.n) missing += src - got.n;
      else extra += got.n - src;
    }
  }
  return { checked, matched, mismatched, missing, extra, unknown };
}

/** One line for the log, the run page and the Validation tab. */
export function describeCheck(cc: Pick<CountCheck, 'checked' | 'matched' | 'mismatched' | 'missing' | 'extra' | 'unknown'>): string {
  const n = (x: number | undefined) => (x ?? 0).toLocaleString();
  const bad = cc.mismatched?.length ?? 0;
  const parts = [
    bad === 0
      ? `All ${n(cc.checked)} checked ${cc.checked === 1 ? 'chunk matches' : 'chunks match'} the source.`
      : `${bad.toLocaleString()} of ${n(cc.checked)} checked ${cc.checked === 1 ? 'chunk' : 'chunks'} ${bad === 1 ? 'differs' : 'differ'} from the source: ${n(cc.missing)} events missing, ${n(cc.extra)} extra.`,
  ];
  if (cc.unknown) parts.push(`${n(cc.unknown)} ${cc.unknown === 1 ? 'chunk' : 'chunks'} could not be compared exactly.`);
  if (cc.missing) parts.push('Missing events can also be late data that arrived after the chunk ran.');
  if (cc.extra) parts.push('Extra events usually mean a retried attempt was delivered twice.');
  return parts.join(' ');
}

/** Chunks still to count: completed leaves without a source count or a final error. */
export function chunksToCount(chunks: Chunk[]): Chunk[] {
  return chunks.filter((c) => c.status === 'completed' && c.check?.source === undefined && !(c.check?.error && (c.check.tries ?? 0) >= CHECK_TRIES));
}

/** Late recount: longest wait after the run finishes. */
export const LATE_RECOUNT_MAX_MINUTES = 7 * 24 * 60;

/**
 * What the run saw in a chunk's window, to compare a late recount with: the Verify counts source
 * count when there is one, else what the chunk delivered. Undefined when neither is known.
 */
export function lateBaseline(run: Pick<Run, 'config'>, c: Chunk): number | undefined {
  return c.check?.source ?? deliveredCount(run, c).n;
}

/** Chunks a late recount still has to count. */
export function chunksToRecount(chunks: Chunk[]): Chunk[] {
  return chunks.filter((c) => c.status === 'completed' && c.late?.source === undefined && !(c.late?.error && (c.late.tries ?? 0) >= CHECK_TRIES));
}

/** One line for the log and the run page. */
export function describeLate(lc: Pick<LateCheck, 'checked' | 'grew' | 'lateEvents'>): string {
  const grew = lc.grew?.length ?? 0;
  if (!grew) return `No late data: all ${(lc.checked ?? 0).toLocaleString()} chunks still hold what the run counted.`;
  return `${grew.toLocaleString()} of ${(lc.checked ?? 0).toLocaleString()} chunks gained ${(lc.lateEvents ?? 0).toLocaleString()} events after the run counted them (data that arrived late). The run did not deliver those events.`;
}
