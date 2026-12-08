// Billy (Cribl AI Copilot) for New run: write a query from plain English, and talk through what the
// user wants to do with the data, ending in settings the app can apply.
//
// Routes (confirmed in Cribl source, AiProxy mounted at the API root under /ai/q):
//   POST /ai/q/kql                 { messages, datasets, fieldDescriptions, currentKqlQuery } -> { kql }
//   POST /ai/q/agents/:agentId     { messages, sessionId, turnId, stream: false, context, tools: [] }
//                                  -> NDJSON, one message per line; leading lines can be tool
//                                     traffic, the last assistant line with content is the answer.
// context is { resources: { availableDatasets: [] }, files: {} }, as Cribl's own app clients send it.
// The product comes from the base64 JSON `x-context` header ({ uiMode, app }). Both need Cribl AI
// turned on for the organization with its terms accepted; otherwise Cribl refuses the call.

import type { QueryTip } from './optimize.js';
import type { Estimate } from './suggest.js';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** Chat agents tried in order; the first that answers is used for the rest of the session. */
export const CHAT_AGENTS = ['cribl_copilot', 'open_investigator', 'search_agent'] as const;

/** The agent request body (also used by tests). */
export function agentRequest(messages: ChatMessage[], sessionId: string, turnId: string) {
  return { messages, sessionId, turnId, stream: false, context: { resources: { availableDatasets: [] }, files: {} }, tools: [] };
}

export function xContext(appId: string): string {
  const json = JSON.stringify({ uiMode: 'search', app: { id: appId } });
  // btoa needs Latin-1; the JSON is ASCII here. btoa exists in browsers, Node 16+ and the backend runtime.
  return btoa(json);
}

export function kqlRequest(prompt: string, datasets: string[], currentKqlQuery: string, fields: string[] = []) {
  return {
    messages: [{ role: 'user', content: prompt }],
    datasets: datasets.map((id) => ({ id })),
    fieldDescriptions: Object.fromEntries(fields.slice(0, 200).map((f) => [f, {}])),
    currentKqlQuery,
  };
}

/** Pulls the assistant's text out of JSON, NDJSON or SSE bodies. */
export function replyText(body: string): string {
  const t = body.trim();
  if (!t) return '';
  const pick = (o: unknown): string | undefined => {
    if (!o || typeof o !== 'object') return typeof o === 'string' ? o : undefined;
    const r = o as Record<string, unknown>;
    const delta = r.delta as Record<string, unknown> | undefined;
    const choice = (r.choices as Array<Record<string, any>> | undefined)?.[0];
    const v = r.content ?? r.text ?? r.kql ?? r.query ?? r.translatedQuery ?? delta?.content ?? choice?.message?.content ?? choice?.delta?.content;
    return typeof v === 'string' ? v : undefined;
  };
  try {
    const one = pick(JSON.parse(t));
    if (one !== undefined) return one;
  } catch {
    /* not one JSON value */
  }
  // NDJSON / SSE: the last assistant message with content is the answer; lines without a role
  // (token deltas) are joined. Tool calls and tool results are skipped.
  let last = '';
  let deltas = '';
  let parsed = false;
  for (const raw of t.split('\n')) {
    const line = raw.replace(/^data:\s*/, '').trim();
    if (!line || line === '[DONE]') continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    parsed = true;
    const role = (o as Record<string, unknown> | null)?.role;
    if (role === 'tool' || (o as Record<string, unknown> | null)?.tool_calls) continue;
    const v = pick(o);
    if (!v) continue;
    if (role === 'assistant') last = v;
    else if (role === undefined) deltas += v;
  }
  return last || deltas || (parsed ? '' : t);
}

/** KQL from Billy's /kql answer: strips fences and a leading "cribl |". */
export function cleanKql(text: string): string {
  let k = text.trim();
  const fence = /```(?:kql|kusto)?\s*\n?([\s\S]*?)```/i.exec(k);
  if (fence) k = fence[1].trim();
  return k.replace(/^cribl\s*\|\s*/i, '').trim();
}

/** Settings Billy recommends, read from a ```json block in its reply. */
export interface Recommendation {
  query?: string;
  datasets?: string[];
  delivery?: 'direct' | 'lake' | 'export-lake' | 'export-search' | 'search';
  /** Chunk size such as "1h", "15m", "1d". */
  chunk?: string;
  tee?: boolean;
  why?: string;
}

const DELIVERIES = new Set(['direct', 'lake', 'export-lake', 'export-search', 'search']);

export function parseRecommendation(reply: string): Recommendation | undefined {
  const blocks = [...reply.matchAll(/```(?:json)?\s*\n?([\s\S]*?)```/gi)].map((m) => m[1]);
  for (const b of blocks.reverse()) {
    try {
      const o = JSON.parse(b.trim()) as Record<string, unknown>;
      if (!o || typeof o !== 'object') continue;
      const rec: Recommendation = {};
      if (typeof o.query === 'string' && o.query.trim()) rec.query = cleanKql(o.query);
      if (Array.isArray(o.datasets)) rec.datasets = o.datasets.filter((d): d is string => typeof d === 'string' && !!d);
      if (typeof o.delivery === 'string' && DELIVERIES.has(o.delivery)) rec.delivery = o.delivery as Recommendation['delivery'];
      if (typeof o.chunk === 'string' && /^\d+\s*[mhdw]$/i.test(o.chunk.trim())) rec.chunk = o.chunk.trim().toLowerCase().replace(/\s+/g, '');
      if (typeof o.tee === 'boolean') rec.tee = o.tee;
      if (typeof o.why === 'string') rec.why = o.why;
      if (Object.keys(rec).some((k) => k !== 'why')) return rec;
    } catch {
      /* not JSON */
    }
  }
  return undefined;
}

