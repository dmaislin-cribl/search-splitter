import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { LAUNCH_GRACE_MS, VERIFY_INTERVAL_MS } from '../shared/engine.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import type { EngineKind, ExportCreate, Run, RunConfig } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';
import { validateRun } from '../shared/validate.ts';

function setup(cfg: Partial<RunConfig> = {}, engine: EngineKind = 'browser') {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const advance = (ms: number) => (clock += ms);
  const run = createRun(config(cfg), engine, 'r1', clock);
  const drive = () => driveRun('r1', { api, store, engine, now });
  /** Drive until the run stops needing the engine, advancing time between passes. */
  const until = async (pred: (r: Run) => boolean, stepMs = 5_000, max = 400) => {
    let r: Run | undefined;
    for (let i = 0; i < max; i++) {
      r = await drive();
      if (r && pred(r)) return r;
      advance(stepMs);
    }
    throw new Error(`condition not met; last status ${r?.status}`);
  };
  return { cribl, api, store, run, drive, until, advance, now };
}

describe('engine: search-only runs', () => {
  it('runs every chunk, never exceeding the concurrency limit, and sums counts', async () => {
    const t = setup({ latest: 1_000 + 6 * 86_400, concurrency: 2 });
    t.cribl.planner = () => ({ polls: 2, final: 'completed', count: 7 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.chunks.every((c) => c.status === 'completed' && c.eventCount === 7)).toBe(true);
    expect(t.cribl.maxConcurrentRunning).toBe(2);
    // The active marker is cleared once finished, so engines stop polling it.
    expect(await t.store.activeRunIds('browser')).toEqual([]);
  });

  it('retries a failed chunk and succeeds', async () => {
    const t = setup({ retries: 1 });
    t.cribl.planner = (_j, nth) => (nth === 1 ? { final: 'failed', reason: 'worker lost' } : { final: 'completed', count: 1 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.chunks[0].attempts).toBe(2);
    expect(done.log.some((l) => l.message.includes('worker lost'))).toBe(true);
    // The failed attempt's job stays reachable from the chunk.
    expect(done.chunks[0].lastJobId).toBeTruthy();
    expect(done.chunks[0].lastJobId).not.toBe(done.chunks[0].jobId);
  });

  it('gives up after the configured retries and reports completed_with_errors', async () => {
    const t = setup({ retries: 1 });
    t.cribl.planner = (j) => (j.earliest === 1_000 ? { final: 'failed', reason: 'bad' } : { final: 'completed', count: 1 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed_with_errors');
    expect(done.chunks[0]).toMatchObject({ status: 'failed', attempts: 2, error: 'bad' });
  });

  it('does not spend attempts while Cribl Search is throttling', async () => {
    const t = setup({ retries: 0, latest: 1_000 + 86_400 });
    t.cribl.throttleNext = 3;
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running', 20_000);
    expect(done.status).toBe('completed');
    expect(done.chunks[0].attempts).toBe(1);
  });

  it('auto-splits a chunk that hits the row limit until it fits', async () => {
    const t = setup({ latest: 1_000 + 86_400, rowLimit: 100, autoSplit: true, minChunkSeconds: 3600 });
    // Pretend each second holds 0.004 events: a full day = 345 events, a quarter day = 86.
    t.cribl.planner = (j) => ({ final: 'completed', count: Math.floor((j.latest - j.earliest) * 0.004) });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    const leaves = done.chunks.filter((c) => c.status !== 'split');
    expect(leaves.map((c) => c.id)).toEqual(['c1aa', 'c1ab', 'c1ba', 'c1bb']);
    expect(leaves.every((c) => !c.maybeTruncated)).toBe(true);
  });

  it('resumes a run after the browser went away instead of marking it interrupted', async () => {
    const t = setup({ latest: 1_000 + 86_400 });
    t.cribl.planner = () => ({ polls: 3, final: 'completed', count: 5 });
    await t.store.saveRun(t.run);
    await t.drive(); // launches the chunk
    const mid = await t.store.getRun('r1');
    expect(mid?.chunks[0].status).toBe('running');
    // "Reload": a brand-new driver with no in-memory state picks it up from KV.
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(t.cribl.jobs.size).toBe(1); // no duplicate job
  });
});

describe('engine: direct to Stream', () => {
  it('records sent and dropped counts from job metrics', async () => {
    const t = setup({ delivery: 'direct', send: { group: 'prod', tee: false }, latest: 1_000 + 86_400 });
    t.cribl.planner = () => ({ final: 'completed', sent: 40, dropped: 2 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0]).toMatchObject({ sentCount: 40, droppedCount: 2 });
    expect([...t.cribl.jobs.values()][0].query).toMatch(/\| send group=prod$/);
  });

  it('never relaunches a chunk whose launch was interrupted (it may have sent already)', async () => {
    const t = setup({ delivery: 'direct', send: { group: 'default', tee: false }, latest: 1_000 + 86_400 });
    t.run.chunks[0] = { ...t.run.chunks[0], status: 'launching', attempts: 1, launchedAt: t.now() };
    await t.store.saveRun(t.run);
    t.advance(LAUNCH_GRACE_MS + 1);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0].status).toBe('failed');
    expect(done.chunks[0].error).toMatch(/may or may not have run/);
    expect(t.cribl.jobs.size).toBe(0);
  });

  it('stop cancels in-flight jobs and marks the rest canceled', async () => {
    const t = setup({ delivery: 'direct', send: { group: 'default', tee: false }, concurrency: 1 });
    t.cribl.planner = () => ({ polls: 50, final: 'completed', sent: 1 });
    await t.store.saveRun(t.run);
    await t.drive();
    await t.store.queueCommand({ id: 'k1', runId: 'r1', type: 'stop', at: t.now() });
    const r = await t.drive();
    expect(r?.status).toBe('canceled');
    expect(r?.chunks.map((c) => c.status)).toEqual(['canceled', 'canceled', 'canceled']);
    expect([...t.cribl.jobs.values()][0].canceled).toBe(true);
  });
});

describe('engine: Lake cache', () => {
  const lake = { lakeId: 'default', datasetId: 'SearchChunker2_Cache_r1', retentionDays: 7, exportClause: 'export to lake {dataset}', deleteAfterSend: true, autoSend: false };

  it('fills the cache, waits for counts to settle, sends once on request, then deletes the dataset', async () => {
    const t = setup({ delivery: 'lake', lake, send: { group: 'default', tee: false } });
    t.cribl.planner = () => ({ final: 'completed', count: 100 });
    await t.store.saveRun(t.run);
    const ready = await t.until((r) => r.status !== 'running', VERIFY_INTERVAL_MS);
    expect(ready.status).toBe('waiting_to_send');
    expect(ready.cache?.verifyCount).toBe(300);
    expect(t.cribl.datasets.has(lake.datasetId)).toBe(true);
    // Nothing is sent without confirmation.
    expect([...t.cribl.jobs.values()].some((j) => / \| send/.test(j.query))).toBe(false);
    expect(await t.store.activeRunIds('browser')).toEqual([]);

    // UI applies Send directly (the run is idle) — simulated here by queueing then marking active.
    await t.store.queueCommand({ id: 'k1', runId: 'r1', type: 'send', at: t.now() });
    const sent = await t.until((r) => r.status === 'completed' || r.status === 'completed_with_errors');
    expect(sent.status).toBe('completed');
    expect(sent.cache).toMatchObject({ send: 'completed', sendEvents: 300, cleanup: 'completed' });
    expect(t.cribl.datasets.has(lake.datasetId)).toBe(false);
  });

  it('does not double count a chunk that was retried', async () => {
    const t = setup({ delivery: 'lake', lake: { ...lake, autoSend: true }, send: { group: 'default', tee: false }, retries: 1 });
    // The first attempt of chunk 1 exports 100 events and then reports failure.
    let first = true;
    t.cribl.planner = (j) => {
      if (j.earliest === 1_000 && first) {
        first = false;
        return { final: 'failed', count: 100, reason: 'flaky' };
      }
      return { final: 'completed', count: 100 };
    };
    // Make the failed attempt still land its rows in the cache, like a partial export would.
    const origFetch = t.cribl.fetch;
    t.cribl.fetch = async (u, i) => {
      const res = await origFetch(u, i);
      for (const job of t.cribl.jobs.values()) {
        const m = job.query.match(/sc_try="([^"]+)" \| export to lake (\S+)/);
        if (m && job.status === 'failed' && !(job as { _landed?: boolean })._landed) {
          (job as { _landed?: boolean })._landed = true;
          t.cribl.datasets.get(m[2])?.rows.set(m[1], 100);
        }
      }
      return res;
    };
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status === 'completed' || r.status === 'completed_with_errors', VERIFY_INTERVAL_MS);
    expect(done.status).toBe('completed');
    expect(done.cache?.verifyCount).toBe(300);
    expect(done.cache?.sendEvents).toBe(300);
  });
});

