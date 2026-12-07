// Run alerts through Cribl notification targets (Webhook, Slack, PagerDuty, Amazon SNS, Email).
//
// Cribl has no "send this message to target X" API: Search notifications fire only from a scheduled
// saved search whose notification condition is met (confirmed in Cribl source: SavedQueries.ts,
// NotificationTargetTypes.ts). So a finished run writes one event to a small Lake dataset, and one
// scheduled saved search per target (created by the engine the first time it is needed, never
// deleted by the app) notifies that target when it finds an event addressed to it.
//
//   alert event   print ..., notify="|<key>|<key>|" | export to lake search_splitter_alerts
//   saved search  search_splitter_alert_<key>: dataset="search_splitter_alerts" | where notify contains "|<key>|"
//                 every 5 minutes over [-10m, -5m); notification: results count > 0 -> the target
//
// Delay: 5 to 10 minutes after the run finishes. Seen working on a live org (1.3.5): the saved
// search fired and Cribl logged the notification (notifications.log, channel
// search_splitter_alert_<key>_notify). Cribl's notification router also copies every notification
// to System Messages (the bell). Email delivery is outside the workspace; Test email
// (POST /notification-targets/<id>/test) is the way to check a target can deliver.

import { ALERT_SEARCH_PREFIX, ALERTS_DATASET } from './ids.js';
import { kqlString } from './query.js';
import type { NotifyTarget, Run, RunConfig } from './types.js';

/** What an alert event says about a run (a real one, or Send test alert's pretend one). */
export type AlertSubject = Pick<Run, 'id' | 'status' | 'chunks'> & { config: Pick<RunConfig, 'name' | 'delivery'> };

export type { NotifyTarget };

export const ALERTS_LAKE = 'default';
export { ALERTS_DATASET } from './ids.js';
export const ALERTS_RETENTION_DAYS = 30;
/** How often the alert saved searches run, and the window each run reads (ends LAG minutes ago so
 * the event has landed in Lake; windows don't overlap, so each alert notifies once). */
export const ALERT_CRON = '*/5 * * * *';
export const ALERT_EARLIEST = '-10m';
export const ALERT_LATEST = '-5m';
export const ALERT_DELAY_TEXT = 'within about 10 minutes';

/** Target types a run can notify: the ones a user can create, plus Cribl's built-in System
 * Messages target (system_notifications, type bulletin_message), shown in Cribl's notification bell. */
export const NOTIFY_TYPES: Record<string, string> = {
  webhook: 'Webhook',
  slack: 'Slack',
  pager_duty: 'PagerDuty',
  sns: 'Amazon SNS',
  smtp: 'Email',
  bulletin_message: 'System Messages',
};

/** Cribl's built-in System Messages target. */
export const SYSTEM_MESSAGES_TARGET = 'system_notifications';
/** Cribl.Cloud's managed email target (Enterprise plans); sends from do-not-reply@…criblcloud.email. */
export const SYSTEM_EMAIL_TARGET = 'system_email';

/** The message every alert notification sends. Cribl's {{searchResultsUrl}} is not used: for a
 * saved search owned by an app it opens "Pack … not found". */
export const ALERT_MESSAGE = 'Search Splitter run alert.\n{{resultSet}}\nOpen the Search Splitter app, Runs, to see each run (run_id above). Logs in the app shows the searches and this notification.';
export const ALERT_SUBJECT = 'Search Splitter run alert';

export interface NotificationTarget {
  id: string;
  type: string;
}

/** Targets a run can notify, sorted by name (System Messages first). */
export function pickableTargets(all: NotificationTarget[]): NotificationTarget[] {
  return all.filter((t) => t.id && NOTIFY_TYPES[t.type]).sort((a, b) => Number(b.type === 'bulletin_message') - Number(a.type === 'bulletin_message') || a.id.localeCompare(b.id));
}

function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** Stable key for a target (plus its recipients for email): names the saved search. */
export function notifyKey(t: NotifyTarget): string {
  const base = t.id.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'target';
  const to = normalizeRecipients(t.to);
  return to ? `${base}_${fnv(to)}` : base;
}