/** The reply without its settings block, for display. */
export function replyProse(reply: string): string {
  return reply.replace(/```(?:json)?\s*\n?[\s\S]*?```/gi, '').trim();
}

/** Chunk text such as "1h" to seconds. */
export function chunkToSeconds(chunk: string): number | undefined {
  const m = /^(\d+)([mhdw])$/.exec(chunk);
  if (!m) return undefined;
  return Number(m[1]) * { m: 60, h: 3600, d: 86_400, w: 604_800 }[m[2] as 'm' | 'h' | 'd' | 'w'];
}

export interface AdvisorContext {
  query: string;
  datasets: string[];
  availableDatasets: string[];
  fields: string[];
  earliestIso?: string;
  latestIso?: string;
  delivery: string;
  destination: string;
  chunk: string;
  chunks: number;
  rowLimit: number;
  estimate?: Estimate;
  tips: QueryTip[];
}

/**
 * The briefing that opens a conversation. Agent endpoints don't reliably honor a system role, so it
 * goes in the first user message (as Cribl's own clients do).
 */
export function advisorBriefing(c: AdvisorContext): string {
  const est = c.estimate;
  const lines = [
    'You are helping someone set up a run in Search Splitter, a Cribl App that runs one Cribl Search KQL query over a long time range as many back-to-back chunks (one search per chunk, a few at a time, with retries).',
    '',
    'Ways a run can deliver events (pick the one that fits the goal):',
    '- direct: each chunk ends with | send to a Cribl Stream Worker Group as it finishes. Best for replaying or backfilling to Stream and on to any destination. A chunk retried after a partial failure can send some events twice.',
    '- lake: each chunk is saved to a temporary Cribl Lake dataset, the totals are checked, then the cache is delivered once to up to five destinations at the same time (Stream groups, Lake datasets, Lakehouse datasets), reading the source only once. Best when duplicates matter or the same data must go to several places. Cribl.Cloud only.',
    '- export-lake: each chunk writes to a Cribl Lake dataset you keep (export to lake). Writes every event regardless of the result limit. Best for archiving or copying data into Lake.',
    '- export-search: each chunk writes to a Lakehouse (Search) dataset (export to search). Best for fast repeated searching and migrating to Lakehouse.',
    '- search: results stay in Cribl Search; nothing is sent. Best for summaries and investigations over a long range.',
    'The app adds the export or send stage itself, so queries must not contain export or send, and must not set a time range (each chunk supplies its own). Several datasets can be read in one run with (dataset="a" or dataset="b"). | project keeps only some fields. Each chunk summarizes separately: counts and sums add up across chunks, averages and distinct counts do not.',
    '',
    'Current settings:',
    `- Query: ${c.query || '(empty)'}`,
    `- Datasets chosen: ${c.datasets.join(', ') || 'none'}`,
    c.availableDatasets.length ? `- Datasets available: ${c.availableDatasets.slice(0, 60).join(', ')}` : '',
    c.fields.length ? `- Fields in ${c.datasets[0] ?? 'the dataset'}: ${c.fields.slice(0, 80).join(', ')}` : '',
    c.earliestIso && c.latestIso ? `- Time range: ${c.earliestIso} to ${c.latestIso}` : '',
    `- Delivery: ${c.delivery} (${c.destination})`,
    `- Chunks: ${c.chunks} of ${c.chunk}; row limit ${c.rowLimit}`,
    est
      ? `- Scan: about ${Math.round(est.events).toLocaleString('en-US')} events${est.bytes ? `, ${Math.round(est.bytes / 1e9)} GB of _raw` : ''}; busiest sample ${est.peak.toFixed(1)}x the average${est.cost !== undefined ? `; ${(est.cost * 3600).toFixed(1)} s of search per hour of data` : ''}${est.coverage < 1 ? ' (estimated from samples)' : ''}`
      : '',
    c.tips.length ? `- The app's own query tips: ${c.tips.map((t) => t.title).join('; ')}` : '',
    '',
    'Answer in plain, short sentences. Ask a question if the goal is unclear. When you recommend settings, end your reply with one ```json block like {"query": "...", "datasets": ["..."], "delivery": "direct|lake|export-lake|export-search|search", "chunk": "1h", "tee": false, "why": "one sentence"}, including only the fields you want to change. The query must follow the rules above.',
  ];
  return lines.filter((l) => l !== '').join('\n');
}

/** Messages for the agent: the briefing folded into the first user turn. */
export function agentMessages(briefing: string, conversation: ChatMessage[]): ChatMessage[] {
  if (!conversation.length) return [];
  const [firstUser, ...rest] = conversation;
  return [{ role: 'user', content: `${briefing}\n\nMy question: ${firstUser.content}` }, ...rest];
}