describe('engine: permissions with Strict mode off', () => {
  it('keeps a server-side run on Cribl when a permission is refused: the chunk fails, naming the grant', async () => {
    const t = setup({ retries: 2 }, 'backend');
    t.cribl.planner = () => ({ final: 'failed', reason: 'User is not allowed to export to lake' });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.engine).toBe('backend');
    expect(done.handedOff).toBeUndefined();
    expect(done.status).toBe('completed_with_errors');
    // Permission errors are not retried: a retry would be refused the same way.
    expect(done.chunks[0].attempts).toBe(1);
    expect(done.chunks[0].error).toMatch(/not allowed to export/);
    expect(await t.store.activeRunIds('browser')).toEqual([]);
  });

  it('fails the chunk for good when the browser hits a permission error too', async () => {
    const t = setup({ retries: 2 }, 'browser');
    t.cribl.planner = () => ({ final: 'failed', reason: 'User is not allowed to export to lake' });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed_with_errors');
    expect(done.chunks[0].attempts).toBe(1);
  });

  it('caps long error text so run documents stay small', async () => {
    const t = setup({ retries: 0 });
    t.cribl.planner = () => ({ final: 'failed', reason: 'x'.repeat(5_000) });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0].error!.length).toBeLessThanOrEqual(600);
    expect(done.log.every((l) => l.message.length <= 600)).toBe(true);
  });
});

