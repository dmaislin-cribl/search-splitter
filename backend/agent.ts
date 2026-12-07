// Agent endpoint: lets an AI client outside the app (Claude Code, Claude Desktop, Cursor, any MCP
// host with the skill in skills/search-splitter/SKILL.md) use the same tools Billy uses in the app.
//
//   GET  /api/v1/a/search-splitter/endpoints/agent
//        -> { ok, app, version, tools: [MCP tool shape], rules }
//   POST /api/v1/a/search-splitter/endpoints/agent   { tool, args, confirm? }
//        -> ToolOutcome: { status: 'ok', result } | { status: 'error', error }
//                        | { status: 'needs_confirmation', summary, hint }
//
// Changes happen only with confirm: true (shared/agent/tools.ts). Nothing here deletes. Runs it
// starts are owned by the server-side engine, which picks them up on its next one-minute tick.

import { CallBudget, CriblApi } from '../shared/api.js';
import { callTool, toolCatalog } from '../shared/agent/tools.js';
import { KvStore, RunStore } from '../shared/store.js';
import { API_BASE, APP_ID } from './env.js';

interface Context {
  appId: string;
  invocationId?: string;
  user?: { username?: string; email?: string; id?: string };
}

/** Max Cribl API calls one agent request makes (backend callbacks are limited per installation). */
/** Hard cap per request. The app's callback limit (about 30 a minute) is shared with the engine tick. */
export const AGENT_CALL_BUDGET = 20;
export const AGENT_VERSION = 1;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export async function onRequest(request: Request, context: Context): Promise<Response> {
  if (request.method === 'GET') {
    return json({
      ok: true,
      app: APP_ID,
      version: AGENT_VERSION,
      rules: [
        'Call describe_app first.',
        'Tools with annotations.readOnlyHint false return status needs_confirmation first. Show its summary to the user and repeat the same call with confirm: true only after they agree.',
        'Nothing can be deleted through this endpoint.',
      ],
      tools: toolCatalog(),
    });
  }
  if (request.method !== 'POST') return json({ status: 'error', error: 'Use GET for the tool list or POST { tool, args, confirm }.' }, 405);

  let body: { tool?: unknown; args?: unknown; confirm?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ status: 'error', error: 'The body must be JSON: { "tool": "...", "args": { ... }, "confirm": false }.' }, 400);
  }
  if (typeof body.tool !== 'string') return json({ status: 'error', error: 'Give "tool", e.g. { "tool": "describe_app" }. GET lists the tools.' }, 400);

  const budget = new CallBudget(AGENT_CALL_BUDGET, { hard: true });
  const f = (u: string, i?: RequestInit) => fetch(u, i);
  const outcome = await callTool(
    {
      api: new CriblApi(f, API_BASE, budget),
      store: new RunStore(new KvStore(f, API_BASE, budget)),
      user: context.user?.username ?? context.user?.email ?? 'agent endpoint',
      where: 'backend',
    },
    body.tool,
    body.args ?? {},
    body.confirm === true,
  );
  return json({ ...outcome, calls: budget.used }, outcome.status === 'error' && outcome.error.startsWith('Unknown tool') ? 404 : 200);
}
