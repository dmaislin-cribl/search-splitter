// How New run chose the chunks, in plain words (Easy mode shows it; Expert mode shows it under the
// estimate). Pure: it only reads the sizing input and the suggestion from shared/suggest.ts, so what it
// says is what the sizing actually did. Tested in tests/chunkExplain.test.ts.

import {
  FULL_COUNT_MAX_SECONDS, RETRY_EVENTS, ROW_LIMIT_HEADROOM, SAMPLE_COUNT, SAMPLE_SECONDS, TARGET_CHUNKS, TARGET_SEARCH_SECONDS,
  sizeAdjective, type LimitedBy, type SuggestInput, type Suggestion,
} from './suggest.js';

/** Where the events come from, which changes how they can be counted and what limits a chunk. */
export type ExplainSource =
  | { kind: 'cribl' }
  /** A Generic HTTP API dataset (a migration from Exabeam, Datadog, Elastic and the like, or any API). */
  | { kind: 'http'; name?: string }
  /** Splunk's search API, one call per chunk (oneshot, at most 50,000 events). */
  | { kind: 'splunk-oneshot' }
  /** Splunk job and pages, or Cortex XSIAM: not counted up front. */
  | { kind: 'paged'; name: string };

export interface ExplainInput {
  input: SuggestInput;
  suggestion?: Suggestion;
  source: ExplainSource;
  /** Parallel searches at a time. */
  concurrency: number;
  /** Events the estimate counted, and whether that came from samples. */
  events?: number;
  sampled?: boolean;
}

export interface ExplainStep {
  title: string;
  text: string;
  /** This limit set the chunk size. */
  decided?: boolean;
}

export interface ChunkExplanation {
  /** One line: how many searches of what size, events each, at a time, about how long. */
  headline: string;
  steps: ExplainStep[];
}

const n = (v: number) => Math.round(v).toLocaleString('en-US');

function dur(seconds: number): string {
  if (seconds < 90) { const v = Math.max(1, Math.round(seconds)); return `${v} ${v === 1 ? 'second' : 'seconds'}`; }
  if (seconds < 5400) return `${Math.round(seconds / 60)} minutes`;
  if (seconds < 172_800) return `${(seconds / 3600).toFixed(seconds < 36_000 ? 1 : 0).replace(/\.0$/, '')} hours`;
  return `${Math.round(seconds / 86_400)} days`;
}