describe('engine: export to a Lake or Search dataset', () => {
  const exportTo = (kind: 'lake' | 'search', tag = true, create?: ExportCreate) => ({
    delivery: 'export' as const,
    export: { kind, datasetId: 'target_ds', lakeId: kind === 'lake' ? 'default' : undefined, tag, create },
  });

  it('exports every chunk, then counts each chunk exactly from its tags', async () => {
    const t = setup({ ...exportTo('search'), latest: 1_000 + 3 * 86_400 });
    t.cribl.datasets.set('target_ds', { id: 'target_ds', rows: new Map() });
    t.cribl.planner = () => ({ polls: 1, final: 'completed', count: 40 });
    await t.store.saveRun(createRun(config({ ...exportTo('search'), latest: 1_000 + 3 * 86_400 }), 'browser', 'r1', t.now()));
    const done = await t.until((r) => r.status !== 'running', VERIFY_INTERVAL_MS);
    expect(done.status).toBe('completed');
    expect(done.chunks.every((c) => c.eventCount === 40)).toBe(true);
    expect(done.cache?.verifyCount).toBe(120);
    expect(done.cache?.superseded).toBe(0);
    expect(t.cribl.calls.some((c) => c.includes('/send'))).toBe(false);
    const q = [...t.cribl.jobs.values()].find((j) => j.query.includes('export to'))!.query;
    expect(q).toMatch(/\| extend sc_run="r1", sc_try="r1-c1-1" \| export to search target_ds$/);
    expect(validateRun(done).find((c) => c.id === 'duplicates')?.state).toBe('pass');
  });

  it('creates a lakehouse engine, waits until it is Ready, then creates the dataset and exports', async () => {
    const cfg = exportTo('search', true, { retentionDays: 90, engineId: 'backfill_engine', newEngine: { tierSize: 'small' } });
    const t = setup(cfg);
    t.cribl.datasets.set('target_ds', { id: 'target_ds', rows: new Map() });
    t.cribl.engineProvisionPolls = 3;
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running', VERIFY_INTERVAL_MS);
    expect(done.status).toBe('completed');
    expect(t.cribl.engines.get('backfill_engine')?.tierSize).toBe('small');
    const ds = t.cribl.searchDatasetList.find((d) => d.id === 'target_ds')!;
    expect(ds).toMatchObject({ provider: 'lakehouse', type: 'cribl_search', engine: 'backfill_engine', retentionPeriod: 90 });
    // Exactly one engine request, and no search before the dataset existed.
    expect(t.cribl.calls.filter((c) => c === 'POST /m/default_search/search/local_search/engines').length).toBe(1);
    const firstJob = t.cribl.calls.findIndex((c) => c === 'POST /m/default_search/search/jobs');
    const datasetCreated = t.cribl.calls.findIndex((c) => c === 'POST /m/default_search/search/datasets');
    expect(datasetCreated).toBeGreaterThan(-1);
    expect(firstJob).toBeGreaterThan(datasetCreated);
    expect(done.log.some((l) => /backfill_engine: provisioning/.test(l.message))).toBe(true);
  });

  it('fails the run when the new engine fails to provision', async () => {
    const t = setup(exportTo('search', true, { retentionDays: 30, engineId: 'bad_engine', newEngine: { tierSize: 'small' } }));
    t.cribl.engines.set('bad_engine', { id: 'bad_engine', tierSize: 'small', status: 'failed', polls: 0 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('failed');
    expect(done.cache?.error).toMatch(/bad_engine is failed/);
    expect(t.cribl.calls.some((c) => c === 'POST /m/default_search/search/jobs')).toBe(false);
  });

  it('creates a dataset on an existing engine without creating an engine', async () => {
    const t = setup(exportTo('search', true, { retentionDays: 30, engineId: 'existing' }));
    t.cribl.engines.set('existing', { id: 'existing', tierSize: 'medium', status: 'ready', polls: 0 });
    t.cribl.datasets.set('target_ds', { id: 'target_ds', rows: new Map() });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running', VERIFY_INTERVAL_MS);
    expect(done.status).toBe('completed');
    expect(t.cribl.calls.some((c) => c === 'POST /m/default_search/search/local_search/engines')).toBe(false);
    expect(t.cribl.searchDatasetList.find((d) => d.id === 'target_ds')?.engine).toBe('existing');
  });

  it('reports events left by a failed attempt, with a query that excludes them', async () => {
    const cfg = { ...exportTo('search'), retries: 1 };
    const t = setup(cfg);
    t.cribl.datasets.set('target_ds', { id: 'target_ds', rows: new Map() });
    t.cribl.planner = (_j, nth) => (nth === 1 ? { final: 'failed', reason: 'worker lost', partial: 7 } : { final: 'completed', count: 30 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running', VERIFY_INTERVAL_MS);
    expect(done.chunks[0].attempts).toBe(2);
    expect(done.chunks[0].eventCount).toBe(30);
    expect(done.cache?.superseded).toBe(7);
    expect(done.status).toBe('completed_with_errors');
    const dup = validateRun(done).find((c) => c.id === 'duplicates')!;
    expect(dup.state).toBe('warn');
    expect(dup.detail).toContain('| where sc_run == "r1" | where sc_try !in ("r1-c1-1")');
  });

  it('creates the Lake dataset first when asked', async () => {
    const t = setup(exportTo('lake', true, { retentionDays: 30 }));
    t.cribl.planner = () => ({ final: 'completed', count: 5 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running', VERIFY_INTERVAL_MS);
    expect(t.cribl.datasets.has('target_ds')).toBe(true);
    expect(done.cache?.create).toBe('completed');
    expect(done.chunks[0].eventCount).toBe(5);
  });

  it('without tags, takes counts from export statistics and skips the count step', async () => {
    const t = setup(exportTo('lake', false));
    t.cribl.planner = () => ({ final: 'completed', count: 9, sent: 9 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.chunks[0].eventCount).toBe(9);
    expect(done.cache?.verify).toBe('skipped');
    expect([...t.cribl.jobs.values()].some((j) => j.query.includes('sc_run'))).toBe(false);
  });

  it('with tee=true, adds tee to the export and counts the events the job kept', async () => {
    const cfg = { ...exportTo('lake', false), export: { ...exportTo('lake', false).export, tee: true } };
    const t = setup(cfg);
    t.cribl.planner = () => ({ final: 'completed', count: 12 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.chunks[0].eventCount).toBe(12);
    const q = [...t.cribl.jobs.values()].find((j) => j.query.includes('export to'))!.query;
    expect(q).toMatch(/\| export to lake target_ds tee=true$/);
  });

  it('does not flag an export chunk over the row limit: export writes every event', async () => {
    const t = setup({ ...exportTo('lake', false), rowLimit: 10 });
    t.cribl.planner = () => ({ final: 'completed', count: 25, sent: 25 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.chunks[0]).toMatchObject({ eventCount: 25 });
    expect(done.chunks[0].maybeTruncated).toBe(false);
    expect(validateRun(done).find((c) => c.id === 'row-limit')).toMatchObject({ state: 'pass', label: 'Row limit' });
  });

  it('with tee on a Lake export, a count at the row limit is a minimum, not a truncation', async () => {
    const cfg = { ...exportTo('lake', false), export: { ...exportTo('lake', false).export, tee: true }, rowLimit: 10 };
    const t = setup(cfg);
    t.cribl.planner = () => ({ final: 'completed', count: 10 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0]).toMatchObject({ eventCount: 10, maybeTruncated: false, countIsMinimum: true });
    expect(done.log.some((l) => /kept only the first 10 results/.test(l.message))).toBe(true);
    expect(validateRun(done).find((c) => c.id === 'row-limit')?.state).toBe('unknown');
  });

  it('with tee on a Lakehouse export, a chunk at the row limit may really be cut off', async () => {
    const cfg = { ...exportTo('search', false), export: { ...exportTo('search', false).export, tee: true }, rowLimit: 10 };
    const t = setup(cfg);
    t.cribl.planner = () => ({ final: 'completed', count: 10 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0].maybeTruncated).toBe(true);
    expect(validateRun(done).find((c) => c.id === 'row-limit')?.state).toBe('fail');
  });

  it('creates new Lake datasets as Search v2 when asked, and v1 when asked', async () => {
    for (const v of ['v2', 'v1'] as const) {
      const t = setup(exportTo('lake', false, { retentionDays: 7, searchVersion: v }));
      t.cribl.planner = () => ({ final: 'completed', count: 1, sent: 1 });
      await t.store.saveRun(t.run);
      const done = await t.until((r) => r.status !== 'running');
      expect(done.status).toBe('completed');
      expect(t.cribl.datasetBodies.get('target_ds')?.searchConfig).toEqual({ searchVersion: v });
    }
  });

  it('refuses to create a Lake dataset whose name is still being deleted in another case (test -> TEST)', async () => {
    const t = setup({ ...exportTo('lake', false, { retentionDays: 7, searchVersion: 'v2' }), export: { kind: 'lake', datasetId: 'TEST', lakeId: 'default', tag: false, create: { retentionDays: 7, searchVersion: 'v2' } } });
    t.cribl.deletingDatasets.add('test');
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('failed');
    expect(done.cache?.error).toMatch(/test is still being deleted/);
    expect(t.cribl.datasets.has('TEST')).toBe(false);
    expect(t.cribl.jobs.size).toBe(0);
  });

  it('stops with a clear message when Cribl refuses a v2 Lake dataset', async () => {
    const t = setup(exportTo('lake', false, { retentionDays: 7, searchVersion: 'v2' }));
    t.cribl.refuseV2 = true;
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('failed');
    expect(done.cache?.error).toMatch(/Search v2.*dataset type v1/);
    expect(t.cribl.datasets.has('target_ds')).toBe(false);
  });

  it('never relaunches an interrupted export (it may already have written events)', async () => {
    const t = setup(exportTo('search'));
    const r = structuredClone(t.run);
    r.chunks[0].status = 'launching';
    r.chunks[0].launchedAt = t.now();
    r.chunks[0].attempts = 1;
    await t.store.saveRun(r);
    t.advance(LAUNCH_GRACE_MS + 1);
    const next = await t.drive();
    expect(next?.chunks[0].status).toBe('failed');
    expect(next?.chunks[0].error).toMatch(/written events to the dataset/);
  });
});

describe('retry failed chunks mid-run', () => {
  it('resets only failed chunks and leaves running ones alone', async () => {
    const { applyCommand } = await import('../shared/engine.ts');
    const run = createRun(config({ earliest: 0, latest: 4 * 3600, chunkSeconds: 3600 }), 'browser', 'r1', 0);
    run.status = 'running';
    Object.assign(run.chunks[0], { status: 'completed', eventCount: 5 });
    Object.assign(run.chunks[1], { status: 'running', jobId: 'j2', attempts: 1 });
    Object.assign(run.chunks[2], { status: 'failed', error: 'worker lost', attempts: 3 });
    const next = await applyCommand(run, { id: 'x', runId: 'r1', type: 'retryFailed', at: 1 }, { api: {} as never, now: () => 1, engine: 'browser' });
    expect(next.chunks.map((c) => c.status)).toEqual(['completed', 'running', 'pending', 'pending']);
    expect(next.chunks[1].jobId).toBe('j2');
    expect(next.chunks[2].attempts).toBe(0);
    expect(next.chunks[2].error).toBeUndefined();
    expect(next.status).toBe('running');
  });
});

describe('stale and repeated commands', () => {
  it('ignores a stop queued before the run was retried, and applies a command once', async () => {
    const { applyCommand } = await import('../shared/engine.ts');
    const api = { cancelJob: async () => undefined } as never;
    let run = createRun(config({ earliest: 0, latest: 2 * 3600, chunkSeconds: 3600 }), 'backend', 'r1', 1_000);
    run.status = 'canceled';
    for (const c of run.chunks) c.status = 'canceled';
    // Retry at t=5000 reactivates the run.
    run = await applyCommand(run, { id: 'retry1', runId: 'r1', type: 'retry', at: 5_000 }, { api, now: () => 5_000, engine: 'backend' });
    expect(run.status).toBe('running');
    expect(run.activatedAt).toBe(5_000);
    // A stop sent at t=4000 (as the run was finishing) and read only now must not cancel it.
    run = await applyCommand(run, { id: 'old', runId: 'r1', type: 'stop', at: 4_000 }, { api, now: () => 6_000, engine: 'backend' });
    expect(run.status).toBe('running');
    expect(run.chunks.every((c) => c.status === 'pending')).toBe(true);
    expect(run.log.at(-1)?.message).toMatch(/Ignored a stop/);
    // A new stop works, and the same command read twice acts once.
    const stopped = await applyCommand(run, { id: 'new', runId: 'r1', type: 'stop', at: 7_000 }, { api, now: () => 7_000, engine: 'backend' });
    expect(stopped.status).toBe('canceled');
    const again = await applyCommand({ ...stopped, status: 'running' }, { id: 'new', runId: 'r1', type: 'stop', at: 7_000 }, { api, now: () => 8_000, engine: 'backend' });
    expect(again.status).toBe('running');
  });
});

describe('permission hints', () => {
  it('names the Search permission behind an export refusal', async () => {
    const { permissionHint, runtimeGrant } = await import('../shared/engine.ts');
    const msg = `{"message":"Not allowed to export data to lake dataset 'test': export","name":"KustoOperatorError"} (HTTP 400)`;
    expect(runtimeGrant(msg)).toBe('exportToLake');
    expect(permissionHint(msg)).toContain('/m/default_search/search/srr/exportToLake');
    expect(runtimeGrant("Not allowed to export data to lakehouse engine dataset 'x'")).toBe('exportToSearchEngine');
  });
});

describe('engine: pause and resume', () => {
  it('pausing lets running chunks finish, starts nothing new, and resume carries on to the end', async () => {
    const { applyCommand } = await import('../shared/engine.ts');
    const t = setup({ latest: 1_000 + 6 * 3600, chunkSeconds: 3600, chunkLabel: '1 hour', concurrency: 2 });
    t.cribl.planner = () => ({ polls: 2, final: 'completed', count: 5 });
    await t.store.saveRun(t.run);
    await t.until((r) => r.chunks.filter((c) => c.status === 'running').length === 2);
    await t.store.queueCommand({ id: 'p1', runId: 'r1', type: 'pause', at: t.now() });
    const paused = await t.until((r) => r.status === 'paused' && !r.chunks.some((c) => c.status === 'running' || c.status === 'launching'));
    expect(paused.chunks.filter((c) => c.status === 'completed')).toHaveLength(2);
    expect(paused.chunks.filter((c) => c.status === 'pending')).toHaveLength(4);
    expect(paused.chunks.every((c) => c.attempts <= 1)).toBe(true);
    // Nothing new starts while paused, however long it stays paused.
    const jobs = t.cribl.jobs.size;
    for (let i = 0; i < 5; i++) {
      await t.drive();
      t.advance(60_000);
    }
    expect(t.cribl.jobs.size).toBe(jobs);
    const still = (await t.store.getRun('r1'))!;
    expect(still.status).toBe('paused');
    expect(await t.store.activeRunIds('browser')).not.toContain('r1');
    // An idle run takes commands directly (src/lib/actions.ts).
    const resumed = await applyCommand(still, { id: 'r2', runId: 'r1', type: 'resume', at: t.now() }, { api: t.api, now: t.now, engine: 'browser' });
    await t.store.saveRun(resumed, { wasActive: false });
    const done = await t.until((r) => r.status !== 'running' && r.status !== 'paused');
    expect(done.status).toBe('completed');
    expect(done.chunks.every((c) => c.status === 'completed' && c.attempts === 1)).toBe(true);
    expect(done.log.some((l) => /^Paused by/.test(l.message))).toBe(true);
    expect(done.log.some((l) => /^Resumed by .*4 chunks to go/.test(l.message))).toBe(true);
  });
});

describe('engine: a query Cribl cannot parse', () => {
  it('fails the run once instead of retrying every chunk', async () => {
    const t = setup({ latest: 1_000 + 6 * 86_400, concurrency: 2, retries: 3 });
    t.cribl.refuseQuery = /dataset/;
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('failed');
    const jobPosts = done.log.filter((l) => /Attempt \d+ failed/.test(l.message));
    expect(jobPosts).toHaveLength(0);
    const failed = done.chunks.filter((c) => c.status === 'failed');
    expect(failed.length).toBe(done.chunks.length);
    expect(failed[0].error).toMatch(/could not read the query/);
    expect(done.chunks.filter((c) => c.attempts > 0)).toHaveLength(1);
  });
});
