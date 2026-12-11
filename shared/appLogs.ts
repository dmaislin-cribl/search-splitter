// The app's own logs, for the Logs page: Cribl's internal logs (dataset cribl_internal_logs) filtered
// to this app only, plus the engine log each run keeps in KV.
//
// Checked on a live org (1.3.5):
//   searches.log                       stats.appId == "search-splitter" on every search the app
//                                      starts (run chunks, delivery, count checks, the alert saved
//                                      searches); stats.id is the job id, stats.status the outcome
//   app-backend.log                    cid == "app:search-splitter" (the app's server-side engine)
//   notifications.log                  channel == "search_splitter_alert_<alert>__<key>_notify": Cribl fired
//                                      the alert notification (the message, with the alert rows)
//   service/notifications/cribl.log    lines that mention search_splitter_alert_ (setting up the
//                                      notification, and any send errors)
// Email delivery itself happens outside the workspace, so it is not in these logs; Send test email
// (POST /notification-targets/<id>/test) reports delivery errors.

import { isTestAlertId, targetOfChannel } from './notify.js';
import { kqlString } from './query.js';
import type { LogEntry, Run } from './types.js';

export const APP_ID = 'search-splitter';
export const INTERNAL_LOGS_DATASET = 'cribl_internal_logs';
export const LOG_AREAS = ['run', 'search', 'notification', 'backend'] as const;
export type LogArea = (typeof LOG_AREAS)[number];
export const LOG_AREA_LABEL: Record<LogArea, string> = {
  run: 'Run log',
  search: 'Search',
  notification: 'Notification',
  backend: 'App engine',
};
export const MAX_LOG_ROWS = 1000;

export interface AppLogRow {
  /** Epoch ms. */
  at: number;
  area: LogArea;
  level: LogEntry['level'];
  message: string;
  /** Search job id (search rows). */
  jobId?: string;
  /** Run the row belongs to, when known. */
  runId?: string;
  runName?: string;
  /** Extra detail: the query, the notification text, or the raw log line. */
  detail?: string;
  /** What a known Cribl message means, shown in Details (KNOWN_CRIBL_NOTES). */
  note?: string;
}

/**
 * Cribl log lines that look alarming but are expected. Each is shown as Info with a plain note, and
 * left out of "Warnings and errors only".
 */
export const KNOWN_CRIBL_NOTES: Array<{ match: (message: string, channel: string) => boolean; note: string }> = [
  {
    // Cribl's notification service, building an email notification's pipeline (its func:clone step).
    match: (m, ch) => /Parsing of value expression failed\. Interpreting as a string literal/.test(m) && (ch === 'func:clone' || ch === ''),
    note: "Cribl's own note, harmless. Cribl logs it every time it builds an email notification: one of its internal settings isn't an expression, so Cribl uses it as plain text, which is what it should be. The notification is still sent; look for \"Cribl sent the alert notification\" just after it.",
  },
  {
    // Cribl's notification service starting (cleanupServer): it clears each notification's pipeline
    // before setting it up again, and after a restart there is none yet ("unknown pipeline id=...").
    match: (m, ch) => m === 'Error deleting notification' && (ch === 'conf:notifications' || ch === ''),
    note: "Cribl's own note, harmless. When Cribl's notification service starts, it clears each saved notification before setting it up again; right after a restart there is nothing to clear yet (\"unknown pipeline id\"), so it logs this, then sets every notification up again (\"finished creating notification\"). Old alert searches the app couldn't delete add one line each: Cleanup > Alert searches lists them, with Delete.",
  },
];

export interface AppLogFilter {
  /** Only rows about this run (its searches, its alert notification, its engine log). */
  runId?: string;
  /** Only warnings and errors (failed or canceled searches count as errors). */
  errorsOnly?: boolean;
  limit?: number;
}

