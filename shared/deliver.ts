// Lake cache runs with several destinations: collect once, deliver many. Every chunk writes to the
// Lake cache as usual; once the cache is verified, the engine delivers it to each destination in
// batches of chunks (one bounded search per batch and destination), reading the cache, never the
// source again. Pure helpers here; the engine side is deliverAll in shared/engine.ts.

import { CACHE_DATASET_PREFIX, type CacheDestination, type Chunk, type DeliveryBatch, type RunConfig, type SendTarget } from './types.js';
import { LAKE_OUTPUT_PREFIX, lakeOutputId } from './ids.js';
import { CUSTOM_URL_GROUP, cacheTagFilter, exportClause, kqlString, markerStage, resultsLimitPrefix, sendClause, validateExportTarget, validateSendTarget } from './query.js';

export const MAX_DESTINATIONS = 5;
/** A delivery search covers at most this many chunks... */
export const BATCH_MAX_CHUNKS = 24;
/** ...and at most about this many cached events, so no single search funnels the whole cache
 * through one coordinator. */
export const BATCH_MAX_EVENTS = 5_000_000;

export const DEST_KIND_LABEL: Record<CacheDestination['kind'], string> = {
  stream: 'Stream',
  lake: 'Lake dataset',
  search: 'Lakehouse dataset',
};

/** The destinations a run delivers to. Older runs: their single send target. */
export function runDestinations(config: Pick<RunConfig, 'lake' | 'send'>): CacheDestination[] {
  if (config.lake?.destinations?.length) return config.lake.destinations;
  return config.send ? [{ id: 'd1', kind: 'stream', send: config.send }] : [];
}

/** Route targets for summaries: the app's own Lake Destinations read as their dataset
 * ("Lake dataset fw_replay"), never as search_splitter_lake_fw_replay. */
export function routedText(outputs: string[], plans: Array<{ datasetId: string }> = []): string {
  const ds = (o: string) => plans.find((p) => lakeOutputId(p.datasetId) === o)?.datasetId ?? o.slice(LAKE_OUTPUT_PREFIX.length);
  return outputs.map((o) => (o.startsWith(LAKE_OUTPUT_PREFIX) ? `Lake dataset ${ds(o)}` : o)).join(', ');
}

export function describeDestination(d: CacheDestination): string {
  if (d.kind === 'stream') {
    const s = d.send;
    if (!s) return 'Stream (not set)';
    if (s.group === CUSTOM_URL_GROUP) return `Stream URL ${s.url ?? ''}`;
    const r = s.routing;
    return `Stream group ${s.group || 'default'}${r?.mode === 'route' && r.outputs.length ? `, routed to ${routedText(r.outputs, r.lakeOutputs)}` : ''}`;
  }
  return `${DEST_KIND_LABEL[d.kind]} ${d.export?.datasetId ?? ''}`;
}

/** Lakehouse destinations that create a new engine for their dataset. */
export function newEngineDestinations(dests: CacheDestination[] = []): CacheDestination[] {
  return dests.filter((d) => d.kind === 'search' && d.export?.create?.newEngine && d.export.create.engineId);
}

/** Identity used to detect two runs delivering to the same place (shared/store.ts deliveryTarget). */
export function destinationKey(d: CacheDestination): string | undefined {
  if (d.kind === 'stream') return d.send ? `send:${d.send.url ? `url:${d.send.url}` : `group:${d.send.group}`}` : undefined;
  return d.export ? `export:${d.export.kind}:${d.export.datasetId}` : undefined;
}

export function validateDestinations(dests: CacheDestination[]): string[] {
  const out: string[] = [];
  if (!dests.length) return ['Add at least one destination.'];
  if (dests.length > MAX_DESTINATIONS) out.push(`A run can deliver to at most ${MAX_DESTINATIONS} destinations.`);
  const keys = new Set<string>();
  const ids = new Set<string>();
  dests.forEach((d, i) => {
    const label = `Destination ${i + 1}`;
    if (!/^[a-z0-9]+$/.test(d.id) || ids.has(d.id)) out.push(`${label}: internal id ${d.id} is missing or repeated.`);
    ids.add(d.id);
    if (d.kind === 'stream') {
      if (!d.send) out.push(`${label}: choose the Worker Group or URL.`);
      else {
        const e = validateSendTarget(d.send);
        if (e) out.push(`${label}: ${e}`);
      }
    } else if (d.kind === 'lake' || d.kind === 'search') {
      const x = d.export;
      if (!x || x.kind !== d.kind) out.push(`${label}: choose the dataset.`);
      else {
        const e = validateExportTarget(x);
        if (e) out.push(`${label}: ${e}`);
        if (x.datasetId.startsWith(CACHE_DATASET_PREFIX)) out.push(`${label}: that is a temporary cache dataset. Choose a dataset you keep.`);
        if (x.create?.suffix) out.push(`${label}: destinations do not add the date suffix.`);
      }
    } else out.push(`${label}: unknown type.`);
    const eng = d.export?.create?.newEngine ? d.export.create.engineId : undefined;
    if (eng && dests.some((o, j) => j < i && o.export?.create?.newEngine && o.export.create.engineId === eng)) out.push(`${label}: engine ${eng} is already created by another destination. Pick it as an existing engine there, or use one new engine.`);
    const k = destinationKey(d);
    if (k && keys.has(k)) out.push(`${label}: ${describeDestination(d)} is listed twice.`);
    if (k) keys.add(k);
  });
  return out;
}

