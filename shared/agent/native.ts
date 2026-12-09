// Billy's native tool calling (1.3.26). Cribl's chat agent `cribl_copilot` takes tools from the page
// (`tools: [{ id, description, schema }]`) and asks for one with an OpenAI-style `tool_calls`
// message, then stops; the app runs the tool and posts the conversation again with a
// `{ role: 'tool', tool_call_id, content }` message added. Confirmed in Cribl's own client
// (CriblCopilot/client/agentChat.ts) and live on our org (tests/fixtures/billy-*.ndjson).
//
// With `stream: true` the reply is NDJSON, one object per line:
//   { name: 'agent:cribl_copilot', role: 'assistant', content: 'Paus' }              a text delta
//   { name: 'agent:cribl_copilot', role: 'assistant', content: null, tool_calls }  a tool request
//   { role: 'tool', tool_call_id, name: 'agent:kql-agent', content }               Billy ran one of his own
//   { notificationMessageType: 'loadingMessage', toolName, content: ['Generating KQL query...'] }
// Billy's own tools (kql-agent, search_docs) are called and answered inside the same stream, so the
// app runs only the calls that got no answer there and that name one of the app's tools.
// Pure, for tests.

import { AGENT_TOOLS, type AgentTool, type ToolOutcome } from './tools.js';

type Json = Record<string, unknown>;

export interface WireToolCall {
  id: string;
  type?: 'function';
  function: { name: string; arguments: string };
}

export type NativeMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: WireToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

/** A tool request from Billy, with its arguments read. */
export interface ToolRequest {
  id: string;
  name: string;
  args: Json;
  /** Set when the arguments weren't JSON: the app answers with this error instead of running it. */
  badArgs?: string;
}

export interface TurnResult {
  text: string;
  calls: ToolRequest[];
  /** Billy's own tools that ran inside the turn (kql-agent, search_docs), for the status line. */
  serverTools: string[];
  /** An error line in the stream, if any. */
  error?: string;
}

export type StreamEvent = { type: 'text'; text: string } | { type: 'status'; text: string };

/** Tools that take plan_run's planId instead of repeating the run spec. */
export const PLAN_ID_TOOLS = new Set(['start_run', 'create_schedule', 'update_schedule']);

/** Longest tool result sent back. Cribl cuts every result but the latest to 8,000 characters. */
export const NATIVE_RESULT_CHARS = 7500;

const APPROVAL_NOTE = 'The app shows the user an approval card and runs it only if they approve; you get the outcome.';

function nativeSchema(t: AgentTool): Json {
  const props: Json = { ...(t.inputSchema.properties as Json | undefined) };
  delete props.confirm;
  let required = (t.inputSchema.required as string[] | undefined)?.filter((r) => r !== 'confirm');
  if (PLAN_ID_TOOLS.has(t.name)) {
    delete props.spec;
    props.planId = { type: 'string', description: t.name === 'update_schedule' ? 'From plan_run, only when the run itself changes.' : 'From plan_run (its startRunArgs.planId).' };
    required = t.name === 'update_schedule' ? ['scheduleId'] : ['planId'];
  }
  return { ...t.inputSchema, properties: props, ...(required ? { required } : {}) };
}

/** The app's tools as Billy takes them: no `confirm` (the app approves), planId instead of a repeated spec. */
export function nativeTools(tools: AgentTool[] = AGENT_TOOLS) {
  return tools.map((t) => ({ id: t.name, description: t.readOnly ? t.description : `${t.description} ${APPROVAL_NOTE}`, schema: nativeSchema(t) }));
}

/** The request body for /ai/q/agents/cribl_copilot. */
export function nativeRequest(messages: NativeMessage[], sessionId: string, turnId: string, tools = nativeTools()) {
  return { messages, sessionId, turnId, stream: true, context: { resources: { availableDatasets: [] }, files: {} }, tools };
}

function readArgs(raw: unknown): { args: Json; badArgs?: string } {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { args: raw as Json };
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return { args: {} };
  try {
    const o = JSON.parse(s);
    if (o && typeof o === 'object' && !Array.isArray(o)) return { args: o as Json };
  } catch {
    /* below */
  }
  return { args: {}, badArgs: `The arguments weren't a JSON object: ${s.slice(0, 200)}` };
}

