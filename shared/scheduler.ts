// Starts due schedules. Called by the server-side engine at the top of every tick, before it drives
// runs, so a run a schedule starts is driven in the same tick.

import { nextAfter, runFor, validateSchedule, type Schedule } from './schedules.js';
import { needsEngine, type RunStore } from './store.js';

export interface FireResult {
  started: string[];
  errors: string[];
}

/**
 * For each due schedule: take its lease, re-read it, start the run for that start time (unless a
 * run with the same deterministic id already exists), then advance or finish the schedule.
 * `canSpend` stops early when the tick's API budget runs low; anything left fires next tick.
 */
export async function fireDueSchedules(store: RunStore, opts: { now: number; holder: string; canSpend: () => boolean; leaseMs: number }): Promise<FireResult> {
  const out: FireResult = { started: [], errors: [] };
  const due = await store.dueSchedules(Math.floor(opts.now / 1000));
  for (const d of due) {
    if (!opts.canSpend()) break;
    const lease = `schedule-${d.id}`;
    if (!(await store.acquireLease(lease, opts.holder, opts.leaseMs, opts.now))) continue;
    try {
      const s = await store.getSchedule(d.id);
      if (!s || !s.enabled || s.nextAt !== d.at) {
        // Stale marker (deleted, turned off, or already advanced). If the schedule moved on but its
        // new marker was never written, write it, or the schedule would never fire again.
        if (s) await store.ensureScheduleMarker(s);
        await store.kv.delete(d.key);
        continue;
      }
      const prev = { nextAt: s.nextAt, enabled: s.enabled };
      const next: Schedule = { ...s, updatedAt: opts.now };
      const problems = validateSchedule({ ...s, mode: s.mode, startAt: d.at }, await store.settings(), -Infinity).filter((e) => !/in the past/.test(e));
      if (problems.length) {
        next.enabled = false;
        next.lastError = `Not started at ${new Date(d.at * 1000).toISOString()}: ${problems.join(' ')} The schedule was turned off.`;
        await store.saveSchedule(next, prev);
        out.errors.push(`${s.id}: ${problems.join(' ')}`);
        continue;
      }
      const run = runFor(s, d.at);
      const existing = await store.getRun(run.id);
      if (!existing) await store.saveRun(run);
      // Saved on an earlier tick that failed part-way: make sure the engine can find it.
      else if (needsEngine(existing)) await store.kv.put(`active/${existing.engine}/${existing.id}`, existing.updatedAt);
      next.lastAt = d.at;
      next.lastRunId = run.id;
      next.lastError = undefined;
      next.runIds = [run.id, ...s.runIds.filter((r) => r !== run.id)].slice(0, 50);
      next.nextAt = nextAfter(s, d.at);
      if (next.nextAt === undefined) next.enabled = false;
      await store.saveSchedule(next, prev);
      out.started.push(run.id);
    } catch (e) {
      out.errors.push(`${d.id}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      await store.releaseLease(lease, opts.holder).catch(() => undefined);
    }
  }
  return out;
}
