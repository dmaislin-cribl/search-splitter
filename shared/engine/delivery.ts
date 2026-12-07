// Delivery from the Lake cache to each destination, and Direct-to-Stream send cleanup.
import { ApiError, isTerminalJobStatus } from '../api.js';
import { leafChunks } from '../chunking.js';
import { lakeNameConflict } from '../datasets.js';
import { deliveryProgress, deliveryQuery, deliveryTag, describeDestination, newEngineDestinations, planDeliveries } from '../deliver.js';
import { finalSendQuery } from '../query.js';
import type { CacheDestination, DeliveryBatch, Run } from '../types.js';
import { type EngineDeps, LAUNCH_GRACE_MS, errMessage, isTransient, log, permissionHint } from './core.js';
import { ENGINE_DEAD, ENGINE_READY_TIMEOUT_MS } from './exports.js';
import { cleanupAndFinish, setFinal } from './step.js';

export async function sendAndCleanup(run: Run, deps: EngineDeps): Promise<void> {
  const cache = run.cache!;
  const lake = run.config.lake!;
  const target = run.config.send!;
  const now = deps.now();

  if (cache.send !== 'completed') {
    if (cache.send !== 'running') {
      if (deps.canSpend && !deps.canSpend(2)) return;
      const tags = leafChunks(run.chunks).map((c) => c.cacheTag).filter((t): t is string => !!t);
      cache.send = 'running';
      delete cache.sendJobId;
      if (deps.checkpoint) await deps.checkpoint(run);
      try {
        cache.sendJobId = await deps.api.createJob(finalSendQuery(lake.datasetId, tags, target, run.config.maxResults, run.id), run.config.earliest, run.config.latest);
        cache.sendJobStatus = 'new';
        log(run, now, 'info', 'Sending the cache to Stream in one search.');
      } catch (e) {
        if (e instanceof ApiError && (e.status === 429 || e.status === 503)) {
          cache.send = 'pending';
          return;
        }
        const hint = permissionHint(errMessage(e));
        return sendFailed(run, now, hint ?? errMessage(e));
      }
      return;
    }
    if (!cache.sendJobId) {
      // Engine stopped between recording the send and creating the job. Never resend automatically.
      return sendFailed(run, now, 'The engine stopped while starting the send, so it may or may not have run.');
    }
    let status: string;
    try {
      status = await deps.api.jobStatus(cache.sendJobId);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return sendFailed(run, now, 'The send job no longer exists.');
      return;
    }
    cache.sendJobStatus = status;
    if (!isTerminalJobStatus(status)) return;
    if (status !== 'completed') {
      const reason = (await deps.api.jobFailureReason(cache.sendJobId)) ?? `The send search ${status}.`;
      return sendFailed(run, now, permissionHint(reason) ?? reason);
    }
    const m = await deps.api.sendMetrics(cache.sendJobId);
    cache.sendEvents = m?.sent;
    cache.sendDropped = m?.dropped;
    cache.send = 'completed';
    log(run, now, m?.dropped ? 'warn' : 'info',
      m ? `Send finished: ${m.sent?.toLocaleString() ?? '?'} delivered, ${(m.dropped ?? 0).toLocaleString()} dropped.` : 'Send finished.');
  }

  await cleanupAndFinish(run, deps, now);
}

/** After everything was delivered: delete the cache if asked, then finish the run. */
// ---- Stream routing (shared/streamRouting.ts) ----------------------------------------------------

/** The routing a setup was planned from. */
export function failBatch(b: DeliveryBatch, now: number, reason: string): void {
  b.status = 'failed';
  b.error = reason;
  b.completedAt = now;
  if (b.tryTag) b.oldTags = [...new Set([...(b.oldTags ?? []), b.tryTag])];
  delete b.jobId;
}

/** Asks once for a new engine that a Lakehouse destination's dataset needs. False on a transient
 * error (asked again on a later step); a refusal is kept and fails that destination at delivery. */
async function requestEngine(run: Run, d: CacheDestination, deps: EngineDeps, now: number): Promise<void> {
  const cache = run.cache!;
  const c = d.export!.create!;
  const st = ((cache.destEngines ??= {})[d.id] ??= {});
  if (st.requestedAt !== undefined || st.error) return;
  try {
    const created = await deps.api.createEngine(c.engineId!, c.newEngine!.tierSize, `Created by Search Splitter for run "${run.config.name}".`);
    st.requestedAt = now;
    log(run, now, 'info', created
      ? `Requested lakehouse engine ${c.engineId} (${c.newEngine!.tierSize}) for ${describeDestination(d)}. It provisions while the chunks run; delivery to it waits until it is Ready.`
      : `Lakehouse engine ${c.engineId} already exists; ${describeDestination(d)} uses it.`);
  } catch (e) {
    if (isTransient(e)) return;
    st.error = `Could not create lakehouse engine ${c.engineId}: ${permissionHint(errMessage(e)) ?? errMessage(e)}`;
    log(run, now, 'error', `${st.error} Delivery to ${describeDestination(d)} will fail; the other destinations are not affected.`);
  }
}

