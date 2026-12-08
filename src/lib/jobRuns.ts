import { jobRuns, type JobRunInfo } from '../../shared/jobs';
import { store } from './clients';
import type { Run } from '../../shared/types';

// Which run each chunk job belongs to, for Owner and Started from on Search jobs and in Export
// results. Read from the runs in KV once per page load (and again when a job isn't found and the
// last read is over a minute old), since jobs only gain runs as runs start.
let cache: Map<string, JobRunInfo> | undefined;
let readAt = 0;
let pending: Promise<Map<string, JobRunInfo>> | undefined;

async function read(): Promise<Map<string, JobRunInfo>> {
  const sums = await store.summaries();
  const runs: Run[] = [];
  const queue = [...sums];
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const r = await store.getRun(s.id).catch(() => undefined);
      if (r) runs.push(r);
    }
  }));
  return jobRuns(runs);
}

/** The run for each of these job ids (missing when no run in this app ran it). */
export async function runsForJobs(ids: string[]): Promise<Map<string, JobRunInfo>> {
  const stale = !cache || (ids.some((id) => !cache!.has(id)) && Date.now() - readAt > 60_000);
  if (stale) {
    pending ??= read().then((m) => { cache = m; readAt = Date.now(); return m; }).finally(() => { pending = undefined; });
    await pending;
  }
  return cache ?? new Map();
}