export function normalizeRecipients(to?: string): string {
  return (to ?? '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean).join(',');
}

export function alertSavedSearchId(t: NotifyTarget): string {
  return `${ALERT_SEARCH_PREFIX}${notifyKey(t)}`;
}

export function alertNotificationId(t: NotifyTarget): string {
  return `${alertSavedSearchId(t)}_notify`;
}

/** Problems with the chosen targets, for New run and the AI spec. */
export function validateNotify(targets: NotifyTarget[] | undefined): string[] {
  const out: string[] = [];
  for (const t of targets ?? []) {
    if (!t.id) out.push('An alert target has no id.');
    if (t.type === 'smtp') {
      const to = normalizeRecipients(t.to);
      if (!to) out.push(`Email target "${t.id}" needs at least one recipient.`);
      else if (to.split(',').some((a) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a))) out.push(`Email target "${t.id}" has an address that doesn't look right.`);
    }
  }
  return out;
}

/** The one event a finished run writes for its notification targets. */
export function notifyEventQuery(run: AlertSubject, targets: NotifyTarget[], nowSec: number, override: { status?: string; message?: string } = {}): string {
  const leaves = run.chunks.filter((c) => c.status !== 'split');
  const done = leaves.filter((c) => c.status === 'completed').length;
  const failed = leaves.filter((c) => c.status === 'failed').length;
  const fields = [
    `_time=${Math.floor(nowSec)}`,
    `sourcetype=${kqlString('search_splitter:alert')}`,
    `run_id=${kqlString(run.id)}`,
    `run_name=${kqlString(run.config.name)}`,
    `status=${kqlString(override.status ?? run.status)}`,
    `delivery=${kqlString(run.config.delivery)}`,
    `chunks=${leaves.length}`,
    `chunks_completed=${done}`,
    `chunks_failed=${failed}`,
    `notify=${kqlString(`|${targets.map(notifyKey).join('|')}|`)}`,
    `message=${kqlString(override.message ?? alertMessage(run, done, leaves.length, failed))}`,
  ];
  return `print ${fields.join(', ')} | export to lake ${ALERTS_DATASET}`;
}

export function alertMessage(run: Pick<AlertSubject, 'status' | 'config'>, done: number, total: number, failed: number): string {
  return `Search Splitter run "${run.config.name}" finished ${run.status.replaceAll('_', ' ')}: ${done} of ${total} chunks completed${failed ? `, ${failed} failed` : ''}.`;
}

/** Saved-search names allow only letters, digits, spaces, "_" and "-" (max 256): Cribl refuses
 * anything else with HTTP 400. Email recipients are not in the name; the key's hash tells them apart. */
export function alertSavedSearchName(t: NotifyTarget): string {
  const id = t.id.replace(/[^a-zA-Z0-9 _-]+/g, '_');
  const key = notifyKey(t);
  const name = `Search Splitter alerts ${id}${normalizeRecipients(t.to) ? ` ${key.slice(key.lastIndexOf('_') + 1)}` : ''}`;
  return name.slice(0, 256);
}

/** Body for POST /m/default_search/search/saved. */
export function alertSavedSearch(t: NotifyTarget) {
  return {
    id: alertSavedSearchId(t),
    name: alertSavedSearchName(t),
    description: 'Created by the Search Splitter app. Notifies this target when a Search Splitter run alert is written. The app keeps its notification up to date; keep the query as it is. Delete it in Search Splitter (Health, Alert searches) when you no longer use alerts.',
    query: `dataset=${kqlString(ALERTS_DATASET)} | where notify contains ${kqlString(`|${notifyKey(t)}|`)} | project _time, run_name, status, message, chunks, chunks_completed, chunks_failed, run_id`,
    earliest: ALERT_EARLIEST,
    latest: ALERT_LATEST,
    schedule: { enabled: true, cronSchedule: ALERT_CRON, tz: 'UTC', keepLastN: 10, notifications: { disabled: false } },
  };
}