/** At the start of the run: request every new engine a destination needs, so it can provision while
 * the chunks fill the cache instead of holding up delivery. */
export async function requestDestinationEngines(run: Run, deps: EngineDeps): Promise<void> {
  const now = deps.now();
  for (const d of newEngineDestinations(run.config.lake?.destinations)) {
    if (deps.canSpend && !deps.canSpend(1)) return;
    await requestEngine(run, d, deps, now);
  }
}

/** Lakehouse destinations that create their dataset: wait until the engine is Ready. False = not yet. */
async function lakehouseEngineReady(run: Run, d: CacheDestination, deps: EngineDeps, now: number): Promise<boolean> {
  const cache = run.cache!;
  const c = d.export!.create!;
  const engineId = c.engineId!;
  if (c.newEngine) await requestEngine(run, d, deps, now);
  const st = ((cache.destEngines ??= {})[d.id] ??= {});
  if (st.error) throw new Error(st.error);
  if (c.newEngine && st.requestedAt === undefined) return false; // transient refusal; ask again later
  const engine = await deps.api.getEngine(engineId);
  const status = engine?.status ?? (engine ? 'ready' : 'missing');
  if (status !== st.status) {
    if (st.status !== undefined || status !== 'ready') log(run, now, 'info', `Lakehouse engine ${engineId} for ${describeDestination(d)}: ${status}.`);
    st.status = status;
  }
  if (!engine || ENGINE_DEAD.has(status) || engine.deleting) {
    throw new Error(!engine ? `Lakehouse engine ${engineId} was not found.` : `Lakehouse engine ${engineId} is ${engine.deleting ? 'being deleted' : status}.`);
  }
  if (status === 'ready') return true;
  st.waitSince ??= now;
  if (now - (st.requestedAt ?? st.waitSince) > ENGINE_READY_TIMEOUT_MS) throw new Error(`Lakehouse engine ${engineId} was still ${status} after ${ENGINE_READY_TIMEOUT_MS / 60_000} minutes.`);
  return false;
}

/** Creates a destination's dataset (when asked) before its first batch. False = not ready yet. */
async function prepareDestination(run: Run, d: CacheDestination, deps: EngineDeps, now: number): Promise<boolean> {
  const cache = run.cache!;
  const x = d.export;
  if (d.kind === 'stream' || !x?.create || cache.destReady?.includes(d.id)) return true;
  try {
    let created: boolean;
    if (d.kind === 'search') {
      if (!(await lakehouseEngineReady(run, d, deps, now))) return false;
      created = await deps.api.createSearchDataset(x.datasetId, x.create.engineId!, x.create.retentionDays, `Created by Search Splitter for run "${run.config.name}".`);
    } else {
      const conflict = lakeNameConflict(x.datasetId, await deps.api.listDatasets(x.lakeId ?? 'default'));
      if (conflict) throw new Error(conflict);
      created = await deps.api.createDataset(x.lakeId ?? 'default', x.datasetId, x.create.retentionDays, `Created by Search Splitter for run "${run.config.name}".`, x.create.searchVersion);
    }
    cache.destReady = [...(cache.destReady ?? []), d.id];
    log(run, now, 'info', created ? `Created ${describeDestination(d)}.` : `${describeDestination(d)} already exists; delivering into it.`);
    return true;
  } catch (e) {
    if (isTransient(e)) return false;
    const reason = `Could not create ${describeDestination(d)}: ${permissionHint(errMessage(e)) ?? errMessage(e)}`;
    for (const b of cache.deliveries ?? []) if (b.dest === d.id && b.status === 'pending') failBatch(b, now, reason);
    log(run, now, 'error', reason);
    return false;
  }
}

/**
 * Lake cache runs with destinations: deliver the verified cache to every destination, batch by
 * batch, a few searches at a time. A failed batch is never retried on its own (it may have
 * delivered part of its events); Deliver again reruns only the failed ones.
 */