/** The Cribl Search query for the app's rows in cribl_internal_logs. */
export function appLogsQuery(f: AppLogFilter = {}): string {
  const app = kqlString(APP_ID);
  const run = f.runId ? ` and _raw contains ${kqlString(f.runId)}` : '';
  const bad = f.errorsOnly;
  const search = `(source endswith "searches.log" and stats.appId == ${app} and ${bad ? '(level in ("warn", "error") or stats.status in ("failed", "canceled"))' : '(message == "search finished" or level != "info")'})`;
  const backend = `(source endswith "app-backend.log" and cid == ${kqlString(`app:${APP_ID}`)} and ${bad ? 'level in ("warn", "error")' : 'message != "tick complete"'})`;
  const fired = bad ? '' : ' or (source endswith "/log/notifications.log" and channel startswith "search_splitter_alert_")';
  const service = `(source endswith "service/notifications/cribl.log" and _raw contains "search_splitter_alert_"${bad ? ' and level in ("warn", "error")' : ''})`;
  return [
    `cribl dataset=${kqlString(INTERNAL_LOGS_DATASET)} (source="*searches.log" or source="*app-backend.log" or source="*notifications.log" or source="*service/notifications/cribl.log")`,
    `where (${search} or ${backend}${fired} or ${service})${run}`,
    'extend area=iff(source endswith "searches.log", "search", iff(source endswith "app-backend.log", "backend", "notification")), job=tostring(stats.id), status=tostring(stats.status), q=substring(tostring(stats.query), 0, 2000), elapsed=stats.elapsedMs, found=stats.eventsFound, reason=coalesce(tostring(stats.error), tostring(stats.reason), tostring(error.message), "")',
    'project _time, area, level, channel, message=substring(message, 0, 4000), job, status, q, elapsed, found, reason',
    'sort by _time desc',
    `limit ${Math.min(MAX_LOG_ROWS, Math.max(1, Math.floor(f.limit ?? 500)))}`,
  ].join(' | ');
}

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Run ids the app puts in its queries (sc_run="<id>", sc_route="<id>_…") and alert events (run_id). */
function runIdIn(text: string): string | undefined {
  return text.match(/\b(?:sc_run|run_id)\\?"?\s*(?:==|=|:)\s*\\?"([a-z0-9]{6,})\\?"/)?.[1] ?? text.match(/\bsc_route\s*=\s*\\?"([a-z0-9]{6,})_/)?.[1];
}

/** One row of appLogsQuery's results, in the page's shape. */
export function parseLogRow(r: Record<string, unknown>): AppLogRow {
  const area = (LOG_AREAS as readonly string[]).includes(str(r.area)) ? (str(r.area) as LogArea) : 'backend';
  const at = Math.round((num(r._time) ?? 0) * 1000);
  const raw = str(r.level).toLowerCase();
  let level: AppLogRow['level'] = raw === 'error' ? 'error' : raw === 'warn' || raw === 'warning' ? 'warn' : 'info';
  const message = str(r.message);
  if (area === 'search') {
    const status = str(r.status);
    if (status === 'failed') level = 'error';
    else if (status === 'canceled' && level === 'info') level = 'warn';
    const q = str(r.q);
    const ms = num(r.elapsed);
    const found = num(r.found);
    const reason = str(r.reason);
    const what = message === 'search finished' ? `Search ${status || 'finished'}` : message;
    const facts = [ms !== undefined ? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s` : '', found !== undefined ? `${found.toLocaleString('en-US')} events` : ''].filter(Boolean).join(', ');
    const rid = runIdIn(q);
    return { at, area, level, message: `${what}${facts ? ` (${facts})` : ''}${reason ? `: ${reason}` : ''}`, jobId: str(r.job) || undefined, runId: isTestAlertId(rid) ? undefined : rid, detail: q || undefined };
  }
  if (area === 'notification' && str(r.channel).startsWith('search_splitter_alert_') && !raw) {
    const target = targetOfChannel(str(r.channel));
    const id = runIdIn(message);
    // Send test alert: a pretend run, so there is no run page to link to.
    if (isTestAlertId(id)) return { at, area, level, message: `Cribl sent the test alert notification ${target}`, detail: message };
    return { at, area, level, message: `Cribl sent the alert notification ${target}`, runId: id, detail: message };
  }
  const known = KNOWN_CRIBL_NOTES.find((k) => k.match(message, str(r.channel)));
  if (known) return { at, area, level: 'info', message: `${message} (Cribl's note, harmless)`, detail: str(r.channel) || undefined, note: known.note };
  return { at, area, level, message: message || str(r.channel), runId: runIdIn(message), detail: str(r.channel) || undefined };
}

/** The engine log the app keeps on each run, as Logs rows (newest first). */
export function runLogRows(runs: Pick<Run, 'id' | 'config' | 'log'>[], f: AppLogFilter & { since?: number } = {}): AppLogRow[] {
  return runs
    .filter((r) => !f.runId || r.id === f.runId)
    .flatMap((r) =>
      r.log
        .filter((l) => (!f.errorsOnly || l.level !== 'info') && (f.since === undefined || l.at >= f.since))
        .map((l): AppLogRow => ({ at: l.at, area: 'run', level: l.level, message: l.message, runId: r.id, runName: r.config.name, detail: l.chunkId ? `Chunk ${l.chunkId}` : undefined })),
    )
    .sort((a, b) => b.at - a.at);
}

/** Both sources together, newest first, capped. */
export function mergeLogRows(a: AppLogRow[], b: AppLogRow[], limit = MAX_LOG_ROWS): AppLogRow[] {
  return [...a, ...b].sort((x, y) => y.at - x.at).slice(0, limit);
}
