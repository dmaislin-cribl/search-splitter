// Run alerts through Cribl notification targets (Webhook, Slack, PagerDuty, Amazon SNS, Email).
//
// Cribl has no "send this message to target X" API: Search notifications fire only from a scheduled
// saved search whose notification condition is met (confirmed in Cribl source: SavedQueries.ts,
// NotificationTargetTypes.ts). So a finished run writes one event to a small Lake dataset, then the
// app creates one saved search for that alert, scheduled once for the next minute, with one
// notification per target.
//
//   alert event   print ..., alert_id="<alert>" | export to lake search_splitter_alerts
//   saved search  search_splitter_alert_<alert>: dataset="search_splitter_alerts" | where alert_id == "<alert>"
//                 over [-1h, now), cron "<minute> <hour> <day> <month> *" (UTC), at least
//                 ALERT_LEAD_MS after the event; notification per target: results count > 0
//   notification  search_splitter_alert_<alert>__<key>_notify -> the target
//
// It can only find its own event, so it notifies exactly once. jitterPercent: 0 turns off Cribl's
// random start delay (default 20% of the schedule interval, capped at 1 hour; for a once-a-year cron
// that would be the full hour). Relative earliest/latest are taken from the scheduled time, not the
// start (Cribl docs, Scheduled searches > Jitter). The idle cleanup (shared/alertCleanup.ts) deletes
// it 30 minutes later.
//
// 1.3.5 to 1.3.8 kept one recurring search per target, every 5 minutes over [-10m, -5m): 6 to 10
// minutes per alert (seen live: Cribl started them 1 to 48 s after each mark, its default jitter).
// Their events carried notify="|<key>|"; today's events don't, so a leftover search of that kind
// finds nothing and the cleanup removes it.
//
// Cribl's notification router also copies every notification to System Messages (the bell). Email
// delivery is outside the workspace; Test email (POST /notification-targets/<id>/test) is the way to
// check a target can deliver.

import { arrivalState, describeArrival } from './arrival.js';
import { ALERT_SEARCH_PREFIX, ALERTS_DATASET } from './ids.js';
import { kqlString } from './query.js';
import type { AlertEvent, NotifyTarget, Run, RunAlert, RunConfig } from './types.js';

/** What an alert event says about a run (a real one, or Send test alert's pretend one). */
export type AlertSubject = Pick<Run, 'id' | 'status' | 'chunks'> & Partial<Pick<Run, 'arrivalCheck'>> & { config: Pick<RunConfig, 'name' | 'delivery'> & Partial<Pick<RunConfig, 'export'>> };

export type { NotifyTarget };

/** What a run alerts on, reading runs saved before 1.3.12 (`on`) too. */
export function alertEvents(alert: Pick<RunAlert, 'events' | 'on'> | undefined): AlertEvent[] {
  if (!alert) return [];
  if (alert.events) return ALERT_EVENT_ORDER.filter((e) => alert.events!.includes(e));
  return alert.on === 'always' ? ['failure', 'success'] : ['failure'];
}

export const ALERT_EVENT_ORDER: AlertEvent[] = ['failure', 'progress', 'cache_ready', 'success'];

/** Progress digests: one once this many more jobs have finished... */
export const PROGRESS_EVERY_JOBS = 25;
/** ...or once this many minutes have passed with at least one more job finished... */
export const PROGRESS_EVERY_MINUTES = 30;
/** ...but never closer together than this (each digest is one saved search and arrives 1 to 3 minutes later). */
export const PROGRESS_MIN_GAP_MS = 5 * 60_000;
export const PROGRESS_JOBS_RANGE: [number, number] = [1, 10_000];
export const PROGRESS_MINUTES_RANGE: [number, number] = [5, 1440];

const clampInt = (v: number | undefined, [lo, hi]: [number, number], dflt: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v!))) : dflt);

/** The run's digest cadence, with defaults and limits applied. */
export function progressCadence(alert: Pick<RunAlert, 'progressEveryJobs' | 'progressEveryMinutes'> | undefined): { jobs: number; minutes: number } {
  return {
    jobs: clampInt(alert?.progressEveryJobs, PROGRESS_JOBS_RANGE, PROGRESS_EVERY_JOBS),
    minutes: clampInt(alert?.progressEveryMinutes, PROGRESS_MINUTES_RANGE, PROGRESS_EVERY_MINUTES),
  };
}

const FINISHED = new Set(['completed', 'failed', 'canceled']);