/**
 * Groups the cached chunks into delivery batches, in time order: at most BATCH_MAX_CHUNKS chunks and
 * about BATCH_MAX_EVENTS events each (a single chunk bigger than that gets a batch to itself).
 */
export function planBatchGroups(leaves: Chunk[]): Array<{ tags: string[]; earliest: number; latest: number; events: number }> {
  const cached = leaves.filter((c) => c.cacheTag).sort((a, b) => a.earliest - b.earliest);
  const groups: Array<{ tags: string[]; earliest: number; latest: number; events: number }> = [];
  let cur: (typeof groups)[number] | undefined;
  for (const c of cached) {
    const n = c.eventCount ?? 0;
    if (!cur || cur.tags.length >= BATCH_MAX_CHUNKS || (cur.events > 0 && cur.events + n > BATCH_MAX_EVENTS)) {
      cur = { tags: [], earliest: c.earliest, latest: c.latest, events: 0 };
      groups.push(cur);
    }
    cur.tags.push(c.cacheTag!);
    cur.earliest = Math.min(cur.earliest, c.earliest);
    cur.latest = Math.max(cur.latest, c.latest);
    cur.events += n;
  }
  return groups;
}

/** One batch per group and destination, ordered batch by batch so every destination moves together. */
export function planDeliveries(leaves: Chunk[], dests: CacheDestination[]): DeliveryBatch[] {
  const out: DeliveryBatch[] = [];
  planBatchGroups(leaves).forEach((g, i) => {
    for (const d of dests) out.push({ dest: d.id, n: i + 1, tags: g.tags, earliest: g.earliest, latest: g.latest, status: 'pending', tries: 0 });
  });
  return out;
}

export function deliveryTag(runId: string, b: Pick<DeliveryBatch, 'dest' | 'n'>, attempt: number): string {
  return `${runId}-${b.dest}-b${b.n}-${attempt}`;
}

/** The search that delivers one batch: read its chunks from the cache, drop the cache tags, then
 * send or export. Tagged dataset destinations get their own sc_run and sc_try. */
export function deliveryQuery(cacheDataset: string, runId: string, b: DeliveryBatch, d: CacheDestination, maxResults?: number, tryTag?: string): string {
  const read = `${resultsLimitPrefix(maxResults)}cribl dataset=${kqlString(cacheDataset)}${cacheTagFilter(b.tags)} | project-away sc_run, sc_try`;
  if (d.kind === 'stream') {
    if (!d.send) throw new Error('Stream destination without a target.');
    const send: SendTarget = { ...d.send, tee: false };
    return `${read}${markerStage(send, runId, d.id)} | ${sendClause(send)}`;
  }
  if (!d.export) throw new Error('Dataset destination without a dataset.');
  const tag = d.export.tag ? ` | extend sc_run=${kqlString(runId)}, sc_try=${kqlString(tryTag ?? deliveryTag(runId, b, b.tries))}` : '';
  return `${read}${tag} | ${exportClause({ ...d.export, tee: false })}`;
}

/** Counts what a tagged dataset destination holds from this run, by attempt. */
export function destinationCountQuery(d: CacheDestination, runId: string): string | undefined {
  if (d.kind === 'stream' || !d.export?.tag) return undefined;
  return `dataset=${kqlString(d.export.datasetId)} | where sc_run == ${kqlString(runId)} | summarize n=count() by sc_try`;
}

/** Reads a tagged dataset destination's events from this run without the attempts that failed
 * part-way (they may hold some of a batch's events, which its retry wrote again). */
export function destinationCleanQuery(d: CacheDestination, runId: string, oldTags: string[]): string | undefined {
  if (d.kind === 'stream' || !d.export?.tag) return undefined;
  const base = `dataset=${kqlString(d.export.datasetId)} | where sc_run == ${kqlString(runId)}`;
  return oldTags.length ? `${base} | where sc_try !in (${oldTags.map(kqlString).join(', ')})` : base;
}

export interface DestinationProgress {
  dest: CacheDestination;
  total: number;
  completed: number;
  failed: number;
  running: number;
  events: number;
  dropped: number;
  /** Earlier attempts that failed part-way, whose events may sit in the destination. */
  partial: number;
  partialTags: string[];
  errors: string[];
}

export function deliveryProgress(dests: CacheDestination[], batches: DeliveryBatch[] = []): DestinationProgress[] {
  return dests.map((dest) => {
    const mine = batches.filter((b) => b.dest === dest.id);
    return {
      dest,
      total: mine.length,
      completed: mine.filter((b) => b.status === 'completed').length,
      failed: mine.filter((b) => b.status === 'failed').length,
      running: mine.filter((b) => b.status === 'running').length,
      events: mine.reduce((n, b) => n + (b.events ?? 0), 0),
      dropped: mine.reduce((n, b) => n + (b.dropped ?? 0), 0),
      partial: mine.reduce((n, b) => n + (b.oldTags?.length ?? 0), 0),
      partialTags: mine.flatMap((b) => b.oldTags ?? []),
      errors: [...new Set(mine.map((b) => b.error).filter((e): e is string => !!e))],
    };
  });
}
