import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { VERIFY_INTERVAL_MS } from '../shared/engine.ts';
import { BATCH_MAX_CHUNKS, deliveryProgress, destinationCleanQuery, deliveryQuery, planBatchGroups, planDeliveries, runDestinations, validateDestinations } from '../shared/deliver.ts';
import { createRun, findOverlaps, validateConfig } from '../shared/runs.ts';
import { scanConfig } from '../shared/secrets.ts';
import { deliveryTarget, KvStore, RunStore, summarize } from '../shared/store.ts';
import { DEFAULT_SETTINGS, type CacheDestination, type Chunk, type Run, type RunConfig } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const CACHE = 'SearchChunker2_Cache_r1';
const stream: CacheDestination = { id: 'd1', kind: 'stream', send: { group: 'prod', tee: false } };
const toLake: CacheDestination = { id: 'd2', kind: 'lake', export: { kind: 'lake', datasetId: 'archive', lakeId: 'default', tag: true, create: { retentionDays: 90, searchVersion: 'v2' } } };
const toLakehouse: CacheDestination = { id: 'd3', kind: 'search', export: { kind: 'search', datasetId: 'hot_fw', tag: true } };

const newLakehouse: CacheDestination = { id: 'd3', kind: 'search', export: { kind: 'search', datasetId: 'fw_hot', tag: true, create: { retentionDays: 30, engineId: 'fw_engine', newEngine: { tierSize: '3xsmall' } } } };

function lakeCfg(destinations: CacheDestination[], over: Partial<RunConfig> = {}): Partial<RunConfig> {
  return {
    delivery: 'lake',
    lake: { lakeId: 'default', datasetId: CACHE, retentionDays: 7, exportClause: 'export to lake {dataset}', deleteAfterSend: true, autoSend: true, destinations },
    ...over,
  };
}

function setup(cfg: Partial<RunConfig>) {
  const cribl = new FakeCribl();
  cribl.planner = () => ({ final: 'completed', count: 100 });
  // The Lakehouse destination exists already.
  cribl.datasets.set('hot_fw', { id: 'hot_fw', rows: new Map() });
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const run = createRun(config(cfg), 'browser', 'r1', clock);
  const until = async (pred: (r: Run) => boolean, stepMs = VERIFY_INTERVAL_MS) => {
    let r: Run | undefined;
    for (let i = 0; i < 400; i++) {
      r = await driveRun('r1', { api, store, engine: 'browser', now: () => clock });
      if (r && pred(r)) return r;
      clock += stepMs;
    }
    throw new Error(`not met; last ${r?.status}`);
  };
  const finished = (r: Run) => r.status === 'completed' || r.status === 'completed_with_errors' || r.status === 'failed';
  return { cribl, api, store, run, until, finished, now: () => clock };
}

const deliveries = (c: FakeCribl) => [...c.jobs.values()].filter((j) => j.query.includes('| project-away sc_run, sc_try |'));