export async function deliverAll(run: Run, deps: EngineDeps): Promise<void> {
  const cache = run.cache!;
  const lake = run.config.lake!;
  const dests = lake.destinations!;
  const byId = new Map(dests.map((d) => [d.id, d]));
  const now = deps.now();

  if (!cache.deliveries) {
    cache.deliveries = planDeliveries(leafChunks(run.chunks), dests);
    const batches = cache.deliveries.length / dests.length;
    log(run, now, 'info', `Delivering the cache to ${dests.map(describeDestination).join(', ')}: ${batches} ${batches === 1 ? 'batch' : 'batches'} each, ${run.config.concurrency} ${run.config.concurrency === 1 ? 'search' : 'searches'} at a time. The source is not read again.`);
  }
  if (cache.send !== 'running') {
    let again = 0;
    for (const b of cache.deliveries) {
      if (b.status !== 'failed') continue;
      b.status = 'pending';
      delete b.error;
      delete b.completedAt;
      again++;
    }
    if (again) log(run, now, 'info', `Delivering ${again} failed ${again === 1 ? 'batch' : 'batches'} again.`);
    cache.send = 'running';
    delete cache.error;
  }

  // 1) Poll running batches.
  for (const b of cache.deliveries) {
    if (b.status !== 'running') continue;
    if (!b.jobId) {
      if (now - (b.startedAt ?? now) > LAUNCH_GRACE_MS) failBatch(b, now, 'The engine stopped while starting this batch, so it may or may not have run.');
      continue;
    }
    if (deps.canSpend && !deps.canSpend(2)) break;
    let status: string;
    try {
      status = await deps.api.jobStatus(b.jobId);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) failBatch(b, now, 'The delivery search no longer exists.');
      continue;
    }
    b.jobStatus = status;
    if (!isTerminalJobStatus(status)) continue;
    const d = byId.get(b.dest)!;
    if (status !== 'completed') {
      const reason = (await deps.api.jobFailureReason(b.jobId)) ?? `The delivery search ${status}.`;
      failBatch(b, now, permissionHint(reason) ?? reason);
      log(run, now, 'warn', `Batch ${b.n} to ${describeDestination(d)} failed: ${b.error}`);
      continue;
    }
    const m = d.kind === 'stream' ? await deps.api.sendMetrics(b.jobId) : await deps.api.exportStats(b.jobId);
    b.events = m?.sent;
    b.dropped = m?.dropped;
    b.status = 'completed';
    b.completedAt = now;
  }

  // 2) Launch pending batches, up to the run's searches at a time.
  let running = cache.deliveries.filter((b) => b.status === 'running').length;
  const limit = Math.max(1, Math.min(run.config.concurrency, run.throttle?.limit ?? Infinity));
  const checked = new Map<string, boolean>();
  for (const b of cache.deliveries) {
    if (running >= limit) break;
    if (b.status !== 'pending') continue;
    const d = byId.get(b.dest);
    if (!d) {
      failBatch(b, now, `Destination ${b.dest} is no longer in the run.`);
      continue;
    }
    if (!checked.has(d.id)) checked.set(d.id, await prepareDestination(run, d, deps, now));
    if (!checked.get(d.id) || b.status !== 'pending') continue;
    if (deps.canSpend && !deps.canSpend(2)) break;
    b.status = 'running';
    b.tries++;
    b.startedAt = now;
    delete b.jobId;
    delete b.events;
    delete b.dropped;
    b.tryTag = d.kind !== 'stream' && d.export?.tag ? deliveryTag(run.id, b, b.tries) : undefined;
    if (deps.checkpoint) await deps.checkpoint(run);
    try {
      b.jobId = await deps.api.createJob(deliveryQuery(lake.datasetId, run.id, b, d, run.config.maxResults, b.tryTag), b.earliest, b.latest);
      b.jobStatus = 'new';
      running++;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 429 || e.status === 503)) {
        b.status = 'pending';
        break;
      }
      // Nothing was created, so this attempt wrote nothing.
      delete b.tryTag;
      failBatch(b, now, permissionHint(errMessage(e)) ?? errMessage(e));
      log(run, now, 'warn', `Batch ${b.n} to ${describeDestination(d)} could not start: ${b.error}`);
    }
  }

  // 3) Done when every batch has finished.
  if (cache.deliveries.some((b) => b.status === 'pending' || b.status === 'running')) return;
  const progress = deliveryProgress(dests, cache.deliveries);
  cache.sendEvents = progress.reduce((n, p) => n + p.events, 0);
  cache.sendDropped = progress.reduce((n, p) => n + p.dropped, 0);
  for (const p of progress) {
    log(run, now, p.failed || p.dropped ? 'warn' : 'info',
      `${describeDestination(p.dest)}: ${p.completed} of ${p.total} ${p.total === 1 ? 'batch' : 'batches'} delivered, ${p.events.toLocaleString()} events${p.dropped ? `, ${p.dropped.toLocaleString()} dropped` : ''}${p.failed ? `, ${p.failed} failed` : ''}.`);
  }
  const failed = progress.filter((p) => p.failed);
  if (failed.length) {
    cache.send = 'failed';
    cache.sendRequested = false;
    cache.error = `${failed.map((p) => `${describeDestination(p.dest)}: ${p.failed} ${p.failed === 1 ? 'batch' : 'batches'} failed (${p.errors[0] ?? 'unknown error'})`).join('; ')}. A failed batch may have delivered some of its events. Deliver again reruns only the failed batches; the cache is kept until every destination has its data.`;
    log(run, now, 'error', cache.error);
    setFinal(run, 'completed_with_errors', now);
    return;
  }
  cache.send = 'completed';
  await cleanupAndFinish(run, deps, now);
}

function sendFailed(run: Run, now: number, reason: string): void {
  const cache = run.cache!;
  cache.send = 'failed';
  cache.sendRequested = false;
  cache.error = `${reason} Some events may already have been delivered, so check the destination before sending again.`;
  setFinal(run, 'completed_with_errors', now);
  log(run, now, 'error', cache.error);
}
