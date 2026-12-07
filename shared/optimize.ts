// Query tips: ways to make a run's query cheaper or safer, from its syntax and from the sizing scan.
// Pure, so the UI, Billy's context and the tests share it.
//
// Sources: Cribl docs "Optimize Log Searches" (docs.cribl.io/search/optimize-searches/): place
// filters early, put lookup/sort last, combine extends with commas, send without tee is faster,
// move partition tokens into the query. Internal Search guidance: `has` is cheaper than `contains`
// for whole words, but the two are not interchangeable. Rules that change what matches say so,
// and their fixes should be checked with Test on the first chunk.

import type { Estimate } from './suggest.js';
import type { DeliveryMode } from './types.js';

export interface QueryTip {
  id: string;
  level: 'info' | 'warning';
  title: string;
  detail: string;
  /** A rewritten query that applies the tip, when it can be done safely. */
  fix?: string;
  /** The fix can change which events match; say so next to the button. */
  changesMatches?: boolean;
}

export interface TipInput {
  query: string;
  delivery: DeliveryMode;
  tee?: boolean;
  estimate?: Estimate;
  rangeSeconds?: number;
}

/** Stages after which Cribl Search can no longer send from the executors (it gathers events on the coordinator). */
const CENTRALIZING = new Set(['sort', 'order', 'top', 'summarize', 'join', 'limit', 'take', 'dedup', 'distinct', 'timestats', 'count', 'union']);
/** The stages of a query that make Cribl gather events on the coordinator before send. */
export function centralizingStages(query: string): string[] {
  return [...new Set(splitPipes(query.trim()).slice(1).map(opOf).filter((o) => CENTRALIZING.has(o)))];
}

/** Exports above this many events get the coordinator tip. */
export const EXPORT_FUNNEL_EVENTS = 10_000_000;

