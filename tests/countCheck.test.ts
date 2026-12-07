import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { configFromSpec } from '../shared/agent/spec.ts';
import { compareCounts, describeCheck, sourceCountQuery } from '../shared/countCheck.ts';
import { driveRun } from '../shared/driver.ts';
import { applyCommand, VERIFY_INTERVAL_MS } from '../shared/engine.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { DEFAULT_SETTINGS, type Run, type RunConfig } from '../shared/types.ts';
import { validateRun } from '../shared/validate.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const isCount = (q: string) => /\| summarize n=count\(\)$/.test(q);

function setup(cfg: Partial<RunConfig>) {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const run = createRun(config({ verifyCounts: true, ...cfg }), 'browser', 'r1', clock);
  const until = async (pred: (r: Run) => boolean, step = 5_000, max = 400) => {
    let r: Run | undefined;
    for (let i = 0; i < max; i++) {
      r = await driveRun('r1', { api, store, engine: 'browser', now: () => clock });
      if (r && pred(r)) return r;
      clock += step;
    }
    throw new Error(`not met; last ${r?.status}`);
  };
  return { cribl, store, run, until };
}

const lake = { lakeId: 'default', datasetId: 'SearchChunker2_Cache_r1', retentionDays: 7, exportClause: 'export to lake {dataset}', deleteAfterSend: true, autoSend: true };

describe('verify counts against the source', () => {
  it('tagged export: exact per chunk from the dataset, all matching', async () => {
    const t = setup({ delivery: 'export', export: { kind: 'search', datasetId: 'target_ds', tag: true } });
    t.cribl.datasets.set('target_ds', { id: 'target_ds', rows: new Map() });
    t.cribl.planner = () => ({ final: 'completed', count: 40 });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => x.status !== 'running', VERIFY_INTERVAL_MS);
    expect(r.status).toBe('completed');
    expect(r.countCheck).toMatchObject({ state: 'completed', checked: 3, matched: 3, mismatched: [] });
    expect(r.chunks.every((c) => c.check?.source === 40)).toBe(true);
    // Count searches use the plain query over each chunk's own window.
    const counts = [...t.cribl.jobs.values()].filter((j) => isCount(j.query));
    expect(counts).toHaveLength(3);
    expect(counts[0].query).toBe('dataset="logs" | where level="error" | summarize n=count()');
    expect(validateRun(r).find((c) => c.id === 'source-counts')?.state).toBe('pass');
  });

  it('a chunk that wrote fewer events than the source matches is flagged and the run has errors', async () => {
    const t = setup({ delivery: 'export', export: { kind: 'search', datasetId: 'target_ds', tag: true } });
    t.cribl.datasets.set('target_ds', { id: 'target_ds', rows: new Map() });
    t.cribl.planner = (j) => (isCount(j.query) ? { final: 'completed', count: j.earliest === 1_000 ? 45 : 40 } : { final: 'completed', count: 40 });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => x.status !== 'running', VERIFY_INTERVAL_MS);
    expect(r.status).toBe('completed_with_errors');
    expect(r.countCheck).toMatchObject({ mismatched: ['c1'], missing: 5, extra: 0 });
    const v = validateRun(r).find((c) => c.id === 'source-counts')!;
    expect(v.state).toBe('fail');
    expect(v.detail).toMatch(/1 of 3 checked chunks differs from the source: 5 events missing/);
    expect(r.log.some((l) => l.chunkId === 'c1' && /Source has 45 events; 40 in the dataset/.test(l.message))).toBe(true);
  });

  it('Lake: checks before sending, and a mismatch stops auto-send', async () => {
    const t = setup({ delivery: 'lake', lake, send: { group: 'default', tee: false } });
    t.cribl.planner = (j) => (isCount(j.query) ? { final: 'completed', count: 101 } : { final: 'completed', count: 100 });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => x.status !== 'running', VERIFY_INTERVAL_MS);
    expect(r.status).toBe('waiting_to_send');
    expect(r.cache?.sendRequested).toBeFalsy();
    expect(r.log.some((l) => /Auto-send skipped because some chunks differ/.test(l.message))).toBe(true);
    expect([...t.cribl.jobs.values()].some((j) => /\| send/.test(j.query))).toBe(false);
  });

  it('Lake: matching counts auto-send as before', async () => {
    const t = setup({ delivery: 'lake', lake, send: { group: 'default', tee: false } });
    t.cribl.planner = () => ({ final: 'completed', count: 100 });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => x.status === 'completed' || x.status === 'completed_with_errors', VERIFY_INTERVAL_MS);
    expect(r.status).toBe('completed');
    expect(r.countCheck?.matched).toBe(3);
  });

  it('direct: compares with what was sent; off by default', async () => {
    const t = setup({ delivery: 'direct', send: { group: 'default', tee: false } });
    t.cribl.planner = (j) => (isCount(j.query) ? { final: 'completed', count: 7 } : { final: 'completed', sent: 7 });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => x.status !== 'running');
    expect(r.status).toBe('completed');
    expect(r.countCheck?.matched).toBe(3);

    const off = setup({ verifyCounts: false });
    await off.store.saveRun(off.run);
    const r2 = await off.until((x) => x.status !== 'running');
    expect(r2.countCheck).toBeUndefined();
    expect([...off.cribl.jobs.values()].some((j) => isCount(j.query))).toBe(false);
    expect(validateRun(r2).find((c) => c.id === 'source-counts')?.state).toBe('unknown');
  });

  it('a failing count search is retried, then reported without blocking the run', async () => {
    const t = setup({ latest: 1_000 + 86_400 });
    t.cribl.planner = (j) => (isCount(j.query) ? { final: 'failed', reason: 'boom' } : { final: 'completed', count: 3 });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => x.status !== 'running');
    expect(r.status).toBe('completed_with_errors');
    expect(r.chunks[0].check).toMatchObject({ tries: 3, error: 'boom' });
    expect(r.countCheck?.state).toBe('failed');
    expect(validateRun(r).find((c) => c.id === 'source-counts')?.state).toBe('warn');
  });

  it('Retry clears the check so it runs again', async () => {
    const t = setup({ latest: 1_000 + 86_400, retries: 0 });
    let first = true;
    t.cribl.planner = (j) => {
      if (!isCount(j.query) && first) {
        first = false;
        return { final: 'failed', reason: 'flaky' };
      }
      return { final: 'completed', count: 3 };
    };
    await t.store.saveRun(t.run);
    const failed = await t.until((x) => x.status !== 'running');
    expect(failed.countCheck).toBeUndefined(); // failed chunks: no check
    await t.store.queueCommand({ id: 'k', runId: 'r1', type: 'retryFailed', at: 1 });
    await t.store.saveRun({ ...failed, status: 'running' }, { wasActive: false });
    const r = await t.until((x) => x.status !== 'running');
    expect(r.status).toBe('completed');
    expect(r.countCheck?.matched).toBe(1);
  });
});

