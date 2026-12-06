/** Helpers for looking at Cribl Search jobs in the app (job viewer). */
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
