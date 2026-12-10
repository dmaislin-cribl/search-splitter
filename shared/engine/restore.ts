// Restore from DDAA, then copy: the wait before any chunk launches (shared/ddaa.ts explains it).
//
// Each check runs one `| tstats count` over the run's range (and, when the connection has the DDAA
// status call, one status search per index). Ready when Splunk says Success for every index, or the
// count rose above the baseline and held for two checks. Failed, Expired or Cleared, or a wait longer
// than maxWaitHours, fails the run. Once ready the run copies as any other, with its own delivery.
import { ApiError, isTerminalJobStatus } from '../api.js';
import {
  RESTORE_KEEP_DAYS, RESTORE_WARN_DAYS, countSaysReady, ddaaQuery, readRestores, restoreCountQuery, restoreExpiresAt, statusForRange,
  type RestoreConfig, type RestoreState,
} from '../ddaa.js';
import { ALERT_DELAY_TEXT, describeTarget } from '../notify.js';
import type { Run } from '../types.js';
import { queueAlert } from './alerts.js';
import { TERMINAL } from './chunks.js';
import { type EngineDeps, errMessage, log } from './core.js';

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const list = (a: string[]) => a.join(', ');

export const restoreConfig = (run: Run): RestoreConfig | undefined => run.config.splunk?.restore;

/** The run waits for its restore before anything launches. */
export function restoreHolding(run: Run): boolean {
  return !!restoreConfig(run) && run.restore?.state !== 'ready';
}

/** A finished (or still copying) restore run owes a log line: the 30-day warning or the Clear reminder. */
export function restoreChoreDue(run: Run, nowMs: number): boolean {
  const rc = restoreConfig(run);
  if (!rc) return false;
  const st = run.restore;
  if (TERMINAL.has(run.status)) return !st?.clearReminded;
  return !!st?.readyAt && !st.expiryWarned && nowMs - st.readyAt > RESTORE_WARN_DAYS * 86_400_000;
}

export function restoreChores(run: Run, nowMs: number): void {
  const rc = restoreConfig(run);
  if (!rc) return;
  const st = (run.restore ??= { state: 'waiting', since: nowMs, checks: 0 });
  if (TERMINAL.has(run.status)) {
    if (st.clearReminded) return;
    st.clearReminded = true;
    const until = day(restoreExpiresAt(st.readyAt ?? rc.requestedAt));
    log(run, nowMs, 'info', `When you no longer need the restored data, clear the DDAA restore of ${list(rc.indexes)} in Splunk (Settings › Indexes › the index › Restore › Clear), or press Clear restore on this run. Splunk removes it by itself around ${until}.`);
    return;
  }
  if (st.readyAt && !st.expiryWarned && nowMs - st.readyAt > RESTORE_WARN_DAYS * 86_400_000) {
    st.expiryWarned = true;
    log(run, nowMs, 'warn', `The restored DDAA data goes away around ${day(restoreExpiresAt(st.readyAt))} (${RESTORE_KEEP_DAYS} days after it became searchable), and this run is still copying. Chunks not done by then find nothing.`);
  }
}

type JobRead = { state: 'running' } | { state: 'done'; rows: Record<string, unknown>[] } | { state: 'error'; error: string };

async function readJob(deps: EngineDeps, id: string): Promise<JobRead> {
  let status: string;
  try {
    status = await deps.api.jobStatus(id);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return { state: 'error', error: 'The search no longer exists.' };
    return { state: 'running' };
  }
  if (!isTerminalJobStatus(status)) return { state: 'running' };
  if (status !== 'completed') return { state: 'error', error: (await deps.api.jobFailureReason(id).catch(() => undefined)) ?? `The search ${status}.` };
  try {
    return { state: 'done', rows: (await deps.api.results(id, 100)).rows };
  } catch (e) {
    return { state: 'error', error: errMessage(e) };
  }
}

function failRestore(run: Run, st: RestoreState, now: number, message: string): 'failed' {
  st.state = 'failed';
  st.error = message;
  delete st.countJob;
  delete st.statusJobs;
  run.status = 'failed';
  run.finishedAt = now;
  log(run, now, 'error', message);
  return 'failed';
}