/** Body for POST /m/default_search/search/saved/:id/notifications. */
export function alertNotification(t: NotifyTarget) {
  const savedQueryId = alertSavedSearchId(t);
  const message = ALERT_MESSAGE;
  const to = normalizeRecipients(t.to);
  return {
    id: alertNotificationId(t),
    condition: 'search',
    disabled: false,
    conf: { savedQueryId, triggerType: 'resultsCount', triggerComparator: '>', triggerCount: 0, message },
    targets: [t.id],
    // includeResults: Cribl Search renders the full {{resultSet}} only with "Include search results"
    // on, and newer Leaders refuse the notification without it (Notifications.ts). Email then also
    // gets the alert rows as an inline table.
    targetConfigs: [
      t.type === 'smtp'
        ? { id: t.id, conf: { includeResults: true, emailRecipient: { to }, subject: ALERT_SUBJECT, body: message } }
        : { id: t.id, conf: { includeResults: true } },
    ],
  };
}

export function describeTarget(t: NotifyTarget): string {
  if (t.id === SYSTEM_MESSAGES_TARGET || t.type === 'bulletin_message') return 'System Messages (the Cribl notification bell)';
  const kind = NOTIFY_TYPES[t.type ?? ''] ?? 'Target';
  return `${kind} ${t.id}${t.type === 'smtp' && t.to ? ` (to ${normalizeRecipients(t.to)})` : ''}`;
}

/** A notification as Cribl returns it under a saved search's schedule.notifications.items. */
export interface StoredNotification {
  id?: string;
  conf?: { message?: string };
  targets?: string[];
  targetConfigs?: Array<{ id?: string; conf?: { subject?: string; body?: string; includeResults?: boolean } }>;
}

/**
 * Whether an alert notification the app made earlier needs updating to the current one: an older
 * message (the broken results link), subject or body, "Include search results" off, or a different target. Recipients are not
 * compared (Cribl may return them encrypted); they are part of the key, so they can't differ.
 */
export function notificationOutdated(stored: StoredNotification, t: NotifyTarget): boolean {
  const want = alertNotification(t);
  if (stored.conf?.message !== want.conf.message) return true;
  if ((stored.targets ?? []).join(',') !== want.targets.join(',')) return true;
  const c = stored.targetConfigs?.find((x) => x.id === t.id)?.conf;
  if (c?.includeResults !== true) return true;
  if (t.type === 'smtp') {
    if (c?.subject !== ALERT_SUBJECT || c?.body !== ALERT_MESSAGE) return true;
  }
  return false;
}

// ---- Tests ---------------------------------------------------------------------------------------

/** Run ids of test alerts start with this, so Logs can tell them from real runs. */
export const TEST_ALERT_PREFIX = 'testalert';
export const TEST_ALERT_NAME = 'Search Splitter test alert';

/** A pretend finished run for Send test alert: same event, same saved searches, same notification. */
export function testAlertRun(nowMs: number): AlertSubject {
  return {
    id: `${TEST_ALERT_PREFIX}${nowMs.toString(36)}`,
    status: 'completed',
    config: { name: TEST_ALERT_NAME, delivery: 'search' },
    chunks: [],
  };
}

export function isTestAlertId(id: string | undefined): boolean {
  return !!id && id.startsWith(TEST_ALERT_PREFIX);
}

/** A Cribl System Message (POST /system/messages), the bell's own test. */
export interface SystemMessage {
  id: string;
  severity: 'info' | 'warn' | 'error';
  title: string;
  text: string;
  time: number;
}

export function testAlertMessage(targets: NotifyTarget[]): string {
  return `Search Splitter test alert for ${targets.map(describeTarget).join(', ')}. If you can read this, run alerts reach this target.`;
}

export function systemTestMessage(nowMs: number, user?: string): SystemMessage {
  return {
    id: `search_splitter_test_${nowMs.toString(36)}`,
    severity: 'info',
    title: 'Search Splitter test message',
    text: `This is a test from the Search Splitter app${user ? `, sent by ${user}` : ''}. Run alerts to System Messages show here. You can dismiss this message.`,
    time: nowMs,
  };
}