describe('several destinations: pure parts', () => {
  it('validates each destination and refuses duplicates and cache datasets', () => {
    expect(validateDestinations([stream, toLake, toLakehouse])).toEqual([]);
    expect(validateDestinations([])).toEqual(['Add at least one destination.']);
    expect(validateDestinations([stream, { ...stream, id: 'd2' }]).join(' ')).toMatch(/listed twice/);
    expect(validateDestinations([{ ...toLake, export: { ...toLake.export!, datasetId: 'SearchChunker2_Cache_x' } }]).join(' ')).toMatch(/temporary cache/);
    expect(validateDestinations([{ id: 'd1', kind: 'stream', send: { group: '__url__', url: '', tee: false } }]).join(' ')).toMatch(/Destination 1: Enter the ingest URL/);
    // A Lakehouse destination can create its dataset, on an existing engine or a new one.
    expect(validateDestinations([newLakehouse])).toEqual([]);
    expect(validateDestinations([{ ...newLakehouse, export: { ...newLakehouse.export!, create: { retentionDays: 30 } } }]).join(' ')).toMatch(/Choose the lakehouse engine/);
    expect(validateDestinations([newLakehouse, { ...newLakehouse, id: 'd9', export: { ...newLakehouse.export!, datasetId: 'other' } }]).join(' ')).toMatch(/engine fw_engine is already created by another destination/);
    expect(validateDestinations(Array.from({ length: 6 }, (_, i) => ({ id: `d${i}`, kind: 'stream' as const, send: { group: `g${i}`, tee: false } }))).join(' ')).toMatch(/at most 5/);
    // The run's own validation uses them instead of the single send target.
    expect(validateConfig(config(lakeCfg([stream, toLake])), DEFAULT_SETTINGS)).toEqual([]);
    expect(validateConfig(config(lakeCfg([])), DEFAULT_SETTINGS)).toContain('Add at least one destination.');
  });

  it('older runs deliver to their single send target', () => {
    expect(runDestinations({ send: { group: 'default', tee: true } })).toEqual([{ id: 'd1', kind: 'stream', send: { group: 'default', tee: true } }]);
  });

  it('batches chunks in time order, bounded by chunks and events', () => {
    const chunks = (n: number, events: number): Chunk[] =>
      Array.from({ length: n }, (_, i) => ({ id: `c${i}`, earliest: 1000 + i * 10, latest: 1010 + i * 10, status: 'completed', attempts: 1, cacheTag: `t${i}`, eventCount: events }));
    expect(planBatchGroups(chunks(BATCH_MAX_CHUNKS * 2 + 1, 10)).map((g) => g.tags.length)).toEqual([24, 24, 1]);
    const big = planBatchGroups(chunks(5, 2_000_000));
    expect(big.map((g) => g.tags.length)).toEqual([2, 2, 1]);
    expect(big[0]).toMatchObject({ earliest: 1000, latest: 1020, events: 4_000_000 });
    expect(planDeliveries(chunks(3, 1), [stream, toLake]).map((b) => `${b.n}:${b.dest}`)).toEqual(['1:d1', '1:d2']);
  });

  it('delivery searches read only the batch from the cache; dataset destinations get their own tags', () => {
    const [b] = planDeliveries([{ id: 'c1', earliest: 0, latest: 60, status: 'completed', attempts: 1, cacheTag: 'r1-c1-1' }], [stream]);
    expect(deliveryQuery(CACHE, 'r1', b, stream)).toBe(`cribl dataset="${CACHE}" | where sc_try in ("r1-c1-1") | project-away sc_run, sc_try | send group=prod`);
    expect(deliveryQuery(CACHE, 'r1', { ...b, dest: 'd2' }, toLake, 500_000, 'r1-d2-b1-1')).toBe(
      `set max_results_per_search=500000; cribl dataset="${CACHE}" | where sc_try in ("r1-c1-1") | project-away sc_run, sc_try | extend sc_run="r1", sc_try="r1-d2-b1-1" | export to lake archive`,
    );
    // tee is never used for delivery batches: they keep only statistics.
    expect(deliveryQuery(CACHE, 'r1', b, { ...stream, send: { group: 'prod', tee: true } })).not.toContain('tee=true');
  });

  it('overlap checks and the secret scan cover every destination', () => {
    const c = config(lakeCfg([stream, toLake]));
    const target = deliveryTarget(c)!;
    expect(target.split('\n')).toEqual(['send:group:prod', 'export:lake:archive']);
    const earlier = { ...summarize(createRun(config({ delivery: 'export', export: { kind: 'lake', datasetId: 'archive', tag: true } }), 'browser', 'old', 0)), done: 1 };
    expect(findOverlaps(c, [earlier], target).map((o) => o.id)).toEqual(['old']);
    const leaky = config(lakeCfg([{ id: 'd1', kind: 'stream', send: { group: '__url__', url: 'https://in.example.com:10200/?token=abcdef0123456789abcdef0123456789', tee: false } }]));
    expect(scanConfig(leaky).some((f) => f.where === 'Destination URL')).toBe(true);
  });
});

