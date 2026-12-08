// Run-end notifications: saved search plus notification per target.
import { ApiError } from '../api.js';
import type { CriblApi } from '../api.js';
import { ALERTS_DATASET, alertEvents, alertsOnStatus, ALERTS_LAKE, ALERTS_RETENTION_DAYS, ALERT_DELAY_TEXT, type AlertSubject, type NotifyTarget, alertFireAt, alertId, alertNotification, alertSavedSearch, alertTargets, alertText, alertSavedSearchId, describeTarget, notifyEventQuery, progressDue, progressMessage, testAlertMessage, testAlertRun } from '../notify.js';
import { arrivalHolding } from './arrival.js';
import { alertQuery } from '../query.js';
import type { Run } from '../types.js';
import { type EngineDeps, errMessage, log } from './core.js';

export function shouldAlert(run: Run): boolean {
  return alertsOnStatus(run.config.alert, run.status);
}

/** The finish alert is owed now. A run that finished with no errors waits for its Lake arrival check,
 * so the success alert can say whether the events landed in Lake. Failures alert at once. */
export function finishAlertDue(run: Run): boolean {
  if (!run.config.alert || run.alerted) return false;
  return !(run.status === 'completed' && arrivalHolding(run) && shouldAlert(run));
}

export { progressDue };

/** A progress digest while the run goes: the jobs finished since the last one. */
export async function raiseProgressAlert(run: Run, deps: EngineDeps): Promise<void> {
  const now = deps.now();
  const message = progressMessage(run);
  const done = run.chunks.filter((c) => c.status !== 'split' && (c.status === 'completed' || c.status === 'failed' || c.status === 'canceled')).length;
  const count = (run.progressAlerted?.count ?? 0) + 1;
  const notify = run.config.alert?.notify ?? [];
  if (!notify.length) {
    run.progressAlerted = { at: now, done, count };
    log(run, now, 'info', `Progress: ${message}`);
    return;
  }
  try {
    const r = await queueAlert(deps.api, run, notify, now, { status: 'progress', message }, deps.markAlertSearches);
    run.progressAlerted = { at: now, done, count, notified: r.ready.map((t) => t.id), ...(r.problems.length ? { error: r.problems.join('; ') } : {}) };
    if (r.ready.length) log(run, now, 'info', `Progress digest ${count} queued for ${r.ready.map(describeTarget).join(', ')} (${ALERT_DELAY_TEXT}): ${message}`);
    if (r.problems.length) log(run, now, 'warn', `Could not send progress digest ${count} to ${r.problems.join('; ')}.`);
  } catch (e) {
    // Counted as sent, so a broken target doesn't retry every step; the next digest tries again.
    run.progressAlerted = { at: now, done, count, error: errMessage(e) };
    log(run, now, 'warn', `Could not send progress digest ${count}: ${errMessage(e)}${notifyHint(e)}.`);
  }
}

/** Lake cache runs alerting on cache_ready: the cache is complete and checked, nothing delivered yet. */
export function cacheAlertDue(run: Run): boolean {
  return !!run.config.lake && !run.cacheAlerted && run.cache?.verify === 'completed' && alertEvents(run.config.alert).includes('cache_ready');
}

/** The first of a Lake cache run's two alerts: the cache is complete. The second comes when it is delivered (or fails). */
export async function raiseCacheAlert(run: Run, deps: EngineDeps): Promise<void> {
  const now = deps.now();
  const events = run.cache?.verifyCount ?? 0;
  const auto = !!run.config.lake?.autoSend;
  const message = `"${run.config.name}": cache ready, ${events.toLocaleString('en-US')} events. ${run.cache?.sendRequested || auto ? 'Delivering now.' : 'Choose Deliver in Search Splitter.'}`;
  const notify = run.config.alert?.notify ?? [];
  if (!notify.length) {
    run.cacheAlerted = { at: now };
    log(run, now, 'info', 'Alert: the Lake cache is complete. Shown on the Runs page.');
    return;
  }
  try {
    const r = await queueAlert(deps.api, run, notify, now, { status: 'cache_ready', message }, deps.markAlertSearches);
    run.cacheAlerted = { at: now, notified: r.ready.map((t) => t.id), ...(r.problems.length ? { error: r.problems.join('; ') } : {}) };
    if (r.ready.length) log(run, now, 'info', `Cache-complete alert queued for ${r.ready.map(describeTarget).join(', ')} (${ALERT_DELAY_TEXT}).`);
    if (r.problems.length) log(run, now, 'warn', `Could not send the cache-complete alert to ${r.problems.join('; ')}.`);
  } catch (e) {
    run.cacheAlerted = { at: now, error: errMessage(e) };
    log(run, now, 'warn', `Could not send the cache-complete alert: ${errMessage(e)}${notifyHint(e)}.`);
  }
}