/** Reads one turn of Billy's NDJSON stream as it arrives. */
export class TurnReader {
  private buf = '';
  private text = '';
  private calls: WireToolCall[] = [];
  private answered = new Set<string>();
  private server: string[] = [];
  private error?: string;
  private readonly known: (name: string) => boolean;

  constructor(known: (name: string) => boolean = (n) => AGENT_TOOLS.some((t) => t.name === n)) {
    this.known = known;
  }

  /** Feeds raw text; returns what to show now. */
  push(chunk: string): StreamEvent[] {
    this.buf += chunk;
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    return lines.flatMap((l) => this.line(l));
  }

  private line(raw: string): StreamEvent[] {
    const s = raw.replace(/^data:\s*/, '').trim();
    if (!s || s === '[DONE]') return [];
    let o: Json;
    try {
      o = JSON.parse(s) as Json;
    } catch {
      return [];
    }
    if (!o || typeof o !== 'object') return [];
    if (o.notificationMessageType) {
      const c = Array.isArray(o.content) ? o.content.find((x) => typeof x === 'string') : typeof o.content === 'string' ? o.content : undefined;
      return c ? [{ type: 'status', text: c as string }] : [];
    }
    if (typeof o.error === 'string' || (o.error && typeof o.error === 'object')) {
      this.error = typeof o.error === 'string' ? o.error : String((o.error as Json).message ?? JSON.stringify(o.error));
      return [];
    }
    if (o.role === 'tool') {
      if (typeof o.tool_call_id === 'string') this.answered.add(o.tool_call_id);
      return [];
    }
    if (Array.isArray(o.tool_calls)) {
      for (const c of o.tool_calls as WireToolCall[]) if (c?.id && c.function?.name) this.calls.push(c);
    }
    if (o.role === 'assistant' || o.role === undefined) {
      const name = typeof o.name === 'string' ? o.name : undefined;
      if (name && name !== 'agent:cribl_copilot') return [];
      if (typeof o.content === 'string' && o.content) {
        this.text += o.content;
        return [{ type: 'text', text: o.content }];
      }
    }
    return [];
  }

  finish(): TurnResult {
    if (this.buf.trim()) this.line(this.buf);
    this.buf = '';
    const calls: ToolRequest[] = [];
    for (const c of this.calls) {
      if (this.answered.has(c.id)) {
        this.server.push(c.function.name);
        continue;
      }
      if (!this.known(c.function.name)) continue;
      const { args, badArgs } = readArgs(c.function.arguments);
      calls.push({ id: c.id, name: c.function.name, args, ...(badArgs ? { badArgs } : {}) });
    }
    return { text: this.text, calls, serverTools: this.server, ...(this.error ? { error: this.error } : {}) };
  }
}

/** A whole recorded body as one turn (tests, and bodies that arrive at once). */
export function readTurn(body: string, known?: (name: string) => boolean): TurnResult {
  const r = new TurnReader(known);
  r.push(body.endsWith('\n') ? body : `${body}\n`);
  return r.finish();
}

/** A tool outcome as the tool message's content, cut to what Billy keeps. */
export function resultContent(outcome: ToolOutcome, max = NATIVE_RESULT_CHARS): string {
  const body = JSON.stringify(outcome);
  return body.length > max ? `${body.slice(0, max)}… (cut; ${body.length} characters in all. Ask for less, for example with a limit.)` : body;
}

/** The assistant message that echoes Billy's tool requests back to him. */
export function assistantMessage(text: string, calls: ToolRequest[]): NativeMessage {
  return {
    role: 'assistant',
    content: text,
    ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}),
  };
}

/** Same arguments, same text: the key an approval is bound to. */
export function argsKey(name: string, args: unknown): string {
  const stable = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as Json).sort().map((k) => [k, stable((v as Json)[k])])) : v;
  return `${name}:${JSON.stringify(stable(args))}`;
}
