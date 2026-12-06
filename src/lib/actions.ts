// User actions. Rule: the UI writes a run document only while no engine owns it (the run is idle).
// For an active run it queues a command, which the owning engine applies on its next pass.

import type { ToolContext } from '../../shared/agent/tools';
import { issueCommand, saveNewPartRuns, saveNewRun, type CommandDeps, type CommandExtra, type StartExtras } from '../../shared/commands';
import { newRunId } from '../../shared/runs';
import { needsEngine } from '../../shared/store';
import type { CommandType, EngineKind, Run, RunConfig } from '../../shared/types';
import { kickBackend } from './backend';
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