describe('pure parts', () => {
  it('count query and the AI spec flag', () => {
    expect(sourceCountQuery('dataset="a" | ')).toBe('dataset="a" | summarize n=count()');
    const { config: c } = configFromSpec({ query: 'dataset="a"', earliest: '-1d', chunk: '1h', verifyCounts: true }, DEFAULT_SETTINGS, { runId: 'x', nowSec: 100_000 });
    expect(c?.verifyCounts).toBe(true);
  });

  it('untagged export counts are compared as reported; minimums are not compared', () => {
    const run = { config: config({ delivery: 'export', export: { kind: 'lake', datasetId: 'd', tag: false } }) };
    const chunks = [
      { id: 'c1', earliest: 0, latest: 1, status: 'completed' as const, attempts: 1, eventCount: 5, check: { source: 5 } },
      { id: 'c2', earliest: 1, latest: 2, status: 'completed' as const, attempts: 1, eventCount: 5, countIsMinimum: true, check: { source: 9 } },
      { id: 'c3', earliest: 2, latest: 3, status: 'completed' as const, attempts: 2, eventCount: 12, check: { source: 6 } },
    ];
    const cc = compareCounts(run, chunks);
    expect(cc).toMatchObject({ checked: 2, matched: 1, mismatched: ['c3'], extra: 6, unknown: 1 });
    expect(describeCheck(cc)).toMatch(/retried attempt was delivered twice/);
  });
});

