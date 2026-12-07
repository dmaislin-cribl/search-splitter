// Alert saved searches (search_splitter_alert_<alert>, one per alert, engine/alerts.ts queueAlert)
// run once, a minute or two after the alert. The app deletes them once idle: 30 minutes after the
// alert, well past when Cribl sends it. Leftover per-target searches from 1.3.5–1.3.8 have no
// marker since 1.3.9 and go at the next check. Each queued alert leaves a KV marker
// alertsearch/<saved search id>/<ms>; the backend checks every 10 minutes (two calls).
import { ApiError, type CriblApi } from './api.js';
import { ALERT_SEARCH_PREFIX } from './ids.js';
import type { KvStore } from './store.js';

export const ALERT_MARK_PREFIX = 'alertsearch/';
/** Alert searches the backend may not delete (HTTP 403): made in the browser by Send test alert, so
 * they belong to that user. The cleanup stops trying; Cleanup > Alert searches offers Delete, which runs as the user. */
export const ALERT_FOREIGN_PREFIX = 'alertforeign/';
/** Delete an alert search this long after its last alert. */
export const ALERT_IDLE_MS = 30 * 60_000;
/** How often the backend looks (minutes). */
export const ALERT_CLEANUP_EVERY_MIN = 10;

type Kv = Pick<KvStore, 'put' | 'keys' | 'delete'>;
type CleanupApi = Pick<CriblApi, 'listSavedSearchIds' | 'deleteSavedSearch'>;

/** Record that an alert was queued for these saved searches (before they are created or used). */
export async function markAlertSearches(kv: Kv, savedIds: string[], at: number): Promise<void> {
  await Promise.all(savedIds.map((id) => kv.put(`${ALERT_MARK_PREFIX}${id}/${at}`, { at })));
}

/** Newest marker time per saved search id. */
export function lastAlertTimes(markerKeys: string[]): Map<string, number> {
  const last = new Map<string, number>();
  for (const k of markerKeys) {
    const m = k.slice(ALERT_MARK_PREFIX.length).match(/^(.+)\/(\d+)$/);
    if (!m) continue;
    last.set(m[1], Math.max(last.get(m[1]) ?? 0, Number(m[2])));
  }
  return last;
}

/** The app's alert searches with no alert in the last ALERT_IDLE_MS (none recorded counts as idle). */
export function idleAlertSearches(savedIds: string[], markerKeys: string[], now: number): string[] {
  const last = lastAlertTimes(markerKeys);
  return savedIds.filter((id) => id.startsWith(ALERT_SEARCH_PREFIX) && (last.get(id) ?? 0) < now - ALERT_IDLE_MS);
}

export interface AlertSearchInfo {
  id: string;
  /** The app's engine was refused deleting it (it belongs to the user who made it). */
  appCantDelete?: boolean;
  /** Last alert queued for it (ms), when the app recorded one. */
  lastAlertAt?: number;
  /** When the app deletes it if no other alert comes. */
  deleteAt?: number;
}

/** The app's alert searches in Cribl, with their last alert (Cleanup > Alert searches). */
export async function alertSearches(api: Pick<CriblApi, 'listSavedSearchIds'>, kv: Pick<KvStore, 'keys'>): Promise<AlertSearchInfo[]> {
  const [ids, keys, foreign] = await Promise.all([api.listSavedSearchIds(ALERT_SEARCH_PREFIX), kv.keys(ALERT_MARK_PREFIX), kv.keys(ALERT_FOREIGN_PREFIX)]);
  const last = lastAlertTimes(keys);
  const theirs = new Set(foreign.map((k) => k.slice(ALERT_FOREIGN_PREFIX.length)));
  return ids.map((id) => {
    const at = last.get(id);
    return { id, ...(theirs.has(id) ? { appCantDelete: true } : at ? { lastAlertAt: at, deleteAt: at + ALERT_IDLE_MS } : {}) };
  });
}

/** Deletes one alert search and its markers. */
export async function deleteAlertSearch(api: Pick<CriblApi, 'deleteSavedSearch'>, kv: Kv, id: string): Promise<void> {
  await api.deleteSavedSearch(id);
  const keys = await kv.keys(`${ALERT_MARK_PREFIX}${id}/`);
  await Promise.all([...keys, `${ALERT_FOREIGN_PREFIX}${id}`].map((k) => kv.delete(k).catch(() => undefined)));
}

/** The Cribl API calls a cleanup needs before it deletes anything (list saved searches, list markers,
 * list the ones it may not delete). */
export const ALERT_CLEANUP_MIN_CALLS = 3;

/** True on the minutes the backend checks for idle alert searches. */
export const isAlertCleanupMinute = (now: number) => Math.floor(now / 60_000) % ALERT_CLEANUP_EVERY_MIN === 0;

/**
 * Deletes idle alert searches, and markers older than the newest one per search. `maxCalls` caps
 * the Cribl API calls it makes (the backend gives it what is left of the tick's budget); what it
 * can't delete now waits for the next check.
 */
export async function cleanupAlertSearches(api: CleanupApi, kv: Kv, now: number, maxCalls = Infinity): Promise<{ deleted: string[]; errors: string[] }> {
  if (maxCalls < ALERT_CLEANUP_MIN_CALLS) return { deleted: [], errors: [] };
  let left = maxCalls - ALERT_CLEANUP_MIN_CALLS;
  const [ids, keys, foreign] = await Promise.all([api.listSavedSearchIds(ALERT_SEARCH_PREFIX), kv.keys(ALERT_MARK_PREFIX), kv.keys(ALERT_FOREIGN_PREFIX)]);
  const theirs = new Set(foreign.map((k) => k.slice(ALERT_FOREIGN_PREFIX.length)));
  const idle = new Set(idleAlertSearches(ids, keys, now).filter((id) => !theirs.has(id)));
  const last = lastAlertTimes(keys);
  const deleted: string[] = [];
  const errors: string[] = [];
  for (const id of idle) {
    if (left < 1) break;
    left--;
    try {
      await api.deleteSavedSearch(id);
      deleted.push(id);
    } catch (e) {
      errors.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
      // Refused: it belongs to the user who made it. Stop trying; Cleanup > Alert searches offers Delete.
      if (e instanceof ApiError && e.status === 403 && left > 0) {
        left--;
        await kv.put(`${ALERT_FOREIGN_PREFIX}${id}`, { at: now }).catch(() => undefined);
      }
    }
  }
  // Markers: drop every one for a deleted search, and all but the newest for the others.
  const stale = keys.filter((k) => {
    const m = k.slice(ALERT_MARK_PREFIX.length).match(/^(.+)\/(\d+)$/);
    if (!m) return true;
    return deleted.includes(m[1]) || !ids.includes(m[1]) || Number(m[2]) < (last.get(m[1]) ?? 0);
  });
  // Records for searches that are gone.
  const goneForeign = foreign.filter((k) => !ids.includes(k.slice(ALERT_FOREIGN_PREFIX.length)));
  await Promise.all([...stale, ...goneForeign].slice(0, Math.max(0, left)).map((k) => kv.delete(k).catch(() => undefined)));
  return { deleted, errors };
}