export function explainChunking(x: ExplainInput): ChunkExplanation {
  const { input, suggestion: s, source } = x;
  const range = input.latest - input.earliest;
  const steps: ExplainStep[] = [];
  // When the whole range fits in one search, no limit set the size: the range did.
  const whole = !!s && s.chunks <= 1;
  const by: LimitedBy | undefined = whole ? undefined : s?.limitedBy;
  const share = input.rowShare ?? ROW_LIMIT_HEADROOM;
  const half = share === 0.5 ? 'half' : `${Math.round(share * 100)}%`;
  const peak = input.peakFactor && input.peakFactor > 1.2 ? input.peakFactor : undefined;

  // 1. How the data was measured.
  if (source.kind === 'paged') {
    steps.push({
      title: 'Measuring the data',
      text: `${source.name} runs a job and is read page by page, so the events can't be counted before the run. The range is split into about ${TARGET_CHUNKS} searches, and each chunk reads every page until ${source.name} has no more.`,
    });
  } else if (x.events === undefined) {
    steps.push({ title: 'Measuring the data', text: 'Not measured yet: enter a query and a time range, and the app counts the events when you stop typing.' });
  } else {
    const how = x.sampled
      ? `It searched ${SAMPLE_COUNT} windows of ${SAMPLE_SECONDS / 60} minutes spread across the range, counted each and scaled up to the whole range: about ${n(x.events)} events. A long range costs only those few small searches.`
      : `It counted every event the query matches over the whole range in one search (ranges up to ${dur(FULL_COUNT_MAX_SECONDS)}): ${n(x.events)} events.`;
    const where = source.kind === 'splunk-oneshot'
      ? ' Splunk did the counting itself (| stats count), through the same connection the chunks use.'
      : source.kind === 'http'
        ? ` The count goes through the ${source.name ?? 'API'} connection, so the API answers it the way it answers a chunk.`
        : '';
    steps.push({ title: 'Measuring the data', text: `${how}${where}${peak ? ` The busiest window held ${peak.toFixed(1)} times the average, so chunks leave room for busy periods.` : ''}` });
  }

  // 2. The limits a chunk must stay inside; the tightest one sets the size.
  if (input.sourceLimit && input.sourceLimit > 0) {
    const what = source.kind === 'splunk-oneshot' ? 'Splunk returns at most' : `The ${source.kind === 'http' && source.name ? source.name : 'API'} returns at most`;
    steps.push({
      title: 'Most events per request',
      decided: by === 'source',
      text: `${what} ${n(input.sourceLimit)} events per request and can't page through more, so each chunk has to hold fewer than that. The busiest chunk is kept at ${half} of it (about ${n(input.sourceLimit * share)} events). A chunk that still comes back with ${n(input.sourceLimit)} is marked cut off by the API and split in half where that can't copy anything twice.`,
    });
  }
  if ((input.rowBound ?? true) && input.rowLimit > 0) {
    steps.push({
      title: 'Results limit per search',
      decided: by === 'rows',
      text: `Cribl keeps at most ${n(input.rowLimit)} events per search for this delivery, so the busiest chunk is kept at ${half} of it. Chunks that still reach it are flagged and, for Search only, split automatically.`,
    });
  } else if (input.rowLimit > 0) {
    steps.push({ title: 'Results limit per search', text: `Doesn't apply: this delivery writes every event, whatever the ${n(input.rowLimit)} results limit.` });
  }
  if (x.events !== undefined) {
    steps.push({
      title: 'Size of a retry',
      decided: by === 'retry',
      text: `The busiest chunk stays under about ${n(input.retryEvents ?? RETRY_EVENTS)} events, so a chunk that fails redoes at most that much.`,
    });
  }
  if (input.searchCost && input.searchCost > 0) {
    steps.push({
      title: 'Search time',
      decided: by === 'time' || by === 'timeout',
      text: `The counting searches showed how hard the data is to search, so each chunk is sized to search in about ${dur(input.targetSearchSeconds ?? TARGET_SEARCH_SECONDS)}${(input.writeFactor ?? 1) > 1 ? ' (writing takes about twice as long as counting)' : ''}${input.timeoutSeconds ? `, and never more than half the ${dur(input.timeoutSeconds)} chunk timeout` : ''}.`,
    });
  }
  if (input.partitionSeconds) {
    steps.push({
      title: 'How the source is stored',
      decided: by === 'partition',
      text: `The source is partitioned by ${input.partitionSeconds >= 86_400 ? 'day' : dur(input.partitionSeconds)}: a shorter chunk would still list and read the whole ${input.partitionSeconds >= 86_400 ? 'day' : 'partition'}, so chunks grow to it when nothing else stops them.`,
    });
  }
  if (by === 'maxChunks') {
    steps.push({ title: 'Most chunks per run', decided: true, text: `Chunks are larger than ideal to stay within ${n(input.maxChunks)} chunks per run (Settings).` });
  }
  if (whole) {
    steps.push({ title: 'The range fits in one search', decided: true, text: 'The whole time range stays inside every limit above, so it runs as one search. A longer range is split into more chunks.' });
  }
  if (by === 'range') {
    steps.push({ title: 'No other limit', decided: true, text: `Nothing else limits the size, so the range is split into about ${TARGET_CHUNKS} searches.` });
  }

  // 3. The answer.
  if (s?.problem) steps.push({ title: 'Problem', text: s.problem });
  if (s?.partitionNote) steps.push({ title: 'Note', text: s.partitionNote });
  steps.push({
    title: 'If a chunk is bigger than expected',
    text: 'Chunks that reach a limit are flagged on the run page. Search only runs, and API sources where it can\'t copy anything twice, split them in half and run them again by themselves.',
  });

  const headline = s
    ? `${n(s.chunks)} ${s.chunks === 1 ? 'search' : 'searches'} of ${sizeAdjective(s)} chunks${s.perChunk !== undefined ? `, about ${n(s.perChunk)} events each` : ''}, ${x.concurrency} at a time${s.totalSeconds !== undefined ? `, about ${dur(s.totalSeconds)} in all` : ''}.`
    : range > 0 ? 'Measuring your data to choose the chunks…' : 'Set a time range first.';
  return { headline, steps };
}