/** Splits a query on top-level pipes, ignoring pipes inside quotes or brackets. */
export function splitPipes(query: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | undefined;
  let depth = 0;
  for (let i = 0; i < query.length; i++) {
    const ch = query[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') {
        cur += query[++i] ?? '';
      } else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    if (ch === '|' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const joinPipes = (parts: string[]) => parts.filter((p, i) => p || i === 0).join(' | ').replace(/^ \| /, '');

const opOf = (stage: string) => stage.match(/^([a-z][a-z-]*)/i)?.[1]?.toLowerCase() ?? '';

/** `where a == "x" and b == 5` → [`a="x"`, `b=5`], or undefined when any part isn't a plain equality. */
function equalityTerms(stage: string): string[] | undefined {
  const m = /^where\s+(.+)$/is.exec(stage);
  if (!m) return undefined;
  const parts = m[1].split(/\s+and\s+/i);
  const terms: string[] = [];
  for (const p of parts) {
    const e = /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*==\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?)\s*$/.exec(p);
    if (!e) return undefined;
    terms.push(`${e[1]}=${e[2]}`);
  }
  return terms;
}

const HEAVY = new Set(['lookup', 'join', 'sort', 'order', 'mv-expand']);
const REDUCING = new Set(['where', 'summarize', 'project', 'timestats', 'distinct', 'dedup']);

export function queryTips(input: TipInput): QueryTip[] {
  const tips: QueryTip[] = [];
  const query = input.query.trim();
  if (!query) return tips;
  const stages = splitPipes(query);
  const first = stages[0] ?? '';
  const rest = stages.slice(1);
  const ops = rest.map(opOf);
  const writes = input.delivery !== 'search';

  // Which datasets it reads.
  if (!/\bdataset\s*=/i.test(first)) {
    tips.push({
      id: 'no-dataset',
      level: 'warning',
      title: 'Name the dataset',
      detail: 'The query does not start with dataset="…", so every chunk searches every dataset you can read. Pick the datasets in the Datasets field.',
    });
  } else if (/\bdataset\s*=\s*"?[^"\s|)]*\*/i.test(first)) {
    tips.push({
      id: 'wildcard-dataset',
      level: 'warning',
      title: 'Avoid a wildcard dataset',
      detail: 'dataset with * reads every dataset whose name matches. Pick the exact datasets instead, so each chunk reads only what you need.',
    });
  }

  // where-equality right after the first line can move into it.
  let lead = 0;
  const moved: string[] = [];
  while (lead < rest.length) {
    const terms = equalityTerms(rest[lead]);
    if (!terms) break;
    moved.push(...terms);
    lead++;
  }
  if (moved.length) {
    tips.push({
      id: 'filters-early',
      level: 'info',
      title: 'Move filters into the first line',
      detail: `Filters before the first pipe let Cribl skip data while reading it (for example by partition or Parquet statistics). ${moved.join(' ')} can move up. A filter there matches like has, so it can also match other letter case; check with Test on the first chunk.`,
      fix: joinPipes([`${first} ${moved.join(' ')}`, ...rest.slice(lead)]),
      changesMatches: true,
    });
  }

  // contains with a single word → has.
  const containsWord = /(\b[A-Za-z_][A-Za-z0-9_.]*)\s+contains\s+"([A-Za-z0-9_]+)"/g;
  if (containsWord.test(query)) {
    tips.push({
      id: 'has-not-contains',
      level: 'info',
      title: 'Use has for whole words',
      detail: 'has finds a whole word and is cheaper than contains, which matches any part of a word. Only switch when you mean the whole word.',
      fix: query.replace(containsWord, '$1 has "$2"'),
      changesMatches: true,
    });
  }

  // Expensive operators before reducing ones.
  const heavyAt = ops.findIndex((o) => HEAVY.has(o));
  if (heavyAt >= 0 && ops.slice(heavyAt + 1).some((o) => REDUCING.has(o))) {
    tips.push({
      id: 'heavy-last',
      level: 'info',
      title: `Put ${ops[heavyAt]} after the filters`,
      detail: `${ops[heavyAt]} runs on every event that reaches it. Filter or summarize first, then ${ops[heavyAt]}, so it handles fewer events.`,
    });
  }

  // Sorting inside chunks.
  const sortAt = ops.findIndex((o) => o === 'sort' || o === 'order' || o === 'top');
  if (sortAt >= 0) {
    const plainSort = ops[sortAt] !== 'top';
    tips.push({
      id: 'sort-per-chunk',
      level: writes ? 'warning' : 'info',
      title: 'Sorting happens per chunk',
      detail: `Each chunk ${ops[sortAt] === 'top' ? 'takes its own top rows' : 'sorts only its own events'}, so the order isn't kept across the run${writes ? ', and the destination receives events as each chunk finishes anyway' : ''}. ${plainSort ? 'Removing it saves time.' : 'Use summarize per chunk and combine the results afterwards instead.'}`,
      fix: plainSort && writes ? joinPipes([first, ...rest.filter((_, i) => i !== sortAt)]) : undefined,
    });
  }

  // limit / take.
  if (ops.some((o) => o === 'limit' || o === 'take')) {
    tips.push({
      id: 'limit-per-chunk',
      level: 'warning',
      title: 'limit applies to each chunk',
      detail: 'Every chunk keeps its own first rows, so the run returns that many per chunk, not in total, and drops the rest. Remove it to move every event.',
    });
  }

  // Consecutive extends → commas.
  for (let i = 0; i < rest.length - 1; i++) {
    if (ops[i] === 'extend' && ops[i + 1] === 'extend') {
      const merged: string[] = [];
      let j = i;
      const parts: string[] = [];
      while (j < rest.length && ops[j] === 'extend') parts.push(rest[j++].replace(/^extend\s+/i, ''));
      merged.push(`extend ${parts.join(', ')}`);
      tips.push({
        id: 'extend-commas',
        level: 'info',
        title: 'Combine extends with commas',
        detail: 'One extend with several fields separated by commas is faster than several extend stages.',
        fix: joinPipes([first, ...rest.slice(0, i), ...merged, ...rest.slice(j)]),
      });
      break;
    }
  }

  // Averages and distinct counts can't be combined across chunks.
  if (ops.includes('summarize') && /\b(avg|dcount|percentile|percentiles|stdev|variance|median)\s*\(/i.test(query)) {
    tips.push({
      id: 'summarize-per-chunk',
      level: 'warning',
      title: 'These figures are per chunk',
      detail: 'Each chunk summarizes separately. Counts, sums, minimums and maximums add up across chunks; averages, distinct counts and percentiles do not. Keep count() and sum() per chunk, and work out averages from them afterwards.',
    });
  }

  // send with tee.
  if (input.delivery === 'direct' && input.tee) {
    tips.push({
      id: 'send-no-tee',
      level: 'info',
      title: 'send is faster without tee',
      detail: 'With tee on, each chunk also keeps its events in Cribl Search. For large replays, turn off "Keep the results in Cribl Search history" so chunks only send.',
    });
  }

  // Stages that pull every event onto the coordinator before send.
  if (input.delivery === 'direct') {
    const gather = ops.filter((o) => CENTRALIZING.has(o));
    if (gather.length) {
      tips.push({
        id: 'send-centralized',
        level: 'warning',
        title: `${[...new Set(gather)].join(', ')} stops send running in parallel`,
        detail: `send normally runs on the Cribl Search executors, each sending its own events. ${[...new Set(gather)].join(', ')} makes Cribl gather every event on the coordinator first, so one node sends them all. For big replays, send the events as they are and do this in Stream instead.`,
      });
    }
  }

  // Exports always go through the coordinator.
  const big = (input.estimate?.events ?? 0) >= EXPORT_FUNNEL_EVENTS || (!input.estimate && (input.rangeSeconds ?? 0) >= 7 * 86_400);
  if ((input.delivery === 'export' || input.delivery === 'lake') && big) {
    tips.push({
      id: 'export-coordinator',
      level: 'info',
      title: 'Every export goes through the coordinator',
      detail: 'Cribl Search writes exported events from its coordinator, so chunks running at once share one node, and more parallel searches at a time can stop helping. Throughput tuning (on by default) finds the number that moves the most. For the fastest bulk move, Direct to Stream sends from the executors in parallel, and Stream can write to Lake or S3.',
    });
  }

  // From the scan.
  const est = input.estimate;
  if (est) {
    if (est.events === 0) {
      tips.push({
        id: 'no-events',
        level: 'warning',
        title: 'The scan found no matching events',
        detail: est.coverage < 1
          ? 'None of the sampled windows matched. Check the filters, the datasets and the time range, or test the first chunk. Sparse data can be missed by samples.'
          : 'Nothing in the range matches. Check the filters, the datasets and the time range.',
      });
    }
    const avgBytes = est.bytes && est.events ? est.bytes / est.events : 0;
    if (writes && avgBytes > 1500 && !ops.includes('project') && !ops.includes('summarize')) {
      tips.push({
        id: 'keep-fields',
        level: 'info',
        title: 'Send only the fields you need',
        detail: `Events average about ${Math.round(avgBytes / 100) / 10} KB. Use Fields to keep only the fields the destination needs (| project), so every chunk writes less.`,
      });
    }
    const filtersInFirst = first.replace(/\(?\s*dataset\s*=\s*("(?:[^"\\]|\\.)*"|\S+)(\s+or\s+dataset\s*=\s*("(?:[^"\\]|\\.)*"|\S+))*\s*\)?/i, '').trim();
    if (est.cost !== undefined && est.cost * 86_400 > 600 && !filtersInFirst) {
      tips.push({
        id: 'slow-scan',
        level: 'info',
        title: 'Reading is slow for this data',
        detail: `In the scan, a day of data took about ${Math.round((est.cost * 86_400) / 60)} minutes to search. Add filters on fields the dataset is partitioned by (for example host or source) right after dataset="…", so Cribl lists and reads fewer objects.`,
      });
    }
    if (est.peak >= 4) {
      tips.push({
        id: 'bursty',
        level: 'info',
        title: 'The data is bursty',
        detail: `The busiest sample was ${Math.round(est.peak)}× the average. The recommended size allows for that, but if the run has a few very slow chunks, try the next smaller size in the options table.`,
      });
    }
  }
  return tips;
}

