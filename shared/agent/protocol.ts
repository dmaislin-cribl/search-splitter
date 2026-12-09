// The fallback protocol (since 1.3.26 Ask Billy uses native tool calls, shared/agent/native.ts and
// loop.ts; this is TextProtocolTransport): the briefing lists the tools, and Billy asks for one by
// ending its reply with a ```tool block. The app
// runs read-only tools itself and feeds the result back; anything that changes something is shown
// to the user as a card first (AgentLoop, src/components/AssistantDrawer.tsx).

import type { ChatMessage } from '../billy.js';
import { AGENT_TOOLS, type ToolOutcome } from './tools.js';

export interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
}

/** Most tool steps Billy may take for one message before the app stops and asks the user. */
export const MAX_TOOL_STEPS = 6;
/** Tool results longer than this are cut before they go back to Billy. */
export const MAX_RESULT_CHARS = 6000;

export function operatorBriefing(page?: string): string {
  const tools = AGENT_TOOLS.map((t) => {
    const props = Object.keys((t.inputSchema.properties as Record<string, unknown>) ?? {});
    return `- ${t.name}${t.readOnly ? '' : ' [changes something]'}: ${t.description}${props.length ? ` Args: ${props.join(', ')}.` : ''}`;
  }).join('\n');
  return [
    'You are Billy, operating Search Splitter, a Cribl App that runs one Cribl Search KQL query over a long time range as many back-to-back chunks on Cribl\'s side.',
    'You can use the app\'s tools. To use one, end your reply with exactly one block like:',
    '```tool',
    '{"tool": "list_runs", "args": {"status": "running"}}',
    '```',
    'The app runs it and answers with "Tool result (name): …". Use one tool per reply. Do not invent results; wait for them.',
    'Tools marked [changes something] are shown to the user to confirm before anything happens; never claim a change was made until a tool result says it was.',
    'For a new run: call describe_app if unsure, then plan_run with a spec, explain the plan in a few short sentences, then call start_run with plan_run\'s startRunArgs (adding approve, acknowledgeOverlap, acknowledgeSecrets or splitParts only when the user agreed).',
    'Queries must not set a time range or contain export or send. Times can be ISO or relative (-30d). Chunk sizes look like 15m, 1h, 1d.',
    'You cannot delete runs, datasets or schedules, or change Usage Group limits; tell the user where in the app to do it.',
    'Answer in plain, short sentences. Ask when the goal is unclear.',
    page ? `The user is on the ${page} page.` : '',
    '',
    'Tools:',
    tools,
  ]
    .filter((l) => l !== '')
    .join('\n');
}

/** The last ```tool (or ```json with a "tool" key) block in a reply. */
export function parseToolCall(reply: string): ToolCall | undefined {
  const blocks = [...reply.matchAll(/```(tool|json)?\s*\n?([\s\S]*?)```/gi)];
  for (const m of blocks.reverse()) {
    try {
      const o = JSON.parse(m[2].trim()) as Record<string, unknown>;
      const name = typeof o.tool === 'string' ? o.tool : typeof o.name === 'string' && m[1]?.toLowerCase() === 'tool' ? o.name : undefined;
      if (!name || !AGENT_TOOLS.some((t) => t.name === name)) continue;
      const args = o.args ?? o.arguments ?? o.input ?? {};
      return { tool: name, args: args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {} };
    } catch {
      /* not JSON */
    }
  }
  return undefined;
}

/** The reply without its tool block, for display. */
export function proseWithoutTool(reply: string): string {
  return reply.replace(/```tool\s*\n?[\s\S]*?```/gi, '').replace(/```json\s*\n?\s*\{\s*"tool"[\s\S]*?```/gi, '').trim();
}

/** A tool result as the next message to Billy, trimmed to a size it can read. */
export function resultMessage(call: ToolCall, outcome: ToolOutcome): string {
  let body = JSON.stringify(outcome);
  if (body.length > MAX_RESULT_CHARS) body = `${body.slice(0, MAX_RESULT_CHARS)}… (cut; ${body.length} characters in all)`;
  return `Tool result (${call.tool}): ${body}`;
}

/** Messages for the agent: the briefing folded into the first user turn (agents ignore a system role). */
export function operatorMessages(briefing: string, conversation: ChatMessage[]): ChatMessage[] {
  if (!conversation.length) return [];
  const [first, ...rest] = conversation;
  return [{ role: 'user', content: `${briefing}\n\nMy request: ${first.content}` }, ...rest];
}
