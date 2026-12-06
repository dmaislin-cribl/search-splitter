// The run engine, as a step function. Each call to `stepRun` looks at a run's saved state, does the
// next bit of work (poll jobs, launch chunks, verify the cache, send, clean up) and returns the new
// state. Nothing is held in memory between steps, so:
//   - the backend can call it from a 1-minute cron tick with no browser open;
//   - the browser can call it in a loop as a fallback, and pick a run back up after a reload;
//   - a repeated or interrupted step is harmless (at-least-once delivery from the scheduler).

import { ApiError, isTerminalJobStatus, type CriblApi } from './api.js';
import { isStalled, progressDue, recordProgress, tuneFlow } from './flow.js';
import { isUnstarted, launchOrder, leafChunks, replanUnstarted, splitChunk } from './chunking.js';
import { alertQuery, chunkQuery, exportCountQuery, finalSendQuery, newCacheTag, verifyQuery, writesAsItRuns } from './query.js';
import type { CacheDestination, Chunk, Command, DeliveryBatch, EngineKind, LogEntry, Run, RunStatus, StreamRouting, StreamSetup } from './types.js';
import { buildRoute, buildRouter, checkCriblHttp, cleanupLabel, configFiles, CRIBL_HTTP_ID, DEPLOY_WAIT_MS, buildLakeOutput, hasRoute, PASSTHRU, pendingConflicts, routedTargets, shortFiles, touchesOutputs, undeployedChanges, routeInPlace, routerInPlace, withoutRoute, withRoute } from './streamRouting.js';
import { keptResultsCapCount, rowLimitApplies } from './limits.js';
import { lakeNameConflict } from './datasets.js';
import { waitingToStart } from './stagger.js';
import { chunksToCount, compareCounts, deliveredCount, describeCheck, sourceCountQuery } from './countCheck.js';
import { needsEngine } from './store.js';
import { deliveryProgress, deliveryQuery, deliveryTag, describeDestination, newEngineDestinations, planDeliveries } from './deliver.js';
import { ALERT_DELAY_TEXT, ALERTS_DATASET, ALERTS_LAKE, ALERTS_RETENTION_DAYS, alertNotification, alertNotificationId, alertSavedSearch, alertSavedSearchId, describeTarget, notifyEventQuery, type NotifyTarget } from './notify.js';

export interface EngineDeps {
  api: CriblApi;
  now: () => number;
  engine: EngineKind;
  /** Persists the run mid-step. Called after a launch intent is recorded and before the job is
   * created, so a crash in between can be detected instead of silently launching twice. */
  checkpoint?: (run: Run) => Promise<void>;
  /** Stop launching new work when the caller's API budget is nearly spent. */
  canSpend?: (calls: number) => boolean;
}

/** A launch intent older than this with no job id means the engine died mid-launch. */
export const LAUNCH_GRACE_MS = 2 * 60_000;
/** Lake verify: re-count this often until two counts match. */
export const VERIFY_INTERVAL_MS = 30_000;
/** Lake verify: give up waiting for counts to settle after this long. */
export const VERIFY_DEADLINE_MS = 15 * 60_000;
const MAX_LOG = 300;
const MAX_POLL_ERRORS = 5;

type PollErrors = Chunk & { pollErrors?: number; throttles?: number };

/** Error text from Cribl can be long (stack traces, whole queries). Cap it so run documents stay
 * small in the KV store: 1,000 chunks x 300 log lines must not grow without bound. */
const MAX_TEXT = 600;
export const clip = (t: string): string => (t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t);

