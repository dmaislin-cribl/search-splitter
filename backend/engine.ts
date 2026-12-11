// Server-side run engine. Runs on Cribl-managed compute, so runs keep going with no browser open.
//
// Triggers (all land in onRequest):
//   - cron (config/schedules.yml, every minute): body { scheduleId, scheduledFor }. Each tick also
//     starts any of the app's own scheduled runs that are due (shared/scheduler.ts)
//   - the UI, right after it creates a run or queues a command: POST { kick: true },
//     sent with `Prefer: respond-async` so the browser doesn't wait
//   - the UI's capability probe: GET  -> { ok, app, engineVersion }
//
// The handler is idempotent: a redelivered cron occurrence, or a tick overlapping a kick, only
// re-reads state and either takes the lease or exits.

import { ApiError, CallBudget, CriblApi, isTerminalJobStatus } from '../shared/api.js';
import { driveRun } from '../shared/driver.js';
import { ApiStats, HEALTH_KEY, nextHealth, waitingReason, type EngineHealth, type WaitingRun } from '../shared/health.js';
import { fireDueSchedules } from '../shared/scheduler.js';
import { cleanupAlertSearches, isAlertCleanupMinute } from '../shared/alertCleanup.js';
import { KvStore, RunStore } from '../shared/store.js';
import { API_BASE, APP_ID, CALL_BUDGET_PER_TICK, ENGINE_VERSION, LEASE_TTL_MS, TICK_WORK_MS } from './env.js';

