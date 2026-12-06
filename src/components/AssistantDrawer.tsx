import { AgentPrompt, Alert, Bubble, Button, Conversation, Drawer, GeneratedObject, RecommendedAction, Text } from '@capra/core';
import { Lightbulb, Plus } from '@capra/icons';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiError, newUuid } from '../../shared/api';
import { CHAT_AGENTS, type ChatMessage } from '../../shared/billy';
import { MAX_TOOL_STEPS, operatorBriefing, operatorMessages, parseToolCall, proseWithoutTool, resultMessage, type ToolCall } from '../../shared/agent/protocol';
import { configFromSpec, type RunSpec } from '../../shared/agent/spec';
import { callTool, findTool, type ToolOutcome } from '../../shared/agent/tools';
import { newRunId } from '../../shared/runs';
import { toolContext } from '../lib/actions';
import { api, store } from '../lib/clients';
import { friendlyError, ReplyText } from './BillyDrawer';

const APP_ID = window.CRIBL_APP_ID ?? 'search-splitter';

type Turn =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; raw: string }
  /** A tool the app ran; `raw` goes back to Billy as the next message. */
  | { kind: 'tool'; call: ToolCall; outcome: ToolOutcome; raw: string }
  /** A change waiting for the user. */
  | { kind: 'proposal'; call: ToolCall; summary: string[]; state: 'pending' | 'confirmed' | 'declined' | 'running'; proposal?: unknown }
  | { kind: 'error'; text: string };

const STARTERS = [
  { label: 'What is running right now?', prompt: 'What runs are going right now, and how far along are they?' },
  { label: 'Backfill to Stream', prompt: 'Help me backfill the last 30 days of a dataset to a Stream Worker Group.' },
  { label: 'Migrate to Lakehouse', prompt: 'Help me migrate a Lake dataset into a new Lakehouse dataset. Which engine size do I need?' },
  { label: 'Schedule a daily run', prompt: 'Set up a schedule that sends yesterday\'s data to Stream every day.' },
  { label: 'Why did a run fail?', prompt: 'Look at my most recent failed run and tell me why it failed and what to do.' },
];

/** Messages for Billy: user text, Billy's replies and tool results (as user messages). */
function conversation(turns: Turn[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const t of turns) {
    if (t.kind === 'user') out.push({ role: 'user', content: t.text });
    else if (t.kind === 'assistant') out.push({ role: 'assistant', content: t.raw });
    else if (t.kind === 'tool') out.push({ role: 'user', content: t.raw });
  }
  // Agents expect alternating turns: merge consecutive messages from the same side.
  return out.reduce<ChatMessage[]>((a, m) => {
    const last = a[a.length - 1];
    if (last && last.role === m.role) last.content += `\n\n${m.content}`;
    else a.push({ ...m });
    return a;
  }, []);
}

function toolLabel(call: ToolCall, o: ToolOutcome): string {
  const title = findTool(call.tool)?.title ?? call.tool;
  if (o.status === 'error') return `${title}: ${o.error}`;
  if (o.status === 'ok') return o.message ? `${title}: ${o.message}` : `Looked up: ${title}`;
  return title;
}

/**
 * Billy with the app's tools (shared/agent/tools.ts). Billy asks for a tool with a ```tool block;
 * read-only tools run straight away and their results go back to Billy. A tool that changes
 * something is shown as a card and runs only when the user chooses Confirm.
 */
