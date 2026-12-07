// Run-end notifications: saved search plus notification per target.
import { ApiError } from '../api.js';
import type { CriblApi } from '../api.js';
import { ALERTS_DATASET, ALERTS_LAKE, ALERTS_RETENTION_DAYS, ALERT_DELAY_TEXT, type AlertSubject, type NotifyTarget, alertFireAt, alertId, alertNotification, alertSavedSearch, alertSavedSearchId, describeTarget, notifyEventQuery, testAlertMessage, testAlertRun } from '../notify.js';
import { alertQuery } from '../query.js';
import type { Run } from '../types.js';
import { type EngineDeps, errMessage, log } from './core.js';

export function shouldAlert(run: Run): boolean {
  if (!run.config.alert) return false;
  return run.config.alert.on === 'always' || run.status === 'failed' || run.status === 'completed_with_errors';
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
  for (const t of targets) {
    try {
      await api.createSavedSearchNotification(savedId, alertNotification(t, alert));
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