interface Context {
  appId: string;
  invocationId?: string;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function onRequest(request: Request, context: Context): Promise<Response> {
  if (request.method === 'GET') {
    return json({ ok: true, app: APP_ID, engineVersion: ENGINE_VERSION, now: Date.now() });
  }

  // The UI's job actions: cancel or delete the app's own searches (the server-side engine's, owned by
  // the app, which a user's browser may not be allowed to touch). Only jobs Cribl tags with this app's id.
  const action = await request.clone().json().catch(() => undefined) as { jobAction?: unknown; jobIds?: unknown } | undefined;
  if (action?.jobAction === 'cancel' || action?.jobAction === 'delete') {
    return json(await jobAction(action.jobAction, action.jobIds, context.appId));
  }

  const started = Date.now();
  const budget = new CallBudget(CALL_BUDGET_PER_TICK);
  const stats = new ApiStats();
  const counted = stats.wrap((u, i) => fetch(u, i));
  const api = new CriblApi(counted, API_BASE, budget);
  const store = new RunStore(new KvStore(counted, API_BASE, budget));
  const holder = context.invocationId ?? `tick-${started}-${Math.random().toString(36).slice(2, 8)}`;

  // Scheduled runs first (one KV list call when nothing is due), so a run a schedule starts is
  // driven in this same tick.
  const fired = await fireDueSchedules(store, { now: started, holder, leaseMs: LEASE_TTL_MS, canSpend: () => budget.remaining >= 16 }).catch((e) => ({
    started: [] as string[],
    errors: [`schedules: ${e instanceof Error ? e.message : String(e)}`],
  }));
  if (fired.started.length || fired.errors.length) console.info('schedules', fired);

  // Every 10 minutes: delete the app's alert saved searches that no alert used for 30 minutes, so
  // they don't keep searching every 5 minutes (they are created again when an alert needs one).
  // It runs after the runs, from what is left of the call budget, so it never slows a run.
  // The Health document write after the runs takes two calls; keep them.
  const HEALTH_WRITE_CALLS = 2;
  const cleanup = async () => {
    if (!isAlertCleanupMinute(started)) return;
    await cleanupAlertSearches(api, store.kv, started, budget.remaining - HEALTH_WRITE_CALLS)
      .then((r) => (r.deleted.length || r.errors.length) && console.info('alert searches cleanup', r))
      .catch((e) => console.warn('alert searches cleanup failed', { error: e instanceof Error ? e.message : String(e) }));
  };

  // Cheap idle path: one KV list call per minute when nothing is running.
  if (!(await store.activeRunIds('backend')).length) {
    await cleanup();
    return json({ ok: true, idle: true, scheduled: fired.started, calls: budget.used });
  }

  if (!(await store.acquireLease('backend', holder, LEASE_TTL_MS))) {
    return json({ ok: true, skipped: 'another tick is running' }, 202);
  }

  let passes = 0;
  let driven = 0;
  const errors: string[] = [];
  const waiting = new Map<string, WaitingRun>();
  try {
    const settings = await store.settings();
    const pollMs = Math.max(5, settings.backendPollSeconds) * 1000;
    for (;;) {
      const ids = await store.activeRunIds('backend');
      if (!ids.length) break;
      passes++;
      // Start from a different run each pass, so one busy run can't use the whole call budget
      // every tick and starve the others.
      const offset = (Math.floor(started / 60_000) + passes) % ids.length;
      for (const id of [...ids.slice(offset), ...ids.slice(0, offset)]) {
        // Keep room for the Health write at the end of the tick (it counts toward the budget too).
        if (budget.remaining < 6 + HEALTH_WRITE_CALLS) break;
        try {
          const run = await driveRun(id, { api, store, engine: 'backend', canSpend: (n) => budget.remaining - n >= 4 + HEALTH_WRITE_CALLS });
          driven++;
          const why = run && waitingReason(run, Date.now());
          if (why) waiting.set(run.id, { id: run.id, name: run.config.name, why });
          else waiting.delete(id);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          errors.push(`${id}: ${msg}`);
          console.error('engine pass failed', { runId: id, error: msg });
        }
      }
      if (budget.remaining < 10 || Date.now() + pollMs > started + TICK_WORK_MS) break;
      await sleep(pollMs);
    }
  } finally {
    await store.releaseLease('backend', holder).catch(() => undefined);
  }
  await cleanup();
  const tick = { passes, driven, calls: budget.used, ms: Date.now() - started, scheduled: fired.started.length };
  // One structured line per tick, searchable in the app's logs.
  console.info('tick complete', { ...tick, errors: errors.length, api: stats.byClass });
  if (driven) {
    // The Health page's document: two KV calls, only on ticks that drove runs.
    try {
      const prev = await store.kv.get<EngineHealth>(HEALTH_KEY);
      await store.kv.put(HEALTH_KEY, nextHealth(prev, { at: Date.now(), tick, api: stats.byClass, waiting: [...waiting.values()], engineVersion: ENGINE_VERSION, newErrors: [...fired.errors, ...errors] }));
    } catch (e) {
      console.error('health write failed', { error: e instanceof Error ? e.message : String(e) });
    }
  }
  return json({ ok: errors.length === 0 && !fired.errors.length, passes, driven, scheduled: fired.started, calls: budget.used, errors: [...fired.errors, ...errors] });
}

/** At most this many jobs per request (each takes about three calls). */
const JOB_ACTION_MAX = 4;

async function jobAction(kind: 'cancel' | 'delete', ids: unknown, platformId: string): Promise<{ ok: boolean; results: Array<{ id: string; done: boolean; status?: string; error?: string }> }> {
  const budget = new CallBudget(CALL_BUDGET_PER_TICK);
  const api = new CriblApi((u, i) => fetch(u, i), API_BASE, budget);
  const mine = new Set([platformId, platformId?.replace(/^__dev__/, ''), APP_ID].filter(Boolean));
  const list = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string' && /^[\w.-]{1,80}$/.test(x)).slice(0, JOB_ACTION_MAX) : [];
  const results = [];
  for (const id of list) {
    try {
      const job = await api.getJob(id).catch((e) => (e instanceof ApiError && e.status === 404 ? undefined : Promise.reject(e)));
      if (!job) { results.push({ id, done: true, status: 'gone' }); continue; }
      if (!job.appId || !mine.has(job.appId)) { results.push({ id, done: false, error: 'Not a search this app started.' }); continue; }
      const status = isTerminalJobStatus(job.status) ? job.status : await api.cancelAndWait(id, 6000);
      if (kind === 'delete' && status !== 'gone') {
        await api.deleteJob(id);
        results.push({ id, done: true, status: 'deleted' });
      } else {
        results.push({ id, done: status === 'gone' || isTerminalJobStatus(status), status });
      }
    } catch (e) {
      results.push({ id, done: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { ok: true, results };
}
