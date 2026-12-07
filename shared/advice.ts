// Recommended approach: when the run's size and query suggest a faster way to move the data, say
// what to change, why it is better and what it costs. Nothing changes until the user chooses the
// action (New run's Recommended approach card, Billy's plan_run). Pure, so tests and the AI share it.

import { centralizingStages, splitPipes } from './optimize.js';
import { fmtBytes } from './suggest.js';
import type { DeliveryMode } from './types.js';

/** Exports at least this big are recommended Direct to Stream. */
export const BIG_EXPORT_EVENTS = 100_000_000;
export const BIG_EXPORT_BYTES = 1e12;
/** Without a size scan, a range this long counts as big. */
export const BIG_EXPORT_RANGE_SECONDS = 30 * 86_400;

export type AdviceAction = 'use-send' | 'drop-sort' | 'tune-on';

export interface Advice {
  id: AdviceAction | 'gather-stages';
  title: string;
  /** Why this is better, in one paragraph. */
  why: string;
  /** What gets better, and what the user gives up. */
  gains: string[];
  costs: string[];
  /** The change the user can approve. Missing = advice only. */
  action?: { kind: AdviceAction; label: string; query?: string };
}

export interface AdviceInput {
  delivery: DeliveryMode;
  /** 'lake' or 'search' for exports. */
  exportKind?: 'lake' | 'search';
  query: string;
  events?: number;
  bytes?: number;
  rangeSeconds?: number;
  concurrency: number;
  tuneConcurrency: boolean;
  /** Lake cache runs: how many destinations it delivers to. */
  destinations?: number;
}

const SORTS = new Set(['sort', 'order']);

export function approachAdvice(input: AdviceInput): Advice[] {
  const out: Advice[] = [];
  const writes = input.delivery !== 'search';
  const exports = input.delivery === 'export' || input.delivery === 'lake';
  const gathers = centralizingStages(input.query);
  const size = input.events !== undefined
    ? `about ${input.events.toLocaleString()} events${input.bytes ? ` (${fmtBytes(input.bytes)})` : ''}`
    : input.rangeSeconds
      ? `${Math.round(input.rangeSeconds / 86_400).toLocaleString()} days of data`
      : 'this much data';
  const big = (input.events ?? 0) >= BIG_EXPORT_EVENTS || (input.bytes ?? 0) >= BIG_EXPORT_BYTES || (input.events === undefined && (input.rangeSeconds ?? 0) >= BIG_EXPORT_RANGE_SECONDS);

  if (exports && big) {
    const target = input.delivery === 'lake' ? 'the Lake cache' : input.exportKind === 'search' ? 'the Lakehouse dataset' : 'the Lake dataset';
    const costs = [
      'The Stream Worker Group needs a route that sends these events on to the destination you want (for example a Cribl Lake, Lakehouse or S3 destination).',
      'A chunk that fails part-way may have sent some events, so it is not retried on its own. Check the destination before using Retry.',
    ];
    if (input.delivery === 'lake') costs.push(`The totals are no longer checked in a Lake cache before anything is delivered${(input.destinations ?? 0) > 1 ? `, and the run sends to one Worker Group instead of ${input.destinations} destinations (its routes can fan out to several)` : ''}.`);
    if (gathers.length) {
      out.push({
        id: 'use-send',
        title: 'This is big enough to move through Stream instead',
        why: `The run exports ${size}. Every export is written by the Cribl Search coordinator, one node, so past a few parallel searches at a time they queue behind it. send runs on the executors in parallel, but this query ends with ${gathers.join(', ')}, which gathers events on the coordinator anyway. Remove ${gathers.length === 1 ? 'it' : 'them'} (or do that work in Stream), then choose Direct to Stream.`,
        gains: [],
        costs,
      });
    } else {
      out.push({
        id: 'use-send',
        title: 'Direct to Stream should move this faster',
        why: `The run exports ${size} to ${target}. Every export is written by the Cribl Search coordinator, a single node, so with several parallel searches at a time they queue behind it and adding chunks stops helping. Direct to Stream uses send, which runs on every executor in parallel, and the Stream Worker Group then writes the events wherever its routes say.`,
        gains: ['Delivery is spread over the executors instead of one coordinator, so more parallel searches at a time keep helping.', 'Stream can transform, route and fan the events out before they land.'],
        costs,
        action: { kind: 'use-send', label: 'Use Direct to Stream' },
      });
    }
  }

  if (input.delivery === 'direct' && gathers.length) {
    const onlySorts = gathers.every((g) => SORTS.has(g));
    const stages = splitPipes(input.query.trim());
    const fixed = onlySorts ? [stages[0], ...stages.slice(1).filter((s) => !SORTS.has(s.match(/^([a-z-]+)/i)?.[1]?.toLowerCase() ?? ''))].join(' | ') : undefined;
    out.push({
      id: onlySorts ? 'drop-sort' : 'gather-stages',
      title: `${gathers.join(', ')} keeps send on one node`,
      why: `send normally runs on every Cribl Search executor. ${gathers.join(', ')} makes Cribl collect every event on the coordinator first, so one node sends them all. ${onlySorts ? 'Sorting is per chunk anyway, so the destination gains nothing from it: remove it.' : 'Send the events as they are and do this step in Stream, or keep it if the destination needs it.'}`,
      gains: onlySorts ? ['Each executor sends its own events, in parallel.', 'Nothing about which events are sent changes.'] : ['Each executor sends its own events, in parallel.'],
      costs: onlySorts ? ['Events arrive in the order each executor finds them, not sorted (they were only sorted within a chunk before).'] : ['The destination receives raw events, not the result of this stage, unless Stream does it.'],
      action: fixed && fixed !== input.query.trim() ? { kind: 'drop-sort', label: `Remove ${gathers.join(', ')}`, query: fixed } : undefined,
    });
  }

  if (writes && !input.tuneConcurrency && input.concurrency >= 3) {
    out.push({
      id: 'tune-on',
      title: 'Let the run find the best number of parallel searches at a time',
      why: `With ${input.concurrency} parallel searches at a time, the searches may share the coordinator (exports) or a busy source, and more at once can be slower than fewer. Throughput tuning starts at about half, adds one at a time while events per minute rise, and steps back when they stop.`,
      gains: [`Never more than your ${input.concurrency}; less load on Cribl Search when more would not help.`],
      costs: ['The first few minutes run fewer chunks while it measures.'],
      action: { kind: 'tune-on', label: 'Turn on throughput tuning' },
    });
  }
  return out;
}
