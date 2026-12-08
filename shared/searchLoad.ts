// Search load (1.3.25): noticing when a run's searches wait in the Cribl Search queue, and what else is
// running there. Cribl Search queues a search past its Usage Group's concurrent-search limits
// (docs.cribl.io/search/usage-groups: "Queries exceeding this limit will get queued"), and searches
// from people, dashboards and scheduled searches outside this app count against the same limits and
// share the same executors. A queued search keeps a slot of the run's parallel searches without doing
// work, so the run slows down and the user should know: lower the run's parallel searches at a time,
// pause it until the others finish, or wait.
//
// Queued is read from what the engine already polls (no extra call): a job Cribl reports as queued or
// pending, or one still "new" (not started) QUEUED_AFTER_MS after the app created it. Then, at most
// every LOAD_CHECK_MS while it lasts, one Search history read counts the other searches not finished.

import type { CriblApi, SearchJobInfo } from './api.js';
import { isTerminalJobStatus } from './api.js';
import type { Run, SearchLoad } from './types.js';

/** A search still not started this long after it was created counts as queued. */
export const QUEUED_AFTER_MS = 30_000;
/** A queue has to last this long before the run says so (a busy moment is not worth a warning). */
export const QUEUE_NOTICE_MS = 60_000;
/** Search history is read at most this often while the run's searches are queued. */
export const LOAD_CHECK_MS = 2 * 60_000;
/** How many recent searches one check reads (newest first; unfinished ones are recent). */
export const LOAD_CHECK_JOBS = 100;

const QUEUED_STATUSES = new Set(['queued', 'pending', 'waiting']);

/** Is this running chunk's search waiting in Cribl's queue rather than running? */
export function isQueuedSearch(c: { status: string; jobId?: string; jobStatus?: string; startedAt?: number }, now: number): boolean {
  if (c.status !== 'running' || !c.jobId) return false;
  const s = (c.jobStatus ?? '').toLowerCase();
  if (QUEUED_STATUSES.has(s)) return true;
  return (s === 'new' || s === '') && c.startedAt !== undefined && now - c.startedAt >= QUEUED_AFTER_MS;
}

export function queuedCount(run: Pick<Run, 'chunks'>, now: number): number {
  return run.chunks.filter((c) => isQueuedSearch(c, now)).length;
}

/** Other searches in Search history that have not finished: from people and Cribl (outside), or this app's other runs. */
export function otherSearches(jobs: SearchJobInfo[], mine: Set<string>): { outside: number; outsideQueued: number; app: number; users: string[] } {
  let outside = 0;
  let outsideQueued = 0;
  let app = 0;
  const users = new Set<string>();
  for (const j of jobs) {
    if (!j.id || mine.has(j.id) || isTerminalJobStatus(j.status)) continue;
    if (j.appOwned) {
      app++;
      continue;
    }
    outside++;
    if (QUEUED_STATUSES.has(j.status.toLowerCase()) || (j.status === 'new' && !j.started)) outsideQueued++;
    const who = j.displayUser ?? j.user;
    if (who) users.add(who);
  }
  return { outside, outsideQueued, app, users: [...users].slice(0, 5) };
}

const plural = (n: number, one: string, many = `${one}es`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** What the run page and the log say about a queue. */
export function loadText(load: SearchLoad, concurrency: number): string {
  const parts = [`${plural(load.queued, 'search')} of this run ${load.queued === 1 ? 'is' : 'are'} waiting in the Cribl Search queue instead of running, so ${load.queued === 1 ? 'it holds a slot' : 'they hold slots'} of the run's ${concurrency} at a time without doing work.`];
  if (load.outside !== undefined) {
    parts.push(load.outside
      ? `Cribl Search is also running ${plural(load.outside, 'other search', 'other searches')} from outside this app${load.users?.length ? ` (${load.users.join(', ')})` : ''}${load.outsideQueued ? `, ${load.outsideQueued.toLocaleString('en-US')} of them queued too` : ''}${load.app ? `, and ${plural(load.app, 'search', 'searches')} from other runs of this app` : ''}.`
      : load.app
        ? `Other runs of this app have ${plural(load.app, 'search', 'searches')} going; nothing else visible to the app is running.`
        : 'No other unfinished searches are visible to the app, so the queue is probably this run alone: its parallel searches at a time is above what your Usage Group allows.');
  }
  parts.push('To get going again: lower Parallel searches at a time (running searches are not interrupted), pause the run until the other searches finish, or wait; the queued searches start as slots free up.');
  return parts.join(' ');
}

/**
 * Updates run.load from this pass's polls and, when due, one Search history read. Returns a log line
 * when the queue starts (after QUEUE_NOTICE_MS) or clears. `canSpend` guards the one call.
 */
export async function trackSearchLoad(run: Run, now: number, api: Pick<CriblApi, 'listJobs'>, canSpend?: (n: number) => boolean): Promise<{ level: 'warn' | 'info'; message: string } | undefined> {
  const queued = queuedCount(run, now);
  const prev = run.load;
  if (!queued) {
    if (!prev) return undefined;
    delete run.load;
    return prev.noticedAt ? { level: 'info', message: 'The run\'s searches are no longer waiting in the Cribl Search queue.' } : undefined;
  }
  const load: SearchLoad = { ...(prev ?? { since: now }), queued };
  run.load = load;
  if (now - load.since < QUEUE_NOTICE_MS) return undefined;
  if ((!load.checkedAt || now - load.checkedAt >= LOAD_CHECK_MS) && (!canSpend || canSpend(1))) {
    load.checkedAt = now;
    try {
      const { items } = await api.listJobs({ limit: LOAD_CHECK_JOBS });
      const mine = new Set(run.chunks.flatMap((c) => (c.jobId ? [c.jobId] : [])));
      Object.assign(load, otherSearches(items, mine));
    } catch {
      // Search history unreadable: say what the run itself shows.
    }
  }
  if (load.noticedAt) return undefined;
  load.noticedAt = now;
  return { level: 'warn', message: loadText(load, run.config.concurrency) };
}