describe('several destinations: engine', () => {
  it('collects once, then delivers every batch to Stream, a new Lake dataset and a Lakehouse dataset, and deletes the cache', async () => {
    const t = setup(lakeCfg([stream, toLake, toLakehouse]));
    await t.store.saveRun(t.run);
    const r = await t.until(t.finished);
    expect(r.status).toBe('completed');
    // The source was read once per chunk (3), and each destination got one batch.
    const sourceReads = [...t.cribl.jobs.values()].filter((j) => j.query.startsWith('dataset="logs"'));
    expect(sourceReads).toHaveLength(3);
    expect(deliveries(t.cribl)).toHaveLength(3);
    expect(t.cribl.datasetBodies.get('archive')).toMatchObject({ id: 'archive', retentionPeriodInDays: 90 });
    expect(t.cribl.datasets.get('archive')?.rows.get('r1-d2-b1-1')).toBe(300);
    expect(t.cribl.datasets.get('hot_fw')?.rows.get('r1-d3-b1-1')).toBe(300);
    const p = deliveryProgress(r.config.lake!.destinations!, r.cache?.deliveries);
    expect(p.map((x) => [x.dest.id, x.completed, x.events])).toEqual([['d1', 1, 300], ['d2', 1, 300], ['d3', 1, 300]]);
    expect(r.cache).toMatchObject({ send: 'completed', sendEvents: 900, cleanup: 'completed' });
    expect(t.cribl.datasets.has(CACHE)).toBe(false);
    expect(r.log.some((l) => /Delivering the cache to Stream group prod, Lake dataset archive, Lakehouse dataset hot_fw/.test(l.message))).toBe(true);
  });

  it('never runs more delivery searches at a time than the run allows', async () => {
    const t = setup(lakeCfg([stream, toLake, toLakehouse], { concurrency: 1 }));
    let peak = 0;
    const inner = t.cribl.fetch;
    t.cribl.fetch = async (u, i) => {
      peak = Math.max(peak, deliveries(t.cribl).filter((j) => j.status === 'running').length);
      return inner(u, i);
    };
    await t.store.saveRun(t.run);
    expect((await t.until(t.finished)).status).toBe('completed');
    expect(peak).toBe(1);
  });

  it('a failed batch keeps the cache; Deliver again reruns only that batch, with a new tag', async () => {
    const t = setup(lakeCfg([stream, toLake]));
    t.cribl.failDeliveries.push({ match: /export to lake archive/, partial: 120, reason: 'Lake write throttled' });
    await t.store.saveRun(t.run);
    const r = await t.until(t.finished);
    expect(r.status).toBe('completed_with_errors');
    expect(r.cache?.send).toBe('failed');
    expect(r.cache?.error).toMatch(/Lake dataset archive: 1 batch failed \(Lake write throttled\)/);
    expect(t.cribl.datasets.has(CACHE)).toBe(true); // kept until every destination has its data
    const streamJobs = () => deliveries(t.cribl).filter((j) => / \| send/.test(j.query)).length;
    expect(streamJobs()).toBe(1);

    await t.store.queueCommand({ id: 'k1', runId: 'r1', type: 'send', at: t.now() });
    const again = await t.until(t.finished);
    expect(again.status).toBe('completed');
    expect(streamJobs()).toBe(1); // Stream was not sent twice
    const b = again.cache!.deliveries!.find((x) => x.dest === 'd2')!;
    expect(b).toMatchObject({ status: 'completed', tries: 2, tryTag: 'r1-d2-b1-2', oldTags: ['r1-d2-b1-1'] });
    // The partial attempt stays identifiable by its tag.
    expect(t.cribl.datasets.get('archive')?.rows.get('r1-d2-b1-1')).toBe(120);
    expect(t.cribl.datasets.get('archive')?.rows.get('r1-d2-b1-2')).toBe(300);
    expect(t.cribl.datasets.has(CACHE)).toBe(false);
    const p = deliveryProgress(again.config.lake!.destinations!, again.cache!.deliveries).find((x) => x.dest.id === 'd2')!;
    expect(destinationCleanQuery(p.dest, 'r1', p.partialTags)).toBe('dataset="archive" | where sc_run == "r1" | where sc_try !in ("r1-d2-b1-1")');
  });

  it('a destination dataset that cannot be created fails only its batches', async () => {
    const t = setup(lakeCfg([stream, { ...toLake, export: { ...toLake.export!, datasetId: 'archive_v2' } }]));
    t.cribl.refuseV2 = true;
    await t.store.saveRun(t.run);
    const r = await t.until(t.finished);
    expect(r.status).toBe('completed_with_errors');
    const [s, l] = deliveryProgress(r.config.lake!.destinations!, r.cache?.deliveries);
    expect(s).toMatchObject({ completed: 1, failed: 0, events: 300 });
    expect(l.failed).toBe(1);
    expect(l.errors[0]).toMatch(/Could not create Lake dataset archive_v2/);
  });

  it('stop cancels running delivery searches', async () => {
    const t = setup(lakeCfg([stream, toLake]));
    await t.store.saveRun(t.run);
    await t.until((r) => !!r.cache?.deliveries?.some((b) => b.status === 'running'));
    await t.store.queueCommand({ id: 'k9', runId: 'r1', type: 'stop', at: t.now() });
    const r = await driveRun('r1', { api: t.api, store: t.store, engine: 'browser', now: t.now });
    expect(r?.status).toBe('canceled');
    expect(r?.cache?.deliveries?.filter((b) => b.status === 'failed').every((b) => /Canceled while delivering/.test(b.error ?? ''))).toBe(true);
    expect(deliveries(t.cribl).some((j) => j.canceled)).toBe(true);
  });
});