/** Jobs (leaf chunks) that have finished, and how many there are. */
function jobsDone(chunks: Run['chunks']): { done: number; total: number; failed: number } {
  const leaves = chunks.filter((c) => c.status !== 'split');
  return { done: leaves.filter((c) => FINISHED.has(c.status)).length, total: leaves.length, failed: leaves.filter((c) => c.status === 'failed').length };
}

/** A progress digest is due: the run is going, more jobs finished since the last one, and the cadence says so. The finish alert covers the last jobs. */
export function progressDue(run: Pick<Run, 'status' | 'chunks' | 'startedAt' | 'progressAlerted'> & { config: Pick<RunConfig, 'alert'> }, now: number): boolean {
  if (run.status !== 'running' || !alertEvents(run.config.alert).includes('progress')) return false;
  const { done, total } = jobsDone(run.chunks);
  const last = run.progressAlerted;
  const since = done - (last?.done ?? 0);
  if (since <= 0 || done >= total) return false;
  if (last && now - last.at < PROGRESS_MIN_GAP_MS) return false;
  const { jobs, minutes } = progressCadence(run.config.alert);
  const from = last?.at ?? run.startedAt ?? now;
  return since >= jobs || now - from >= minutes * 60_000;
}

/** What one digest says: the jobs finished since the last one, and where the run stands. */
export function progressMessage(run: Pick<Run, 'chunks' | 'progressAlerted'> & { config: Pick<RunConfig, 'name'> }): string {
  const { done, total, failed } = jobsDone(run.chunks);
  const since = done - (run.progressAlerted?.done ?? 0);
  const fresh = run.chunks.filter((c) => c.status === 'completed' && (c.completedAt ?? 0) > (run.progressAlerted?.at ?? 0));
  const events = fresh.reduce((n, c) => n + (c.sentCount ?? c.eventCount ?? 0), 0);
  const span = fresh.length ? ` covering ${utcMin(Math.min(...fresh.map((c) => c.earliest)) * 1000)} to ${utcMin(Math.max(...fresh.map((c) => c.latest)) * 1000)} UTC` : '';
  return `"${run.config.name}": ${since.toLocaleString('en-US')} more ${since === 1 ? 'job' : 'jobs'} finished${span}${events ? `, ${events.toLocaleString('en-US')} events` : ''}. ${done.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} done${failed ? `, ${failed} failed` : ''}.`;
}

const utcMin = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);

/** The label for each alert event; a Lake cache run's success is its delivery. */
export function alertEventLabel(e: AlertEvent, lakeCache: boolean): string {
  if (e === 'failure') return 'If it fails or finishes with errors';
  if (e === 'progress') return 'While it runs: a progress digest of the jobs finished';
  if (e === 'cache_ready') return 'When the cache is complete (totals checked, before delivery)';
  return lakeCache ? 'When it is delivered to the destinations' : 'When it finishes with no errors';
}

/** Short form for summaries: "If it fails, when the cache is complete, when delivered". */
export function alertWhenText(alert: Pick<RunAlert, 'events' | 'on'> | undefined, lakeCache: boolean): string {
  const short: Record<AlertEvent, string> = { failure: 'if it fails', progress: 'progress digests while it runs', cache_ready: 'when the cache is complete', success: lakeCache ? 'when delivered' : 'when it succeeds' };
  const ev = alertEvents(alert);
  const both = ev.includes('failure') && ev.includes('success');
  const parts = both ? [...(ev.includes('progress') ? [short.progress] : []), ...(ev.includes('cache_ready') ? [short.cache_ready] : []), lakeCache ? 'when delivered or if it fails' : 'when it finishes'] : ev.map((e) => short[e]);
  const t = parts.join(', ');
  return t ? t[0].toUpperCase() + t.slice(1) : 'No alert';
}

/** Whether a finished run with this status alerts. Runs before 1.3.12 that alerted always also alert when stopped. */
export function alertsOnStatus(alert: Pick<RunAlert, 'events' | 'on'> | undefined, status: string): boolean {
  if (!alert) return false;
  const ev = alertEvents(alert);
  if (status === 'failed' || status === 'completed_with_errors') return ev.includes('failure');
  if (status === 'completed') return ev.includes('success');
  return !alert.events && alert.on === 'always';
}

