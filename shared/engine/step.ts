// stepRun: one pass over a run, picking the next piece of work from its status.
import { leafChunks } from '../chunking.js';
import { newEngineDestinations } from '../deliver.js';
import { waitingToStart } from '../stagger.js';
import type { Run, RunStatus } from '../types.js';
import { alertConfirmDue, cacheAlertDue, resendAlert, checkAlertSent, checkAlertTargets, finishAlertDue, progressDue, raiseAlert, raiseCacheAlert, raiseProgressAlert } from './alerts.js';
import { postStageMessage } from './stages.js';
import { createCache, finalize, verifyCache } from './cache.js';
import { trackSearchLoad } from '../searchLoad.js';
import { TERMINAL, adaptChunks, launchChunks, pollChunks, retryCancels } from './chunks.js';
import { type EngineDeps, QUERY_ERROR, clone, errMessage, isChunkTerminal, log } from './core.js';
import { checkCounts } from './counts.js';
import { deliverAll, requestDestinationEngines, sendAndCleanup } from './delivery.js';
import { createExportDataset, verifyExport } from './exports.js';
import { lateRecountDue, runLateRecount, scheduleLateRecount } from './late.js';
import { arrivalDue, runArrival, scheduleArrival } from './arrival.js';
import { restoreChoreDue, restoreChores, restoreHolding, stepRestore } from './restore.js';
import { checkCleanupLive, cleanupStreamRouting, routingCleanupDue, routingPending, setupStreamRouting, watchRouting } from './stream.js';

export interface StepResult {
  run: Run;
  /** Something changed and should be saved. */
  changed: boolean;
}

/** Advances a run by one step. Safe to call repeatedly; returns unchanged runs untouched. */
export async function stepRun(input: Run, deps: EngineDeps): Promise<StepResult> {
  const sendPending = input.status === 'waiting_to_send' && !!input.cache?.sendRequested;
  const paused = input.status === 'paused';
  const cancels = !!input.pendingCancels?.length;
  // A run that just ended (stopped, or failed at a create step) still owes its alert.
  const alertDue = TERMINAL.has(input.status) && finishAlertDue(input);
  const cleanupDue = TERMINAL.has(input.status) && routingCleanupDue(input, deps.now());
  const lateDue = TERMINAL.has(input.status) && lateRecountDue(input, deps.now());
  const arrival = TERMINAL.has(input.status) && arrivalDue(input, deps.now());
  const restoreChore = restoreChoreDue(input, deps.now());
  const confirmDue = TERMINAL.has(input.status) && alertConfirmDue(input, deps.now());
  const resendDue = TERMINAL.has(input.status) && !!input.alertResend;
  if (input.status !== 'running' && !paused && !sendPending && !cancels && !alertDue && !cleanupDue && !lateDue && !arrival && !restoreChore && !confirmDue && !resendDue) return { run: input, changed: false };

  const run = clone(input);
  const before = JSON.stringify(run);
  const now = deps.now();
  run.startedAt ??= now;

  try {
    await retryCancels(run, deps);
    if ((run.status === 'running' || (run.status === 'waiting_to_send' && run.cache?.sendRequested)) && routingPending(run).length && !waitingToStart(run, now) && !restoreHolding(run)) {
      // Stream Routes go live before any chunk or delivery sends.
      const ready = await setupStreamRouting(run, deps);
      if (!ready) return finishAfterAlert(run, before, now, deps);
    }
    if ((run.status === 'running' || (run.status === 'waiting_to_send' && run.cache?.sendRequested)) && run.streamSetup?.length) {
      // While sending: the Route, Destinations and Source must still be there (pauses the run if not).
      await watchRouting(run, deps);
    }
    if (run.status === 'running' && run.config.alert?.notify?.length && !run.targetCheck) await checkAlertTargets(run, deps);
    if (run.status === 'running' && waitingToStart(run, now)) {
      // Staggered or delayed start: nothing to do until then.
      if (!run.log.some((l) => l.message.startsWith('Starts at'))) log(run, now, 'info', `Starts at ${new Date(run.startAt!).toISOString().replace('T', ' ').slice(0, 16)} UTC.`);
      return finish(run, before, now, deps);
    }
    if (run.status === 'running' && restoreHolding(run)) {
      // Restore from DDAA first: nothing launches until the restored data is searchable.
      const r = await stepRestore(run, deps);
      if (r === 'failed') return finishAfterAlert(run, before, now, deps);
      if (r === 'wait') return finish(run, before, now, deps);
    }
    if (run.status === 'running' || run.status === 'paused') {
      if (run.status === 'running' && run.cache && run.config.lake && run.cache.create !== 'completed') {
        const ok = await createCache(run, deps);
        if (!ok) return finishAfterAlert(run, before, now, deps);
      }
      if (run.status === 'running' && run.cache && run.config.export?.create && run.cache.create === 'pending') {
        const ok = await createExportDataset(run, deps);
        if (!ok) return finishAfterAlert(run, before, now, deps);
      }
      if (run.status === 'running' && run.cache && newEngineDestinations(run.config.lake?.destinations).length) await requestDestinationEngines(run, deps);
      await pollChunks(run, deps);
      if (run.status === 'running' || run.status === 'paused') {
        const note = await trackSearchLoad(run, deps.now(), deps.api, deps.canSpend);
        if (note) log(run, deps.now(), note.level, note.message);
      } else delete run.load;
      if (run.config.adaptive) adaptChunks(run, now);
      // Paused: running chunks are checked until they finish, but nothing new starts.
      if (run.engine === deps.engine && run.status === 'running') await launchChunks(run, deps);
      if (progressDue(run, deps.now())) await raiseProgressAlert(run, deps);
      const leaves = leafChunks(run.chunks);
      if (leaves.every(isChunkTerminal)) {
        const anyFailed = leaves.some((c) => c.status !== 'completed');
        if (run.countCheck && (run.countCheck.state === 'pending' || run.countCheck.state === 'running')) {
          await checkCounts(run, deps);
        } else if (anyFailed && leaves.some((c) => c.error && QUERY_ERROR.test(c.error))) {
          // The query itself is wrong: nothing ran, so the run failed (not "completed with errors").
          setFinal(run, 'failed', now);
          log(run, now, 'error', 'The query has an error, so no chunk ran. Fix it on New run (Test query shows the error) and start again.');
        } else if (anyFailed) {
          setFinal(run, 'completed_with_errors', now);
          log(run, now, 'warn', 'Some chunks did not complete. Use Retry to run them again.');
        } else if (run.config.delivery === 'export' && run.cache?.verify !== 'skipped') {
          await verifyExport(run, deps);
        } else if (!run.config.lake) {
          log(run, now, 'info', 'All chunks completed.');
          finalize(run, 'completed', now);
        } else {
          await verifyCache(run, deps);
        }
      }
    }
    if (cacheAlertDue(run)) await raiseCacheAlert(run, deps);
    if (run.status === 'waiting_to_send' && run.cache?.sendRequested) {
      if (run.config.lake?.destinations?.length) await deliverAll(run, deps);
      else await sendAndCleanup(run, deps);
    }
    // Routed to a Lake Destination: count the events in Lake once Stream has closed its files.
    if (TERMINAL.has(run.status)) scheduleArrival(run, deps.now());
    if (TERMINAL.has(run.status) && arrivalDue(run, deps.now())) await runArrival(run, deps);
    if (TERMINAL.has(run.status) && routingCleanupDue(run, deps.now())) {
      await cleanupStreamRouting(run, deps);
      await checkCleanupLive(run, deps);
    }
    if (TERMINAL.has(run.status) && finishAlertDue(run)) await raiseAlert(run, deps);
    if (TERMINAL.has(run.status) && run.alertResend && finishAlertDue(run) === false) await resendAlert(run, deps);
    if (TERMINAL.has(run.status) && alertConfirmDue(run, deps.now())) await checkAlertSent(run, deps);
    if (restoreChoreDue(run, deps.now())) restoreChores(run, deps.now());
    if (TERMINAL.has(run.status) && lateRecountDue(run, deps.now())) await runLateRecount(run, deps);
  } catch (e) {
    // Unexpected error: keep the run alive; the next step retries. Log once per distinct message.
    const msg = errMessage(e);
    const last = run.log[run.log.length - 1];
    if (last?.message !== `Engine error: ${msg}`) log(run, now, 'error', `Engine error: ${msg}`);
  }
  await postStageMessage(run, deps).catch(() => undefined);
  return finish(run, before, now, deps);
}