describe('several destinations: creating a Lakehouse destination', () => {
  it('requests the new engine at the start, waits for Ready before that destination, then creates the dataset and delivers', async () => {
    const t = setup(lakeCfg([stream, newLakehouse]));
    t.cribl.engineProvisionPolls = 6;
    await t.store.saveRun(t.run);
    // The engine is asked for on the first step, before any chunk has finished.
    const first = await t.until(() => true);
    expect(t.cribl.engines.get('fw_engine')).toMatchObject({ tierSize: '3xsmall' });
    expect(first.chunks.some((c) => c.status === 'completed')).toBe(false);
    const r = await t.until(t.finished);
    expect(r.status).toBe('completed');
    expect(t.cribl.searchDatasetList.find((d) => d.id === 'fw_hot')).toMatchObject({ id: 'fw_hot' });
    expect([...t.cribl.calls].filter((c) => c.startsWith('POST /m/default_search/search/local_search/engines'))).toHaveLength(1);
    // The dataset is created only once the engine is Ready.
    const engineReady = r.log.findIndex((l) => /Lakehouse engine fw_engine for Lakehouse dataset fw_hot: ready/.test(l.message));
    const createdAt = r.log.findIndex((l) => /Created Lakehouse dataset fw_hot/.test(l.message));
    expect(engineReady).toBeGreaterThan(-1);
    expect(createdAt).toBeGreaterThan(engineReady);
    expect(r.cache?.deliveries?.every((b) => b.status === 'completed')).toBe(true);
  });

  it('an existing engine: the dataset is created on it before the first batch', async () => {
    const t = setup(lakeCfg([{ ...newLakehouse, export: { ...newLakehouse.export!, create: { retentionDays: 14, engineId: 'main_engine' } } }]));
    t.cribl.engines.set('main_engine', { id: 'main_engine', tierSize: 'small', status: 'ready', polls: 99 });
    await t.store.saveRun(t.run);
    const r = await t.until(t.finished);
    expect(r.status).toBe('completed');
    expect([...t.cribl.calls].some((c) => c.startsWith('POST /m/default_search/search/local_search/engines'))).toBe(false);
    expect(t.cribl.searchDatasetList.some((d) => d.id === 'fw_hot')).toBe(true);
  });

  it('an engine Cribl refuses fails only that destination', async () => {
    const t = setup(lakeCfg([stream, newLakehouse]));
    const inner = t.cribl.fetch;
    t.cribl.fetch = async (u, i = {}) => (/local_search\/engines$/.test(u) && i.method === 'POST' ? new Response('{"message":"Engine quota reached"}', { status: 400 }) : inner(u, i));
    await t.store.saveRun(t.run);
    const r = await t.until(t.finished);
    expect(r.status).toBe('completed_with_errors');
    const [s, l] = deliveryProgress(r.config.lake!.destinations!, r.cache?.deliveries);
    expect(s.completed).toBe(1);
    expect(l.errors[0]).toMatch(/Could not create lakehouse engine fw_engine: .*Engine quota reached/);
  });
});

describe('several destinations: AI spec', () => {
  it('destinations replace the single send target, with the same defaults as New run', async () => {
    const { configFromSpec } = await import('../shared/agent/spec.ts');
    const { config: c, errors } = configFromSpec(
      { query: 'dataset="fw"', earliest: '-1d', chunk: '1h', delivery: 'lake', destinations: [{ kind: 'stream', group: 'prod' }, { kind: 'lake', dataset: 'archive', createDataset: true }, { kind: 'search', dataset: 'hot_fw' }] },
      DEFAULT_SETTINGS,
      { runId: 'r1', nowSec: 1_700_000_000 },
    );
    expect(errors).toEqual([]);
    expect(c?.send).toBeUndefined();
    expect(c?.lake?.destinations).toEqual([
      { id: 'd1', kind: 'stream', send: { group: 'prod', tee: false } },
      { id: 'd2', kind: 'lake', export: { kind: 'lake', datasetId: 'archive', lakeId: 'default', tag: true, create: { retentionDays: 30, searchVersion: 'v2' } } },
      { id: 'd3', kind: 'search', export: { kind: 'search', datasetId: 'hot_fw', lakeId: undefined, tag: true, create: undefined } },
    ]);
    expect(validateConfig(c!, DEFAULT_SETTINGS)).toEqual([]);
  });

  it('a Lakehouse destination can create its dataset on a new engine', async () => {
    const { configFromSpec } = await import('../shared/agent/spec.ts');
    const { config: c } = configFromSpec(
      { query: 'dataset="fw"', earliest: '-1d', chunk: '1h', delivery: 'lake', destinations: [{ kind: 'search', dataset: 'fw_hot', createDataset: true, engine: 'fw_engine', newEngineSize: 'xsmall', retentionDays: 14 }] },
      DEFAULT_SETTINGS,
      { runId: 'r1', nowSec: 1_700_000_000 },
    );
    expect(c?.lake?.destinations?.[0].export?.create).toEqual({ retentionDays: 14, engineId: 'fw_engine', newEngine: { tierSize: 'xsmall' } });
    expect(validateConfig(c!, DEFAULT_SETTINGS)).toEqual([]);
  });
});
