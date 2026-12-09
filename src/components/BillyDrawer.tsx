import { AgentPrompt, Alert, Bubble, Button, Conversation, Drawer, GeneratedObject, RecommendedAction, Text } from '@capra/core';
import { Lightbulb, Search } from '@capra/icons';
import { useEffect, useRef, useState } from 'react';
import { blocks, type Inline } from '../lib/miniMarkdown';
import { ApiError, newUuid } from '../../shared/api';
import { advisorBriefing, agentMessages, CHAT_AGENTS, parseRecommendation, replyProse, type AdvisorContext, type ChatMessage, type Recommendation } from '../../shared/billy';
import { queryTips } from '../../shared/optimize';
import type { DeliveryMode } from '../../shared/types';
import { api } from '../lib/clients';

const APP_ID = window.CRIBL_APP_ID ?? 'search-splitter';

interface Turn {
  role: 'user' | 'assistant';
  /** What the user typed, or Billy's text without its settings block. */
  text: string;
  /** For the agent: the full message as sent or received. */
  raw: string;
  rec?: Recommendation;
  kql?: string;
  error?: boolean;
}

const COMMANDS = [
  { id: 'query', label: '/query', description: 'Write a KQL query from a description' },
  { id: 'optimize', label: '/optimize', description: 'Make the current query faster or cheaper' },
  { id: 'explain', label: '/explain', description: 'Explain the current query in plain words' },
  { id: 'plan', label: '/plan', description: 'Recommend how to replay, export or migrate this data' },
];

const STARTERS: { label: string; prompt: string }[] = [
  { label: 'Recommend the best way to move this data', prompt: '/plan ' },
  { label: 'Write a query from a description', prompt: '/query ' },
  { label: 'Optimize the current query', prompt: '/optimize' },
  { label: 'Explain the current query', prompt: '/explain' },
];

/** Turns a slash command into the message Billy gets. */
function expand(text: string): { kind: 'kql' | 'chat'; message: string } {
  const m = /^\/(query|optimize|explain|plan)\b\s*([\s\S]*)$/i.exec(text.trim());
  if (!m) return { kind: 'chat', message: text.trim() };
  const rest = m[2].trim();
  switch (m[1].toLowerCase()) {
    case 'query':
      return { kind: 'kql', message: rest };
    case 'optimize':
      return {
        kind: 'chat',
        message: `Optimize the current query for a chunked run: fewer events read, filters before the first pipe, expensive operators last, only the fields needed. Keep what it matches the same unless I agree. Explain each change briefly and give the improved query in the json block.${rest ? ` Also: ${rest}` : ''}`,
      };
    case 'explain':
      return { kind: 'chat', message: `Explain what the current query does, stage by stage, in plain words, and say what each chunk will send or write.${rest ? ` ${rest}` : ''}` };
    default:
      return {
        kind: 'chat',
        message: `${rest || 'Help me decide how to move this data.'} Recommend the best delivery for my goal (replay to Stream, collect then deliver once to one or more destinations, export to Lake or Lakehouse, or keep in Search), a chunk size, and whether to keep results in Search history (tee). If you need to know more about the goal or the destination, ask first.`,
      };
  }
}

export function friendlyError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 401 || e.status === 403) {
      return /consent|disabled|not enabled|terms/i.test(e.message)
        ? 'Cribl AI is turned off or its terms have not been accepted for this organization. An admin can turn it on in Settings > Global > AI Settings.'
        : `Billy refused the request (${e.status}). Cribl AI may be off for this organization, or your role may not allow it. ${e.message}`;
    }
    if (e.status === 404) return 'Billy is not available on this Cribl version.';
    return e.message;
  }
  if (e instanceof DOMException && e.name === 'AbortError') return 'Billy took too long to answer. Try again, or ask a shorter question.';
  return e instanceof Error ? e.message : String(e);
}

function InlineText({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((x, i) =>
        x.kind === 'link' ? <a key={i} href={x.href} target="_blank" rel="noreferrer">{x.text}</a> : x.kind === 'bold' ? <strong key={i}>{x.text}</strong> : x.kind === 'italic' ? <em key={i}>{x.text}</em> : x.kind === 'code' ? <code key={i} className="billy-inline-code">{x.text}</code> : x.text,
      )}
    </>
  );
}

