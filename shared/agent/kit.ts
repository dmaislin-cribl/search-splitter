// Small helpers shared by the AI tool files (tools.ts, opsTools.ts).

import type { CommandDeps } from '../commands.js';
import type { Run } from '../types.js';
import type { ToolContext, ToolOutcome } from './tools.js';

export type Json = Record<string, unknown>;

export const ok = (result: unknown, message?: string): ToolOutcome => ({ status: 'ok', result, message });
export const fail = (error: string, details?: unknown): ToolOutcome => ({ status: 'error', error, details });
export const confirmFirst = (summary: string[], proposal?: unknown): ToolOutcome => ({
  status: 'needs_confirmation',
  summary,
  proposal,
  hint: 'Nothing has changed yet. Show these lines to the user, and call the same tool again with the same arguments and confirm: true only after they agree.',
});

export const nowMs = (ctx: ToolContext) => ctx.now?.() ?? Date.now();
export const iso = (sec: number) => new Date(sec * 1000).toISOString().replace('.000Z', 'Z');
export const num = (n: number | undefined) => (n === undefined ? undefined : Math.round(n).toLocaleString('en-US'));
export const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

export function deps(ctx: ToolContext): CommandDeps {
  return { api: ctx.api, store: ctx.store, now: ctx.now, user: ctx.user, wake: ctx.wake };
}

export async function loadRun(ctx: ToolContext, args: Json): Promise<Run | ToolOutcome> {
  const id = str(args.runId);
  if (!id) return fail('Give runId. Use list_runs to find it.');
  const run = await ctx.store.getRun(id);
  return run ?? fail(`No run with id ${id}. Use list_runs to find it.`);
}
export const isOutcome = (x: unknown): x is ToolOutcome => !!x && typeof x === 'object' && 'status' in x && !('v' in x);
