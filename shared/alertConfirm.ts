// Did Cribl send the alert? Each alert's saved search fires one notification per target, and Cribl's
// notifications.log records each one, with the notification id as the channel
// (search_splitter_alert_<alert>__<key>_notify, shared/notify.ts). A few minutes after the alert's
// send time the engine searches cribl_internal_logs for those channels, so the run's Activity says
// whether Cribl sent each target's notification. Cribl doesn't report delivery, so "sent" means Cribl
// handed it to the target, not that an email arrived.
//
// The same search picks up Cribl's "Email target <id> is disabled, its notifications will not be sent"
// warning (Cribl.Cloud's system_email when email is off for the workspace; see PLAT-16905: Send test
// email answers 200 in that state and sends nothing). Pure; the engine side is shared/engine/alerts.ts.
// Tested in tests/alertConfirm.test.ts.

import { alertNotificationId, alertSavedSearchId, type NotifyTarget } from './notify.js';

/** First check this long after the alert's send time: Cribl takes up to a minute to start the search. */
export const CONFIRM_AFTER_MS = 2 * 60_000;
/** Check again this often while a notification hasn't shown up. */
export const CONFIRM_RETRY_MS = 2 * 60_000;
/** Stop looking this long after the send time; a notification not logged by then wasn't sent. */
export const CONFIRM_GIVE_UP_MS = 12 * 60_000;
/** How far back the disabled-target warning is looked for (Cribl logs it when the target starts). */
export const DISABLED_LOOKBACK_S = 24 * 3600;

export const DISABLED_TEXT = 'its notifications will not be sent';

/** What the check looks for in Cribl's logs, and what it found. */
export interface AlertConfirm {
  state: 'pending' | 'running' | 'sent' | 'missing' | 'unknown';
  alert: string;
  /** Send time of the alert's saved search (ms). */
  fireAt: number;
  /** Targets whose notification was set up, with the notification id Cribl logs as the channel. */
  targets: Array<{ id: string; type?: string; channel: string }>;
  /** Next check (ms). */
  checkAt: number;
  /** The log search in progress. */
  jobId?: string;
  /** Targets Cribl logged a notification for, and when (ms). */
  sent?: Array<{ id: string; at: number }>;
  /** Targets Cribl said are turned off. */
  disabled?: string[];
  error?: string;
}

export function newConfirm(alert: string, fireAt: number, targets: NotifyTarget[]): AlertConfirm {
  return { state: 'pending', alert, fireAt, targets: targets.map((t) => ({ id: t.id, ...(t.type ? { type: t.type } : {}), channel: alertNotificationId(t, alert) })), checkAt: fireAt + CONFIRM_AFTER_MS };
}

/** The log search: the alert's notification channels, plus any disabled-target warning. */
export function confirmQuery(alert: string): string {
  const saved = alertSavedSearchId(alert);
  return `dataset="cribl_internal_logs" ("${saved}" or "${DISABLED_TEXT}") | where (source endswith "/notifications.log" and channel startswith "${saved}__") or message contains "${DISABLED_TEXT}" | summarize n=count(), at=max(_time) by channel, message`;
}

/** The search's time range (epoch seconds): back far enough for the disabled warning. */
export function confirmRange(c: AlertConfirm, nowMs: number): [number, number] {
  return [Math.floor(c.fireAt / 1000) - DISABLED_LOOKBACK_S, Math.ceil(nowMs / 1000) + 60];
}

/** Reads the rows into sent targets and disabled targets. */
export function readConfirm(c: AlertConfirm, rows: Record<string, unknown>[]): { sent: Array<{ id: string; at: number }>; disabled: string[] } {
  const byChannel = new Map(c.targets.map((t) => [t.channel, t.id]));
  const sent: Array<{ id: string; at: number }> = [];
  const disabled = new Set<string>();
  for (const r of rows) {
    const channel = String(r.channel ?? '');
    const id = byChannel.get(channel);
    if (id) {
      const at = Number(r.at);
      if (!sent.some((s) => s.id === id)) sent.push({ id, at: Number.isFinite(at) ? Math.round(at * 1000) : c.fireAt });
      continue;
    }
    // "Email target system_email is disabled, its notifications will not be sent" (channel output:system_email).
    const m = String(r.message ?? '').match(/target (\S+) is disabled/) ?? channel.match(/^output:(.+)$/);
    if (m && String(r.message ?? '').includes(DISABLED_TEXT) && c.targets.some((t) => t.id === m[1])) disabled.add(m[1]);
  }
  return { sent, disabled: [...disabled] };
}

/** One line for the run's Activity once the check is done. */
export function confirmText(c: AlertConfirm): string {
  const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  const sent = c.sent ?? [];
  const missing = c.targets.filter((t) => !sent.some((s) => s.id === t.id) && !(c.disabled ?? []).includes(t.id));
  const parts: string[] = [];
  if (sent.length) {
    const email = c.targets.some((t) => sent.some((s) => s.id === t.id) && (t.type === 'smtp' || t.id === 'system_email'));
    parts.push(`Cribl sent the alert notification to ${sent.map((s) => `${s.id} at ${hhmm(s.at)} UTC`).join(', ')}.${email ? ' Cribl doesn\'t report email delivery: if it doesn\'t arrive, check spam and the recipients, and allow the criblcloud.email domain for system_email.' : ''}`);
  }
  for (const id of c.disabled ?? []) {
    parts.push(`Cribl reports that the ${id} target is turned off for this workspace, so its notifications are not sent (Send test email still says it worked). Pick another target, or ask Cribl Support to turn it on.`);
  }
  if (missing.length && c.state === 'missing') {
    parts.push(`Cribl hadn't sent the alert to ${missing.map((t) => t.id).join(', ')} ${Math.round(CONFIRM_GIVE_UP_MS / 60_000)} minutes after its send time. Logs shows the alert search; check that it ran, and that the target is set up in Cribl.`);
  }
  return parts.join(' ');
}

/** Short status for the run page and the flow diagram's Notify step. */
export function confirmSummary(c: AlertConfirm): { state: 'checking' | 'sent' | 'problem' | 'unknown'; text: string } {
  if (c.state === 'pending' || c.state === 'running') return { state: 'checking', text: `Queued for ${c.targets.map((t) => t.id).join(', ')}; checking Cribl's log` };
  if (c.state === 'unknown') return { state: 'unknown', text: `Queued for ${c.targets.map((t) => t.id).join(', ')}` };
  const sent = (c.sent ?? []).map((x) => x.id);
  if (c.state === 'sent') return { state: 'sent', text: `Cribl sent it to ${sent.join(', ')}` };
  const off = c.disabled ?? [];
  const never = c.targets.map((t) => t.id).filter((id) => !sent.includes(id) && !off.includes(id));
  return { state: 'problem', text: [off.length ? `${off.join(', ')} turned off in Cribl` : '', never.length ? `not sent to ${never.join(', ')}` : '', sent.length ? `sent to ${sent.join(', ')}` : ''].filter(Boolean).join('; ') };
}