/** Billy's reply with its Markdown (headings, lists, code, bold) shown as text, never as HTML. */
export function ReplyText({ text }: { text: string }) {
  return (
    <div className="stack-sm">
      {blocks(text).map((b, i) => {
        switch (b.kind) {
          case 'code':
            return <pre key={i} className="billy-code">{b.text.trim()}</pre>;
          case 'h':
            return <Text key={i} as="p" FORCE__className="billy-text"><strong><InlineText parts={b.parts} /></strong></Text>;
          case 'p':
            return <Text key={i} as="p" FORCE__className="billy-text"><InlineText parts={b.parts} /></Text>;
          default: {
            const List = b.kind;
            return (
              <List key={i} className="billy-list">
                {b.items.map((item, j) => <li key={j}><Text FORCE__className="billy-text"><InlineText parts={item} /></Text></li>)}
              </List>
            );
          }
        }
      })}
    </div>
  );
}

const DELIVERY_LABEL: Record<NonNullable<Recommendation['delivery']>, string> = {
  direct: 'Direct to Stream',
  lake: 'Cribl Lake cache',
  'export-lake': 'Export to a Lake dataset',
  'export-search': 'Export to a Search (Lakehouse) dataset',
  search: 'Search only',
};

function describeRec(r: Recommendation): string {
  const parts: string[] = [];
  if (r.delivery) parts.push(DELIVERY_LABEL[r.delivery]);
  if (r.datasets?.length) parts.push(`datasets ${r.datasets.join(', ')}`);
  if (r.chunk) parts.push(`chunks of ${r.chunk}`);
  if (r.tee !== undefined) parts.push(r.tee ? 'keep results in Search (tee on)' : 'tee off');
  if (r.query) parts.push('a new query');
  return parts.join(' · ');
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  context: AdvisorContext;
  delivery: DeliveryMode;
  onApplyQuery: (query: string) => void;
  onApply: (rec: Recommendation) => void;
}

/**
 * Ask Billy: a conversation with the Cribl AI Copilot about the run being set up. /query writes KQL
 * with Billy's KQL assistant; everything else goes to the Copilot chat agent with a briefing on the
 * app, the current settings, the size estimate and the app's own query tips. Settings Billy
 * recommends are applied only when the user chooses Apply.
 */
