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
// Delay: 5 to 10 minutes after the run finishes. Unverified on a live org.

import { kqlString } from './query.js';
import type { NotifyTarget, Run } from './types.js';

export type { NotifyTarget };

export const ALERTS_LAKE = 'default';
export const ALERTS_DATASET = 'search_splitter_alerts';
export const ALERTS_RETENTION_DAYS = 30;
/** How often the alert saved searches run, and the window each run reads (ends LAG minutes ago so
 * the event has landed in Lake; windows don't overlap, so each alert notifies once). */
export const ALERT_CRON = '*/5 * * * *';
export const ALERT_EARLIEST = '-10m';
export const ALERT_LATEST = '-5m';
export const ALERT_DELAY_TEXT = 'within about 10 minutes';

/** Target types a user can create in Cribl (system types such as System Messages are left out). */
export const NOTIFY_TYPES: Record<string, string> = {
  webhook: 'Webhook',
  slack: 'Slack',
  pager_duty: 'PagerDuty',
  sns: 'Amazon SNS',
  smtp: 'Email',
};

export interface NotificationTarget {
  id: string;
  type: string;
}

/** Targets the user can pick: user-creatable types only, sorted by name. */
export function pickableTargets(all: NotificationTarget[]): NotificationTarget[] {
  return all.filter((t) => t.id && NOTIFY_TYPES[t.type]).sort((a, b) => a.id.localeCompare(b.id));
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
  return `search_splitter_alert_${notifyKey(t)}`;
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
export function notifyEventQuery(run: Pick<Run, 'id' | 'status' | 'config' | 'chunks'>, targets: NotifyTarget[], nowSec: number): string {
  const leaves = run.chunks.filter((c) => c.status !== 'split');
  const done = leaves.filter((c) => c.status === 'completed').length;
  const failed = leaves.filter((c) => c.status === 'failed').length;
  const fields = [
    `_time=${Math.floor(nowSec)}`,
    `sourcetype=${kqlString('search_splitter:alert')}`,
    `run_id=${kqlString(run.id)}`,
    `run_name=${kqlString(run.config.name)}`,
    `status=${kqlString(run.status)}`,
    `delivery=${kqlString(run.config.delivery)}`,
    `chunks=${leaves.length}`,
    `chunks_completed=${done}`,
    `chunks_failed=${failed}`,
    `notify=${kqlString(`|${targets.map(notifyKey).join('|')}|`)}`,
    `message=${kqlString(alertMessage(run, done, leaves.length, failed))}`,
  ];
  return `print ${fields.join(', ')} | export to lake ${ALERTS_DATASET}`;
}

export function alertMessage(run: Pick<Run, 'status' | 'config'>, done: number, total: number, failed: number): string {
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
    description: 'Created by the Search Splitter app. Notifies this target when a Search Splitter run alert is written. Safe to edit the message; keep the query.',
    query: `dataset=${kqlString(ALERTS_DATASET)} | where notify contains ${kqlString(`|${notifyKey(t)}|`)} | project _time, run_name, status, message, chunks, chunks_completed, chunks_failed, run_id`,
    earliest: ALERT_EARLIEST,
    latest: ALERT_LATEST,
    schedule: { enabled: true, cronSchedule: ALERT_CRON, tz: 'UTC', keepLastN: 10, notifications: { disabled: false } },
  };
}

/** Body for POST /m/default_search/search/saved/:id/notifications. */
export function alertNotification(t: NotifyTarget) {
  const savedQueryId = alertSavedSearchId(t);
  const message = 'Search Splitter run alert.\n{{resultSet}}\nResults: {{searchResultsUrl}}';
  const to = normalizeRecipients(t.to);
  return {
    id: alertNotificationId(t),
    condition: 'search',
    disabled: false,
    conf: { savedQueryId, triggerType: 'resultsCount', triggerComparator: '>', triggerCount: 0, message },
    targets: [t.id],
    targetConfigs: [
      t.type === 'smtp'
        ? { id: t.id, conf: { emailRecipient: { to }, subject: 'Search Splitter run alert', body: message } }
        : { id: t.id },
    ],
  };
}

export function describeTarget(t: NotifyTarget): string {
  const kind = NOTIFY_TYPES[t.type ?? ''] ?? 'Target';
  return `${kind} ${t.id}${t.type === 'smtp' && t.to ? ` (to ${normalizeRecipients(t.to)})` : ''}`;
}
