// Export to Lake / Lakehouse: create the destination dataset and verify the export.
import { leafChunks } from '../chunking.js';
import { lakeNameConflict } from '../datasets.js';
import { rowLimitApplies, sourceCapped } from '../limits.js';
import { exportCountQuery } from '../query.js';
import type { Run } from '../types.js';
import { finalize } from './cache.js';
import { type EngineDeps, VERIFY_DEADLINE_MS, VERIFY_INTERVAL_MS, clip, createDone, createLakeDatasetLogged, layoutText, createDue, errMessage, log, permissionHint, waitOnTransient } from './core.js';
import { settleCount } from './counts.js';
import { setFinal } from './step.js';

export const ENGINE_READY_TIMEOUT_MS = 60 * 60_000;
export const ENGINE_DEAD = new Set(['failed', 'terminated']);

export async function createExportDataset(run: Run, deps: EngineDeps): Promise<boolean> {
  const t = run.config.export!;
  const cache = run.cache!;
  const now = deps.now();
  const what = t.kind === 'search' ? 'Search dataset' : 'Lake dataset';
  if (!createDue(run, now)) return false;
  try {
    if (t.kind === 'search') {
      const engineId = t.create!.engineId!;
      // 1) A new engine: ask for it once, then wait (across ticks) until it is Ready.
      if (t.create!.newEngine && cache.engineRequestedAt === undefined) {
        const created = await deps.api.createEngine(engineId, t.create!.newEngine.tierSize, `Created by Search Splitter for run "${run.config.name}".`);
        cache.engineRequestedAt = now;
        log(run, now, 'info', created ? `Requested lakehouse engine ${engineId} (${t.create!.newEngine.tierSize}). Waiting for it to be Ready.` : `Lakehouse engine ${engineId} already exists; using it.`);
      }
      const engine = await deps.api.getEngine(engineId);
      const status = engine?.status ?? (engine ? 'ready' : 'missing');
      if (status !== cache.engineStatus) {
        if (cache.engineStatus !== undefined || status !== 'ready') log(run, now, 'info', `Lakehouse engine ${engineId}: ${status}.`);
        cache.engineStatus = status;
      }
      if (!engine || ENGINE_DEAD.has(status) || engine.deleting) {
        throw new Error(!engine ? `Lakehouse engine ${engineId} was not found.` : `Lakehouse engine ${engineId} is ${engine.deleting ? 'being deleted' : status}.`);
      }
      if (status !== 'ready') {
        const since = cache.engineRequestedAt ?? run.startedAt ?? now;
        if (now - since > ENGINE_READY_TIMEOUT_MS) {
          throw new Error(`Lakehouse engine ${engineId} was still ${status} after ${ENGINE_READY_TIMEOUT_MS / 60_000} minutes.`);
        }
        return false; // check again next pass; chunks wait for the dataset
      }
      // 2) The dataset on that engine.
      const created = await deps.api.createSearchDataset(t.datasetId, engineId, t.create!.retentionDays, `Created by Search Splitter for run "${run.config.name}".`);
      cache.create = 'completed';
      createDone(run);
      log(run, now, 'info', created ? `Created Search dataset ${t.datasetId} on engine ${engineId}.` : `Search dataset ${t.datasetId} already exists; exporting into it.`);
      return true;
    }
    const conflict = lakeNameConflict(t.datasetId, await deps.api.listDatasets(t.lakeId ?? 'default'));
    if (conflict) throw new Error(conflict);
    const created = await createLakeDatasetLogged(run, deps, t.lakeId ?? 'default', t.datasetId, t.create!, `Created by Search Splitter for run "${run.config.name}".`);
    cache.create = 'completed';
    createDone(run);
    log(run, now, 'info', created ? `Created Lake dataset ${t.datasetId}${t.create!.searchVersion ? ` (Search ${t.create!.searchVersion})` : ''}${layoutText(t.create)}.` : `Lake dataset ${t.datasetId} already exists; exporting into it.`);
    return true;
  } catch (e) {
    if (waitOnTransient(run, now, e, `the ${what}`)) return false;
    const hint = permissionHint(errMessage(e));
    cache.create = 'failed';
    cache.error = clip(`Could not create the ${what}: ${hint ?? errMessage(e)}`);
    setFinal(run, 'failed', now);
    log(run, now, 'error', cache.error);
    return false;
  }
}

/** Export runs with tags: count what each attempt wrote, set exact per-chunk counts, and report
 * events left in the dataset by attempts that were retried. */
export async function verifyExport(run: Run, deps: EngineDeps): Promise<void> {
  const cache = run.cache!;
  const t = run.config.export!;
  const now = deps.now();
  if (cache.verify === 'pending' || cache.verify === 'failed') {
    cache.verify = 'running';
    cache.verifyStartedAt = now;
    delete cache.verifyCount;
    delete cache.verifyStableAt;
    delete cache.verifyNextAt;
    delete cache.verifyJobId;
    delete cache.error;
    log(run, now, 'info', `All chunks exported. Counting the events in ${t.datasetId} until the totals settle.`);
  }
  const counts = await settleCount(run, deps, exportCountQuery(t.datasetId, run.id), `dataset ${t.datasetId}`);
  if (!counts) return;
  const leaves = leafChunks(run.chunks);
  const limit = run.config.rowLimit;
  let kept = 0;
  for (const c of leaves) {
    if (!c.cacheTag) continue;
    c.eventCount = counts.byTag.get(c.cacheTag) ?? 0;
    c.sentCount = c.eventCount; // the exact count replaces what the job reported (capped with tee=true)
    // Exact count from the dataset. Only a Lakehouse export with tee=true can have been capped.
    c.sourceCapped = sourceCapped(run.config, c.eventCount) || undefined;
    if (!c.sourceCapped) delete c.sourceCapped;
    c.maybeTruncated = (limit > 0 && c.eventCount >= limit && rowLimitApplies(run.config)) || !!c.sourceCapped;
    delete c.countIsMinimum;
    kept += c.eventCount;
  }
  cache.verify = 'completed';
  delete cache.verifyNextAt;
  cache.verifyCount = kept;
  cache.superseded = counts.total - kept;
  const finalTags = new Set(leaves.map((c) => c.cacheTag));
  cache.supersededTags = [...counts.byTag.keys()].filter((tag) => !finalTags.has(tag)).slice(0, 200);
  cache.note = cache.superseded
    ? `${kept.toLocaleString()} events written to ${t.datasetId}. Another ${cache.superseded.toLocaleString()} come from attempts that were retried; the Validation tab has a query that excludes them.`
    : `${kept.toLocaleString()} events written to ${t.datasetId}.`;
  log(run, now, cache.superseded ? 'warn' : 'info', cache.note);
  finalize(run, cache.superseded || leaves.some((c) => c.maybeTruncated) ? 'completed_with_errors' : 'completed', now);
}

export function verifyFailedOrWait(run: Run, now: number, message: string, hard = false): void {
  const cache = run.cache!;
  if (hard || now - (cache.verifyStartedAt ?? now) > VERIFY_DEADLINE_MS) {
    cache.verify = 'failed';
    cache.error = message;
    setFinal(run, 'completed_with_errors', now);
    log(run, now, 'error', message);
    return;
  }
  cache.verifyNextAt = now + VERIFY_INTERVAL_MS;
  log(run, now, 'warn', `${message} Trying again.`);
}