export async function raiseAlert(run: Run, deps: EngineDeps): Promise<void> {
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

/** What alerts need from Cribl: the alert event, its saved search and one notification per target. */
type AlertApi = Pick<CriblApi, 'createDataset' | 'createSavedSearch' | 'createSavedSearchNotification' | 'createJob'>;

export interface QueueResult {
  /** Targets whose notification is set up on the alert's saved search. */
  ready: NotifyTarget[];
  /** One line per target or step that failed. */
  problems: string[];
  /** The alert's saved search, and when Cribl runs it (ms). */
  savedId?: string;
  fireAt?: number;
}

/**
 * Writes the alert event, then creates its saved search (run once, at alertFireAt) with one
 * notification per target. The search reads only this alert_id, so each target is notified once.
 * Safe to repeat: an existing search or notification (409) counts as done.
 */
export async function queueAlert(api: AlertApi, run: AlertSubject, targets: NotifyTarget[], nowMs: number, override?: { status?: string; message?: string }, mark?: (savedIds: string[], at: number) => Promise<void>): Promise<QueueResult> {
  const alert = alertId(run.id, nowMs);
  const savedId = alertSavedSearchId(alert);
  const fireAt = alertFireAt(nowMs);
  const fail = (why: string): QueueResult => ({ ready: [], problems: [why], savedId, fireAt });
  // Mark first, so the idle cleanup (shared/alertCleanup.ts) never deletes a search an alert is about to use.
  await mark?.([savedId], nowMs).catch(() => undefined);
  await api.createDataset(ALERTS_LAKE, ALERTS_DATASET, ALERTS_RETENTION_DAYS, 'Search Splitter run alerts, read by the search_splitter_alert_* saved searches.');
  const nowSec = Math.floor(nowMs / 1000);
  try {
    await api.createJob(notifyEventQuery(run, alert, nowSec, override), nowSec - 60, nowSec);
  } catch (e) {
    return fail(`writing the alert event: ${errMessage(e)}`);
  }
  try {
    await api.createSavedSearch(alertSavedSearch(alert, run.config.name, nowMs));
  } catch (e) {
    return fail(`creating the alert search ${savedId}: ${errMessage(e)}${notifyHint(e)}`);
  }
  const ready: NotifyTarget[] = [];
  const problems: string[] = [];
  const text = alertText(run, override);
  for (const t of alertTargets(targets)) {
    try {
      await api.createSavedSearchNotification(savedId, alertNotification(t, alert, text));
      ready.push(t);
    } catch (e) {
      problems.push(`${describeTarget(t)}: ${errMessage(e)}${notifyHint(e)}`);
    }
  }
  return { ready, problems, savedId, fireAt };
}

/**
 * Send test alert: the same path a run's alert takes (alert event, saved search, notification), for
 * the targets picked, without a run. Cribl notifies them within a few minutes, and Logs shows it.
 */
export async function sendTestAlert(api: AlertApi, targets: NotifyTarget[], nowMs: number, mark?: (savedIds: string[], at: number) => Promise<void>): Promise<QueueResult & { runId: string }> {
  const run = testAlertRun(nowMs);
  const r = await queueAlert(api, run, targets, nowMs, { status: 'test', message: testAlertMessage(targets) }, mark);
  return { ...r, runId: run.id };
}

/** Notification targets: set up each target's saved search, then write the run's alert event to
 * the alerts dataset, which those searches pick up (shared/notify.ts). */
async function notifyTargets(run: Run, targets: NotifyTarget[], deps: EngineDeps, now: number): Promise<void> {
  let r: QueueResult;
  try {
    r = await queueAlert(deps.api, run, targets, now, undefined, deps.markAlertSearches);
  } catch (e) {
    run.alerted = { at: now, error: errMessage(e) };
    log(run, now, 'warn', `Could not create the alerts dataset ${ALERTS_DATASET}: ${errMessage(e)}${notifyHint(e)}. The alert is still shown on the Runs page.`);
    return;
  }
  const { ready, problems } = r;
  run.alerted = { at: now, notified: ready.map((t) => t.id), ...(problems.length ? { error: problems.join('; ') } : {}) };
  if (ready.length) log(run, now, 'info', `Alert queued for ${ready.map(describeTarget).join(', ')}. Cribl runs the alert search ${r.savedId} at ${new Date(r.fireAt!).toISOString().slice(11, 16)} UTC and notifies ${ready.length === 1 ? 'it' : 'them'} then (${ALERT_DELAY_TEXT}).`);
  if (problems.length) log(run, now, 'warn', `Could not alert ${problems.join('; ')}. The alert is still shown on the Runs page.`);
}

function notifyHint(e: unknown): string {
  return e instanceof ApiError && e.status === 403 ? ' (the app needs the saved-search and notification grants in config/policies.yml, and notification targets need a license that includes them)' : '';
}