export default function BillyDrawer({ isOpen, onClose, context, delivery, onApplyQuery, onApply }: Props) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const session = useRef(newUuid());
  const agent = useRef<string | undefined>(undefined);
  const abort = useRef<AbortController | undefined>(undefined);

  useEffect(() => () => abort.current?.abort(), []);

  async function chat(history: Turn[], signal: AbortSignal): Promise<string> {
    const conversation: ChatMessage[] = history.filter((t) => !t.error).map((t) => ({ role: t.role, content: t.raw }));
    const messages = agentMessages(advisorBriefing(context), conversation);
    const tryAgents = agent.current ? [agent.current] : [...CHAT_AGENTS];
    const tried: string[] = [];
    let last: unknown;
    for (const a of tryAgents) {
      try {
        const reply = await api.billyChat(a, messages, session.current, APP_ID, signal);
        if (!reply.trim()) throw new Error(`${a} sent back no answer.`);
        agent.current = a;
        return reply;
      } catch (e) {
        last = e;
        tried.push(`${a}: ${e instanceof ApiError ? `HTTP ${e.status} ${e.message}` : e instanceof Error ? e.message : String(e)}`);
        // Stop on a timeout, or when Cribl AI is off or the role may not use it: another agent won't help.
        if (signal.aborted || (e instanceof ApiError && (e.status === 401 || e.status === 403))) throw e;
      }
    }
    if (tried.length > 1) throw new Error(`No Billy agent answered. ${tried.join(' · ')}`);
    throw last;
  }

  async function send(text: string) {
    if (!text.trim() || busy) return;
    const { kind, message } = expand(text);
    if (kind === 'kql' && !message) {
      startWith('/query ');
      return;
    }
    const user: Turn = { role: 'user', text: text.trim(), raw: kind === 'kql' ? `Write a query: ${message}` : message };
    const history = [...turns, user];
    setTurns(history);
    setPrompt('');
    setBusy(true);
    const ctl = new AbortController();
    abort.current = ctl;
    const timer = setTimeout(() => ctl.abort(), 90_000);
    try {
      if (kind === 'kql') {
        const kql = await api.billyKql(message, context.datasets, context.query, context.fields, APP_ID, ctl.signal);
        const tips = queryTips({ query: kql, delivery });
        setTurns([
          ...history,
          {
            role: 'assistant',
            text: kql ? `Here is a query for that.${tips.length ? ` The app has ${tips.length} ${tips.length === 1 ? 'tip' : 'tips'} for it once applied.` : ''}` : 'Billy did not return a query. Try describing the events you want in other words.',
            raw: kql ? `Query: ${kql}` : 'No query.',
            kql: kql || undefined,
          },
        ]);
      } else {
        const reply = await chat(history, ctl.signal);
        setTurns([...history, { role: 'assistant', text: replyProse(reply) || reply, raw: reply, rec: parseRecommendation(reply) }]);
      }
    } catch (e) {
      setTurns([...history, { role: 'assistant', text: friendlyError(e), raw: '', error: true }]);
    } finally {
      clearTimeout(timer);
      setBusy(false);
    }
  }

  /** Puts a command in the prompt and moves the cursor there, so the user can finish the sentence. */
  function startWith(text: string) {
    setPrompt(text);
    setTimeout(() => {
      const el = document.querySelector<HTMLElement>('[aria-label="Message to Billy"]');
      el?.focus();
      const sel = window.getSelection();
      if (el && sel && el.isContentEditable) {
        sel.selectAllChildren(el);
        sel.collapseToEnd();
      }
    }, 50);
  }

  function reset() {
    abort.current?.abort();
    setTurns([]);
    session.current = newUuid();
  }

  return (
    <Drawer isOpen={isOpen} onClose={onClose} width={560} mode="overlay" title="Ask Billy">
      <div className="billy-pane">
        <Conversation
          aria-label="Conversation with Billy"
          footer={
            <div className="stack-sm">
              <AgentPrompt
                aria-label="Message to Billy"
                autoFocus
                layout="multiline"
                placeholder="Describe what you want to do with the data, or type / for commands"
                commands={COMMANDS}
                state={busy ? 'processing' : 'default'}
                value={prompt}
                onChange={setPrompt}
                onSubmit={(v) => void send(v)}
              />
              <div className="row-between">
                <Text variant="body-sm-normal" color="subtle">Billy can be wrong. Check its query with Test query.</Text>
                {turns.length > 0 && <Button size="sm" variant="tertiary" onClick={reset}>New conversation</Button>}
              </div>
            </div>
          }
        >
          {turns.length === 0 && (
            <div className="stack-md">
              <Text as="p">
                Tell Billy what you want to do, for example &quot;replay last month of firewall denies to our SIEM&quot; or &quot;copy this dataset into
                Lakehouse&quot;. Billy sees the query, datasets, time range, delivery, the size estimate and the app&apos;s query tips, and can
                recommend settings you apply with one click.
              </Text>
              {STARTERS.map((s) => (
                <RecommendedAction key={s.label} leadingIcon={s.prompt.startsWith('/query') ? Search : Lightbulb} onClick={() => (s.prompt.endsWith(' ') ? startWith(s.prompt) : void send(s.prompt))}>
                  {s.label}
                </RecommendedAction>
              ))}
            </div>
          )}
          {turns.map((t, i) =>
            t.role === 'user' ? (
              <Bubble key={i} side="end">{t.text}</Bubble>
            ) : t.error ? (
              <Alert key={i} appearance="warning" layout="inline" title="Billy couldn't answer">{t.text}</Alert>
            ) : (
              <div key={i} className="stack-sm">
                <ReplyText text={t.text} />
                {t.kql && (
                  <>
                    <pre className="billy-code">{t.kql}</pre>
                    <RecommendedAction leadingIcon={Search} onClick={() => onApplyQuery(t.kql!)}>Use this query</RecommendedAction>
                  </>
                )}
                {t.rec && (
                  <>
                    <GeneratedObject leadingIcon={Lightbulb} title="Recommended settings" description={`${describeRec(t.rec)}${t.rec.why ? `. ${t.rec.why}` : ''}`} />
                    {t.rec.query && <pre className="billy-code">{t.rec.query}</pre>}
                    <RecommendedAction onClick={() => onApply(t.rec!)}>Apply these settings</RecommendedAction>
                  </>
                )}
              </div>
            ),
          )}
          {busy && <Text color="subtle">Billy is thinking. This usually takes 5 to 30 seconds.</Text>}
        </Conversation>
      </div>
    </Drawer>
  );
}
