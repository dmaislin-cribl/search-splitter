// Starting runs and sending commands, shared by the UI (src/lib/actions.ts), Billy's tools and the
// agent endpoint, so every caller follows the same engine-safety rule: a run that needs an engine
// only gets queued commands; an idle run is changed directly and handed back if it has work again.

import type { CriblApi } from './api.js';
import { applyCommand } from './engine.js';
import { createPartRuns, createRun, newRunId } from './runs.js';
import { applyStart, type RunStart, type StartMode } from './stagger.js';
import { needsEngine, type RunStore } from './store.js';
import type { Command, CommandType, EngineKind, Run, RunConfig } from './types.js';

export interface CommandDeps {
  api: CriblApi;
  store: RunStore;
  now?: () => number;
  user?: string;
  /** Nudge the engine that owns a run (the UI kicks the backend; the backend just waits for its tick). */
  wake?: (engine: EngineKind) => void;
}

/** What New run (or an agent's plan) knew when the run started, and when it should start. */
export type StartExtras = Pick<Run, 'estimate' | 'approval'> & {
  /** One run: delay, a start time, or after another run. */
  start?: RunStart;
  /** Split parts: back to back (default), staggered, or all at once. */
  partsMode?: StartMode;
  staggerMinutes?: number;
};

export async function saveNewRun(d: CommandDeps, config: RunConfig, engine: EngineKind, id = newRunId(), extras: StartExtras = {}): Promise<Run> {
  const now = d.now?.() ?? Date.now();
  const { start, partsMode: _m, staggerMinutes: _s, ...keep } = extras;
  const run = applyStart({ ...createRun(config, engine, id, now, d.user), ...keep }, start, now);
  if (extras.approval) run.log.push({ at: now, level: 'info', message: `Approved${extras.approval.by ? ` by ${extras.approval.by}` : ''}: ${extras.approval.reasons.join(' ')}` });
  await d.store.saveRun(run);
  d.wake?.(engine);
  return run;
}

/** Several runs (back to back by default); later parts are saved first so the first never finishes before the next exists. */
export async function saveNewPartRuns(d: CommandDeps, configs: RunConfig[], engine: EngineKind, extras: StartExtras = {}): Promise<Run[]> {
  const runs = createPartRuns(configs, engine, d.now?.() ?? Date.now(), d.user, extras.partsMode, extras.staggerMinutes);
  for (const r of [...runs].reverse()) await d.store.saveRun({ ...r, estimate: undefined, approval: extras.approval });
  d.wake?.(engine);
  return runs;
}

export type CommandExtra = Pick<Command, 'chunkSeconds' | 'chunkLabel' | 'concurrency' | 'targetEvents' | 'cleanupMode' | 'chunkIds' | 'notify'>;

/** Returns the updated run when it was idle (applied here), or undefined when the command was queued. */
export async function issueCommand(d: CommandDeps, run: Run, type: CommandType, extra: CommandExtra = {}): Promise<Run | undefined> {
  const now = d.now?.() ?? Date.now();
  const cmd: Command = { id: `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, runId: run.id, type, at: now, by: d.user, ...extra };
  if (needsEngine(run)) {
    await d.store.queueCommand(cmd);
    d.wake?.(run.engine);
    return undefined;
  }
  // Idle run: apply here, then hand it back to its engine if it has work again. Anything still
  // queued for it (e.g. a stop sent as it finished) is dropped so the engine never applies it later.
  await d.store.takeCommands(run.id).catch(() => undefined);
  const next = await applyCommand(run, cmd, { api: d.api, now: d.now ?? Date.now, engine: run.engine });
  await d.store.saveRun(next, { wasActive: false });
  if (needsEngine(next)) d.wake?.(next.engine);
  return next;
}
