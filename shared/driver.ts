// One engine pass over one run: drain queued commands, step, save. Shared by the backend tick and
// the browser fallback so both behave identically.

import type { CriblApi } from './api.js';
import { markAlertSearches } from './alertCleanup.js';
import { applyCommand, stepRun, type EngineDeps } from './engine.js';
import { canDrive } from './migrate.js';
import { needsEngine, type RunStore } from './store.js';
import type { EngineKind, Run } from './types.js';

/** Save a heartbeat at least this often even when nothing changed, so the UI can tell the engine is alive. */
export const HEARTBEAT_MS = 60_000;

export interface DriveOptions {
  api: CriblApi;
  store: RunStore;
  engine: EngineKind;
  now?: () => number;
  canSpend?: (calls: number) => boolean;
}

export async function driveRun(runId: string, opts: DriveOptions): Promise<Run | undefined> {
  const now = opts.now ?? Date.now;
  const loaded = await opts.store.getRun(runId);
  if (!loaded) {
    // Orphaned marker (run deleted): clean it up.
    await opts.store.kv.delete(`active/${opts.engine}/${runId}`);
    return undefined;
  }
  if (loaded.engine !== opts.engine) return loaded;
  // Written by a newer version of the app (this one was downgraded): never change it.
  if (!canDrive(loaded)) return loaded;

  const wasActive = needsEngine(loaded);
  const deps: EngineDeps = {
    api: opts.api,
    now,
    engine: opts.engine,
    canSpend: opts.canSpend,
    checkpoint: (r) => opts.store.kv.put(`runs/doc/${r.id}`, r),
    markAlertSearches: (ids, at) => markAlertSearches(opts.store.kv, ids, at),
    routeInUse: (routeId, except) => opts.store.runsUsingRoute(routeId, except),
    lock: async (name, ttlMs) => {
      const holder = `${opts.engine}:${runId}:${now()}`;
      if (!(await opts.store.acquireLease(name, holder, ttlMs, now()))) return undefined;
      return () => opts.store.releaseLease(name, holder).catch(() => undefined);
    },
  };

  let run = loaded;
  // Commands are removed only after the run they changed is saved, so a failed save or a killed
  // tick never loses one. appliedCommands keeps a command from being applied twice.
  const { commands, keys } = await opts.store.peekCommands(runId);
  // Split runs go back to back: wait for the previous part to finish (any outcome) before starting.
  if (loaded.after && loaded.status === 'running' && !loaded.chunks.some((c) => c.attempts > 0)) {
    let prev: Run | undefined;
    try {
      prev = await opts.store.getRun(loaded.after);
    } catch {
      return loaded; // can't tell whether the previous part is done: don't start early
    }
    if (prev && needsEngine(prev) && !commands.some((c) => c.type === 'stop')) {
      for (const cmd of commands) run = await applyCommand(run, cmd, deps);
      let dirty = commands.length > 0;
      if (!run.log.some((l) => l.message.startsWith('Waiting for'))) {
        run = { ...run, log: [...run.log, { at: now(), level: 'info', message: `Waiting for "${prev.config.name}" to finish before starting.` }], updatedAt: now() };
        dirty = true;
      }
      if (dirty) await opts.store.saveRun(run, { wasActive });
      await opts.store.ackCommands(keys);
      return run;
    }
  }
  for (const cmd of commands) run = await applyCommand(run, cmd, deps);

  const { run: next, changed } = await stepRun(run, deps);
  const heartbeatDue = now() - (loaded.heartbeat?.at ?? 0) >= HEARTBEAT_MS;
  if (changed || commands.length) {
    await opts.store.saveRun(next, { wasActive, engineChanged: next.engine !== loaded.engine });
  } else if (!needsEngine(next)) {
    // Leftover marker from a save that failed part-way: the run is idle, so stop driving it.
    await opts.store.kv.delete(`active/${opts.engine}/${next.id}`);
  } else if (heartbeatDue) {
    await opts.store.kv.put(`runs/doc/${next.id}`, next);
  }
  await opts.store.ackCommands(keys);
  return next;
}