describe('late recount', () => {
  const lateCfg = { verifyCounts: false, delivery: 'search' as const, lateRecountMinutes: 10 };

  it('counts each chunk again after the wait and reports the windows that gained events, without resending', async () => {
    const t = setup(lateCfg);
    let late = false;
    t.cribl.planner = (j) => ({ final: 'completed', count: isCount(j.query) && late && j.earliest === 1_000 ? 13 : 10 });
    await t.store.saveRun(t.run);
    const done = await t.until((x) => x.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.lateCheck).toMatchObject({ state: 'pending' });
    expect(done.lateCheck!.dueAt).toBe(done.finishedAt! + 10 * 60_000);
    const searches = [...t.cribl.jobs.values()].filter((j) => !isCount(j.query)).length;
    late = true;
    const r = await t.until((x) => x.lateCheck?.state === 'completed', 60_000, 30);
    expect(r.status).toBe('completed');
    expect(r.lateCheck).toMatchObject({ checked: 3, lateEvents: 3, grew: [{ id: done.chunks.find((c) => c.earliest === 1_000)!.id, before: 10, after: 13 }] });
    expect(r.lateCheck!.startedAt!).toBeGreaterThanOrEqual(done.lateCheck!.dueAt);
    expect([...t.cribl.jobs.values()].filter((j) => !isCount(j.query))).toHaveLength(searches); // nothing re-run
    expect(validateRun(r).find((c) => c.id === 'late-data')).toMatchObject({ state: 'fail' });
    expect(r.log.some((l) => /Late recount: 1 of 3 chunks gained 3 events/.test(l.message))).toBe(true);
  });

  it('no late data passes; Retry clears the recount so it runs again', async () => {
    const t = setup(lateCfg);
    await t.store.saveRun(t.run);
    const r = await t.until((x) => x.lateCheck?.state === 'completed', 60_000, 40);
    expect(r.lateCheck).toMatchObject({ checked: 3, grew: [], lateEvents: 0 });
    expect(validateRun(r).find((c) => c.id === 'late-data')?.state).toBe('pass');
    const again = await applyCommand(r, { id: 'c1', runId: 'r1', type: 'retry', at: 1 }, { api: {} as never, now: () => 1, engine: 'browser' });
    expect(again.lateCheck).toBeUndefined();
    expect(again.chunks.some((c) => c.late)).toBe(false);
  });

  it('on the backend the run waits idle and is woken by the schedule check, at no cost per tick', async () => {
    const { fireDueSchedules } = await import('../shared/scheduler.ts');
    const cribl = new FakeCribl();
    const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
    const api = new CriblApi(f, '/api/v1');
    const store = new RunStore(new KvStore(f, '/api/v1'));
    let clock = 1_700_000_000_000;
    await store.saveRun(createRun(config(lateCfg), 'backend', 'r1', clock));
    let r: Run | undefined;
    for (let i = 0; i < 100 && r?.status !== 'completed'; i++, clock += 5_000) r = await driveRun('r1', { api, store, engine: 'backend', now: () => clock });
    expect(r!.lateCheck?.state).toBe('pending');
    expect(await store.activeRunIds('backend')).toEqual([]);
    const wake = [...cribl.kv.keys()].filter((k) => k.startsWith('schedules/next/late~r1/'));
    expect(wake).toHaveLength(1);
    // Not due yet: nothing happens.
    await fireDueSchedules(store, { now: clock, holder: 'h', leaseMs: 60_000, canSpend: () => true });
    expect(await store.activeRunIds('backend')).toEqual([]);
    clock = r!.lateCheck!.dueAt + 1_000;
    await fireDueSchedules(store, { now: clock, holder: 'h', leaseMs: 60_000, canSpend: () => true });
    expect(await store.activeRunIds('backend')).toEqual(['r1']);
    expect([...cribl.kv.keys()].some((k) => k.startsWith('schedules/next/late~'))).toBe(false);
    for (let i = 0; i < 30 && r?.lateCheck?.state !== 'completed'; i++, clock += 60_000) r = await driveRun('r1', { api, store, engine: 'backend', now: () => clock });
    expect(r!.lateCheck).toMatchObject({ state: 'completed', checked: 3 });
    expect(await store.activeRunIds('backend')).toEqual([]);
  });
});
