/** Helpers for looking at Cribl Search jobs in the app (job viewer). */
import type { SearchJobInfo } from './api.js';
import type { Run } from './types.js';
import { splitStages } from './schema.js';

const WRITE_STAGE = /^\s*(export|send)\b/i;

/** True when the query writes somewhere (`| export …` or `| send …`). */
export function writesData(query: string): boolean {
  return splitStages(query).some((s, i) => i > 0 && WRITE_STAGE.test(s));
}

/**
 * The query without its export/send stages, so it can be rerun to look at the events without
 * writing them again. Returns the stages that were removed.
 */
export function readOnlyQuery(query: string): { query: string; removed: string[] } {
  const stages = splitStages(query);
  const removed = stages.filter((s, i) => i > 0 && WRITE_STAGE.test(s)).map((s) => s.trim());
  const kept = stages.filter((s, i) => i === 0 || !WRITE_STAGE.test(s)).map((s) => s.trim());
  return { query: kept.join(' | '), removed };
}

/** Reads a finished job's stored results without rerunning it. */
export function vtResultsQuery(jobId: string, rest = 'limit 1000'): string {
  return `dataset="$vt_results" jobId="${jobId.replace(/"/g, '')}"${rest ? ` | ${rest}` : ''}`;
}

/** How many of the newest history jobs "Started in this app" scans for the app's own (100 per call). */
export const APP_JOBS_SCAN = 600;
export const APP_JOBS_SCAN_PAGE = 100;

/**
 * Jobs this app started, from a scan of history plus the searches it recorded in KV. Cribl tags every
 * job started through the app with `appId` (seen live: the server-side engine's chunks, owned by the
 * app, and the searches it runs as you, like New run's estimates; your own searches have none).
 * `trackedFound` resolves recorded jobs older than the scan; a recorded job Cribl no longer has is
 * returned as expired. Newest first.
 */
export function appJobs(
  scanned: SearchJobInfo[],
  tracked: Array<{ id: string; query: string; at: number }>,
  trackedFound: SearchJobInfo[],
  appId: string | string[],
): SearchJobInfo[] {
  const ids = new Set(Array.isArray(appId) ? appId : [appId]);
  const byId = new Map<string, SearchJobInfo>();
  for (const j of scanned) if (j.appId && ids.has(j.appId)) byId.set(j.id, j);
  const found = new Map([...scanned, ...trackedFound].map((j) => [j.id, j]));
  for (const t of tracked) {
    if (byId.has(t.id)) continue;
    byId.set(t.id, found.get(t.id) ?? { id: t.id, query: t.query, status: 'expired', appOwned: false, created: t.at, raw: {} });
  }
  return [...byId.values()].sort((a, b) => (b.created ?? b.started ?? 0) - (a.created ?? a.started ?? 0));
}

/** Where a job came from, for the Search jobs table. */
/** The app ids a job of this app can carry: the platform's (`__dev__search-splitter` in dev) and the bare id. */
export function appIdsOf(platformId: string | undefined, fallback = 'search-splitter'): string[] {
  return [...new Set([platformId ?? fallback, (platformId ?? fallback).replace(/^__dev__/, ''), fallback])];
}

export function jobSource(j: Pick<SearchJobInfo, 'appOwned' | 'appId' | 'query'>, appId: string | string[], trackedSource?: string): string {
  if (trackedSource) return trackedSource;
  if (j.appOwned) return 'A run (server-side engine)';
  if (/\bsc_run\b|sc_try/.test(j.query)) return 'A run';
  if (j.appId && (Array.isArray(appId) ? appId : [appId]).includes(j.appId)) return /^\s*\.show objects|summarize events=count\(\), bytes=sum/.test(j.query) ? 'New run estimate' : 'This app';
  return '—';
}

/** The run a chunk job belongs to, with who created it. */
export interface JobRunInfo {
  runId: string;
  runName: string;
  /** The run's creator (Cribl's display name), when the run recorded one. */
  owner?: string;
}

/**
 * Maps every chunk job (current and earlier attempts) to its run. The server-side engine searches
 * as the app, so Cribl's history shows no person for those jobs; the run knows who created it.
 */
export function jobRuns(runs: Array<Pick<Run, 'id' | 'createdBy' | 'chunks'> & { config: Pick<Run['config'], 'name'> }>): Map<string, JobRunInfo> {
  const out = new Map<string, JobRunInfo>();
  for (const r of runs) {
    const info: JobRunInfo = { runId: r.id, runName: r.config.name, ...(r.createdBy ? { owner: r.createdBy } : {}) };
    for (const c of r.chunks) {
      if (c.jobId) out.set(c.jobId, info);
      if (c.lastJobId) out.set(c.lastJobId, info);
    }
  }
  return out;
}

/** The Owner cell: the person, else the run's creator for an app-owned job, else the app. */
export function jobOwner(j: Pick<SearchJobInfo, 'appOwned' | 'displayUser' | 'user' | 'status'>, run?: JobRunInfo): string {
  if (j.status === 'expired' && !run) return '—';
  if (j.appOwned || !j.displayUser) {
    if (run?.owner) return run.owner;
    if (j.appOwned) return 'This app (server-side)';
  }
  return j.displayUser ?? j.user ?? '—';
}