export default function AssistantDrawer({ isOpen, onClose, page }: { isOpen: boolean; onClose: () => void; page?: string }) {
  const navigate = useNavigate();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState<string>();
  const session = useRef(newUuid());
  const agent = useRef<string | undefined>(undefined);
  const abort = useRef<AbortController | undefined>(undefined);
  const latest = useRef<Turn[]>([]);
  latest.current = turns;

  useEffect(() => () => abort.current?.abort(), []);

  async function ask(history: Turn[], signal: AbortSignal): Promise<string> {
    const messages = operatorMessages(operatorBriefing(page), conversation(history));
    const tryAgents = agent.current ? [agent.current] : [...CHAT_AGENTS];
    let last: unknown;
    for (const a of tryAgents) {
      try {
        const reply = await api.billyChat(a, messages, session.current, APP_ID, signal);
        agent.current = a;
        return reply;
      } catch (e) {
        last = e;
        if (!(e instanceof ApiError) || (e.status !== 404 && e.status !== 400)) throw e;
      }
    }
    throw last;
  }

  /** Asks Billy, runs the read-only tools it asks for, and stops at a change or a plain answer. */
  async function loop(start: Turn[]) {
    let history = start;
    const set = (t: Turn[]) => {
      history = t;
      setTurns(t);
    };
    const ctl = new AbortController();
    abort.current = ctl;
    try {
      for (let step = 0; step < MAX_TOOL_STEPS; step++) {
        setBusy('Billy is thinking. This usually takes 5 to 30 seconds.');
        const timer = setTimeout(() => ctl.abort(), 90_000);
        let reply: string;
        try {
          reply = await ask(history, ctl.signal);
        } finally {
          clearTimeout(timer);
        }
        if (ctl.signal.aborted) return;
        const call = parseToolCall(reply);
        const prose = proseWithoutTool(reply);
        set([...history, { kind: 'assistant', text: prose || (call ? '' : reply), raw: reply }]);
        if (!call) return;
        setBusy(`Running ${findTool(call.tool)?.title ?? call.tool}…`);
        const outcome = await callTool(await toolContext(), call.tool, call.args, false);
        if (outcome.status === 'needs_confirmation') {
          set([...history, { kind: 'proposal', call, summary: outcome.summary, state: 'pending', proposal: outcome.proposal }]);
          return;
        }
        set([...history, { kind: 'tool', call, outcome, raw: resultMessage(call, outcome) }]);
      }
      set([...history, { kind: 'error', text: `Billy used ${MAX_TOOL_STEPS} tools in a row, so the app paused here. Say "go on" to let it continue.` }]);
    } catch (e) {
      if (!ctl.signal.aborted || !(e instanceof DOMException)) set([...history, { kind: 'error', text: friendlyError(e) }]);
    } finally {
      setBusy(undefined);
    }
  }

  async function send(text: string) {
    if (!text.trim() || busy) return;
    setPrompt('');
    await loop([...turns, { kind: 'user', text: text.trim() }]);
  }

  async function decide(index: number, confirm: boolean) {
    const t = latest.current[index];
    if (t?.kind !== 'proposal' || t.state !== 'pending' || busy) return;
    if (!confirm) {
      const next = latest.current.map((x, i) => (i === index ? { ...t, state: 'declined' as const } : x));
      const declined: ToolOutcome = { status: 'error', error: 'The user chose Cancel; nothing changed.' };
      await loop([...next, { kind: 'tool', call: t.call, outcome: declined, raw: resultMessage(t.call, declined) }]);
      return;
    }
    setTurns(latest.current.map((x, i) => (i === index ? { ...t, state: 'running' as const } : x)));
    setBusy('Making the change…');
    const outcome = await callTool(await toolContext(), t.call.tool, t.call.args, true);
    const next = latest.current.map((x, i) => (i === index ? { ...t, state: outcome.status === 'ok' ? ('confirmed' as const) : ('pending' as const) } : x));
    await loop([...next, { kind: 'tool', call: t.call, outcome, raw: resultMessage(t.call, outcome) }]);
  }

  /** start_run proposals: open the same run in New run instead, to adjust it there. */
  async function openInNewRun(call: ToolCall) {
    const spec = call.args.spec as RunSpec | undefined;
    if (!spec) return;
    const built = configFromSpec(spec, await store.settings(), { runId: newRunId(), nowSec: Math.floor(Date.now() / 1000) });
    if (!built.config) return;
    onClose();
    navigate('/runs/new', { state: { from: built.config } });
  }

  function reset() {
    abort.current?.abort();
    setTurns([]);
    setBusy(undefined);
    session.current = newUuid();
  }

  return (
    <Drawer isOpen={isOpen} onClose={onClose} width={600} mode="overlay" title="Ask Billy">
      <div className="billy-pane">
        <Conversation
          aria-label="Conversation with Billy"
          footer={
            <div className="stack-sm">
              <AgentPrompt
                aria-label="Message to Billy"
                autoFocus
                layout="multiline"
                placeholder="Ask Billy to plan, start, pause, resize or schedule runs, or to explain one"
                state={busy ? 'processing' : 'default'}
                value={prompt}
                onChange={setPrompt}
                onSubmit={(v) => (busy ? abort.current?.abort() : void send(v))}
              />
              <div className="row-between">
                <Text variant="body-sm-normal" color="subtle">Billy can look things up on its own. It changes nothing until you choose Confirm.</Text>
                {turns.length > 0 && <Button size="sm" variant="tertiary" onClick={reset}>New conversation</Button>}
              </div>
            </div>
          }
        >
          {turns.length === 0 && (
            <div className="stack-md">
              <Text as="p">
                Billy can use everything in Search Splitter: list and explain runs, plan a run with an estimate and the right chunk size, start it,
                pause, resume, resize, retry or stop it, send a Lake cache, size and create a Lakehouse engine, and create or change schedules and
                settings. It cannot delete anything.
              </Text>
              {STARTERS.map((s) => (
                <RecommendedAction key={s.label} leadingIcon={Lightbulb} onClick={() => void send(s.prompt)}>
                  {s.label}
                </RecommendedAction>
              ))}
            </div>
          )}
          {turns.map((t, i) => {
            switch (t.kind) {
              case 'user':
                return <Bubble key={i} side="end">{t.text}</Bubble>;
              case 'assistant':
                return t.text ? <ReplyText key={i} text={t.text} /> : null;
              case 'tool':
                return (
                  <Text key={i} variant="body-sm-normal" color={t.outcome.status === 'error' ? 'warning' : 'subtle'}>
                    {toolLabel(t.call, t.outcome)}
                  </Text>
                );
              case 'error':
                return <Alert key={i} appearance="warning" layout="inline" title="Billy couldn't go on">{t.text}</Alert>;
              case 'proposal':
                return (
                  <div key={i} className="stack-sm">
                    <GeneratedObject
                      leadingIcon={Plus}
                      title={t.state === 'confirmed' ? `Done: ${findTool(t.call.tool)?.title ?? t.call.tool}` : t.state === 'declined' ? `Canceled: ${findTool(t.call.tool)?.title ?? t.call.tool}` : `Confirm: ${findTool(t.call.tool)?.title ?? t.call.tool}`}
                      description={t.summary[0]}
                    />
                    {t.summary.length > 1 && (
                      <ul className="tight-list">
                        {t.summary.slice(1).map((l) => <li key={l}><Text variant="body-sm-normal">{l}</Text></li>)}
                      </ul>
                    )}
                    {(t.state === 'pending' || t.state === 'running') && (
                      <div className="row-tight">
                        <Button size="sm" variant="primary" pending={t.state === 'running'} disabled={!!busy && t.state !== 'running'} onClick={() => void decide(i, true)}>Confirm</Button>
                        <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => void decide(i, false)}>Cancel</Button>
                        {t.call.tool === 'start_run' && <Button size="sm" variant="tertiary" disabled={!!busy} onClick={() => void openInNewRun(t.call)}>Open in New run</Button>}
                      </div>
                    )}
                  </div>
                );
            }
          })}
          {busy && <Text color="subtle">{busy}</Text>}
        </Conversation>
      </div>
    </Drawer>
  );
}
