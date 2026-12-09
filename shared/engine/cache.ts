// Lake cache: create the temporary dataset, verify its counts, then wait to send.
import { leafChunks } from '../chunking.js';
import { lakeNameConflict } from '../datasets.js';
import { rowLimitApplies, sourceCapped } from '../limits.js';
import { verifyQuery } from '../query.js';
import type { Run, RunStatus } from '../types.js';
import { trySplit } from './chunks.js';
import { type EngineDeps, VERIFY_DEADLINE_MS, VERIFY_INTERVAL_MS, createDone, createDue, errMessage, log, waitOnTransient } from './core.js';
import { settleCount } from './counts.js';
import { verifyFailedOrWait } from './exports.js';
import { setFinal } from './step.js';

export async function createCache(run: Run, deps: EngineDeps): Promise<boolean> {
  const lake = run.config.lake!;
  const cache = run.cache!;
  const now = deps.now();
  if (!createDue(run, now)) return false;
  try {
    const conflict = lakeNameConflict(lake.datasetId, await deps.api.listDatasets(lake.lakeId));
    if (conflict) throw new Error(conflict);
    const created = await deps.api.createDataset(
      lake.lakeId,
      lake.datasetId,
      lake.retentionDays,
      `Temporary cache for a Search Splitter run (${run.config.name}). Safe to delete once the run is finished.`,
      lake.searchVersion,
    );
    cache.create = 'completed';
    createDone(run);
    log(run, now, 'info', created ? `Created cache dataset ${lake.datasetId}.` : `Cache dataset ${lake.datasetId} already exists; reusing it.`);
    return true;
  } catch (e) {
    if (waitOnTransient(run, now, e, 'the Lake dataset')) return false;
    cache.create = 'failed';
    cache.error = `Could not create the Lake dataset: ${errMessage(e)}`;
    setFinal(run, 'failed', now);
    log(run, now, 'error', cache.error);
    return false;
  }
}

export async function verifyCache(run: Run, deps: EngineDeps): Promise<void> {
  const cache = run.cache!;
  const lake = run.config.lake!;
  const now = deps.now();
  if (cache.verify === 'completed') {
    finalize(run, 'waiting_to_send', now);
    return;
  }
  if (cache.verify === 'pending' || cache.verify === 'failed') {
    cache.verify = 'running';
    cache.verifyStartedAt = now;
    delete cache.verifyCount;
    delete cache.verifyStableAt;
    delete cache.verifyNextAt;
    delete cache.verifyJobId;
    delete cache.error;
    log(run, now, 'info', 'All chunks saved to the cache. Counting events until the totals settle.');
  }
  const leaves = leafChunks(run.chunks);
  const tags = leaves.map((c) => c.cacheTag).filter((t): t is string => !!t);
  const counts = await settleCount(run, deps, verifyQuery(lake.datasetId, tags), 'the cache');
  if (!counts) return;
  const { byTag, total } = counts;

  // Equal totals twice is not enough if a chunk's export said it wrote more than the cache shows:
  // the rest is not searchable yet.
  const short = leaves.filter((c) => c.cacheTag && c.writtenCount !== undefined && (byTag.get(c.cacheTag) ?? 0) < c.writtenCount);
  if (short.length) {
    const missing = short.reduce((n, c) => n + c.writtenCount! - (byTag.get(c.cacheTag!) ?? 0), 0);
    const msg = `The cache shows ${missing.toLocaleString()} fewer events than ${short.length === 1 ? `chunk ${short[0].id}` : `${short.length} chunks`} reported writing.`;
    if (now - (cache.verifyStartedAt ?? now) > VERIFY_DEADLINE_MS) {
      verifyFailedOrWait(run, now, `${msg} Check the cache dataset before sending.`, true);
      return;
    }
    cache.verifyStableAt = undefined;
    cache.verifyNextAt = now + VERIFY_INTERVAL_MS;
    const last = run.log[run.log.length - 1];
    if (!last?.message.startsWith('The cache shows')) log(run, now, 'info', `${msg} Waiting for Lake to make them searchable.`);
    return;
  }

  // Settled.
  const limit = run.config.rowLimit;
  let split = 0;
  for (const c of leaves) {
    if (!c.cacheTag) continue;
    c.eventCount = byTag.get(c.cacheTag) ?? 0;
    // export to lake writes every event, so the cache count is exact and nothing is cut off.
    const bySource = sourceCapped(run.config, c.eventCount);
    c.maybeTruncated = (limit > 0 && c.eventCount >= limit && rowLimitApplies(run.config)) || bySource;
    if (bySource) c.sourceCapped = true; else delete c.sourceCapped;
    // A cut-off attempt is excluded by the sc_try filter once its halves run, so splitting is safe here.
    if (c.maybeTruncated && (run.config.autoSplit || bySource) && trySplit(run, c, now, bySource ? 'source' : 'rows')) split++;
  }
  if (split) {
    // The truncated attempts stay in the dataset but are excluded by the sc_try filter.
    cache.verify = 'pending';
    delete cache.verifyCount;
    delete cache.verifyStableAt;
    delete cache.verifyNextAt;
    log(run, now, 'info', `Split ${split} ${split === 1 ? 'chunk' : 'chunks'} that hit the row limit or the data source's limit per request; running the halves.`);
    return;
  }
  cache.verify = 'completed';
  delete cache.verifyNextAt;
  cache.note =
    total === 0
      ? 'The cache is empty. If your search should have matched events, check the query and time range before sending.'
      : `The cache holds ${total.toLocaleString()} events across ${leaves.length} ${leaves.length === 1 ? 'chunk' : 'chunks'}.`;
  log(run, now, 'info', cache.note);
  finalize(run, 'waiting_to_send', now);
}

/** A verified Lake cache: wait for Send, or send on our own if auto-send is on and it is safe. */
export function enterWaitingToSend(run: Run, now: number): void {
  const cache = run.cache!;
  run.status = 'waiting_to_send';
  if (!run.config.lake?.autoSend || cache.sendRequested) return;
  const button = run.config.lake.destinations?.length ? 'Deliver' : 'Send to Stream';
  if ((cache.verifyCount ?? 0) === 0) {
    // An empty cache is more often a query or timing problem than a real answer: never send (and
    // delete the cache) on our own.
    log(run, now, 'warn', `Auto-send skipped because the cache is empty. Check the query and time range, then choose ${button} if this is expected.`);
  } else if (run.countCheck?.mismatched?.length) {
    log(run, now, 'warn', `Auto-send skipped because some chunks differ from the source. Check the Validation tab, then choose ${button} if this is expected.`);
  } else {
    cache.sendRequested = true;
    log(run, now, 'info', 'Sending automatically (auto-send is on).');
  }
}

/**
 * Where a run's work ends. With Verify counts on, the run first counts the source for each chunk
 * (checkCounts) and only then takes `status`; otherwise it takes it now.
 */
export function finalize(run: Run, status: RunStatus, now: number): void {
  if (run.config.verifyCounts && run.countCheck?.state !== 'completed' && run.countCheck?.state !== 'failed') {
    run.countCheck = { state: 'pending', then: status, startedAt: now };
    log(run, now, 'info', 'Counting what the query matches in each chunk, to compare with what was delivered (Verify counts).');
    return;
  }
  if (status === 'waiting_to_send') enterWaitingToSend(run, now);
  else setFinal(run, status, now);
}

/** Verify counts: count the source for each completed chunk, a few at a time, then compare. */
