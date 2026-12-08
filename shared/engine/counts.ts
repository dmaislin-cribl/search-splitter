// Post-run count check: count the source again per chunk and compare with what landed.
import { chunkSourceQuery } from '../historySource.js';
import { ApiError, isTerminalJobStatus } from '../api.js';
import { leafChunks } from '../chunking.js';
import { chunksToCount, compareCounts, deliveredCount, describeCheck, sourceCountQuery } from '../countCheck.js';
import type { Run } from '../types.js';
import { enterWaitingToSend } from './cache.js';
import { isQueueFull } from './chunks.js';
import { type EngineDeps, VERIFY_DEADLINE_MS, VERIFY_INTERVAL_MS, errMessage, log } from './core.js';
import { verifyFailedOrWait } from './exports.js';
import { setFinal } from './step.js';

export async function checkCounts(run: Run, deps: EngineDeps): Promise<void> {
  const cc = run.countCheck!;
  const now = deps.now();
  cc.state = 'running';
  const leaves = leafChunks(run.chunks);
  // Poll the counts in flight.
  for (const c of leaves) {
    const k = c.check;
    if (!k?.jobId) continue;
    if (deps.canSpend && !deps.canSpend(3)) return;
    let status: string;
    try {
      status = await deps.api.jobStatus(k.jobId);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        delete k.jobId;
        k.error = 'The count search no longer exists.';
      }
      continue;
    }
    if (!isTerminalJobStatus(status)) continue;
    const jobId = k.jobId;
    delete k.jobId;
    if (status !== 'completed') {
      const reason = (await deps.api.jobFailureReason(jobId).catch(() => undefined)) ?? `The count search ${status}.`;
      if (isQueueFull(reason)) k.tries = Math.max(0, (k.tries ?? 1) - 1); // throttled: not a real try
      k.error = reason;
      continue;
    }
    try {
      const { rows } = await deps.api.results(jobId, 10);
      const n = Number(rows[0]?.n ?? 0);
      if (Number.isFinite(n)) {
        k.source = n;
        delete k.error;
      } else k.error = 'The count search returned no number.';
    } catch (e) {
      k.error = `Could not read the count: ${errMessage(e)}`;
    }
  }
  // Launch more, up to the run's parallel searches at a time.
  let inFlight = leaves.filter((c) => c.check?.jobId).length;
  for (const c of chunksToCount(leaves)) {
    if (inFlight >= run.config.concurrency) break;
    if (c.check?.jobId) continue;
    if (deps.canSpend && !deps.canSpend(4)) return;
    const k = (c.check ??= {});
    k.tries = (k.tries ?? 0) + 1;
    try {
      k.jobId = await deps.api.createJob(sourceCountQuery(chunkSourceQuery(run.config, c)), c.earliest, c.latest);
      inFlight++;
    } catch (e) {
      k.error = errMessage(e);
      if (e instanceof ApiError && (e.status === 429 || e.status === 503)) {
        k.tries -= 1;
        return; // throttled: try again next step
      }
    }
  }
  if (leaves.some((c) => c.check?.jobId) || chunksToCount(leaves).length) return;

  // Every chunk counted (or gave up): compare.
  Object.assign(cc, compareCounts(run, leaves), { finishedAt: now });
  const failedChecks = leaves.filter((c) => c.status === 'completed' && c.check?.source === undefined).length;
  cc.state = failedChecks && !cc.checked ? 'failed' : 'completed';
  const line = describeCheck(cc);
  log(run, now, cc.mismatched?.length || failedChecks ? 'warn' : 'info', `Verify counts: ${line}${failedChecks ? ` ${failedChecks} count ${failedChecks === 1 ? 'search' : 'searches'} failed.` : ''}`);
  for (const id of cc.mismatched ?? []) {
    const c = leaves.find((x) => x.id === id)!;
    const got = deliveredCount(run, c);
    log(run, now, 'warn', `Source has ${c.check!.source!.toLocaleString()} events; ${got.n!.toLocaleString()} ${got.how}.`, c.id);
  }
  const then = cc.then === 'completed' && (cc.mismatched?.length || failedChecks) ? 'completed_with_errors' : cc.then;
  if (then === 'waiting_to_send') enterWaitingToSend(run, now);
  else setFinal(run, then, now);
}

/** Runs a `summarize n=count() by sc_try` search until two totals VERIFY_INTERVAL_MS apart match
 * (Lake data becomes searchable gradually). Returns the counts once settled, otherwise undefined. */
export async function settleCount(
  run: Run,
  deps: EngineDeps,
  query: string,
  what: string,
): Promise<{ byTag: Map<string, number>; total: number } | undefined> {
  const cache = run.cache!;
  const now = deps.now();
  if (cache.verifyNextAt && cache.verifyNextAt > now) return undefined;
  if (deps.canSpend && !deps.canSpend(4)) return undefined;

  if (!cache.verifyJobId) {
    try {
      cache.verifyJobId = await deps.api.createJob(query, run.config.earliest, run.config.latest);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 429 || e.status === 503)) {
        cache.verifyNextAt = now + 15_000;
        return undefined;
      }
      verifyFailedOrWait(run, now, `Could not count ${what}: ${errMessage(e)}`);
      return undefined;
    }
  }
  let status: string;
  try {
    status = await deps.api.jobStatus(cache.verifyJobId);
  } catch (e) {
    delete cache.verifyJobId;
    verifyFailedOrWait(run, now, `Could not count ${what}: ${errMessage(e)}`);
      return undefined;
  }
  if (!isTerminalJobStatus(status)) return undefined;
  const jobId = cache.verifyJobId;
  delete cache.verifyJobId;
  if (status !== 'completed') {
    verifyFailedOrWait(run, now, (await deps.api.jobFailureReason(jobId)) ?? `The count search ${status}.`);
      return undefined;
  }

  const { rows } = await deps.api.results(jobId, 10_000);
  const byTag = new Map<string, number>();
  let total = 0;
  for (const r of rows) {
    const n = Number(r.n);
    if (!Number.isFinite(n)) continue;
    const tag = String(r.sc_try ?? '');
    byTag.set(tag, (byTag.get(tag) ?? 0) + n);
    total += n;
  }

  // Lake data becomes searchable gradually, so wait for two equal counts VERIFY_INTERVAL_MS apart.
  if (cache.verifyCount !== total || cache.verifyStableAt === undefined) {
    if (cache.verifyCount !== total) {
      cache.verifyCount = total;
      cache.verifyStableAt = undefined;
    } else {
      cache.verifyStableAt = now;
    }
    cache.verifyNextAt = now + VERIFY_INTERVAL_MS;
    if (cache.verifyStableAt === undefined && now - (cache.verifyStartedAt ?? now) > VERIFY_DEADLINE_MS) {
      verifyFailedOrWait(
        run,
        now,
        `The number of events in ${what} was still changing after ${VERIFY_DEADLINE_MS / 60_000} minutes (${total.toLocaleString()} so far).`,
        true,
      );
      return undefined;
    }
    if (cache.verifyStableAt === undefined) return undefined;
  }

  return { byTag, total };
}

/** How long a run waits for a new lakehouse engine to become Ready before it fails. */