/** Keeps only the events that apply to the delivery (cache_ready needs a Lake cache); none = no alert. */
export function alertFor(events: AlertEvent[], lakeCache: boolean, notify: NotifyTarget[], send?: RunAlert['send'], cadence?: Pick<RunAlert, 'progressEveryJobs' | 'progressEveryMinutes'>): RunAlert | undefined {
  const ev = ALERT_EVENT_ORDER.filter((e) => events.includes(e) && (e !== 'cache_ready' || lakeCache));
  if (!ev.length) return undefined;
  const targets = notify.filter((t) => t.id).map((t) => (t.type === 'smtp' ? t : { id: t.id, type: t.type }));
  const c = ev.includes('progress') ? progressCadence(cadence) : undefined;
  return { events: ev, ...(c ? { progressEveryJobs: c.jobs, progressEveryMinutes: c.minutes } : {}), ...(targets.length ? { notify: targets } : {}), ...(send ? { send } : {}) };
}

export const ALERTS_LAKE = 'default';
export { ALERTS_DATASET } from './ids.js';
export const ALERTS_RETENTION_DAYS = 30;
/** The alert's saved search runs at the first whole minute at least this long after the alert
 * event is written, so the event is in Lake and Cribl's scheduler has the new search. */
export const ALERT_LEAD_MS = 60_000;
/** The window the alert's search reads; it filters on its own alert_id, so a wide window is safe. */
export const ALERT_EARLIEST = '-1h';
export const ALERT_LATEST = 'now';
export const ALERT_DELAY_TEXT = 'within about 1 to 3 minutes';
/** Shown wherever the app sends or sets up email: automated mail often lands in spam. */
export const EMAIL_SPAM_TIP = 'Email can take a few minutes, and spam filters often catch these automated messages: if one does not arrive, check your Spam or Junk folder first, and mark it Not spam so later ones reach your inbox.';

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

/** Cribl's {{searchResultsUrl}} is not used: for a saved search owned by an app it opens "Pack …
 * not found". 1.3.16: the alert's text is written into the notification itself when the run
 * finishes. Cribl fills {{resultSet[0].field}} only when the target includes search results, so
 * with includeResults off (no table) some orgs mailed the placeholder as it was. */
export const ALERT_SUBJECT = 'Search Splitter';

/** What one alert says: a short line (bell, Slack, webhooks), an email subject and a few-line body. */
export interface AlertText {
  message: string;
  subject: string;
  body: string;
}

