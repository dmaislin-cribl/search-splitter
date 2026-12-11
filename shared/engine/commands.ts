// User commands (pause, resume, stop, retry, resize, deliver…) applied to a saved run.
import { leafChunks, replanUnstarted } from '../chunking.js';
import { needsEngine } from '../store.js';
import { describeTarget, normalizeRecipients, validateNotify } from '../notify.js';
import type { Command, NotifyTarget, Run } from '../types.js';
import { TERMINAL, rememberCancel } from './chunks.js';
import { type EngineDeps, clone, isChunkTerminal, log, resetChunk } from './core.js';
import { failBatch } from './delivery.js';
import { reactivateRouting, routingRetryDone, watchCleanup } from './stream.js';
import { refreshCounts } from './refresh.js';
import { clearRestore, markRestoreReady, restoreConfig } from './restore.js';

/** A retried run counts again from scratch, including its late recount and its Lake arrival check
 * (it sends again, so the wait starts from its new last send). */
function clearLateCheck(run: Run): void {
  delete run.lateCheck;
  delete run.arrivalCheck;
  for (const c of run.chunks) delete c.late;
}

export async function applyCommand(input: Run, cmd: Command, deps: EngineDeps): Promise<Run> {
  const now = deps.now();
  // The command queue can hand back a command twice, and a stop can be queued just as a run
  // finishes (nothing reads it until the run is active again). Neither may act later: a stale stop
  // would cancel every chunk of a retried run seconds after it restarts.
  if (input.appliedCommands?.includes(cmd.id)) return input;
  const run = clone(input);
  run.appliedCommands = [...(run.appliedCommands ?? []), cmd.id].slice(-50);
  if (cmd.type === 'stop' && cmd.at < (run.activatedAt ?? run.createdAt)) {
    log(run, now, 'info', `Ignored a stop requested at ${new Date(cmd.at).toISOString()}, before the run was last started.`);
    run.updatedAt = now;
    return run;
  }
  const wasActive = needsEngine(run);
  switch (cmd.type) {
    case 'stop': {
      const cancel = async (id: string) => {
        // Cancels that fail, or don't fit this step's call budget, are retried on later steps.
        if (deps.canSpend && !deps.canSpend(1)) rememberCancel(run, id, now);
        else if (!(await deps.api.cancelJob(id))) rememberCancel(run, id, now);
      };
      for (const c of run.chunks) {
        if (c.jobId && (c.status === 'running' || c.status === 'launching')) await cancel(c.jobId);
        if (!isChunkTerminal(c)) {
          c.status = 'canceled';
          c.completedAt = now;
          delete c.notBefore;
        }
      }
      if (run.cache) {
        if (run.cache.verifyJobId) await cancel(run.cache.verifyJobId);
        if (run.cache.send === 'running' && run.cache.sendJobId) await cancel(run.cache.sendJobId);
        for (const b of run.cache.deliveries ?? []) {
          if (b.status !== 'running') continue;
          if (b.jobId) await cancel(b.jobId);
          failBatch(b, now, 'Canceled while delivering. Some events may already have been delivered.');
        }
        if (run.cache.verify === 'running') run.cache.verify = 'pending';
        if (run.cache.send === 'running') {
          run.cache.send = 'failed';
          run.cache.error = 'Canceled while sending. Some events may already have been delivered.';
        }
        delete run.cache.verifyJobId;
        run.cache.sendRequested = false;
      }
      run.status = 'canceled';
      run.finishedAt = now;
      log(run, now, 'info', `Stopped by ${cmd.by ?? 'user'}.${run.pendingCancels?.length ? ` ${run.pendingCancels.length} ${run.pendingCancels.length === 1 ? 'search' : 'searches'} could not be canceled yet; the engine keeps trying.` : ''}`);
      break;
    }
    case 'pause': {
      if (run.status !== 'running') break;
      run.status = 'paused';
      run.pausedAt = now;
      const inFlight = run.chunks.filter((c) => c.status === 'running' || c.status === 'launching').length;
      log(run, now, 'info', `Paused by ${cmd.by ?? 'user'}. No new chunks start${inFlight ? `; ${inFlight} running ${inFlight === 1 ? 'chunk finishes' : 'chunks finish'} first` : ''}.`);
      break;
    }
    case 'resume': {
      if (run.status !== 'paused') break;
      run.status = 'running';
      delete run.pausedAt;
      const left = leafChunks(run.chunks).filter((c) => c.status === 'pending').length;
      log(run, now, 'info', `Resumed by ${cmd.by ?? 'user'}. ${left} ${left === 1 ? 'chunk' : 'chunks'} to go.`);
      break;
    }
    case 'resize': {
      const parts: string[] = [];
      if (cmd.concurrency && cmd.concurrency >= 1 && cmd.concurrency !== run.config.concurrency) {
        const was = run.config.concurrency;
        run.config.concurrency = Math.floor(cmd.concurrency);
        if (run.throttle && run.throttle.limit > run.config.concurrency) delete run.throttle;
        // Throughput tuning: the user's new number is where it goes now, not only a new ceiling; tuning
        // measures again from there (and still steps down if Cribl Search is saturated).
        if (run.flow) {
          run.flow.limit = Math.min(run.flow.limit, run.config.concurrency);
          if (run.config.concurrency > was) run.flow.limit = run.config.concurrency;
          run.flow.rates = {};
          delete run.flow.holdUntil;
        }
        const inFlight = run.chunks.filter((c) => c.status === 'running' || c.status === 'launching').length;
        parts.push(`${run.config.concurrency} at a time (was ${was})${inFlight > run.config.concurrency ? `; the ${inFlight} searches running now finish first, and new ones start only while fewer than ${run.config.concurrency} are running` : run.config.concurrency > was && run.status === 'running' ? '; more searches start at the next step' : ''}`);
      }
      if (cmd.chunkSeconds && cmd.chunkSeconds > 0 && cmd.chunkSeconds !== run.config.chunkSeconds) {
        if (run.config.source) {
          log(run, now, 'warn', 'Chunk size not changed: each chunk of a history run is one whole search from Search history.');
        } else if (run.status !== 'paused') {
          log(run, now, 'warn', 'Chunk size not changed: pause the run first.');
        } else {
          const r = replanUnstarted(run.chunks, cmd.chunkSeconds, `r${now.toString(36)}_`);
          run.chunks = r.chunks;
          run.config.chunkSeconds = cmd.chunkSeconds;
          if (cmd.targetEvents) run.config.targetEvents = cmd.targetEvents;
          else delete run.config.targetEvents;
          if (cmd.chunkLabel) run.config.chunkLabel = cmd.chunkLabel;
          parts.push(`${r.removed} unstarted ${r.removed === 1 ? 'chunk' : 'chunks'} re-planned as ${r.added} of ${run.config.chunkLabel}`);
        }
      }
      if (parts.length) log(run, now, 'info', `Changed by ${cmd.by ?? 'user'}: ${parts.join('; ')}. Finished and running chunks are unchanged.`);
      break;
    }
    case 'retry': {
      // A restore that failed or timed out waits again from now; a ready one stays ready.
      if (run.restore?.state === 'failed') run.restore = { state: 'waiting', since: now, checks: 0 };
      if (run.restore) delete run.restore.clearReminded;
      let n = 0;
      for (const c of run.chunks) {
        if (c.status === 'failed' || c.status === 'canceled' || c.status === 'pending' || c.status === 'launching') {
          resetChunk(c);
          n++;
        }
      }
      if (run.cache) {
        // 'skipped' steps (an untagged export has nothing to verify) stay skipped.
        for (const k of ['create', 'verify'] as const) if (run.cache[k] !== 'completed' && run.cache[k] !== 'skipped') run.cache[k] = 'pending';
        if (n > 0 && run.cache.verify !== 'skipped') {
          run.cache.verify = 'pending';
          delete run.cache.verifyCount;
          delete run.cache.verifyStableAt;
        }
        delete run.cache.error;
      }
      const allDone = leafChunks(run.chunks).every((c) => c.status === 'completed');
      run.status = allDone && run.cache?.verify === 'completed' ? 'waiting_to_send' : 'running';
      delete run.finishedAt;
      delete run.alerted; // the retried run's outcome gets its own alert
      delete run.countCheck;
      clearLateCheck(run);
      reactivateRouting(run);
      log(run, now, 'info', n ? `Retrying ${n} unfinished ${n === 1 ? 'chunk' : 'chunks'}.` : 'Resuming.');
      break;
    }
    case 'retryFailed': {
      // Only chunks that already failed: never touches running or launching chunks, so it is safe
      // mid-run (an interrupted direct/export launch may already have written events).
      const failed = leafChunks(run.chunks).filter((c) => c.status === 'failed');
      if (!failed.length) break;
      for (const c of failed) resetChunk(c);
      if (run.cache && run.cache.verify !== 'completed' && run.cache.verify !== 'skipped') {
        run.cache.verify = 'pending';
        delete run.cache.verifyCount;
        delete run.cache.verifyStableAt;
        delete run.cache.error;
      }
      if (run.status !== 'running' && run.status !== 'paused') {
        const allDone = leafChunks(run.chunks).every((c) => c.status === 'completed');
        run.status = allDone && run.cache?.verify === 'completed' ? 'waiting_to_send' : 'running';
        delete run.finishedAt;
        delete run.alerted;
        reactivateRouting(run);
      }
      delete run.countCheck;
      clearLateCheck(run);
      log(run, now, 'info', `Retrying ${failed.length} failed ${failed.length === 1 ? 'chunk' : 'chunks'}.`);
      break;
    }
    case 'rerunChunks': {
      // Run chosen chunks again (from Validation), finished ones included. The UI says first whether
      // that duplicates data (rerunAdvice in shared/validate.ts); the engine refuses the case that
      // can't be undone: a Lake cache that was already sent.
      const want = new Set(cmd.chunkIds ?? []);
      const pick = leafChunks(run.chunks).filter((c) => want.has(c.id) && (c.status === 'completed' || c.status === 'failed' || c.status === 'canceled'));
      if (!pick.length) break;
      if (run.config.delivery === 'lake' && run.cache?.send === 'completed') {
        log(run, now, 'warn', `Re-run of ${pick.map((c) => c.id).join(', ')} refused: this run's cache was already sent, and sending again would send every chunk twice. Start a new run for the window instead.`);
        break;
      }
      for (const c of pick) {
        if (c.jobId) c.lastJobId = c.jobId; // the earlier job stays openable and exportable
        const reruns = (c.reruns ?? 0) + (c.status === 'completed' ? 1 : 0);
        resetChunk(c);
        if (reruns) c.reruns = reruns;
      }
      if (run.cache && run.cache.verify !== 'skipped') {
        run.cache.verify = 'pending';
        delete run.cache.verifyCount;
        delete run.cache.verifyStableAt;
        delete run.cache.error;
      }
      if (run.status !== 'running' && run.status !== 'paused') {
        run.status = 'running';
        delete run.finishedAt;
        delete run.alerted;
        reactivateRouting(run);
      }
      delete run.countCheck;
      clearLateCheck(run);
      const writes = run.config.delivery === 'direct' || run.config.delivery === 'export';
      log(run, now, writes ? 'warn' : 'info', `Re-running ${pick.map((c) => c.id).join(', ')}${cmd.by ? ` (asked by ${cmd.by})` : ''} from Validation.${writes ? ` Events these chunks already ${run.config.delivery === 'export' ? 'wrote to the dataset' : 'sent'} will arrive a second time.` : ''}`);
      break;
    }
    case 'send': {
      if (!run.cache || !run.config.lake) break;
      const ready = leafChunks(run.chunks).every((c) => c.status === 'completed') && run.cache.verify === 'completed';
      if (!ready) {
        log(run, now, 'warn', 'Send ignored: the cache is not complete and verified yet.');
        break;
      }
      if (run.cache.send === 'running' || (run.cache.sendRequested && run.cache.send !== 'failed' && run.cache.send !== 'completed')) {
        // A second click (or the AI tool) while a send is already under way: sending again would
        // deliver the whole cache twice.
        log(run, now, 'info', `Send requested by ${cmd.by ?? 'user'} ignored: a send is already under way.`);
        break;
      }
      run.cache.sendRequested = true;
      if (run.cache.send !== 'completed') run.cache.send = 'pending';
      if (run.cache.cleanup === 'failed') run.cache.cleanup = 'pending';
      delete run.cache.error;
      run.status = 'waiting_to_send';
      delete run.finishedAt;
      if (run.streamSetup?.some((x) => x.cleanup !== 'pending')) reactivateRouting(run);
      const failedBatches = run.cache.deliveries?.filter((b) => b.status === 'failed').length ?? 0;
      log(run, now, 'info', run.config.lake.destinations?.length
        ? failedBatches ? `Delivery of ${failedBatches} failed ${failedBatches === 1 ? 'batch' : 'batches'} requested again by ${cmd.by ?? 'user'}.` : `Delivery requested by ${cmd.by ?? 'user'}.`
        : `Send to Stream requested by ${cmd.by ?? 'user'}.`);
      break;
    }
    case 'resendAlert': {
      // Send the alert again: the engine sends the finish alert, with the run's results, to its
      // targets, or to the ones picked in the Send alert dialog, which become the run's targets.
      const notify = (cmd.notify ?? run.config.alert?.notify ?? []).filter((t) => t.id).map((t) => (t.type === 'smtp' ? { ...t, to: normalizeRecipients(t.to) } : t));
      if (!TERMINAL.has(run.status) || !notify.length || validateNotify(notify).length || run.alertResend) break;
      const before = run.config.alert?.notify ?? [];
      const changed = !!cmd.notify && notifyKey(before) !== notifyKey(notify);
      if (changed) {
        // No alert before: keep the targets only (no events), so nothing else alerts on its own.
        run.config = { ...run.config, alert: { ...(run.config.alert ?? { events: [] }), notify } };
        log(run, now, 'info', `${cmd.by ?? 'Someone'} changed the alert targets${before.length ? ` from ${before.map(describeTarget).join(', ')}` : ''} to ${notify.map(describeTarget).join(', ')}.`);
      }
      run.alertResend = { at: now, ...(cmd.by ? { by: cmd.by } : {}) };
      log(run, now, 'info', `${cmd.by ?? 'Someone'} asked to send the alert again, to ${notify.map((t) => t.id).join(', ')}.`);
      break;
    }
    case 'cleanupStream': {
      // Clean up now: try a failed (or kept) Route cleanup again on a finished run.
      if (!TERMINAL.has(run.status)) break;
      let n = 0;
      for (const x of run.streamSetup ?? []) {
        if (x.shared) {
          // A reusable Route only when asked for by name (Remove / Disable the reusable Route); cleanup
          // still keeps it while another active run uses it.
          if (cmd.cleanupMode && x.state === 'ready' && (x.cleanup === 'skipped' || x.cleanup === 'failed')) {
            x.cleanup = 'pending';
            x.cleanupMode = cmd.cleanupMode;
            delete x.error;
            routingRetryDone(x);
            n++;
          }
          continue;
        }
        if (x.cleanup === 'failed' || (x.written && (x.cleanup === 'skipped' || (x.cleanup === 'completed' && cmd.cleanupMode === 'remove')))) {
          x.cleanup = 'pending';
          if (cmd.cleanupMode) x.cleanupMode = cmd.cleanupMode;
          delete x.error;
          routingRetryDone(x);
          n++;
        }
      }
      if (n) log(run, now, 'info', `Stream Route cleanup requested by ${cmd.by ?? 'user'}.`);
      break;
    }
    case 'checkCleanup': {
      // Check again: look for the commit and deploy that make a cleanup live (after the 24 h watch).
      if (!TERMINAL.has(run.status)) break;
      let n = 0;
      for (const x of run.streamSetup ?? []) {
        if (!x.cleanupUncommitted || x.cleanup !== 'completed') continue;
        watchCleanup(x, now, true);
        n++;
      }
      if (n) log(run, now, 'info', `Check for the Stream cleanup's commit and deploy requested by ${cmd.by ?? 'user'}.`);
      break;
    }
    case 'refreshCounts': {
      const r = await refreshCounts(run, deps);
      run.countsRefresh = { at: now, ...r };
      log(run, now, 'info', r.updated || r.missing ? `Refresh counts from Cribl: updated ${r.updated} ${r.updated === 1 ? 'chunk' : 'chunks'}${r.missing ? `; Cribl no longer has statistics for ${r.missing}` : ''}.` : 'Refresh counts from Cribl: nothing to update.');
      break;
    }
    case 'restoreReady': {
      // Start copying now: the user knows the restore is done (or wants to copy what is there).
      if (!restoreConfig(run) || run.restore?.state === 'ready' || run.status !== 'running') break;
      for (const id of [run.restore?.countJob, ...Object.values(run.restore?.statusJobs ?? {})]) if (id) await deps.api.cancelJob(id).catch(() => undefined);
      await markRestoreReady(run, deps, 'user');
      break;
    }
    case 'restoreFailed': {
      // Splunk Web says Failed or Expired: stop waiting.
      if (!restoreConfig(run) || run.restore?.state === 'ready' || run.status !== 'running') break;
      run.restore = { ...(run.restore ?? { since: now, checks: 0 }), state: 'failed', error: `Marked failed by ${cmd.by ?? 'user'}.` };
      delete run.restore.countJob;
      delete run.restore.statusJobs;
      run.status = 'failed';
      run.finishedAt = now;
      log(run, now, 'error', `The DDAA restore was marked failed by ${cmd.by ?? 'user'} (Splunk Web shows Failed or Expired). Restore it again, then Retry.`);
      break;
    }
    case 'clearRestore': {
      await clearRestore(run, deps);
      break;
    }
    case 'deleteCache': {
      if (!run.cache || !run.config.lake) break;
      await deps.api.deleteDataset(run.config.lake.lakeId, run.config.lake.datasetId);
      run.cache.cleanup = 'completed';
      log(run, now, 'info', `Cache dataset ${run.config.lake.datasetId} deleted.`);
      break;
    }
  }
  if (!wasActive && needsEngine(run)) run.activatedAt = now;
  run.updatedAt = now;
  return run;
}

// ---- Step ----------------------------------------------------------------------------------------

/** The targets and recipients, for telling whether the Send alert dialog changed them. */
function notifyKey(t: NotifyTarget[]): string {
  return JSON.stringify(t.map((x) => [x.id, x.type ?? '', normalizeRecipients(x.to)]));
}
