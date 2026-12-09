// History source (1.3.21): a run whose chunks read the stored results of searches already in Cribl
// Search history, instead of searching the data again. Each picked job becomes one chunk whose query
// starts `dataset="$vt_results" jobId="<job>"` and then takes the run's usual delivery stages (send
// to Stream, Lake cache, export to Lake or Lakehouse), so every destination the app offers works.
//
// Seen live: $vt_results ignores the search's time range (the same job read over -1m and -30d gave
// all 100 stored events). So a chunk's window is only a label (the original job's), and a history
// chunk must never be split or resized: each half would read, and deliver, every event again.
// Cribl docs: $vt_results reads completed jobs only, within Search history TTL (7 days by default),
// and Users and Editors only see searches they ran or that were shared with them. Pure, for tests.

import { pagedSourceQuery } from './splunk.js';
import type { Chunk, HistoryJob, HistorySource, RunConfig } from './types.js';

/** What a picked search offers (shared/resultsExport.ts ExportCandidate, plus Search history's own window). */
export interface PickedSearch {
  jobId: string;
  chunkId?: string;
  earliest?: number;
  latest?: number;
  events?: number;
  /** From Search history: its window (epoch seconds, or relative text), created (ms) and query. */
  job?: { earliest?: number | string; latest?: number | string; created?: number; query?: string };
}

const epoch = (v: number | string | undefined): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n > 1e11 ? n / 1000 : n);
};

/** Picked searches as history jobs: the chunk's window, else the job's, else when it ran. */
export function historyJobsFrom(picked: PickedSearch[], runName?: string): HistoryJob[] {
  return picked.map((p) => {
    const created = p.job?.created ? Math.floor(p.job.created / 1000) : 0;
    const earliest = p.earliest ?? epoch(p.job?.earliest) ?? created;
    const latest = p.latest ?? epoch(p.job?.latest) ?? (created || earliest + 1);
    const label = p.chunkId ? `chunk ${p.chunkId}${runName ? ` of ${runName}` : ''}` : p.job?.query?.slice(0, 200);
    return { jobId: p.jobId, earliest, latest: Math.max(latest, earliest + 1), ...(label ? { label } : {}), ...(p.events !== undefined ? { events: p.events } : {}) };
  });
}

/** What a history run shows as its query (each chunk reads its own job). */
export const HISTORY_QUERY = 'dataset="$vt_results"';
/** The most jobs one history run takes. */
export const HISTORY_MAX_JOBS = 5000;

const cleanId = (id: string) => id.replace(/["\\\s]/g, '');

/** A job id as Cribl writes them: `<ms>.<suffix>`. */
export function isJobId(id: string): boolean {
  return /^\d{10,}\.[A-Za-z0-9]+$/.test(id.trim());
}

export function isHistoryRun(config: Pick<RunConfig, 'source'>): config is { source: HistorySource } {
  return config.source?.kind === 'history';
}

/** The first stage of a history chunk: that job's stored results. */
export function historyQuery(jobId: string): string {
  return `dataset="$vt_results" jobId="${cleanId(jobId)}"`;
}

/** What one chunk searches before the run's own stages: the run's query, or its job's stored results. */
export function chunkSourceQuery(config: Pick<RunConfig, 'query' | 'source'> & Partial<Pick<RunConfig, 'splunk' | 'delivery' | 'export' | 'rowLimit'>>, chunk?: Pick<Chunk, 'sourceJobId' | 'splunk'>): string {
  // Migrate from Splunk, paged: the chunk's current page of its Splunk job.
  if (config.splunk?.mode === 'paged' && chunk?.splunk?.phase === 'page') return pagedSourceQuery(config as RunConfig, chunk);
  if (!isHistoryRun(config)) return config.query;
  if (!chunk?.sourceJobId) throw new Error('A history run chunk needs the search job it reads.');
  return historyQuery(chunk.sourceJobId);
}

/** One chunk per job, in the order given, ids h1, h2, …; a job picked twice is kept once. */
export function historyChunks(source: HistorySource): Chunk[] {
  const seen = new Set<string>();
  const out: Chunk[] = [];
  for (const j of source.jobs) {
    const id = cleanId(j.jobId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id: `h${out.length + 1}`, earliest: j.earliest, latest: Math.max(j.latest, j.earliest + 1), status: 'pending', attempts: 0, sourceJobId: id });
  }
  return out;
}

/** The run's range: from the earliest job's start to the latest job's end (labels only). */
export function historyRange(jobs: HistoryJob[]): { earliest: number; latest: number } {
  if (!jobs.length) return { earliest: 0, latest: 1 };
  const earliest = Math.min(...jobs.map((j) => j.earliest));
  return { earliest, latest: Math.max(earliest + 1, ...jobs.map((j) => j.latest)) };
}

/**
 * Turns a run config into a history run over these jobs: the query and range become labels, and
 * what can't work on stored results is turned off (splitting, adaptive sizing, late recount, Search
 * only delivery).
 */
export function asHistoryRun(config: RunConfig, jobs: HistoryJob[], from?: HistorySource['from']): RunConfig {
  const { earliest, latest } = historyRange(jobs);
  const source: HistorySource = { kind: 'history', jobs: jobs.map((j) => ({ ...j, jobId: cleanId(j.jobId) })), ...(from ? { from } : {}) };
  const c: RunConfig = { ...config, source, query: HISTORY_QUERY, earliest, latest, autoSplit: false, adaptive: undefined, lateRecountMinutes: undefined, targetEvents: undefined };
  c.chunkSeconds = Math.max(1, latest - earliest);
  c.chunkLabel = `${historyChunks(source).length} saved searches`;
  return c;
}

/** Problems with a history run, for New run, validateConfig and the tools. */
export function validateHistory(config: Pick<RunConfig, 'source' | 'delivery'>): string[] {
  if (!isHistoryRun(config)) return [];
  const out: string[] = [];
  const jobs = config.source.jobs;
  if (!jobs.length) out.push('Pick at least one search from Search history.');
  if (jobs.length > HISTORY_MAX_JOBS) out.push(`A history run takes at most ${HISTORY_MAX_JOBS.toLocaleString('en-US')} searches; pick fewer or start more than one run.`);
  const bad = jobs.filter((j) => !isJobId(j.jobId));
  if (bad.length) out.push(`These don't look like Cribl Search job ids: ${bad.slice(0, 5).map((j) => j.jobId).join(', ')}${bad.length > 5 ? ', …' : ''}.`);
  if (config.delivery === 'search') out.push('Sending history results needs a destination: Direct to Stream, Lake cache, Export to Lake or Export to Lakehouse. The results are already in Search history.');
  return out;
}

/** One line for New run, the run page and the tools. */
export function historySummary(source: HistorySource): string {
  const n = historyChunks(source).length;
  const from = source.from?.runName ? ` from the run "${source.from.runName}"` : '';
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'search' : 'searches'} from Search history${from}. Each one's stored results are read with $vt_results (no new search of the data) and delivered as one chunk.`;
}

export const HISTORY_LIMITS_TEXT = 'Only completed searches can be read, and only while Search history keeps them (Search history TTL, 7 days by default). A search that kept fewer events than it matched (its Results limit) delivers only what it kept. Chunks never split: each one is a whole search.';