/** The restore is searchable: log it and send the "restore ready" alert to the run's targets. */
export async function markRestoreReady(run: Run, deps: EngineDeps, by: NonNullable<RestoreState['readyBy']>): Promise<void> {
  const rc = restoreConfig(run)!;
  const now = deps.now();
  const st = (run.restore ??= { state: 'waiting', since: now, checks: 0 });
  st.state = 'ready';
  st.readyAt = now;
  st.readyBy = by;
  delete st.countJob;
  delete st.statusJobs;
  const n = st.lastCount;
  const why = by === 'status' ? 'Splunk reports Success' : by === 'user' ? 'you chose Start copying now' : `the count rose to ${n?.toLocaleString('en-US')} events and held`;
  const message = `"${run.config.name}": the DDAA restore of ${list(rc.indexes)} is searchable (${why}). Copying now. Splunk keeps it until about ${day(restoreExpiresAt(now))}.`;
  log(run, now, 'info', `Restore ready: ${why}. Copying now; Splunk keeps the restored data until about ${day(restoreExpiresAt(now))}.`);
  const notify = run.config.alert?.notify ?? [];
  if (!notify.length) return;
  try {
    const r = await queueAlert(deps.api, run, notify, now, { status: 'restore_ready', message }, deps.markAlertSearches);
    st.alerted = { at: now, notified: r.ready.map((t) => t.id), ...(r.problems.length ? { error: r.problems.join('; ') } : {}) };
    if (r.ready.length) log(run, now, 'info', `Restore-ready alert queued for ${r.ready.map(describeTarget).join(', ')} (${ALERT_DELAY_TEXT}).`);
    if (r.problems.length) log(run, now, 'warn', `Could not send the restore-ready alert to ${r.problems.join('; ')}.`);
  } catch (e) {
    st.alerted = { at: now, error: errMessage(e) };
    log(run, now, 'warn', `Could not send the restore-ready alert: ${errMessage(e)}.`);
  }
}

