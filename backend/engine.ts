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

import { CallBudget, CriblApi } from '../shared/api.js';
import { driveRun } from '../shared/driver.js';
import { fireDueSchedules } from '../shared/scheduler.js';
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

  const started = Date.now();
  const budget = new CallBudget(CALL_BUDGET_PER_TICK);
  const api = new CriblApi((u, i) => fetch(u, i), API_BASE, budget);
  const store = new RunStore(new KvStore((u, i) => fetch(u, i), API_BASE, budget));
  const holder = context.invocationId ?? `tick-${started}-${Math.random().toString(36).slice(2, 8)}`;

  // Scheduled runs first (one KV list call when nothing is due), so a run a schedule starts is
  // driven in this same tick.
  const fired = await fireDueSchedules(store, { now: started, holder, leaseMs: LEASE_TTL_MS, canSpend: () => budget.remaining >= 16 }).catch((e) => ({
    started: [] as string[],
    errors: [`schedules: ${e instanceof Error ? e.message : String(e)}`],
  }));
  if (fired.started.length || fired.errors.length) console.info('schedules', fired);

  // Cheap idle path: one KV list call per minute when nothing is running.
  if (!(await store.activeRunIds('backend')).length) return json({ ok: true, idle: true, scheduled: fired.started, calls: budget.used });

  if (!(await store.acquireLease('backend', holder, LEASE_TTL_MS))) {
    return json({ ok: true, skipped: 'another tick is running' }, 202);
  }

  let passes = 0;
  let driven = 0;
  const errors: string[] = [];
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
        if (budget.remaining < 6) break;
        try {
          await driveRun(id, { api, store, engine: 'backend', canSpend: (n) => budget.remaining - n >= 4 });
          driven++;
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
  console.info('tick complete', { passes, driven, calls: budget.used, ms: Date.now() - started });
  return json({ ok: errors.length === 0 && !fired.errors.length, passes, driven, scheduled: fired.started, calls: budget.used, errors: [...fired.errors, ...errors] });
}