async function finishAfterAlert(run: Run, before: string, now: number, deps: EngineDeps): Promise<StepResult> {
  if (TERMINAL.has(run.status)) scheduleArrival(run, deps.now());
  if (TERMINAL.has(run.status) && routingCleanupDue(run, deps.now())) {
    await cleanupStreamRouting(run, deps).catch(() => undefined);
    await checkCleanupLive(run, deps).catch(() => undefined);
  }
  if (TERMINAL.has(run.status) && finishAlertDue(run)) await raiseAlert(run, deps).catch(() => undefined);
  if (restoreChoreDue(run, deps.now())) restoreChores(run, deps.now());
  await postStageMessage(run, deps).catch(() => undefined);
  return finish(run, before, now, deps);
}

export function finish(run: Run, before: string, now: number, deps: EngineDeps): StepResult {
  const changed = JSON.stringify(run) !== before;
  run.heartbeat = { by: deps.engine, at: now };
  if (changed) run.updatedAt = now;
  return { run, changed };
}

export function setFinal(run: Run, status: RunStatus, now: number): void {
  run.status = status;
  run.finishedAt = now;
  scheduleLateRecount(run, status, now);
}

/** How long create steps keep retrying 429, 5xx and network errors before the run fails. */
export async function cleanupAndFinish(run: Run, deps: EngineDeps, now: number): Promise<void> {
  const cache = run.cache!;
  const lake = run.config.lake!;
  if (lake.deleteAfterSend && cache.cleanup !== 'completed') {
    try {
      await deps.api.deleteDataset(lake.lakeId, lake.datasetId);
      cache.cleanup = 'completed';
      log(run, now, 'info', `Deleted cache dataset ${lake.datasetId}.`);
    } catch (e) {
      cache.cleanup = 'failed';
      cache.error = `The data was delivered, but the cache dataset could not be deleted: ${errMessage(e)}`;
      log(run, now, 'error', cache.error);
      cache.sendRequested = false;
      setFinal(run, 'completed_with_errors', now);
      return;
    }
  } else if (!lake.deleteAfterSend) {
    cache.cleanup = 'skipped';
  }
  cache.sendRequested = false;
  setFinal(run, cache.sendDropped ? 'completed_with_errors' : 'completed', now);
}
