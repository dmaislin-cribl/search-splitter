// User actions. Rule: the UI writes a run document only while no engine owns it (the run is idle).
// For an active run it queues a command, which the owning engine applies on its next pass.

import type { ToolContext } from '../../shared/agent/tools';
import { issueCommand, saveNewPartRuns, saveNewRun, type CommandDeps, type CommandExtra, type StartExtras } from '../../shared/commands';
import { newRunId } from '../../shared/runs';
import { needsEngine } from '../../shared/store';
import type { CommandType, EngineKind, Run, RunConfig } from '../../shared/types';
import { applyCommand } from '../../shared/engine/commands';
import { TERMINAL } from '../../shared/engine/chunks';
import type { EngineDeps } from '../../shared/engine/core';
import { kickBackend } from './backend';
import { stopJob } from './jobControl';
import { browserEngine } from './browserEngine';
import { api, store } from './clients';
import { currentUser } from './env';

function wake(engine: EngineKind): void {
  if (engine === 'backend') kickBackend();
  else browserEngine.wake();
}

async function deps(): Promise<CommandDeps> {
  return { api, store, user: await currentUser(), wake };
}

export type { StartExtras };

/** Context for the AI tools (shared/agent/tools.ts) running in the browser, for Billy. */
export async function toolContext(): Promise<ToolContext> {
  return { api, store, user: await currentUser(), where: 'browser', wake };
}

export async function startRun(config: RunConfig, engine: EngineKind, id = newRunId(), extras: StartExtras = {}): Promise<string> {
  return (await saveNewRun(await deps(), config, engine, id, extras)).id;
}

/** Starts several runs back to back (one after another); returns their ids, first part first. */
export async function startPartRuns(configs: RunConfig[], engine: EngineKind, extras: StartExtras = {}): Promise<string[]> {
  return (await saveNewPartRuns(await deps(), configs, engine, extras)).map((r) => r.id);
}

export async function sendCommand(run: Run, type: CommandType, extra: CommandExtra = {}): Promise<Run | undefined> {
  return issueCommand(await deps(), run, type, extra);
}

/**
 * Moves a run to another engine (e.g. the server engine hasn't advanced it for a while, or the
 * user wants it to keep running after closing the browser). Only offered when the current owner
 * looks stalled or the run is idle, since two engines must not drive the same run.
 */
export async function moveRun(run: Run, to: EngineKind): Promise<Run> {
  const next: Run = {
    ...run,
    engine: to,
    handedOff: to === 'backend' ? undefined : run.handedOff,
    updatedAt: Date.now(),
    log: [...run.log, { at: Date.now(), level: 'info', message: `Moved to the ${to === 'backend' ? 'server-side' : 'browser'} engine by ${(await currentUser()) ?? 'user'}.` }],
  };
  await store.saveRun(next, { engineChanged: true });
  wake(to);
  return next;
}

/** Every search a run may still have running: chunks, cache counts and sends, deliveries, failed cancels. */
export function runJobIds(run: Run): string[] {
  const ids = [
    ...run.chunks.filter((c) => c.jobId && (c.status === 'running' || c.status === 'launching')).map((c) => c.jobId!),
    ...(run.pendingCancels ?? []),
    run.cache?.verifyJobId,
    run.cache?.send === 'running' ? run.cache.sendJobId : undefined,
    ...(run.cache?.deliveries ?? []).filter((b) => b.status === 'running').map((b) => b.jobId),
  ];
  return [...new Set(ids.filter((x): x is string => !!x))];
}

/**
 * Stops a run the engine isn't stopping (Stop was asked but nothing changed). Cancels each of its
 * searches from here (as the app when the browser isn't allowed), then applies Stop to the run
 * document itself. This breaks the rule that only the engine writes an active run, which is why it is
 * only offered when the engine hasn't applied a Stop: a later engine pass sees a stopped run.
 */
export async function forceStop(run: Run): Promise<{ run: Run; notStopped: string[] }> {
  const now = Date.now();
  const user = (await currentUser()) ?? 'user';
  const notStopped: string[] = [];
  for (const id of runJobIds(run)) if (!(await stopJob(id)).stopped) notStopped.push(id);
  await store.takeCommands(run.id).catch(() => undefined);
  // The searches were canceled above, so Stop doesn't cancel them again.
  const quietApi = Object.assign(Object.create(api) as EngineDeps['api'], { cancelJob: async () => true });
  const engineDeps = { api: quietApi, now: () => now, engine: run.engine } as EngineDeps;
  // A run that already finished only waits on cancels Cribl refused: stop waiting, keep its result.
  const finished = TERMINAL.has(run.status);
  const next = finished ? structuredClone(run) : await applyCommand(run, { id: `force${now.toString(36)}`, runId: run.id, type: 'stop', at: now, by: user }, engineDeps);
  delete next.pendingCancels;
  delete next.pendingCancelSince;
  const left = notStopped.length ? ` Cribl still reports ${notStopped.join(', ')} running; cancel ${notStopped.length === 1 ? 'it' : 'them'} in Cribl Search.` : '';
  next.log.push({
    at: now,
    level: notStopped.length ? 'warn' : 'info',
    message: finished
      ? `Force stopped by ${user}: no longer waiting for searches Cribl hadn't canceled. The run stays ${run.status}.${left}`
      : `Force stopped by ${user}: the engine hadn't applied Stop.${left || ' Every search it had running is stopped.'}`,
  });
  await store.saveRun(next, { wasActive: true });
  return { run: next, notStopped };
}

export async function deleteRun(run: Run): Promise<void> {
  if (needsEngine(run)) throw new Error('Stop the run before deleting it.');
  await store.deleteRun(run.id);
}

export async function deleteDatasets(lakeId: string, ids: string[]): Promise<{ deleted: string[]; failed: { id: string; error: string }[] }> {
  const deleted: string[] = [];
  const failed: { id: string; error: string }[] = [];
  for (const id of ids) {
    try {
      await api.deleteDataset(lakeId, id);
      deleted.push(id);
    } catch (e) {
      failed.push({ id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { deleted, failed };
}

export type { RunConfig };