export function log(run: Run, at: number, level: LogEntry['level'], message: string, chunkId?: string): void {
  run.log.push({ at, level, message: clip(message), ...(chunkId ? { chunkId } : {}) });
  if (run.log.length > MAX_LOG) run.log.splice(0, run.log.length - MAX_LOG);
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function isChunkTerminal(c: Chunk): boolean {
  return c.status === 'completed' || c.status === 'failed' || c.status === 'canceled' || c.status === 'split';
}

function backoffMs(attempt: number, base = 5_000, cap = 120_000): number {
  return Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function resetChunk(c: Chunk): void {
  // Keep counting launches across Retry, so a new attempt never reuses an old attempt's Lake tag.
  c.tries = Math.max(c.tries ?? 0, c.attempts);
  c.status = 'pending';
  c.attempts = 0;
  for (const k of [
    'notBefore', 'jobId', 'jobStatus', 'cacheTag', 'eventCount', 'sentCount', 'droppedCount',
    'maybeTruncated', 'countIsMinimum', 'error', 'startedAt', 'completedAt', 'launchedAt', 'pollErrors', 'throttles', 'check', 'writtenCount', 'progress',
  ] as const) {
    delete (c as PollErrors)[k];
  }
}

/** Records a failed attempt and schedules a retry if any are left. */
function failAttempt(run: Run, c: Chunk, now: number, reason: string, retryable = true): void {
  const maxAttempts = run.config.retries + 1;
  if (c.jobId) c.lastJobId = c.jobId; // keep the failed attempt's job so it can still be opened
  delete c.jobId;
  delete (c as PollErrors).pollErrors;
  if (retryable && c.attempts < maxAttempts) {
    c.status = 'pending';
    c.notBefore = now + backoffMs(c.attempts, 2_000, 60_000);
    c.error = clip(`Attempt ${c.attempts} failed: ${reason} Retrying.`);
    log(run, now, 'warn', `Attempt ${c.attempts} failed: ${reason} Retrying.`, c.id);
  } else {
    c.status = 'failed';
    c.error = clip(reason);
    c.completedAt = now;
    log(run, now, 'error', `Failed: ${reason}`, c.id);
  }
}

export function permissionHint(message: string): string | undefined {
  const grant = runtimeGrant(message);
  if (grant) {
    return `${message} This needs the Search permission ${grant}: an admin can grant it to the app (GET on /m/default_search/search/srr/${grant}, included in the app's policies) or to your role.`;
  }
  if (/not allowed to (export|send)|permission denied|unauthori[sz]ed/i.test(message)) {
    return `${message} Exporting to Lake or sending to Stream needs that permission and access to the dataset.`;
  }
  if (/forbidden|HTTP 403/i.test(message)) {
    return `${message} The call was not allowed. Check that the app is shared with you, that its policies were approved, and your own role.`;
  }
  return undefined;
}

/** The Search runtime permission behind an operator refusal, e.g. exportToLake. */
export function runtimeGrant(message: string): string | undefined {
  if (/not allowed to export data to lake dataset/i.test(message)) return 'exportToLake';
  if (/not allowed to export data to lakehouse engine dataset/i.test(message)) return 'exportToSearchEngine';
  if (/not allowed to send .*(worker ?group|group)/i.test(message)) return 'sendToCustomWorkerGroup';
  if (/not allowed to send .*url/i.test(message)) return 'sendToUrl';
  return undefined;
}

/**
 * A permission failure is final: the attempt fails with a message naming the missing grant. Runs
 * execute on Cribl, where backend functions act with the app's approved policies alone, so the fix
 * is an admin approving them. (Older builds: a server-side refusal moved the run to the browser.)
 */
function permissionFailure(run: Run, c: Chunk, now: number, hint: string): void {
  failAttempt(run, c, now, hint, false);
}

// ---- Commands ------------------------------------------------------------------------------------

/** Applies a user command. Returns the new run. Stop cancels in-flight jobs (best effort). */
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
        if (deps.canSpend && !deps.canSpend(1)) rememberCancel(run, id);
        else if (!(await deps.api.cancelJob(id))) rememberCancel(run, id);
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
        run.config.concurrency = Math.floor(cmd.concurrency);
        if (run.throttle && run.throttle.limit > run.config.concurrency) delete run.throttle;
        parts.push(`${run.config.concurrency} at a time`);
      }
      if (cmd.chunkSeconds && cmd.chunkSeconds > 0 && cmd.chunkSeconds !== run.config.chunkSeconds) {
        if (run.status !== 'paused') {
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
      log(run, now, 'info', `Retrying ${failed.length} failed ${failed.length === 1 ? 'chunk' : 'chunks'}.`);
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
    case 'cleanupStream': {
      // Clean up now: try a failed (or kept) Route cleanup again on a finished run.
      if (!TERMINAL.has(run.status)) break;
      let n = 0;
      for (const x of run.streamSetup ?? []) {
        if (x.shared) continue; // reusable Routes are shared with other runs: removed only in Stream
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
  const alertDue = TERMINAL.has(input.status) && !!input.config.alert && !input.alerted;
  const cleanupDue = TERMINAL.has(input.status) && routingCleanupDue(input, deps.now());
  if (input.status !== 'running' && !paused && !sendPending && !cancels && !alertDue && !cleanupDue) return { run: input, changed: false };

  const run = clone(input);
  const before = JSON.stringify(run);
  const now = deps.now();
  run.startedAt ??= now;

  try {
    await retryCancels(run, deps);
    if ((run.status === 'running' || (run.status === 'waiting_to_send' && run.cache?.sendRequested)) && routingPending(run).length && !waitingToStart(run, now)) {
      // Stream Routes go live before any chunk or delivery sends.
      const ready = await setupStreamRouting(run, deps);
      if (!ready) return finishAfterAlert(run, before, now, deps);
    }
    if (run.status === 'running' && waitingToStart(run, now)) {
      // Staggered or delayed start: nothing to do until then.
      if (!run.log.some((l) => l.message.startsWith('Starts at'))) log(run, now, 'info', `Starts at ${new Date(run.startAt!).toISOString().replace('T', ' ').slice(0, 16)} UTC.`);
      return finish(run, before, now, deps);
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
      if (run.config.adaptive) adaptChunks(run, now);
      // Paused: running chunks are checked until they finish, but nothing new starts.
      if (run.engine === deps.engine && run.status === 'running') await launchChunks(run, deps);
      const leaves = leafChunks(run.chunks);
      if (leaves.every(isChunkTerminal)) {
        const anyFailed = leaves.some((c) => c.status !== 'completed');
        if (run.countCheck && (run.countCheck.state === 'pending' || run.countCheck.state === 'running')) {
          await checkCounts(run, deps);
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
    if (run.status === 'waiting_to_send' && run.cache?.sendRequested) {
      if (run.config.lake?.destinations?.length) await deliverAll(run, deps);
      else await sendAndCleanup(run, deps);
    }
    if (TERMINAL.has(run.status) && routingCleanupDue(run, deps.now())) await cleanupStreamRouting(run, deps);
    if (TERMINAL.has(run.status) && run.config.alert && !run.alerted) await raiseAlert(run, deps);
  } catch (e) {
    // Unexpected error: keep the run alive; the next step retries. Log once per distinct message.
    const msg = errMessage(e);
    const last = run.log[run.log.length - 1];
    if (last?.message !== `Engine error: ${msg}`) log(run, now, 'error', `Engine error: ${msg}`);
  }
  return finish(run, before, now, deps);
}

async function finishAfterAlert(run: Run, before: string, now: number, deps: EngineDeps): Promise<StepResult> {
  if (TERMINAL.has(run.status) && routingCleanupDue(run, deps.now())) await cleanupStreamRouting(run, deps).catch(() => undefined);
  if (TERMINAL.has(run.status) && run.config.alert && !run.alerted) await raiseAlert(run, deps).catch(() => undefined);
  return finish(run, before, now, deps);
}

function finish(run: Run, before: string, now: number, deps: EngineDeps): StepResult {
  const changed = JSON.stringify(run) !== before;
  run.heartbeat = { by: deps.engine, at: now };
  if (changed) run.updatedAt = now;
  return { run, changed };
}

function setFinal(run: Run, status: RunStatus, now: number): void {
  run.status = status;
  run.finishedAt = now;
}

/** How long create steps keep retrying 429, 5xx and network errors before the run fails. */
export const CREATE_RETRY_MS = 15 * 60_000;

/** Throttling, a server error or a network error: worth trying again. */
export function isTransient(e: unknown): boolean {
  if (e instanceof ApiError) return e.status === 408 || e.status === 429 || e.status >= 500;
  // fetch() rejects with a TypeError on network failures; our own errors are plain Errors.
  return e instanceof TypeError || (e instanceof Error && /fetch failed|network|ECONNRESET|ETIMEDOUT|socket hang up|aborted/i.test(e.message));
}

/** A create step hit a transient error: wait and try again on a later step, up to CREATE_RETRY_MS. */
function waitOnTransient(run: Run, now: number, e: unknown, what: string): boolean {
  const cache = run.cache!;
  if (!isTransient(e)) return false;
  cache.createErrorSince ??= now;
  if (now - cache.createErrorSince > CREATE_RETRY_MS) return false;
  const tries = (cache.createRetries = (cache.createRetries ?? 0) + 1);
  cache.createRetryAt = now + backoffMs(tries, 5_000, 120_000) + (e instanceof ApiError && e.retryAfterMs ? Math.min(e.retryAfterMs, 120_000) : 0);
  if (tries === 1) log(run, now, 'warn', `Could not create ${what} yet (${errMessage(e)}). Trying again for up to ${CREATE_RETRY_MS / 60_000} minutes.`);
  return true;
}

function createDue(run: Run, now: number): boolean {
  return (run.cache?.createRetryAt ?? 0) <= now;
}

function createDone(run: Run): void {
  delete run.cache!.createErrorSince;
  delete run.cache!.createRetries;
  delete run.cache!.createRetryAt;
}

async function createCache(run: Run, deps: EngineDeps): Promise<boolean> {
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

async function pollChunks(run: Run, deps: EngineDeps): Promise<void> {
  const timeoutMs = run.config.jobTimeoutMinutes * 60_000;
  for (const c of run.chunks as PollErrors[]) {
    const now = deps.now();
    if (c.status === 'launching' && !c.jobId) {
      // Intent recorded but the job id never came back: the engine died during the launch.
      if ((c.launchedAt ?? 0) + LAUNCH_GRACE_MS > now) continue;
      if (writesAsItRuns(run.config.delivery)) {
        c.status = 'failed';
        c.completedAt = now;
        c.error = `The engine stopped while launching this chunk, so it may or may not have run and ${run.config.delivery === 'export' ? 'written events to the dataset' : 'sent events'}. Check the destination, then use Retry if needed.`;
        log(run, now, 'error', c.error, c.id);
      } else {
        // Search-only results are not delivered anywhere, and Lake reads only the tagged attempt
        // that completes, so relaunching cannot duplicate data.
        c.status = 'pending';
        log(run, now, 'warn', 'Launch was interrupted; launching again.', c.id);
      }
      continue;
    }
    if (c.status !== 'running' || !c.jobId) continue;
    if (deps.canSpend && !deps.canSpend(3)) return;

    let status: string;
    try {
      status = await deps.api.jobStatus(c.jobId);
      delete c.pollErrors;
    } catch (e) {
      // The job's outcome is unknown. Search-only and Lake attempts can safely run again (Lake reads
      // only the tag of the attempt that completes); direct and export ones may already have written.
      const safe = retrySafe(run);
      const unsure = safe ? '' : ` It may have ${run.config.delivery === 'export' ? 'written events to the dataset' : 'sent events'}, so it was not run again automatically. Check the destination, then use Retry if needed.`;
      if (e instanceof ApiError && e.status === 404) {
        failAttempt(run, c, now, `The search job no longer exists in Cribl Search.${unsure}`, safe);
      } else if ((c.pollErrors = (c.pollErrors ?? 0) + 1) >= MAX_POLL_ERRORS) {
        const jobId = c.jobId;
        const canceled = await deps.api.cancelJob(jobId);
        if (!canceled) rememberCancel(run, jobId);
        failAttempt(run, c, now, `Could not check the job status: ${errMessage(e)}${unsure}`, safe);
      }
      continue;
    }
    c.jobStatus = status;

    if (!isTerminalJobStatus(status)) {
      if (status === 'running' && run.config.stallMinutes && progressDue(c, now) && (!deps.canSpend || deps.canSpend(4))) {
        const p = await deps.api.jobProgress(c.jobId);
        if (p) recordProgress(c, p.value, p.out, now);
      }
      if (status === 'running' && isStalled(c, run.config.stallMinutes, now)) {
        await handleStall(run, c, now, deps);
        continue;
      }
      if (c.startedAt && now - c.startedAt > timeoutMs) {
        if (!(await deps.api.cancelJob(c.jobId))) rememberCancel(run, c.jobId);
        if (run.config.adaptive && run.config.delivery === 'search') {
          const halves = splitChunk(c, run.config.minChunkSeconds);
          if (halves) {
            c.status = 'split';
            c.completedAt = now;
            c.error = `Timed out after ${run.config.jobTimeoutMinutes} minutes.`;
            run.chunks.splice(run.chunks.indexOf(c) + 1, 0, ...halves);
            log(run, now, 'info', `Timed out after ${run.config.jobTimeoutMinutes} minutes. Split into ${halves[0].id} and ${halves[1].id} (adaptive chunk sizing).`, c.id);
            continue;
          }
        }
        failAttempt(run, c, now, `Timed out after ${run.config.jobTimeoutMinutes} minutes.`, !writesAsItRuns(run.config.delivery));
      }
      continue;
    }
    if (status !== 'completed') {
      const reason = (await deps.api.jobFailureReason(c.jobId)) ?? `The search ${status}.`;
      const hint = permissionHint(reason);
      if (hint) {
        permissionFailure(run, c, now, hint);
      } else if (isQueueFull(reason)) {
        // Cribl canceled the job because its search queue was full: it never ran, so this is
        // throttling, not a failure of the chunk.
        delete c.jobId;
        throttle(run, c, now, run.chunks.filter((x) => x.status === 'running' || x.status === 'launching').length, reason);
      } else if (status === 'canceled') {
        failAttempt(run, c, now, reason, false);
      } else if (retrySafe(run)) {
        failAttempt(run, c, now, reason, true);
      } else {
        // A direct or export job failed part-way: retry on its own only if it delivered nothing.
        const m = run.config.delivery === 'direct' ? await deps.api.sendMetrics(c.jobId).catch(() => undefined) : undefined;
        const nothingSent = !!m && (m.sent ?? 0) === 0 && (m.dropped ?? 0) === 0;
        failAttempt(
          run, c, now,
          nothingSent ? reason : `${reason} It may already have ${run.config.delivery === 'export' ? 'written some events to the dataset' : 'sent some events'}, so it was not run again automatically. Check the destination, then use Retry if needed.`,
          nothingSent,
        );
      }
      continue;
    }
    await completeChunk(run, c, deps);
  }
}

/**
 * A running chunk made no progress for stallMinutes: cancel it, then retry it where that cannot
 * duplicate data (search-only, Lake cache, tagged exports, or a send that delivered nothing yet).
 * A chunk that stalls a second time is split in half when it can be.
 */
async function handleStall(run: Run, c: PollErrors, now: number, deps: EngineDeps): Promise<void> {
  const jobId = c.jobId!;
  if (!(await deps.api.cancelJob(jobId))) rememberCancel(run, jobId);
  c.stalls = (c.stalls ?? 0) + 1;
  const mins = run.config.stallMinutes!;
  const why = `Made no progress for ${mins} minutes, so its search was canceled${c.stalls > 1 ? ` (stall ${c.stalls})` : ''}.`;
  const safe = retrySafe(run) || (run.config.delivery === 'direct' && (c.progress?.out ?? 0) === 0);
  if (safe && c.stalls >= 2) {
    const halves = splitChunk(c, run.config.minChunkSeconds);
    if (halves) {
      c.lastJobId = jobId;
      c.status = 'split';
      c.completedAt = now;
      c.error = why;
      run.chunks.splice(run.chunks.indexOf(c) + 1, 0, ...halves);
      log(run, now, 'warn', `${why} It stalled before too, so it was split into ${halves[0].id} and ${halves[1].id}.`, c.id);
      return;
    }
  }
  failAttempt(
    run, c, now,
    safe ? why : `${why} It may already have ${run.config.delivery === 'export' ? 'written some events to the dataset' : 'sent some events'}, so it was not run again automatically. Check the destination, then use Retry if needed.`,
    safe,
  );
}

async function completeChunk(run: Run, c: Chunk, deps: EngineDeps): Promise<void> {
  const now = deps.now();
  const { delivery, rowLimit } = run.config;
  if (delivery === 'direct') {
    const m = await deps.api.sendMetrics(c.jobId!);
    c.sentCount = m?.sent;
    c.droppedCount = m?.dropped;
    c.eventCount = m?.sent ?? (run.config.send?.tee ? await deps.api.resultCount(c.jobId!) : undefined);
  } else if (delivery === 'search') {
    c.eventCount = await deps.api.resultCount(c.jobId!);
  } else if (delivery === 'export') {
    // Export reports what it wrote. Tagged runs replace this with an exact count after the run.
    // With tee=true the job keeps the events instead of export statistics, so count those.
    if (run.config.export?.tee) {
      c.eventCount = await deps.api.resultCount(c.jobId!);
      c.sentCount = c.eventCount;
    } else {
      const m = await deps.api.exportStats(c.jobId!);
      c.sentCount = m?.sent;
      c.droppedCount = m?.dropped;
      c.eventCount = m?.sent;
    }
  }
  else if (delivery === 'lake') {
    // The verify step reads the exact counts from the cache. What the export reported writing is
    // a floor for them, so verify never settles on a cache that is still filling (or empty).
    const m = await deps.api.exportStats(c.jobId!).catch(() => undefined);
    if (m?.sent !== undefined) c.writtenCount = m.sent;
    else delete c.writtenCount;
  }
  // Lake: counts come from the verify step, which reads the cache itself.
  // The row limit caps what a job keeps, not what export writes (shared/limits.ts).
  const atLimit = rowLimit > 0 && c.eventCount !== undefined && c.eventCount >= rowLimit;
  c.maybeTruncated = atLimit && rowLimitApplies(run.config);
  c.countIsMinimum = atLimit && keptResultsCapCount(run.config);
  if (!c.countIsMinimum) delete c.countIsMinimum;
  c.completedAt = now;
  c.jobStatus = 'completed';
  delete c.error;

  if (c.maybeTruncated && run.config.autoSplit && delivery === 'search' && trySplit(run, c, now)) return;

  c.status = 'completed';
  if (c.droppedCount) {
    c.error = `${c.droppedCount.toLocaleString()} events were dropped by the ${delivery === 'export' ? 'export' : 'send'} operator.`;
    log(run, now, 'warn', c.error, c.id);
  }
  if (c.maybeTruncated) {
    log(run, now, 'warn', `Returned ${c.eventCount?.toLocaleString()} events, at or above the row limit. Results may be truncated.`, c.id);
  }
  if (c.countIsMinimum) {
    log(run, now, 'info', `The search job kept only the first ${c.eventCount?.toLocaleString()} results (tee=true), so at least that many events were exported. The export itself wrote every event${run.config.export?.tag ? '; the exact count follows when the run finishes' : ''}.`, c.id);
  }
}

/** Replaces `c` with two halves. Returns false when the chunk is already at the minimum size. */
function trySplit(run: Run, c: Chunk, now: number): boolean {
  const halves = splitChunk(c, run.config.minChunkSeconds);
  if (!halves) {
    log(run, now, 'warn', 'Hit the row limit but is already at the minimum chunk size, so it was not split.', c.id);
    return false;
  }
  c.status = 'split';
  const idx = run.chunks.indexOf(c);
  run.chunks.splice(idx + 1, 0, ...halves);
  log(run, now, 'info', `Hit the row limit (${c.eventCount?.toLocaleString()} events). Split into ${halves[0].id} and ${halves[1].id}.`, c.id);
  return true;
}

/**
 * Whether a chunk whose last attempt may have written can be launched again without asking.
 * Search-only and Lake-cache runs: yes (Lake reads only the tag of the attempt that completes).
 * Tagged exports: yes, because every row carries its attempt's tag, so leftovers are counted and
 * can be filtered out. Direct to Stream and untagged exports: no, a retry could duplicate events.
 */
export function retrySafe(run: Run): boolean {
  if (!writesAsItRuns(run.config.delivery)) return true;
  return run.config.delivery === 'export' && !!run.config.export?.tag;
}

/** Cribl canceled the job because its search queue was full ("Search queue limit reached"). */
export function isQueueFull(reason: string): boolean {
  return /queue limit reached|search queue (is )?full|too many (concurrent|queued) searches/i.test(reason);
}

/** Cribl is refusing new searches: give the attempt back, back off, and lower the run's launch limit. */
function throttle(run: Run, c: PollErrors, now: number, inFlight: number, reason?: string, retryAfterMs?: number): void {
  c.attempts -= 1;
  if (c.tries) c.tries -= 1;
  c.status = 'pending';
  c.jobStatus = 'throttled';
  c.throttles = (c.throttles ?? 0) + 1;
  c.notBefore = now + Math.max(backoffMs(c.throttles), Math.min(retryAfterMs ?? 0, 10 * 60_000));
  delete (c as PollErrors).pollErrors;
  const lowered = Math.max(1, Math.min(run.throttle?.limit ?? run.config.concurrency, inFlight || 1) - (inFlight > 1 ? 1 : 0));
  if (!run.throttle || lowered < run.throttle.limit) {
    run.throttle = { limit: lowered, at: now };
    log(run, now, 'warn', `${reason ? `${reason} ` : ''}Cribl Search is throttling new searches; running at most ${lowered} at a time for now, and raising it again as searches are accepted.`, c.id);
  } else run.throttle.at = now;
}

/** Keeps a job whose cancel failed, so later steps try again (it may still be running or sending). */
function rememberCancel(run: Run, jobId: string): void {
  run.pendingCancels = [...new Set([...(run.pendingCancels ?? []), jobId])].slice(-200);
}

/** Retries cancels that failed earlier. Runs on every step, including for stopped runs. */
async function retryCancels(run: Run, deps: EngineDeps): Promise<void> {
  if (!run.pendingCancels?.length) return;
  const left: string[] = [];
  for (const id of run.pendingCancels) {
    if (deps.canSpend && !deps.canSpend(2)) {
      left.push(id);
      continue;
    }
    if (!(await deps.api.cancelJob(id))) left.push(id);
  }
  if (left.length) run.pendingCancels = left;
  else {
    delete run.pendingCancels;
    log(run, deps.now(), 'info', 'Canceled the searches that could not be canceled earlier.');
  }
}

async function launchChunks(run: Run, deps: EngineDeps): Promise<void> {
  const inFlight = run.chunks.filter((c) => c.status === 'running' || c.status === 'launching').length;
  const now0 = deps.now();
  // After throttling, raise the limit by one every THROTTLE_RECOVER_MS without another refusal.
  if (run.throttle && now0 - run.throttle.at >= THROTTLE_RECOVER_MS) {
    run.throttle = { limit: run.throttle.limit + 1, at: now0 };
    if (run.throttle.limit >= run.config.concurrency) {
      delete run.throttle;
      log(run, now0, 'info', `Cribl Search stopped throttling; back to ${run.config.concurrency} at a time.`);
    }
  }
  const pending = run.chunks.some((c) => c.status === 'pending');
  const flow = tuneFlow(run, now0, pending);
  if (flow.message) log(run, now0, 'info', flow.message);
  const limit = Math.min(run.config.concurrency, run.throttle?.limit ?? Infinity, flow.limit);
  let slots = Math.max(0, limit - inFlight);
  if (!slots) return;
  const gapMs = (run.config.launchGapSeconds ?? 0) * 1000;
  for (const c of launchOrder(run.chunks, run.config.order) as PollErrors[]) {
    if (!slots) return;
    const now = deps.now();
    if (c.status !== 'pending' || (c.notBefore ?? 0) > now) continue;
    // Launch gap: chunk searches start at least gapMs apart (one per step when steps are closer).
    if (gapMs && run.lastLaunchAt && now - run.lastLaunchAt < gapMs) return;
    if (deps.canSpend && !deps.canSpend(4)) return;

    c.attempts += 1;
    c.tries = Math.max((c.tries ?? 0) + 1, c.attempts);
    c.status = 'launching';
    c.launchedAt = now;
    delete c.jobId;
    delete c.error;
    if (run.config.delivery === 'lake' || (run.config.delivery === 'export' && run.config.export?.tag)) c.cacheTag = newCacheTag(run.id, c.id, c.tries);
    if (deps.checkpoint) {
      try {
        await deps.checkpoint(run);
      } catch (e) {
        // The launch intent couldn't be saved, so don't launch: nothing has run yet.
        c.attempts -= 1;
        if (c.tries) c.tries -= 1;
        c.status = 'pending';
        delete c.launchedAt;
        delete c.cacheTag;
        c.notBefore = now + 15_000;
        log(run, now, 'warn', `Could not save the launch before starting it (${errMessage(e)}); trying again shortly.`, c.id);
        return;
      }
    }

    try {
      const query = chunkQuery(run.config, run.id, c.cacheTag);
      const id = await deps.api.createJob(query, c.earliest, c.latest);
      c.jobId = id;
      c.status = 'running';
      c.jobStatus = 'new';
      c.startedAt = deps.now();
      run.lastLaunchAt = c.startedAt;
      delete c.progress;
      delete c.notBefore;
      delete c.throttles;
      slots--;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 429 || e.status === 503)) {
        // Cribl Search is limiting new searches. Not the chunk's fault: give the attempt back.
        throttle(run, c, now, inFlight, undefined, e.retryAfterMs);
        return; // don't hammer the API with more launches this step
      }
      const msg = errMessage(e);
      const hint = permissionHint(msg);
      if (hint) {
        permissionFailure(run, c, now, hint);
        if (run.engine !== deps.engine) return; // handed off: launch nothing more here
      } else if (!retrySafe(run) && !(e instanceof ApiError && e.status >= 400 && e.status < 500)) {
        // A network error or 5xx: the request may have reached Cribl and started a job that writes.
        failAttempt(run, c, now, `${msg} The search may have started anyway, so it was not run again automatically. Check the destination and Cribl Search's job list, then use Retry if needed.`, false);
      } else {
        failAttempt(run, c, now, msg, true);
      }
    }
  }
}

async function verifyCache(run: Run, deps: EngineDeps): Promise<void> {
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
    c.maybeTruncated = limit > 0 && c.eventCount >= limit && rowLimitApplies(run.config);
    if (c.maybeTruncated && run.config.autoSplit && trySplit(run, c, now)) split++;
  }
  if (split) {
    // The truncated attempts stay in the dataset but are excluded by the sc_try filter.
    cache.verify = 'pending';
    delete cache.verifyCount;
    delete cache.verifyStableAt;
    delete cache.verifyNextAt;
    log(run, now, 'info', `Split ${split} ${split === 1 ? 'chunk' : 'chunks'} that hit the row limit; running the halves.`);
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
function enterWaitingToSend(run: Run, now: number): void {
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
function finalize(run: Run, status: RunStatus, now: number): void {
  if (run.config.verifyCounts && run.countCheck?.state !== 'completed' && run.countCheck?.state !== 'failed') {
    run.countCheck = { state: 'pending', then: status, startedAt: now };
    log(run, now, 'info', 'Counting what the query matches in each chunk, to compare with what was delivered (Verify counts).');
    return;
  }
  if (status === 'waiting_to_send') enterWaitingToSend(run, now);
  else setFinal(run, status, now);
}

/** Verify counts: count the source for each completed chunk, a few at a time, then compare. */
async function checkCounts(run: Run, deps: EngineDeps): Promise<void> {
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
  // Launch more, up to the run's chunks at a time.
  let inFlight = leaves.filter((c) => c.check?.jobId).length;
  for (const c of chunksToCount(leaves)) {
    if (inFlight >= run.config.concurrency) break;
    if (c.check?.jobId) continue;
    if (deps.canSpend && !deps.canSpend(4)) return;
    const k = (c.check ??= {});
    k.tries = (k.tries ?? 0) + 1;
    try {
      k.jobId = await deps.api.createJob(sourceCountQuery(run.config.query), c.earliest, c.latest);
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
async function settleCount(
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
export const ENGINE_READY_TIMEOUT_MS = 60 * 60_000;
const ENGINE_DEAD = new Set(['failed', 'terminated']);

async function createExportDataset(run: Run, deps: EngineDeps): Promise<boolean> {
  const t = run.config.export!;
  const cache = run.cache!;
  const now = deps.now();
  const what = t.kind === 'search' ? 'Search dataset' : 'Lake dataset';
  if (!createDue(run, now)) return false;
  try {
    if (t.kind === 'search') {
      const engineId = t.create!.engineId!;
      // 1) A new engine: ask for it once, then wait (across ticks) until it is Ready.
      if (t.create!.newEngine && cache.engineRequestedAt === undefined) {
        const created = await deps.api.createEngine(engineId, t.create!.newEngine.tierSize, `Created by Search Splitter for run "${run.config.name}".`);
        cache.engineRequestedAt = now;
        log(run, now, 'info', created ? `Requested lakehouse engine ${engineId} (${t.create!.newEngine.tierSize}). Waiting for it to be Ready.` : `Lakehouse engine ${engineId} already exists; using it.`);
      }
      const engine = await deps.api.getEngine(engineId);
      const status = engine?.status ?? (engine ? 'ready' : 'missing');
      if (status !== cache.engineStatus) {
        if (cache.engineStatus !== undefined || status !== 'ready') log(run, now, 'info', `Lakehouse engine ${engineId}: ${status}.`);
        cache.engineStatus = status;
      }
      if (!engine || ENGINE_DEAD.has(status) || engine.deleting) {
        throw new Error(!engine ? `Lakehouse engine ${engineId} was not found.` : `Lakehouse engine ${engineId} is ${engine.deleting ? 'being deleted' : status}.`);
      }
      if (status !== 'ready') {
        const since = cache.engineRequestedAt ?? run.startedAt ?? now;
        if (now - since > ENGINE_READY_TIMEOUT_MS) {
          throw new Error(`Lakehouse engine ${engineId} was still ${status} after ${ENGINE_READY_TIMEOUT_MS / 60_000} minutes.`);
        }
        return false; // check again next pass; chunks wait for the dataset
      }
      // 2) The dataset on that engine.
      const created = await deps.api.createSearchDataset(t.datasetId, engineId, t.create!.retentionDays, `Created by Search Splitter for run "${run.config.name}".`);
      cache.create = 'completed';
      createDone(run);
      log(run, now, 'info', created ? `Created Search dataset ${t.datasetId} on engine ${engineId}.` : `Search dataset ${t.datasetId} already exists; exporting into it.`);
      return true;
    }
    const conflict = lakeNameConflict(t.datasetId, await deps.api.listDatasets(t.lakeId ?? 'default'));
    if (conflict) throw new Error(conflict);
    const created = await deps.api.createDataset(
      t.lakeId ?? 'default',
      t.datasetId,
      t.create!.retentionDays,
      `Created by Search Splitter for run "${run.config.name}".`,
      t.create!.searchVersion,
    );
    cache.create = 'completed';
    createDone(run);
    log(run, now, 'info', created ? `Created Lake dataset ${t.datasetId}${t.create!.searchVersion ? ` (Search ${t.create!.searchVersion})` : ''}.` : `Lake dataset ${t.datasetId} already exists; exporting into it.`);
    return true;
  } catch (e) {
    if (waitOnTransient(run, now, e, `the ${what}`)) return false;
    const hint = permissionHint(errMessage(e));
    cache.create = 'failed';
    cache.error = clip(`Could not create the ${what}: ${hint ?? errMessage(e)}`);
    setFinal(run, 'failed', now);
    log(run, now, 'error', cache.error);
    return false;
  }
}

/** Export runs with tags: count what each attempt wrote, set exact per-chunk counts, and report
 * events left in the dataset by attempts that were retried. */
async function verifyExport(run: Run, deps: EngineDeps): Promise<void> {
  const cache = run.cache!;
  const t = run.config.export!;
  const now = deps.now();
  if (cache.verify === 'pending' || cache.verify === 'failed') {
    cache.verify = 'running';
    cache.verifyStartedAt = now;
    delete cache.verifyCount;
    delete cache.verifyStableAt;
    delete cache.verifyNextAt;
    delete cache.verifyJobId;
    delete cache.error;
    log(run, now, 'info', `All chunks exported. Counting the events in ${t.datasetId} until the totals settle.`);
  }
  const counts = await settleCount(run, deps, exportCountQuery(t.datasetId, run.id), `dataset ${t.datasetId}`);
  if (!counts) return;
  const leaves = leafChunks(run.chunks);
  const limit = run.config.rowLimit;
  let kept = 0;
  for (const c of leaves) {
    if (!c.cacheTag) continue;
    c.eventCount = counts.byTag.get(c.cacheTag) ?? 0;
    c.sentCount = c.eventCount; // the exact count replaces what the job reported (capped with tee=true)
    // Exact count from the dataset. Only a Lakehouse export with tee=true can have been capped.
    c.maybeTruncated = limit > 0 && c.eventCount >= limit && rowLimitApplies(run.config);
    delete c.countIsMinimum;
    kept += c.eventCount;
  }
  cache.verify = 'completed';
  delete cache.verifyNextAt;
  cache.verifyCount = kept;
  cache.superseded = counts.total - kept;
  const finalTags = new Set(leaves.map((c) => c.cacheTag));
  cache.supersededTags = [...counts.byTag.keys()].filter((tag) => !finalTags.has(tag)).slice(0, 200);
  cache.note = cache.superseded
    ? `${kept.toLocaleString()} events written to ${t.datasetId}. Another ${cache.superseded.toLocaleString()} come from attempts that were retried; the Validation tab has a query that excludes them.`
    : `${kept.toLocaleString()} events written to ${t.datasetId}.`;
  log(run, now, cache.superseded ? 'warn' : 'info', cache.note);
  finalize(run, cache.superseded || leaves.some((c) => c.maybeTruncated) ? 'completed_with_errors' : 'completed', now);
}

function verifyFailedOrWait(run: Run, now: number, message: string, hard = false): void {
  const cache = run.cache!;
  if (hard || now - (cache.verifyStartedAt ?? now) > VERIFY_DEADLINE_MS) {
    cache.verify = 'failed';
    cache.error = message;
    setFinal(run, 'completed_with_errors', now);
    log(run, now, 'error', message);
    return;
  }
  cache.verifyNextAt = now + VERIFY_INTERVAL_MS;
  log(run, now, 'warn', `${message} Trying again.`);
}

async function sendAndCleanup(run: Run, deps: EngineDeps): Promise<void> {
  const cache = run.cache!;
  const lake = run.config.lake!;
  const target = run.config.send!;
  const now = deps.now();

  if (cache.send !== 'completed') {
    if (cache.send !== 'running') {
      if (deps.canSpend && !deps.canSpend(2)) return;
      const tags = leafChunks(run.chunks).map((c) => c.cacheTag).filter((t): t is string => !!t);
      cache.send = 'running';
      delete cache.sendJobId;
      if (deps.checkpoint) await deps.checkpoint(run);
      try {
        cache.sendJobId = await deps.api.createJob(finalSendQuery(lake.datasetId, tags, target, run.config.maxResults, run.id), run.config.earliest, run.config.latest);
        cache.sendJobStatus = 'new';
        log(run, now, 'info', 'Sending the cache to Stream in one search.');
      } catch (e) {
        if (e instanceof ApiError && (e.status === 429 || e.status === 503)) {
          cache.send = 'pending';
          return;
        }
        const hint = permissionHint(errMessage(e));
        return sendFailed(run, now, hint ?? errMessage(e));
      }
      return;
    }
    if (!cache.sendJobId) {
      // Engine stopped between recording the send and creating the job. Never resend automatically.
      return sendFailed(run, now, 'The engine stopped while starting the send, so it may or may not have run.');
    }
    let status: string;
    try {
      status = await deps.api.jobStatus(cache.sendJobId);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return sendFailed(run, now, 'The send job no longer exists.');
      return;
    }
    cache.sendJobStatus = status;
    if (!isTerminalJobStatus(status)) return;
    if (status !== 'completed') {
      const reason = (await deps.api.jobFailureReason(cache.sendJobId)) ?? `The send search ${status}.`;
      return sendFailed(run, now, permissionHint(reason) ?? reason);
    }
    const m = await deps.api.sendMetrics(cache.sendJobId);
    cache.sendEvents = m?.sent;
    cache.sendDropped = m?.dropped;
    cache.send = 'completed';
    log(run, now, m?.dropped ? 'warn' : 'info',
      m ? `Send finished: ${m.sent?.toLocaleString() ?? '?'} delivered, ${(m.dropped ?? 0).toLocaleString()} dropped.` : 'Send finished.');
  }

  await cleanupAndFinish(run, deps, now);
}

/** After everything was delivered: delete the cache if asked, then finish the run. */
// ---- Stream routing (shared/streamRouting.ts) ----------------------------------------------------

/** The routing a setup was planned from. */
function routingOf(run: Run, s: StreamSetup): StreamRouting | undefined {
  return routedTargets(run.config).find((t) => t.key === s.key)?.send.routing;
}

/** Setups still to do before chunks may send (pending, not failed). */
export function routingPending(run: Run): StreamSetup[] {
  return (run.streamSetup ?? []).filter((s) => s.state === 'pending');
}

function routingCleanupDue(run: Run, now: number): boolean {
  return (run.streamSetup ?? []).some((s) => (s.cleanup === 'pending' || s.cleanup === 'running') && (s.retryAt ?? 0) <= now);
}

/** A transient error: wait and try again for up to CREATE_RETRY_MS. False when it's time to give up. */
function routingWait(run: Run, s: StreamSetup, now: number, e: unknown, what: string): boolean {
  if (!isTransient(e)) return false;
  s.errorSince ??= now;
  if (now - s.errorSince > CREATE_RETRY_MS) return false;
  const tries = (s.retries = (s.retries ?? 0) + 1);
  s.error = `Trying again (attempt ${tries + 1}): could not ${what} yet: ${errMessage(e)}`;
  s.retryAt = now + backoffMs(tries, 5_000, 120_000) + (e instanceof ApiError && e.retryAfterMs ? Math.min(e.retryAfterMs, 120_000) : 0);
  if (tries === 1) log(run, now, 'warn', `Could not ${what} in Worker Group ${s.group} yet (${errMessage(e)}). Trying again for up to ${CREATE_RETRY_MS / 60_000} minutes.`);
  return true;
}

function routingRetryDone(s: StreamSetup): void {
  delete s.errorSince;
  delete s.retries;
  delete s.retryAt;
}

/** The deployed version matches a commit (Cribl may report either the short or the full hash). */
function sameVersion(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && (a.startsWith(b) || b.startsWith(a));
}

/** Polls between checks while a setup waits for someone to commit or deploy in Stream. */
const AWAIT_POLL_MS = 30_000;

/**
 * Sets up each pending Route: checks the Cribl HTTP Source, the Destinations and the passthru
 * Pipeline, adds the Output Router (several Destinations) and the Route at the top of the table,
 * then, by the routing's deploy mode:
 *   - auto: refuses when the files it would commit hold someone's uncommitted edits, commits only
 *     its files and deploys. If the group has other people's committed, undeployed changes and the
 *     user didn't allow deploying them, it commits and waits for someone to deploy (awaiting 'deploy').
 *   - manual: commits and deploys nothing and waits for someone to do both (awaiting 'commit').
 * A wait ends when none of its files are uncommitted and the group runs a newer version than when
 * the app wrote its changes (baseVersion). Returns true when every setup is ready. A setup that
 * cannot be done fails the run; cleanup then removes whatever it wrote.
 */
export async function setupStreamRouting(run: Run, deps: EngineDeps): Promise<boolean> {
  for (const s of routingPending(run)) {
    const now = deps.now();
    if ((s.retryAt ?? 0) > now) continue;
    const r = routingOf(run, s);
    const manual = r?.deploy === 'manual';
    try {
      if (s.awaiting) {
        await checkAwaiting(run, s, deps);
        continue;
      }
      if (!s.deployedAt) {
        const input = await deps.api.streamInput(s.group, CRIBL_HTTP_ID);
        const chk = checkCriblHttp(input);
        const enable = chk.state === 'disabled' && !!r?.enableSource;
        if (chk.state !== 'ok' && !enable) throw new SetupRefused(chk.text);
        const rawOutputs = await deps.api.streamOutputs(s.group);
        const outputs = new Set(rawOutputs.map((o) => String(o.id)));
        const lakeIds = new Set((s.lakeOutputs ?? []).map((l) => buildLakeOutput(l.datasetId).id as string));
        const missing = s.outputs.filter((o) => !outputs.has(o) && !lakeIds.has(o));
        if (missing.length) throw new SetupRefused(`Worker Group ${s.group} has no Destination ${missing.join(', ')}.`);
        const lakeMissing = (s.lakeOutputs ?? []).filter((l) => !outputs.has(buildLakeOutput(l.datasetId).id as string));
        if (!(await deps.api.streamPipelineExists(s.group, PASSTHRU))) throw new SetupRefused(`Worker Group ${s.group} has no ${PASSTHRU} Pipeline. Restore Stream's default passthru Pipeline, or set up Stream yourself.`);
        const files = configFiles(s.group, { router: touchesOutputs(s), input: enable || s.enabledSource });
        if (s.shared && !enable && !s.written) {
          // A reusable Route: if it is already in place and committed, use it as it is.
          const table = await deps.api.routesTable(s.group);
          const inPlace = !lakeMissing.length && routeInPlace(table, buildRoute(s, run.config.name)) && (!s.routerId || routerInPlace(rawOutputs, buildRouter(s)));
          if (inPlace) {
            const pending = pendingConflicts(await deps.api.versionStatus(s.group), files);
            if (!pending.length) {
              s.state = 'ready';
              delete s.error;
              s.reused = true;
              routingRetryDone(s);
              log(run, now, 'info', `Using the reusable Route ${s.routeId} already in Worker Group ${s.group} (${s.routerId ? `Output Router ${s.routerId} to ${s.outputs.join(', ')}` : `to ${s.outputs[0]}`}). Nothing changed in Stream and nothing was deployed.`);
              continue;
            }
            if (manual) {
              // In place but not committed yet: in manual mode that's the user's job, so wait for it.
              s.baseVersion = await deps.api.groupConfigVersion(s.group);
              s.awaiting = 'commit';
              s.retryAt = now + AWAIT_POLL_MS;
              log(run, now, 'info', `The reusable Route ${s.routeId} is in Worker Group ${s.group} but ${shortFiles(pending)} ${pending.length === 1 ? 'is' : 'are'} not committed yet. Commit and deploy ${s.group} in Stream; the run starts when ${s.group} runs that version.`);
              continue;
            }
            // Another run may be committing it right now: wait a little, then refuse.
            s.errorSince ??= now;
            if (now - s.errorSince <= CREATE_RETRY_MS) {
              s.retries = (s.retries ?? 0) + 1;
              s.retryAt = now + 15_000;
              if (s.retries === 1) log(run, now, 'info', `The reusable Route ${s.routeId} is in Worker Group ${s.group} but not committed yet (${shortFiles(pending)}). Waiting for it to be committed.`);
              continue;
            }
            throw new SetupRefused(`The reusable Route ${s.routeId} is in Worker Group ${s.group}, but ${shortFiles(pending)} still ${pending.length === 1 ? 'has' : 'have'} uncommitted changes, so the app can't tell whether it is deployed and won't commit someone else's edits. Commit and deploy in Stream, then Retry.`);
          }
        }
        if (!s.written) {
          const status = await deps.api.versionStatus(s.group);
          if (!manual) {
            const conflicts = pendingConflicts(status, files);
            if (conflicts.length) throw new SetupRefused(`Worker Group ${s.group} has uncommitted changes in ${shortFiles(conflicts)}. The app commits only the files it changes, and would publish those changes too, so it stopped. Commit or undo them in Stream, or choose "I'll commit and deploy in Stream", then Retry.`);
          }
          // Before writing anything: the version the group runs, and what a deploy would also publish.
          s.baseVersion = await deps.api.groupConfigVersion(s.group);
          const changed = s.baseVersion ? await deps.api.filesChangedSince(s.group, s.baseVersion).catch(() => undefined) : undefined;
          s.othersUndeployed = undeployedChanges(s.group, changed, status);
          s.written = true;
          await deps.checkpoint?.(run);
        }
        if (enable) {
          await deps.api.saveStreamInput(s.group, { ...input!, disabled: false });
          s.enabledSource = true;
          log(run, deps.now(), 'info', `Turned on the Cribl HTTP Source ${CRIBL_HTTP_ID} in Worker Group ${s.group}.`);
        }
        for (const l of lakeMissing) {
          // The Lake dataset first (Lake `default`), then the Cribl Lake Destination that writes to it.
          if (l.create && !s.createdDatasets?.includes(l.datasetId)) {
            const made = await deps.api.createDataset('default', l.datasetId, l.create.retentionDays, `Created by the Search Splitter app for run ${run.config.name} (${run.id}), written through Stream.`, l.create.searchVersion);
            if (made) {
              (s.createdDatasets ??= []).push(l.datasetId);
              log(run, deps.now(), 'info', `Created Lake dataset ${l.datasetId} (${l.create.retentionDays} days retention).`);
            }
          }
          const out = buildLakeOutput(l.datasetId);
          await deps.api.putStreamOutput(s.group, out);
          (s.createdOutputs ??= []).push(String(out.id));
          log(run, deps.now(), 'info', `Added Cribl Lake Destination ${out.id} in Worker Group ${s.group}, writing to Lake dataset ${l.datasetId}. It stays after the run.`);
        }
        if (s.routerId) await deps.api.putStreamOutput(s.group, buildRouter(s));
        const table = await deps.api.routesTable(s.group);
        await deps.api.saveRoutesTable(s.group, withRoute(table, buildRoute(s, run.config.name)));
        const what = `${s.shared ? 'the reusable ' : ''}Route ${s.routeId} in Worker Group ${s.group} (passthru ${s.routerId ? `through Output Router ${s.routerId} to ${s.outputs.join(', ')}` : `to ${s.outputs[0]}`})`;
        if (manual) {
          s.awaiting = 'commit';
          delete s.error;
          routingRetryDone(s);
          s.retryAt = deps.now() + AWAIT_POLL_MS;
          log(run, deps.now(), 'info', `Added ${what}. As chosen, the app did not commit or deploy: in Stream, commit ${shortFiles(files)} and deploy ${s.group}. The chunks start once ${s.group} runs that version.`);
          continue;
        }
        const commit = await commitIfPending(deps, s.group, files, s.shared ? `Search Splitter: reusable route to ${s.outputs.join(', ')} (run ${run.id})` : `Search Splitter: route for run ${run.config.name} (${run.id})`);
        s.commit = commit ?? s.commit;
        if (!s.commit) {
          log(run, deps.now(), 'warn', `Added ${what}, but there was nothing left to commit (it was already committed, perhaps by hand). The app did not deploy; if that commit isn't deployed yet, deploy ${s.group} in Stream.`);
          s.state = 'ready';
          delete s.error;
          routingRetryDone(s);
          continue;
        }
        if (s.othersUndeployed?.length && !r?.deployOthers) {
          s.awaiting = 'deploy';
          delete s.error;
          routingRetryDone(s);
          s.retryAt = deps.now() + AWAIT_POLL_MS;
          log(run, deps.now(), 'warn', `Added ${what} and committed ${s.commit.slice(0, 7)}, but did not deploy: ${s.group} also has committed changes that aren't deployed yet (${shortFiles(s.othersUndeployed, s.group)}), and a deploy would make them live too. Deploy ${s.group} in Stream when that's OK; the chunks start once it runs the new version.`);
          continue;
        }
        await deps.api.deployGroup(s.group, s.commit);
        s.deployedAt = deps.now();
        log(run, s.deployedAt, 'info', `Added ${what}, committed ${s.commit.slice(0, 7)} and deployed${s.othersUndeployed?.length ? ` (as chosen, this also made ${shortFiles(s.othersUndeployed, s.group)} live)` : ''}.`);
      }
      const live = await deps.api.groupConfigVersion(s.group);
      if (sameVersion(live, s.commit)) {
        s.state = 'ready';
        delete s.error;
        routingRetryDone(s);
        log(run, deps.now(), 'info', `Worker Group ${s.group} is running the new Route.`);
      } else if (deps.now() - s.deployedAt! > DEPLOY_WAIT_MS) {
        s.state = 'ready';
        delete s.error;
        routingRetryDone(s);
        log(run, deps.now(), 'warn', `Worker Group ${s.group} has not reported version ${s.commit!.slice(0, 7)} after ${DEPLOY_WAIT_MS / 60_000} minutes (it reports ${live ?? 'nothing'}). Starting anyway; events that arrive before its Workers update follow the group's other Routes.`);
      }
    } catch (e) {
      if (!(e instanceof SetupRefused) && routingWait(run, s, now, e, 'set up the Route')) continue;
      s.state = 'failed';
      s.error = e instanceof SetupRefused ? e.message : `Could not set up the Stream Route: ${permissionHint(errMessage(e)) ?? errMessage(e)}`;
      setFinal(run, 'failed', now);
      log(run, now, 'error', s.error);
      return false;
    }
  }
  return (run.streamSetup ?? []).every((s) => s.state === 'ready');
}

/**
 * A setup waiting for someone in Stream: done when none of its files are uncommitted and the group
 * runs a newer version than baseVersion (or, with no base known, once they are committed).
 * Transient errors just wait for the next poll; the wait itself has no time limit (Stop ends it).
 */
async function checkAwaiting(run: Run, s: StreamSetup, deps: EngineDeps): Promise<void> {
  const now = deps.now();
  s.retryAt = now + AWAIT_POLL_MS;
  const files = configFiles(s.group, { router: touchesOutputs(s), input: !!s.enabledSource });
  let pending: string[];
  let live: string | undefined;
  try {
    pending = pendingConflicts(await deps.api.versionStatus(s.group), files);
    live = await deps.api.groupConfigVersion(s.group);
  } catch (e) {
    if (isTransient(e)) return;
    throw e;
  }
  if (pending.length) return;
  if (s.awaiting === 'commit' && s.baseVersion && (!live || sameVersion(live, s.baseVersion))) {
    s.awaiting = 'deploy';
    log(run, now, 'info', `${shortFiles(files)} ${files.length === 1 ? 'is' : 'are'} committed in Worker Group ${s.group}. Waiting for ${s.group} to be deployed.`);
    return;
  }
  if (s.baseVersion && (!live || sameVersion(live, s.baseVersion))) return;
  s.state = 'ready';
  delete s.awaiting;
  delete s.error;
  routingRetryDone(s);
  log(run, now, 'info', s.baseVersion ? `Worker Group ${s.group} now runs version ${live!.slice(0, 7)}, with the Route. Starting.` : `The Route is committed in Worker Group ${s.group}. The app can't read which version the group runs, so it is starting now; make sure ${s.group} is deployed.`);
}

class SetupRefused extends Error {}

/** Commits the files only if any of them has changes; undefined when there is nothing to commit
 * (for example, someone already committed the Route by hand). Unknown status: commit anyway. */
async function commitIfPending(deps: EngineDeps, group: string, files: string[], message: string): Promise<string | undefined> {
  const status = await deps.api.versionStatus(group);
  if (status && !pendingConflicts(status, files).length) return undefined;
  return deps.api.commitFiles(group, files, message);
}

/**
 * When the run has ended: removes or disables each Route it added (and deletes its Output Router
 * when removing), commits only those files and deploys. A failure is recorded on the run without
 * changing its outcome; Clean up now (command cleanupStream) tries again.
 */
export async function cleanupStreamRouting(run: Run, deps: EngineDeps): Promise<void> {
  for (const s of run.streamSetup ?? []) {
    if (s.cleanup !== 'pending' && s.cleanup !== 'running') continue;
    const now = deps.now();
    if ((s.retryAt ?? 0) > now) continue;
    const mode = s.cleanupMode ?? routingOf(run, s)?.cleanup ?? 'remove';
    if (s.shared) {
      s.cleanup = 'skipped';
      if (s.state === 'ready') log(run, now, 'info', `Kept the reusable Route ${s.routeId} in Worker Group ${s.group} for later runs. Remove it in Stream when no run needs it.`);
      continue;
    }
    if (!s.written) {
      s.cleanup = 'skipped';
      continue;
    }
    if (mode === 'keep') {
      s.cleanup = 'skipped';
      log(run, now, 'info', `Kept Route ${s.routeId} in Worker Group ${s.group}, as chosen. Remove it in Stream when you no longer need it.`);
      continue;
    }
    s.cleanup = 'running';
    const manual = routingOf(run, s)?.deploy === 'manual';
    try {
      const files = configFiles(s.group, { router: !!s.routerId && mode === 'remove' });
      const status = await deps.api.versionStatus(s.group);
      const conflicts = manual ? [] : pendingConflicts(status, files);
      const table = await deps.api.routesTable(s.group);
      const present = hasRoute(table, s.routeId, false);
      if (conflicts.length && present) throw new SetupRefused(`Worker Group ${s.group} has uncommitted changes in ${shortFiles(conflicts)}, so the app did not commit its cleanup (it would publish those changes too). Commit or undo them in Stream, then choose Clean up now.`);
      // What a deploy would also publish, read before changing anything.
      let others: string[] = [];
      if (!manual && !routingOf(run, s)?.deployOthers) {
        const live = await deps.api.groupConfigVersion(s.group).catch(() => undefined);
        const changed = live ? await deps.api.filesChangedSince(s.group, live).catch(() => undefined) : undefined;
        others = undeployedChanges(s.group, changed, status);
      }
      if (present) await deps.api.saveRoutesTable(s.group, withoutRoute(table, s.routeId, mode));
      if (s.routerId && mode === 'remove') await deps.api.deleteStreamOutput(s.group, s.routerId);
      const verb = mode === 'remove' ? 'Removed' : 'Disabled';
      const what = `Route ${s.routeId}${s.routerId ? (mode === 'remove' ? ` and Output Router ${s.routerId}` : ` (Output Router ${s.routerId} kept, unused)`) : ''} in Worker Group ${s.group}`;
      let commit: string | undefined;
      if (manual) {
        s.cleanupUncommitted = true;
        log(run, deps.now(), 'info', `${verb} ${what}. As chosen, the app did not commit or deploy: in Stream, commit ${shortFiles(files)} and deploy ${s.group} to finish.`);
      } else {
        commit = await commitIfPending(deps, s.group, files, `Search Splitter: ${mode === 'remove' ? 'remove' : 'disable'} route for run ${run.config.name} (${run.id})`);
        if (commit && others.length) {
          s.cleanupCommit = commit;
          s.cleanupUncommitted = true;
          log(run, deps.now(), 'warn', `${verb} ${what} and committed ${commit.slice(0, 7)}, but did not deploy: ${s.group} also has committed changes that aren't deployed yet (${shortFiles(others, s.group)}). Deploy ${s.group} in Stream when that's OK.`);
        } else {
          if (commit) {
            await deps.api.deployGroup(s.group, commit);
            s.cleanupCommit = commit;
          }
          delete s.cleanupUncommitted;
          log(run, deps.now(), 'info', `${verb} ${what}${commit ? `, committed ${commit.slice(0, 7)} and deployed` : ''}.`);
        }
      }
      s.cleanup = 'completed';
      s.written = mode === 'disable';
      delete s.error;
      routingRetryDone(s);
    } catch (e) {
      if (!(e instanceof SetupRefused) && routingWait(run, s, now, e, `${cleanupLabel(mode) === 'removed' ? 'remove' : 'disable'} the Route`)) {
        s.cleanup = 'pending';
        continue;
      }
      s.cleanup = 'failed';
      s.error = e instanceof SetupRefused ? e.message : `The run finished, but its Stream Route could not be cleaned up: ${errMessage(e)}. Choose Clean up now, or remove ${s.routeId} in Stream.`;
      routingRetryDone(s);
      log(run, now, 'error', s.error);
    }
  }
}

/** A run that becomes active again (Retry, Deliver again) needs its Routes back. */
function reactivateRouting(run: Run): void {
  for (const s of run.streamSetup ?? []) {
    if (s.state === 'pending' && s.cleanup === 'pending') continue;
    s.state = 'pending';
    s.cleanup = 'pending';
    delete s.deployedAt;
    delete s.commit;
    delete s.cleanupCommit;
    delete s.error;
    delete s.reused;
    delete s.awaiting;
    delete s.baseVersion;
    delete s.othersUndeployed;
    delete s.cleanupUncommitted;
    if (s.shared) delete s.written;
    routingRetryDone(s);
  }
}

async function cleanupAndFinish(run: Run, deps: EngineDeps, now: number): Promise<void> {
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

function failBatch(b: DeliveryBatch, now: number, reason: string): void {
  b.status = 'failed';
  b.error = reason;
  b.completedAt = now;
  if (b.tryTag) b.oldTags = [...new Set([...(b.oldTags ?? []), b.tryTag])];
  delete b.jobId;
}

/** Asks once for a new engine that a Lakehouse destination's dataset needs. False on a transient
 * error (asked again on a later step); a refusal is kept and fails that destination at delivery. */
async function requestEngine(run: Run, d: CacheDestination, deps: EngineDeps, now: number): Promise<void> {
  const cache = run.cache!;
  const c = d.export!.create!;
  const st = ((cache.destEngines ??= {})[d.id] ??= {});
  if (st.requestedAt !== undefined || st.error) return;
  try {
    const created = await deps.api.createEngine(c.engineId!, c.newEngine!.tierSize, `Created by Search Splitter for run "${run.config.name}".`);
    st.requestedAt = now;
    log(run, now, 'info', created
      ? `Requested lakehouse engine ${c.engineId} (${c.newEngine!.tierSize}) for ${describeDestination(d)}. It provisions while the chunks run; delivery to it waits until it is Ready.`
      : `Lakehouse engine ${c.engineId} already exists; ${describeDestination(d)} uses it.`);
  } catch (e) {
    if (isTransient(e)) return;
    st.error = `Could not create lakehouse engine ${c.engineId}: ${permissionHint(errMessage(e)) ?? errMessage(e)}`;
    log(run, now, 'error', `${st.error} Delivery to ${describeDestination(d)} will fail; the other destinations are not affected.`);
  }
}

/** At the start of the run: request every new engine a destination needs, so it can provision while
 * the chunks fill the cache instead of holding up delivery. */
async function requestDestinationEngines(run: Run, deps: EngineDeps): Promise<void> {
  const now = deps.now();
  for (const d of newEngineDestinations(run.config.lake?.destinations)) {
    if (deps.canSpend && !deps.canSpend(1)) return;
    await requestEngine(run, d, deps, now);
  }
}

/** Lakehouse destinations that create their dataset: wait until the engine is Ready. False = not yet. */
async function lakehouseEngineReady(run: Run, d: CacheDestination, deps: EngineDeps, now: number): Promise<boolean> {
  const cache = run.cache!;
  const c = d.export!.create!;
  const engineId = c.engineId!;
  if (c.newEngine) await requestEngine(run, d, deps, now);
  const st = ((cache.destEngines ??= {})[d.id] ??= {});
  if (st.error) throw new Error(st.error);
  if (c.newEngine && st.requestedAt === undefined) return false; // transient refusal; ask again later
  const engine = await deps.api.getEngine(engineId);
  const status = engine?.status ?? (engine ? 'ready' : 'missing');
  if (status !== st.status) {
    if (st.status !== undefined || status !== 'ready') log(run, now, 'info', `Lakehouse engine ${engineId} for ${describeDestination(d)}: ${status}.`);
    st.status = status;
  }
  if (!engine || ENGINE_DEAD.has(status) || engine.deleting) {
    throw new Error(!engine ? `Lakehouse engine ${engineId} was not found.` : `Lakehouse engine ${engineId} is ${engine.deleting ? 'being deleted' : status}.`);
  }
  if (status === 'ready') return true;
  st.waitSince ??= now;
  if (now - (st.requestedAt ?? st.waitSince) > ENGINE_READY_TIMEOUT_MS) throw new Error(`Lakehouse engine ${engineId} was still ${status} after ${ENGINE_READY_TIMEOUT_MS / 60_000} minutes.`);
  return false;
}

/** Creates a destination's dataset (when asked) before its first batch. False = not ready yet. */
async function prepareDestination(run: Run, d: CacheDestination, deps: EngineDeps, now: number): Promise<boolean> {
  const cache = run.cache!;
  const x = d.export;
  if (d.kind === 'stream' || !x?.create || cache.destReady?.includes(d.id)) return true;
  try {
    let created: boolean;
    if (d.kind === 'search') {
      if (!(await lakehouseEngineReady(run, d, deps, now))) return false;
      created = await deps.api.createSearchDataset(x.datasetId, x.create.engineId!, x.create.retentionDays, `Created by Search Splitter for run "${run.config.name}".`);
    } else {
      const conflict = lakeNameConflict(x.datasetId, await deps.api.listDatasets(x.lakeId ?? 'default'));
      if (conflict) throw new Error(conflict);
      created = await deps.api.createDataset(x.lakeId ?? 'default', x.datasetId, x.create.retentionDays, `Created by Search Splitter for run "${run.config.name}".`, x.create.searchVersion);
    }
    cache.destReady = [...(cache.destReady ?? []), d.id];
    log(run, now, 'info', created ? `Created ${describeDestination(d)}.` : `${describeDestination(d)} already exists; delivering into it.`);
    return true;
  } catch (e) {
    if (isTransient(e)) return false;
    const reason = `Could not create ${describeDestination(d)}: ${permissionHint(errMessage(e)) ?? errMessage(e)}`;
    for (const b of cache.deliveries ?? []) if (b.dest === d.id && b.status === 'pending') failBatch(b, now, reason);
    log(run, now, 'error', reason);
    return false;
  }
}

/**
 * Lake cache runs with destinations: deliver the verified cache to every destination, batch by
 * batch, a few searches at a time. A failed batch is never retried on its own (it may have
 * delivered part of its events); Deliver again reruns only the failed ones.
 */
async function deliverAll(run: Run, deps: EngineDeps): Promise<void> {
  const cache = run.cache!;
  const lake = run.config.lake!;
  const dests = lake.destinations!;
  const byId = new Map(dests.map((d) => [d.id, d]));
  const now = deps.now();

  if (!cache.deliveries) {
    cache.deliveries = planDeliveries(leafChunks(run.chunks), dests);
    const batches = cache.deliveries.length / dests.length;
    log(run, now, 'info', `Delivering the cache to ${dests.map(describeDestination).join(', ')}: ${batches} ${batches === 1 ? 'batch' : 'batches'} each, ${run.config.concurrency} ${run.config.concurrency === 1 ? 'search' : 'searches'} at a time. The source is not read again.`);
  }
  if (cache.send !== 'running') {
    let again = 0;
    for (const b of cache.deliveries) {
      if (b.status !== 'failed') continue;
      b.status = 'pending';
      delete b.error;
      delete b.completedAt;
      again++;
    }
    if (again) log(run, now, 'info', `Delivering ${again} failed ${again === 1 ? 'batch' : 'batches'} again.`);
    cache.send = 'running';
    delete cache.error;
  }

  // 1) Poll running batches.
  for (const b of cache.deliveries) {
    if (b.status !== 'running') continue;
    if (!b.jobId) {
      if (now - (b.startedAt ?? now) > LAUNCH_GRACE_MS) failBatch(b, now, 'The engine stopped while starting this batch, so it may or may not have run.');
      continue;
    }
    if (deps.canSpend && !deps.canSpend(2)) break;
    let status: string;
    try {
      status = await deps.api.jobStatus(b.jobId);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) failBatch(b, now, 'The delivery search no longer exists.');
      continue;
    }
    b.jobStatus = status;
    if (!isTerminalJobStatus(status)) continue;
    const d = byId.get(b.dest)!;
    if (status !== 'completed') {
      const reason = (await deps.api.jobFailureReason(b.jobId)) ?? `The delivery search ${status}.`;
      failBatch(b, now, permissionHint(reason) ?? reason);
      log(run, now, 'warn', `Batch ${b.n} to ${describeDestination(d)} failed: ${b.error}`);
      continue;
    }
    const m = d.kind === 'stream' ? await deps.api.sendMetrics(b.jobId) : await deps.api.exportStats(b.jobId);
    b.events = m?.sent;
    b.dropped = m?.dropped;
    b.status = 'completed';
    b.completedAt = now;
  }

  // 2) Launch pending batches, up to the run's searches at a time.
  let running = cache.deliveries.filter((b) => b.status === 'running').length;
  const limit = Math.max(1, Math.min(run.config.concurrency, run.throttle?.limit ?? Infinity));
  const checked = new Map<string, boolean>();
  for (const b of cache.deliveries) {
    if (running >= limit) break;
    if (b.status !== 'pending') continue;
    const d = byId.get(b.dest);
    if (!d) {
      failBatch(b, now, `Destination ${b.dest} is no longer in the run.`);
      continue;
    }
    if (!checked.has(d.id)) checked.set(d.id, await prepareDestination(run, d, deps, now));
    if (!checked.get(d.id) || b.status !== 'pending') continue;
    if (deps.canSpend && !deps.canSpend(2)) break;
    b.status = 'running';
    b.tries++;
    b.startedAt = now;
    delete b.jobId;
    delete b.events;
    delete b.dropped;
    b.tryTag = d.kind !== 'stream' && d.export?.tag ? deliveryTag(run.id, b, b.tries) : undefined;
    if (deps.checkpoint) await deps.checkpoint(run);
    try {
      b.jobId = await deps.api.createJob(deliveryQuery(lake.datasetId, run.id, b, d, run.config.maxResults, b.tryTag), b.earliest, b.latest);
      b.jobStatus = 'new';
      running++;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 429 || e.status === 503)) {
        b.status = 'pending';
        break;
      }
      // Nothing was created, so this attempt wrote nothing.
      delete b.tryTag;
      failBatch(b, now, permissionHint(errMessage(e)) ?? errMessage(e));
      log(run, now, 'warn', `Batch ${b.n} to ${describeDestination(d)} could not start: ${b.error}`);
    }
  }

  // 3) Done when every batch has finished.
  if (cache.deliveries.some((b) => b.status === 'pending' || b.status === 'running')) return;
  const progress = deliveryProgress(dests, cache.deliveries);
  cache.sendEvents = progress.reduce((n, p) => n + p.events, 0);
  cache.sendDropped = progress.reduce((n, p) => n + p.dropped, 0);
  for (const p of progress) {
    log(run, now, p.failed || p.dropped ? 'warn' : 'info',
      `${describeDestination(p.dest)}: ${p.completed} of ${p.total} ${p.total === 1 ? 'batch' : 'batches'} delivered, ${p.events.toLocaleString()} events${p.dropped ? `, ${p.dropped.toLocaleString()} dropped` : ''}${p.failed ? `, ${p.failed} failed` : ''}.`);
  }
  const failed = progress.filter((p) => p.failed);
  if (failed.length) {
    cache.send = 'failed';
    cache.sendRequested = false;
    cache.error = `${failed.map((p) => `${describeDestination(p.dest)}: ${p.failed} ${p.failed === 1 ? 'batch' : 'batches'} failed (${p.errors[0] ?? 'unknown error'})`).join('; ')}. A failed batch may have delivered some of its events. Deliver again reruns only the failed batches; the cache is kept until every destination has its data.`;
    log(run, now, 'error', cache.error);
    setFinal(run, 'completed_with_errors', now);
    return;
  }
  cache.send = 'completed';
  await cleanupAndFinish(run, deps, now);
}

function sendFailed(run: Run, now: number, reason: string): void {
  const cache = run.cache!;
  cache.send = 'failed';
  cache.sendRequested = false;
  cache.error = `${reason} Some events may already have been delivered, so check the destination before sending again.`;
  setFinal(run, 'completed_with_errors', now);
  log(run, now, 'error', cache.error);
}

const TERMINAL = new Set<RunStatus>(['completed', 'completed_with_errors', 'failed', 'canceled']);
/** After Cribl throttles new searches, how long without another refusal before one more runs at a time. */
export const THROTTLE_RECOVER_MS = 2 * 60_000;
/** Adaptive sizing splits an unstarted chunk when finished ones suggest it would pass this share of a limit. */
export const ADAPT_SHARE = 0.8;

/**
 * Adaptive chunk sizing: once a few chunks have finished, estimate each unstarted chunk from what
 * they returned and how long they took, and halve any that would come close to the row limit or the
 * chunk timeout. Only unstarted chunks are split, so no data is redone.
 */
export function adaptChunks(run: Run, now: number): number {
  const leaves = leafChunks(run.chunks);
  const done = leaves.filter((c) => c.status === 'completed' && c.eventCount !== undefined && c.startedAt && c.completedAt);
  if (done.length < 2) return 0;
  const seconds = done.reduce((a, c) => a + (c.latest - c.earliest), 0);
  const peakRate = Math.max(...done.map((c) => c.eventCount! / Math.max(1, c.latest - c.earliest)));
  const avgRate = done.reduce((a, c) => a + c.eventCount!, 0) / Math.max(1, seconds);
  const rate = Math.max(avgRate, peakRate * 0.75);
  const msPerSec = Math.max(...done.map((c) => (c.completedAt! - c.startedAt!) / Math.max(1, c.latest - c.earliest)));
  const rows = rowLimitApplies(run.config) && run.config.rowLimit > 0 ? run.config.rowLimit : Infinity;
  const timeoutMs = run.config.jobTimeoutMinutes * 60_000;
  let split = 0;
  for (const c of [...leaves]) {
    if (!isUnstarted(c) || split >= 50) continue;
    const width = c.latest - c.earliest;
    const tooMany = rate * width > rows * ADAPT_SHARE || (!!run.config.targetEvents && rate * width > run.config.targetEvents * 1.5);
    const tooSlow = msPerSec * width > timeoutMs * 0.5;
    if (!tooMany && !tooSlow) continue;
    const halves = splitChunk(c, run.config.minChunkSeconds);
    if (!halves) continue;
    c.status = 'split';
    run.chunks.splice(run.chunks.indexOf(c) + 1, 0, ...halves);
    split++;
  }
  if (split) log(run, now, 'info', `Adaptive chunk sizing: halved ${split} unstarted ${split === 1 ? 'chunk' : 'chunks'}, because finished chunks show ${run.config.chunkLabel} chunks come close to the row limit or the chunk timeout${run.config.targetEvents ? `, or hold well over the ${run.config.targetEvents.toLocaleString()} events per chunk you chose` : ''}.`);
  return split;
}

/** Whether a finished run should alert under its config. */
export function shouldAlert(run: Run): boolean {
  if (!run.config.alert) return false;
  return run.config.alert.on === 'always' || run.status === 'failed' || run.status === 'completed_with_errors';
}

async function raiseAlert(run: Run, deps: EngineDeps): Promise<void> {
  const now = deps.now();
  if (!shouldAlert(run)) {
    run.alerted = { at: now };
    return;
  }
  const notify = run.config.alert!.notify ?? [];
  const target = run.config.alert!.send;
  if (!target && !notify.length) {
    run.alerted = { at: now };
    log(run, now, run.status === 'completed' ? 'info' : 'warn', `Alert: the run finished ${run.status.replaceAll('_', ' ')}. Shown on the Runs page.`);
    return;
  }
  if (notify.length) await notifyTargets(run, notify, deps, now);
  if (!target) return;
  try {
    await deps.api.createJob(alertQuery(run, target), Math.floor(now / 1000) - 60, Math.floor(now / 1000));
    run.alerted = { ...run.alerted, at: now, sent: true };
    log(run, now, 'info', `Alert sent to ${target.url ? 'the custom URL' : `Stream group ${target.group}`}.`);
  } catch (e) {
    run.alerted = { ...run.alerted, at: now, error: errMessage(e) };
    log(run, now, 'warn', `Could not send the alert: ${errMessage(e)}. It is still shown on the Runs page.`);
  }
}

/** Makes sure the target's scheduled saved search and its notification exist (created once, by the
 * app; never edited or deleted here). Safe to call again: existing ones are left alone. */
async function ensureAlertSearch(t: NotifyTarget, deps: EngineDeps): Promise<void> {
  const id = alertSavedSearchId(t);
  const existing = await deps.api.getSavedSearch(id);
  if (!existing) await deps.api.createSavedSearch(alertSavedSearch(t));
  const items = existing?.schedule?.notifications?.items ?? [];
  if (!items.some((n) => n.id === alertNotificationId(t))) await deps.api.createSavedSearchNotification(id, alertNotification(t));
}

/** Notification targets: set up each target's saved search, then write the run's alert event to
 * the alerts dataset, which those searches pick up (shared/notify.ts). */
async function notifyTargets(run: Run, targets: NotifyTarget[], deps: EngineDeps, now: number): Promise<void> {
  const ready: NotifyTarget[] = [];
  const problems: string[] = [];
  try {
    await deps.api.createDataset(ALERTS_LAKE, ALERTS_DATASET, ALERTS_RETENTION_DAYS, 'Search Splitter run alerts, read by the search_splitter_alert_* saved searches.');
  } catch (e) {
    run.alerted = { at: now, error: errMessage(e) };
    log(run, now, 'warn', `Could not create the alerts dataset ${ALERTS_DATASET}: ${errMessage(e)}${notifyHint(e)}. The alert is still shown on the Runs page.`);
    return;
  }
  for (const t of targets) {
    try {
      await ensureAlertSearch(t, deps);
      ready.push(t);
    } catch (e) {
      problems.push(`${describeTarget(t)}: ${errMessage(e)}${notifyHint(e)}`);
    }
  }
  if (ready.length) {
    try {
      const nowSec = Math.floor(now / 1000);
      await deps.api.createJob(notifyEventQuery(run, ready, nowSec), nowSec - 60, nowSec);
    } catch (e) {
      problems.push(`writing the alert event: ${errMessage(e)}`);
      ready.length = 0;
    }
  }
  run.alerted = { at: now, notified: ready.map((t) => t.id), ...(problems.length ? { error: problems.join('; ') } : {}) };
  if (ready.length) log(run, now, 'info', `Alert queued for ${ready.map(describeTarget).join(', ')}. Cribl notifies ${ready.length === 1 ? 'it' : 'them'} ${ALERT_DELAY_TEXT}, from the saved ${ready.length === 1 ? 'search' : 'searches'} ${ready.map(alertSavedSearchId).join(', ')}.`);
  if (problems.length) log(run, now, 'warn', `Could not alert ${problems.join('; ')}. The alert is still shown on the Runs page.`);
}

function notifyHint(e: unknown): string {
  return e instanceof ApiError && e.status === 403 ? ' (the app needs the saved-search and notification grants in config/policies.yml, and notification targets need a license that includes them)' : '';
}