/** One pass of the wait. 'wait' holds the run; 'ready' lets it launch; 'failed' ended it. */
export async function stepRestore(run: Run, deps: EngineDeps): Promise<'wait' | 'ready' | 'failed'> {
  const rc = restoreConfig(run)!;
  const now = deps.now();
  const st = (run.restore ??= { state: 'waiting', since: now, checks: 0 });
  if (st.state === 'ready') return 'ready';
  if (st.state === 'failed') return 'failed';
  if (!st.checks && !st.countJob && !st.nextAt) {
    log(run, now, 'info', `Waiting for the DDAA restore of ${list(rc.indexes)} (${rc.via === 'app' ? 'asked for by the app' : 'asked for in Splunk Web'}). The run checks Splunk every ${rc.pollMinutes} minutes and gives up after ${rc.maxWaitHours} hours; Splunk takes up to 24.`);
  }
  if (now - st.since > rc.maxWaitHours * 3_600_000) {
    return failRestore(run, st, now, `The DDAA restore was not searchable after ${rc.maxWaitHours} hours (last count ${st.lastCount?.toLocaleString('en-US') ?? 'none'}). Check its status in Splunk (Settings › Indexes › the index › Restore), then Retry the run, or start a new one with a longer wait.`);
  }
  const { earliest, latest } = run.config;

  // Launch a check when it is time.
  if (!st.countJob && !st.statusJobs && now >= (st.nextAt ?? 0)) {
    const calls = 1 + (rc.statusDataset ? rc.indexes.length : 0);
    if (deps.canSpend && !deps.canSpend(calls + 1)) return 'wait';
    try {
      st.countJob = await deps.api.createJob(restoreCountQuery(rc.countDataset, rc.indexes), earliest, latest);
      if (rc.statusDataset) {
        st.statusJobs = {};
        for (const idx of rc.indexes) st.statusJobs[idx] = await deps.api.createJob(ddaaQuery(rc.statusDataset, idx), earliest, latest);
      }
    } catch (e) {
      st.error = `Could not start the restore check: ${errMessage(e)}`;
      st.nextAt = now + rc.pollMinutes * 60_000;
      log(run, now, 'warn', st.error);
    }
    return 'wait';
  }
  if (!st.countJob && !st.statusJobs) return 'wait';

  // Read the check once every search in it is done.
  const reads: Array<{ index?: string; read: JobRead }> = [];
  if (st.countJob) reads.push({ read: await readJob(deps, st.countJob) });
  for (const [idx, id] of Object.entries(st.statusJobs ?? {})) reads.push({ index: idx, read: await readJob(deps, id) });
  if (reads.some((r) => r.read.state === 'running')) return 'wait';
  delete st.countJob;
  delete st.statusJobs;
  st.checks += 1;
  st.nextAt = now + rc.pollMinutes * 60_000;
  delete st.error;

  // Splunk's own status, when the connection has the call.
  const statuses = reads.filter((r) => r.index);
  for (const r of statuses) {
    if (r.read.state !== 'done') continue;
    const e = statusForRange(readRestores(r.read.rows), earliest, latest);
    if (!e?.status) continue;
    (st.splunk ??= {})[r.index!] = e.status;
    if (e.id) (st.ids ??= {})[r.index!] = e.id;
  }
  const bad = Object.entries(st.splunk ?? {}).find(([, s]) => s === 'Failed' || s === 'Expired' || s === 'Cleared');
  if (bad) return failRestore(run, st, now, `Splunk reports the DDAA restore of ${bad[0]} as ${bad[1]}. Restore it again in Splunk (or with the walkthrough on New run), then Retry this run.`);

  const count = reads.find((r) => !r.index)!.read;
  if (count.state === 'done') {
    const n = Number(count.rows[0]?.n ?? 0);
    if (Number.isFinite(n)) {
      const v = countSaysReady(rc.baseline ?? 0, st.lastCount, n, st.stable ?? 0);
      st.lastCount = n;
      st.stable = v.stable;
      if (rc.indexes.every((i) => st.splunk?.[i] === 'Success')) {
        await markRestoreReady(run, deps, 'status');
        return 'ready';
      }
      if (v.ready) {
        await markRestoreReady(run, deps, 'count');
        return 'ready';
      }
    }
  } else if (count.state === 'error') {
    st.error = `The restore check's count failed: ${count.error}`;
    if (st.checks === 1 || st.checks % 6 === 0) log(run, now, 'warn', st.error);
  }
  if (statuses.length && rc.indexes.every((i) => st.splunk?.[i] === 'Success')) {
    await markRestoreReady(run, deps, 'status');
    return 'ready';
  }
  return 'wait';
}

/** Clear restore (run page): asks Splunk to clear each index's restore. Splunk does it in the background. */
export async function clearRestore(run: Run, deps: EngineDeps): Promise<void> {
  const rc = restoreConfig(run);
  const now = deps.now();
  if (!rc) return;
  const st = (run.restore ??= { state: 'waiting', since: now, checks: 0 });
  if (!rc.clearDataset) {
    st.cleared = { at: now, error: 'This connection has no Clear call. Clear the restore in Splunk Web.' };
    log(run, now, 'warn', st.cleared.error!);
    return;
  }
  const problems: string[] = [];
  for (const idx of rc.indexes) {
    try {
      await deps.api.createJob(ddaaQuery(rc.clearDataset, idx, { restoreId: st.ids?.[idx] ?? rc.restoreIds?.[idx] ?? '' }), run.config.earliest, run.config.latest);
    } catch (e) {
      problems.push(`${idx}: ${errMessage(e)}`);
    }
  }
  st.cleared = { at: now, ...(problems.length ? { error: problems.join('; ') } : {}) };
  log(run, now, problems.length ? 'warn' : 'info', problems.length ? `Clear restore: Splunk didn't take it for ${problems.join('; ')}. Clear it in Splunk Web.` : `Clear restore sent for ${list(rc.indexes)}. Splunk clears it in the background; check Settings › Indexes › Restore.`);
}
