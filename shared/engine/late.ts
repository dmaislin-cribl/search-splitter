// Late recount: some minutes after a run finishes, count each completed chunk's window again and
// report the chunks that gained events (data indexed after the run read it). Reports only: the run
// never resends, because a chunk can't be re-run without delivering its events a second time.
import { chunkSourceQuery } from '../historySource.js';
import { ApiError, isTerminalJobStatus } from '../api.js';
import { leafChunks } from '../chunking.js';
import { chunksToRecount, describeLate, lateBaseline, LATE_RECOUNT_MAX_MINUTES, sourceCountQuery } from '../countCheck.js';
import type { Run, RunStatus } from '../types.js';
import { isQueueFull } from './chunks.js';
import { type EngineDeps, errMessage, log } from './core.js';

/** Called when a run takes its final status: schedules the recount if the run asked for one. */
export function scheduleLateRecount(run: Run, status: RunStatus, now: number): void {
  const minutes = Math.min(run.config.lateRecountMinutes ?? 0, LATE_RECOUNT_MAX_MINUTES);
  // History runs deliver stored results, which never change: nothing to recount.
  if (!(minutes > 0) || run.config.source || run.lateCheck || (status !== 'completed' && status !== 'completed_with_errors')) return;
  if (!leafChunks(run.chunks).some((c) => c.status === 'completed')) return;
  run.lateCheck = { state: 'pending', dueAt: now + minutes * 60_000 };
  log(run, now, 'info', `Counting each chunk again in ${minutes} minutes, to report data that arrives late.`);
}

/** The recount is due (or in progress). */
export function lateRecountDue(run: Run, now: number): boolean {
  const lc = run.lateCheck;
  return !!lc && (lc.state === 'running' || (lc.state === 'pending' && lc.dueAt <= now));
}

/** One step of the recount: poll counts in flight, launch more, and compare once all are in. */
export async function runLateRecount(run: Run, deps: EngineDeps): Promise<void> {
  const lc = run.lateCheck!;
  const now = deps.now();
  if (lc.state === 'pending') {
    lc.state = 'running';
    lc.startedAt = now;
  }
  const leaves = leafChunks(run.chunks);
  for (const c of leaves) {
    const k = c.late;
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
      if (isQueueFull(reason)) k.tries = Math.max(0, (k.tries ?? 1) - 1);
      k.error = reason;
      continue;
    }
    try {
      const n = Number((await deps.api.results(jobId, 10)).rows[0]?.n ?? 0);
      if (Number.isFinite(n)) {
        k.source = n;
        delete k.error;
      } else k.error = 'The count search returned no number.';
    } catch (e) {
      k.error = `Could not read the count: ${errMessage(e)}`;
    }
  }
  let inFlight = leaves.filter((c) => c.late?.jobId).length;
  for (const c of chunksToRecount(leaves)) {
    if (inFlight >= run.config.concurrency) break;
    if (c.late?.jobId) continue;
    if (deps.canSpend && !deps.canSpend(4)) return;
    const k = (c.late ??= {});
    k.tries = (k.tries ?? 0) + 1;
    try {
      k.jobId = await deps.api.createJob(sourceCountQuery(chunkSourceQuery(run.config, c)), c.earliest, c.latest);
      inFlight++;
    } catch (e) {
      k.error = errMessage(e);
      if (e instanceof ApiError && (e.status === 429 || e.status === 503)) {
        k.tries -= 1;
        return;
      }
    }
  }
  if (leaves.some((c) => c.late?.jobId) || chunksToRecount(leaves).length) return;

  const counted = leaves.filter((c) => c.status === 'completed' && c.late?.source !== undefined);
  const grew = counted.flatMap((c) => {
    const before = lateBaseline(run, c);
    return before !== undefined && c.late!.source! > before ? [{ id: c.id, earliest: c.earliest, latest: c.latest, before, after: c.late!.source! }] : [];
  });
  Object.assign(lc, { checked: counted.length, grew, lateEvents: grew.reduce((a, g) => a + g.after - g.before, 0), finishedAt: deps.now() });
  const failed = leaves.filter((c) => c.status === 'completed' && c.late?.source === undefined).length;
  lc.state = failed && !counted.length ? 'failed' : 'completed';
  log(run, deps.now(), grew.length || failed ? 'warn' : 'info', `Late recount: ${describeLate(lc)}${failed ? ` ${failed} count ${failed === 1 ? 'search' : 'searches'} failed.` : ''}`);
}
