// Run reconciliation: does the set of completed chunks cover exactly the requested range, and did
// anything get truncated or dropped on the way out?

import { describeCheck, describeLate } from './countCheck.js';
import { rowLimitApplies } from './limits.js';
import { leafChunks } from './chunking.js';
import { exportCleanQuery } from './query.js';
import type { Run } from './types.js';

export type CheckState = 'pass' | 'warn' | 'fail' | 'unknown';

export interface Check {
  id: string;
  label: string;
  state: CheckState;
  detail: string;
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
      detail: `${n(sent)} delivered, ${n(dropped)} dropped${reported < leaves.length ? `; ${n(leaves.length - reported)} chunks reported no send metrics` : ''}.`,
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
      detail:
        c.send !== 'completed'
          ? 'Not sent yet.'
          : `Cache: ${cached === undefined ? '?' : n(cached)}. Delivered: ${c.sendEvents === undefined ? '?' : n(c.sendEvents)}. Dropped: ${n(c.sendDropped ?? 0)}.`,
    });
  }
  const cc = run.countCheck;
  checks.push({
    id: 'source-counts',
    label: "Each chunk's events match the source",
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
