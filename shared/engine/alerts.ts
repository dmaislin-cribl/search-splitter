// Run-end notifications: saved search plus notification per target.
import { ApiError } from '../api.js';
import type { CriblApi } from '../api.js';
import { ALERTS_DATASET, ALERTS_LAKE, ALERTS_RETENTION_DAYS, ALERT_DELAY_TEXT, type AlertSubject, type NotifyTarget, alertNotification, alertNotificationId, alertSavedSearch, alertSavedSearchId, describeTarget, notificationOutdated, notifyEventQuery, testAlertMessage, testAlertRun } from '../notify.js';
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

/** What alerts need from Cribl: the saved searches and the alert event. */
type AlertApi = Pick<CriblApi, 'createDataset' | 'getSavedSearch' | 'createSavedSearch' | 'createSavedSearchNotification' | 'updateSavedSearchNotification' | 'createJob'>;

/** Makes sure the target's scheduled saved search and its notification exist (created by the app,
 * never deleted). A notification an older version made is updated in place (PATCH) when its message,
 * subject, body or target differ from the current one. Safe to call again. */
async function ensureAlertSearch(t: NotifyTarget, api: AlertApi): Promise<'created' | 'updated' | undefined> {
  const id = alertSavedSearchId(t);
  const existing = await api.getSavedSearch(id);
  if (!existing) await api.createSavedSearch(alertSavedSearch(t));
  const items = existing?.schedule?.notifications?.items ?? [];
  const mine = items.find((n) => n.id === alertNotificationId(t));
  if (!mine) {
    await api.createSavedSearchNotification(id, alertNotification(t));
    return 'created';
  }
  if (notificationOutdated(mine, t)) {
    await api.updateSavedSearchNotification(id, alertNotificationId(t), alertNotification(t));
    return 'updated';
  }
  return undefined;
}

export interface QueueResult {
  /** Targets whose saved search is ready and whose alert event was written. */
  ready: NotifyTarget[];
  /** One line per target or step that failed. */
  problems: string[];
  /** Notifications updated in place to the current message. */
  updated: string[];
}

/** Sets up each target's saved search, then writes one alert event addressed to the ready ones. */
export async function queueAlert(api: AlertApi, run: AlertSubject, targets: NotifyTarget[], nowMs: number, override?: { status?: string; message?: string }, mark?: (savedIds: string[], at: number) => Promise<void>): Promise<QueueResult> {
  const ready: NotifyTarget[] = [];
  const problems: string[] = [];
  const updated: string[] = [];
  // Mark first, so the idle cleanup (shared/alertCleanup.ts) never deletes a search an alert is about to use.
  await mark?.(targets.map(alertSavedSearchId), nowMs).catch(() => undefined);
  await api.createDataset(ALERTS_LAKE, ALERTS_DATASET, ALERTS_RETENTION_DAYS, 'Search Splitter run alerts, read by the search_splitter_alert_* saved searches.');
  for (const t of targets) {
    try {
      if ((await ensureAlertSearch(t, api)) === 'updated') updated.push(alertNotificationId(t));
      ready.push(t);
    } catch (e) {
      problems.push(`${describeTarget(t)}: ${errMessage(e)}${notifyHint(e)}`);
    }
  }
  if (ready.length) {
    try {
      const nowSec = Math.floor(nowMs / 1000);
      await api.createJob(notifyEventQuery(run, ready, nowSec, override), nowSec - 60, nowSec);
    } catch (e) {
      problems.push(`writing the alert event: ${errMessage(e)}`);
      ready.length = 0;
    }
  }
  return { ready, problems, updated };
}

/**
 * Send test alert: the same path a run's alert takes (alert event, saved search, notification), for
 * the targets picked, without a run. Cribl notifies them within about 10 minutes, and Logs shows it.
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
  const { ready, problems, updated } = r;
  for (const id of updated) log(run, now, 'info', `Updated the alert notification ${id} to the current message.`);
  run.alerted = { at: now, notified: ready.map((t) => t.id), ...(problems.length ? { error: problems.join('; ') } : {}) };
  if (ready.length) log(run, now, 'info', `Alert queued for ${ready.map(describeTarget).join(', ')}. Cribl notifies ${ready.length === 1 ? 'it' : 'them'} ${ALERT_DELAY_TEXT}, from the saved ${ready.length === 1 ? 'search' : 'searches'} ${ready.map(alertSavedSearchId).join(', ')}.`);
  if (problems.length) log(run, now, 'warn', `Could not alert ${problems.join('; ')}. The alert is still shown on the Runs page.`);
}

function notifyHint(e: unknown): string {
  return e instanceof ApiError && e.status === 403 ? ' (the app needs the saved-search and notification grants in config/policies.yml, and notification targets need a license that includes them)' : '';
}