/** Run names can hold anything; strip what Cribl's templates would read as a variable. */
function plain(s: string): string {
  return s.replace(/\{\{|\}\}/g, '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
}

const STATUS_WORD: Record<string, string> = {
  progress: 'progress', completed: 'finished', failed: 'failed', completed_with_errors: 'finished with errors', canceled: 'was stopped', test: 'test alert', restore_ready: 'restore ready',
};

const DELIVERY_WORD: Record<string, string> = { direct: 'Direct to Stream', lake: 'Lake cache', search: 'Search only' };

function deliveryWord(c: AlertSubject['config']): string {
  if (c.delivery === 'export') return `${c.export?.kind === 'search' ? 'Export to Lakehouse' : 'Export to Lake'}${c.export?.datasetId ? ` (${c.export.datasetId})` : ''}`;
  return DELIVERY_WORD[c.delivery] ?? c.delivery;
}

export function alertText(run: AlertSubject, override: { status?: string; message?: string } = {}): AlertText {
  const leaves = run.chunks.filter((c) => c.status !== 'split');
  const done = leaves.filter((c) => c.status === 'completed').length;
  const failed = leaves.filter((c) => c.status === 'failed').length;
  const status = override.status ?? run.status;
  const name = plain(run.config.name) || 'Run';
  const line = plain(override.message ?? alertMessage({ status: run.status, config: { ...run.config, name } }, done, leaves.length, failed));
  const word = STATUS_WORD[status] ?? status.replaceAll('_', ' ');
  if (status === 'test') {
    return { message: `${ALERT_SUBJECT}: ${line}`, subject: `${ALERT_SUBJECT}: test alert`, body: `${line}\nNo run was involved.` };
  }
  // The Lake arrival check finished before the success alert (it waits for it): say what it found.
  const ac = status === 'completed' && run.arrivalCheck && run.arrivalCheck.state !== 'pending' && run.arrivalCheck.state !== 'running' ? run.arrivalCheck : undefined;
  const lake = ac ? `Lake arrival: ${describeArrival(ac)}` : '';
  const lakeBad = ac ? arrivalState(ac) === 'fail' : false;
  const body = [
    line,
    ...(lake ? [lake.replace(/[\r\n]+/g, ' ').replace(/\{\{|\}\}/g, '')] : []),
    `Chunks: ${done} of ${leaves.length} done${failed ? `, ${failed} failed` : ''}.`,
    `Delivery: ${deliveryWord(run.config)}.`,
    `Run id: ${run.id}.`,
    'Open Search Splitter, Runs, for details.',
  ].join('\n');
  const lakeShort = lakeBad ? ' Some events are not in Lake yet: see the run\'s Validation tab.' : '';
  return { message: `${ALERT_SUBJECT}: ${line}${lakeShort}`, subject: `${ALERT_SUBJECT}: "${name}" ${word}${lakeBad ? ', events missing in Lake' : ''}`, body };
}

export interface AlertPreview {
  event: AlertEvent;
  text: AlertText;
}

/**
 * What each ticked alert says, from the same alertText the engine sends, for New run's preview: a
 * sample run with this name, delivery and chunk count (failure shows two failed chunks).
 */
export function alertPreviews(sample: { runId: string; name: string; config: Partial<Pick<RunConfig, 'delivery' | 'export'>>; chunks: number }, events: AlertEvent[], lakeCache: boolean, cadence?: Pick<RunAlert, 'progressEveryJobs' | 'progressEveryMinutes'>): AlertPreview[] {
  const total = Math.max(1, sample.chunks);
  const run = (status: string, failed: number): AlertSubject => ({
    id: sample.runId,
    status: status as AlertSubject['status'],
    config: { name: sample.name || 'Run', delivery: sample.config.delivery ?? 'search', export: sample.config.export } as AlertSubject['config'],
    chunks: Array.from({ length: total }, (_, i) => ({ status: i < failed ? 'failed' : 'completed' })) as AlertSubject['chunks'],
  });
  return ALERT_EVENT_ORDER.filter((e) => events.includes(e) && (e !== 'cache_ready' || lakeCache)).map((e) => ({
    event: e,
    text: e === 'progress'
      ? progressPreview(sample, total, cadence)
      : e === 'failure'
      ? alertText(run('failed', Math.min(2, total)))
      : e === 'cache_ready'
        ? alertText(run('cache_ready', 0), { status: 'cache_ready', message: `"${sample.name || 'Run'}": cache ready, 1,234,567 events. Delivering now.` })
        : alertText(run('completed', 0)),
  }));
}

/** A sample digest: the first `jobs` of the run's jobs done, an hour each. */
function progressPreview(sample: { runId: string; name: string; config: Partial<Pick<RunConfig, 'delivery' | 'export'>> }, total: number, cadence?: Pick<RunAlert, 'progressEveryJobs' | 'progressEveryMinutes'>): AlertText {
  const n = Math.min(total, progressCadence(cadence).jobs);
  const t0 = 1_767_225_600; // 2026-01-01 00:00 UTC
  const chunks = Array.from({ length: total }, (_, i) => ({ status: i < n ? 'completed' : 'pending', earliest: t0 + i * 3600, latest: t0 + (i + 1) * 3600, completedAt: 1, sentCount: i < n ? 12_000 : undefined })) as Run['chunks'];
  const subject: AlertSubject = { id: sample.runId, status: 'running', chunks, config: { name: sample.name || 'Run', delivery: sample.config.delivery ?? 'search', export: sample.config.export } as AlertSubject['config'] };
  return alertText(subject, { status: 'progress', message: progressMessage({ chunks, config: { name: sample.name || 'Run' } }) });
}

/** How many digests a run of this many jobs sends at most by job count (time can add more on slow runs). */
export function progressDigestEstimate(jobs: number, cadence?: Pick<RunAlert, 'progressEveryJobs' | 'progressEveryMinutes'>): number {
  const every = progressCadence(cadence).jobs;
  return Math.max(0, Math.ceil(jobs / every) - 1);
}

/**
 * Cribl copies every notification to System Messages (the bell). So when other targets are chosen,
 * a System Messages target would only show the alert twice there; it is left out.
 */
export function alertTargets(targets: NotifyTarget[]): NotifyTarget[] {
  const isBell = (t: NotifyTarget) => t.id === SYSTEM_MESSAGES_TARGET || t.type === 'bulletin_message';
  return targets.some((t) => !isBell(t)) ? targets.filter((t) => !isBell(t)) : targets;
}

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

/** One alert's id: lowercase letters and digits only (it goes in saved-search and notification ids). */
export function alertId(runId: string, nowMs: number): string {
  return `a${Math.floor(nowMs).toString(36)}${fnv(runId)}`;
}

/** The saved search for one alert. */
export function alertSavedSearchId(alert: string): string {
  return `${ALERT_SEARCH_PREFIX}${alert}`;
}

/** One target's notification on an alert's saved search (also the channel in notifications.log). */
export function alertNotificationId(t: NotifyTarget, alert: string): string {
  return `${alertSavedSearchId(alert)}__${notifyKey(t)}_notify`;
}

/** The target key in a notification id or notifications.log channel (this build's and 1.3.5–1.3.8's). */
export function targetOfChannel(channel: string): string {
  return channel.slice(ALERT_SEARCH_PREFIX.length).replace(/^[0-9a-z]+__/, '').replace(/_notify$/, '');
}

/** When an alert written at nowMs is searched: the first whole minute at least ALERT_LEAD_MS later. */
export function alertFireAt(nowMs: number): number {
  return Math.ceil((nowMs + ALERT_LEAD_MS) / 60_000) * 60_000;
}

/** A cron (UTC) that fires once, at that minute. It would fire again a year later, but the idle
 * cleanup deletes the search long before. */
export function onceCron(atMs: number): string {
  const d = new Date(atMs);
  return `${d.getUTCMinutes()} ${d.getUTCHours()} ${d.getUTCDate()} ${d.getUTCMonth() + 1} *`;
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
export function notifyEventQuery(run: AlertSubject, alert: string, nowSec: number, override: { status?: string; message?: string } = {}): string {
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
    `alert_id=${kqlString(alert)}`,
    `message=${kqlString(override.message ?? alertMessage(run, done, leaves.length, failed))}`,
  ];
  return `print ${fields.join(', ')} | export to lake ${ALERTS_DATASET}`;
}

export function alertMessage(run: Pick<AlertSubject, 'status' | 'config'>, done: number, total: number, failed: number): string {
  const name = `"${run.config.name}"`;
  if (run.status === 'completed') return `${name} finished: ${done} of ${total} chunks.`;
  if (run.status === 'failed') return `${name} failed: ${done} of ${total} chunks done${failed ? `, ${failed} failed` : ''}.`;
  if (run.status === 'completed_with_errors') return `${name} finished with errors: ${failed} of ${total} chunks failed.`;
  return `${name} ${run.status === 'canceled' ? 'was stopped' : run.status.replaceAll('_', ' ')}: ${done} of ${total} chunks done.`;
}

/** Saved-search names allow only letters, digits, spaces, "_" and "-" (max 256): Cribl refuses
 * anything else with HTTP 400. */
export function alertSavedSearchName(runName: string, alert: string): string {
  const name = runName.replace(/[^a-zA-Z0-9 _-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return `Search Splitter alert ${name ? `${name} ` : ''}${alert}`.slice(0, 256);
}

/** Body for POST /m/default_search/search/saved: one alert's search, scheduled once. */
export function alertSavedSearch(alert: string, runName: string, nowMs: number) {
  return {
    id: alertSavedSearchId(alert),
    name: alertSavedSearchName(runName, alert),
    description: 'Created by the Search Splitter app for one run alert. It runs once, a minute or two after the run finishes, notifies the alert\'s targets, and the app deletes it about 30 minutes later.',
    query: `dataset=${kqlString(ALERTS_DATASET)} | where alert_id == ${kqlString(alert)} | project message, run_id`,
    earliest: ALERT_EARLIEST,
    latest: ALERT_LATEST,
    schedule: { enabled: true, cronSchedule: onceCron(alertFireAt(nowMs)), tz: 'UTC', jitterPercent: 0, keepLastN: 1, notifications: { disabled: false } },
  };
}

/** Body for POST /m/default_search/search/saved/:id/notifications: one target of one alert. */
export function alertNotification(t: NotifyTarget, alert: string, text: AlertText) {
  const savedQueryId = alertSavedSearchId(alert);
  const to = normalizeRecipients(t.to);
  return {
    id: alertNotificationId(t, alert),
    condition: 'search',
    disabled: false,
    conf: { savedQueryId, triggerType: 'resultsCount', triggerComparator: '>', triggerCount: 0, message: text.message },
    targets: [t.id],
    // includeResults off: the text is already in the message, so no result table is attached or inlined.
    targetConfigs: [
      t.type === 'smtp'
        ? { id: t.id, conf: { includeResults: false, emailRecipient: { to }, subject: text.subject, body: text.body } }
        : { id: t.id, conf: { includeResults: false } },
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
  return `Test alert: run alerts reach ${targets.map(describeTarget).join(', ')}.`;
}

export function systemTestMessage(nowMs: number, user?: string): SystemMessage {
  return {
    id: `search_splitter_test_${nowMs.toString(36)}`,
    severity: 'info',
    title: 'Search Splitter test message',
    text: `Test message${user ? ` from ${user}` : ''}: run messages will show here.`,
    time: nowMs,
  };
}
