// Retry, cancel, command and marker robustness, and result accuracy (1.0.2 audit fixes).
import { describe, expect, it } from 'vitest';
import { ApiError, CallBudget, CriblApi, retryAfterMs } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { CREATE_RETRY_MS, VERIFY_INTERVAL_MS, isQueueFull, isTransient, retrySafe } from '../shared/engine.ts';
import { finalSendQuery } from '../shared/query.ts';
import { createPartRuns, createRun, splitIntoParts } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import type { EngineKind, Run, RunConfig } from '../shared/types.ts';
import { validateRun } from '../shared/validate.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

type Fetch = (u: string, i?: RequestInit) => Promise<Response>;

function setup(cfg: Partial<RunConfig> = {}, engine: EngineKind = 'browser') {
  const cribl = new FakeCribl();
  /** Tests replace this to inject failures in front of the fake. */
  let wrap: (next: Fetch) => Fetch = (next) => next;
  const f: Fetch = (u, i) => wrap((uu, ii) => cribl.fetch(uu, ii))(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const advance = (ms: number) => (clock += ms);
  const run = createRun(config(cfg), engine, 'r1', clock);
  const drive = () => driveRun('r1', { api, store, engine, now });
  const until = async (pred: (r: Run) => boolean, stepMs = 5_000, max = 400) => {
    let r: Run | undefined;
    for (let i = 0; i < max; i++) {
      r = await drive();
      if (r && pred(r)) return r;
      advance(stepMs);
    }
    throw new Error(`condition not met; last status ${r?.status}`);
  };
  const setWrap = (w: (next: Fetch) => Fetch) => (wrap = w);
  return { cribl, api, store, run, drive, until, advance, now, setWrap };
}

const res = (status: number, body: unknown = { message: `HTTP ${status}` }) => new Response(JSON.stringify(body), { status });
const lake = { lakeId: 'default', datasetId: 'SearchChunker2_Cache_r1', retentionDays: 7, exportClause: 'export to lake {dataset}', deleteAfterSend: true, autoSend: false };
const ended = (r: Run) => r.status !== 'running';

describe('Lake attempt tags are never reused', () => {
  it('Retry after a failed attempt counts and sends only the new attempt', async () => {
    const t = setup({ delivery: 'lake', lake, send: { group: 'default', tee: false }, retries: 0 });
    t.cribl.datasets.set(lake.datasetId, { id: lake.datasetId, rows: new Map() });
    let first = true;
    t.cribl.planner = (j) => {
      if (j.earliest === 1_000 && first) {
        first = false;
        return { final: 'failed', reason: 'worker lost', partial: 40 };
      }
      return { final: 'completed', count: 100 };
    };
    await t.store.saveRun(t.run);
    const failed = await t.until(ended, VERIFY_INTERVAL_MS);
    expect(failed.status).toBe('completed_with_errors');
    expect(failed.chunks[0].cacheTag).toBe('r1-c1-1');

    await t.store.queueCommand({ id: 'k1', runId: 'r1', type: 'retry', at: t.now() });
    await t.store.saveRun({ ...failed, status: 'running' }, { wasActive: false }); // marker so the engine picks it up
    const ready = await t.until((r) => r.status === 'waiting_to_send' || r.status === 'completed_with_errors', VERIFY_INTERVAL_MS);
    expect(ready.status).toBe('waiting_to_send');
    expect(ready.chunks[0].cacheTag).toBe('r1-c1-2');
    expect(ready.chunks[0].tries).toBe(2);
    expect(ready.cache?.verifyCount).toBe(300); // not 340: the failed attempt's 40 are not counted
    expect(finalSendQuery(lake.datasetId, ready.chunks.map((c) => c.cacheTag!), { group: 'default', tee: false })).not.toContain('"r1-c1-1"');
  });

  it('validation still sees a chunk retried by the user', async () => {
    const t = setup({ delivery: 'export', export: { kind: 'lake', datasetId: 'target_ds', lakeId: 'default', tag: false }, retries: 0 });
    let first = true;
    t.cribl.planner = (j) => {
      if (j.earliest === 1_000 && first) {
        first = false;
        return { final: 'failed', reason: 'boom' };
      }
      return { final: 'completed', count: 10 };
    };
    await t.store.saveRun(t.run);
    const failed = await t.until(ended);
    await t.store.queueCommand({ id: 'k1', runId: 'r1', type: 'retryFailed', at: t.now() });
    await t.store.saveRun({ ...failed, status: 'running' }, { wasActive: false });
    const done = await t.until(ended);
    expect(done.status).toBe('completed');
    expect(validateRun(done).find((c) => c.id === 'duplicates')?.state).toBe('warn');
  });
});

describe('no automatic relaunch after an unclear failure for deliveries that write', () => {
  it('direct: a job that failed after sending some events is not retried; one that sent nothing is', async () => {
    const t = setup({ delivery: 'direct', send: { group: 'default', tee: false }, latest: 1_000 + 2 * 86_400, retries: 2 });
    t.cribl.planner = (j) => (j.earliest === 1_000 ? { final: 'failed', reason: 'worker lost', sent: 5 } : { final: 'failed', reason: 'parse', sent: 0 });
    await t.store.saveRun(t.run);
    const done = await t.until(ended);
    const [c1, c2] = done.chunks;
    expect(c1).toMatchObject({ status: 'failed', attempts: 1 });
    expect(c1.error).toMatch(/not run again automatically/);
    expect(c2).toMatchObject({ status: 'failed', attempts: 3 }); // retried: nothing was delivered
  });

  it('direct: a job that vanished (404) is not relaunched', async () => {
    const t = setup({ delivery: 'direct', send: { group: 'default', tee: false }, latest: 1_000 + 86_400, retries: 2 });
    t.cribl.planner = () => ({ polls: 5, final: 'completed', sent: 3 });
    await t.store.saveRun(t.run);
    await t.drive(); // launches
    t.cribl.jobs.clear();
    const done = await t.until(ended);
    expect(done.chunks[0]).toMatchObject({ status: 'failed', attempts: 1 });
    expect(t.cribl.calls.filter((c) => c === 'POST /m/default_search/search/jobs').length).toBe(1);
  });

  it('direct: a 502 on job creation is not retried (the search may have started)', async () => {
    const t = setup({ delivery: 'direct', send: { group: 'default', tee: false }, latest: 1_000 + 86_400, retries: 2 });
    let once = true;
    t.setWrap((next) => async (u, i) => {
      if (once && u.endsWith('/search/jobs') && i?.method === 'POST') {
        once = false;
        return res(502);
      }
      return next(u, i);
    });
    await t.store.saveRun(t.run);
    const done = await t.until(ended);
    expect(done.chunks[0].status).toBe('failed');
    expect(done.chunks[0].error).toMatch(/may have started/);
  });

  it('search-only and tagged exports may retry; direct and untagged exports may not', () => {
    const r = (c: Partial<RunConfig>) => createRun(config(c), 'browser', 'x', 0);
    expect(retrySafe(r({ delivery: 'search' }))).toBe(true);
    expect(retrySafe(r({ delivery: 'lake', lake }))).toBe(true);
    expect(retrySafe(r({ delivery: 'export', export: { kind: 'lake', datasetId: 'd', tag: true } }))).toBe(true);
    expect(retrySafe(r({ delivery: 'export', export: { kind: 'lake', datasetId: 'd', tag: false } }))).toBe(false);
    expect(retrySafe(r({ delivery: 'direct', send: { group: 'default', tee: false } }))).toBe(false);
  });
});

describe('Cribl throttling', () => {
  it('a job canceled because the search queue was full is retried without using an attempt', async () => {
    const t = setup({ latest: 1_000 + 86_400, retries: 0 });
    t.cribl.planner = (_j, nth) => (nth === 1 ? { final: 'canceled', reason: 'Search queue limit reached (max: 5)' } : { final: 'completed', count: 9 });
    await t.store.saveRun(t.run);
    const done = await t.until(ended);
    expect(done.status).toBe('completed');
    expect(done.chunks[0]).toMatchObject({ status: 'completed', attempts: 1, eventCount: 9 });
    expect(done.log.some((l) => /queue limit reached/.test(l.message))).toBe(true);
  });

  it('isQueueFull, Retry-After and transient errors', () => {
    expect(isQueueFull('Search queue limit reached (max: 20)')).toBe(true);
    expect(isQueueFull('The search was canceled by admin')).toBe(false);
    expect(retryAfterMs('30')).toBe(30_000);
    expect(retryAfterMs(new Date(10_000).toUTCString(), 0)).toBe(10_000);
    expect(retryAfterMs(null)).toBeUndefined();
    expect(isTransient(new ApiError(503, 'x'))).toBe(true);
    expect(isTransient(new ApiError(409, 'x'))).toBe(false);
    expect(isTransient(new TypeError('fetch failed'))).toBe(true);
    expect(isTransient(new Error('A dataset with that name exists'))).toBe(false);
  });
});

describe('cancels that fail are retried', () => {
  it('Stop keeps a failed cancel and retries it on later steps, even though the run is stopped', async () => {
    const t = setup({ delivery: 'direct', send: { group: 'default', tee: false }, latest: 1_000 + 86_400 });
    t.cribl.planner = () => ({ polls: 50, final: 'completed', sent: 1 });
    await t.store.saveRun(t.run);
    await t.drive();
    let failCancels = 2;
    t.setWrap((next) => async (u, i) => (u.endsWith('/cancel') && failCancels-- > 0 ? res(500) : next(u, i)));
    await t.store.queueCommand({ id: 'k1', runId: 'r1', type: 'stop', at: t.now() });
    const stopped = (await t.drive())!;
    expect(stopped.status).toBe('canceled');
    expect(stopped.pendingCancels).toEqual(['job1']);
    expect(await t.store.activeRunIds('browser')).toEqual(['r1']); // still driven, to finish the cancel
    t.advance(5_000);
    await t.drive(); // second failure
    t.advance(5_000);
    const after = (await t.drive())!;
    expect(after.pendingCancels).toBeUndefined();
    expect(t.cribl.jobs.get('job1')?.canceled).toBe(true);
    expect(await t.store.activeRunIds('browser')).toEqual([]);
  });
});

describe('send is never started twice', () => {
  it('a second Send while sending is ignored', async () => {
    const t = setup({ delivery: 'lake', lake, send: { group: 'default', tee: false } });
    t.cribl.planner = () => ({ final: 'completed', count: 10 });
    await t.store.saveRun(t.run);
    await t.until((r) => r.status === 'waiting_to_send', VERIFY_INTERVAL_MS);
    // Keep the final send running.
    t.setWrap((next) => async (u, i) => {
      const m = u.match(/search\/jobs\/([^/]+)\/status$/);
      if (m && /\| send/.test(t.cribl.jobs.get(m[1])?.query ?? '')) return new Response(JSON.stringify({ items: [{ status: 'running' }] }));
      return next(u, i);
    });
    await t.store.queueCommand({ id: 's1', runId: 'r1', type: 'send', at: t.now() });
    await t.drive();
    t.advance(1_000);
    await t.drive();
    await t.store.queueCommand({ id: 's2', runId: 'r1', type: 'send', at: t.now() });
    const r = (await t.drive())!;
    expect(r.cache?.send).toBe('running');
    expect([...t.cribl.jobs.values()].filter((j) => /\| send/.test(j.query)).length).toBe(1);
    expect(r.log.some((l) => /already under way/.test(l.message))).toBe(true);
  });
});

describe('Lake verify accuracy', () => {
  it('never auto-sends (and deletes) an empty cache', async () => {
    const t = setup({ delivery: 'lake', lake: { ...lake, autoSend: true }, send: { group: 'default', tee: false } });
    t.cribl.planner = () => ({ final: 'completed', count: 0 });
    await t.store.saveRun(t.run);
    const r = await t.until(ended, VERIFY_INTERVAL_MS);
    expect(r.status).toBe('waiting_to_send');
    expect(r.cache?.sendRequested).toBeFalsy();
    expect(r.log.some((l) => /Auto-send skipped/.test(l.message))).toBe(true);
  });

  it('does not settle while the cache shows fewer events than the exports wrote', async () => {
    const t = setup({ delivery: 'lake', lake, send: { group: 'default', tee: false }, latest: 1_000 + 86_400 });
    t.cribl.planner = () => ({ final: 'completed', count: 100 });
    // The export reported 150 written but only 100 are searchable.
    t.api.exportStats = async () => ({ sent: 150, dropped: 0 });
    await t.store.saveRun(t.run);
    const r = await t.until(ended, VERIFY_INTERVAL_MS, 2000);
    expect(r.status).toBe('completed_with_errors');
    expect(r.cache?.verify).toBe('failed');
    expect(r.cache?.error).toMatch(/50 fewer events/);
  });

  it('split-into-parts Lake runs each get their own cache dataset', () => {
    const cfg = config({ delivery: 'lake', lake, latest: 1_000 + 10 * 86_400 });
    const parts = createPartRuns(splitIntoParts(cfg, 4), 'backend', 1_700_000_000_000);
    const ids = parts.map((p) => p.config.lake!.datasetId);
    expect(new Set(ids).size).toBe(parts.length);
    parts.forEach((p) => expect(p.config.lake!.datasetId).toContain(p.id));
  });

  it('the final send carries the results limit', () => {
    expect(finalSendQuery('DS', ['a'], { group: 'default', tee: false }, 2_000_000)).toMatch(/^set max_results_per_search=2000000; cribl dataset="DS"/);
  });
});

describe('create steps ride out transient errors', () => {
  it('a 503 creating the cache dataset is retried, not a failed run', async () => {
    const t = setup({ delivery: 'lake', lake, send: { group: 'default', tee: false }, latest: 1_000 + 86_400 });
    let n = 2;
    t.setWrap((next) => async (u, i) => (u.includes('/lakes/default/datasets') && i?.method === 'POST' && n-- > 0 ? res(503) : next(u, i)));
    await t.store.saveRun(t.run);
    const r = await t.until(ended, 30_000);
    expect(r.status).toBe('waiting_to_send');
    expect(r.cache?.create).toBe('completed');
  });

  it('gives up after CREATE_RETRY_MS and alerts', async () => {
    const t = setup({ delivery: 'lake', lake, send: { group: 'default', tee: false }, alert: { on: 'failure' } });
    t.setWrap((next) => async (u, i) => (u.includes('/lakes/default/datasets') && i?.method === 'POST' ? res(503) : next(u, i)));
    await t.store.saveRun(t.run);
    const r = await t.until(ended, 60_000, 100);
    expect(r.status).toBe('failed');
    expect(r.alerted).toBeDefined(); // the alert is not skipped by the early return
    expect(r.finishedAt! - t.run.createdAt).toBeGreaterThan(CREATE_RETRY_MS);
  });

  it('a stopped run alerts when alerts are on for every finish', async () => {
    const t = setup({ alert: { on: 'always' } });
    t.cribl.planner = () => ({ polls: 50, final: 'completed', count: 1 });
    await t.store.saveRun(t.run);
    await t.drive();
    await t.store.queueCommand({ id: 'k1', runId: 'r1', type: 'stop', at: t.now() });
    const r = (await t.drive())!;
    expect(r.status).toBe('canceled');
    expect(r.alerted).toBeDefined();
  });
});

describe('Retry keeps skipped steps skipped', () => {
  it('an untagged export does not invent a verify step', async () => {
    const t = setup({ delivery: 'export', export: { kind: 'lake', datasetId: 'target_ds', lakeId: 'default', tag: false }, retries: 0 });
    t.cribl.planner = (j) => (j.earliest === 1_000 ? { final: 'failed', reason: 'boom' } : { final: 'completed', count: 10 });
    await t.store.saveRun(t.run);
    const failed = await t.until(ended);
    await t.store.queueCommand({ id: 'k1', runId: 'r1', type: 'retry', at: t.now() });
    await t.store.saveRun({ ...failed, status: 'running' }, { wasActive: false });
    const r = (await t.drive())!;
    expect(r.cache?.verify).toBe('skipped');
  });
});

describe('KV writes that fail part-way', () => {
  it('a command is kept when the run could not be saved', async () => {
    const t = setup({ latest: 1_000 + 86_400 });
    t.cribl.planner = () => ({ polls: 50, final: 'completed', count: 1 });
    await t.store.saveRun(t.run);
    await t.drive();
    await t.store.queueCommand({ id: 'k1', runId: 'r1', type: 'pause', at: t.now() });
    t.setWrap((next) => async (u, i) => (u.includes('/kvstore/runs%2Fdoc%2Fr1') || u.includes('/kvstore/runs/doc/r1')) && i?.method === 'PUT' ? res(500) : next(u, i));
    await expect(t.drive()).rejects.toThrow();
    expect([...t.cribl.kv.keys()].some((k) => k.startsWith('cmd/r1/'))).toBe(true);
    t.setWrap((next) => next);
    const r = (await t.drive())!;
    expect(r.status).toBe('paused');
    expect([...t.cribl.kv.keys()].some((k) => k.startsWith('cmd/r1/'))).toBe(false);
  });

  it('a run that becomes active gets its marker before its summary', async () => {
    const t = setup();
    t.setWrap((next) => async (u, i) => (decodeURIComponent(u).includes('runs/sum/') && i?.method === 'PUT' ? res(500) : next(u, i)));
    await expect(t.store.saveRun(t.run)).rejects.toThrow();
    expect(await t.store.activeRunIds('browser')).toEqual(['r1']);
  });

  it('a leftover marker on an idle run is removed', async () => {
    const t = setup();
    await t.store.saveRun({ ...t.run, status: 'completed' });
    await t.store.kv.put('active/browser/r1', 1);
    await t.drive();
    expect(await t.store.activeRunIds('browser')).toEqual([]);
  });

  it("a failed read of the previous part doesn't start the next part early", async () => {
    const t = setup();
    await t.store.saveRun({ ...t.run, after: 'r0' });
    t.setWrap((next) => async (u, i) => (decodeURIComponent(u).endsWith('runs/doc/r0') ? res(500) : next(u, i)));
    const r = (await t.drive())!;
    expect(r.chunks.every((c) => c.attempts === 0)).toBe(true);
    expect(t.cribl.jobs.size).toBe(0);
  });

  it('a schedule keeps a marker when its save fails part-way', async () => {
    const t = setup();
    const s = { id: 'sc1', name: 'x', enabled: true, mode: 'repeat' as const, config: config(), startAt: 100, every: { amount: 1, unit: 'days' as const }, nextAt: 200, runIds: [], createdAt: 0, updatedAt: 0 };
    t.setWrap((next) => async (u, i) => (decodeURIComponent(u).includes('schedules/doc/') && i?.method === 'PUT' ? res(500) : next(u, i)));
    await expect(t.store.saveSchedule({ ...s, nextAt: 300 }, { nextAt: 200, enabled: true })).rejects.toThrow();
    expect([...t.cribl.kv.keys()].filter((k) => k.startsWith('schedules/next/sc1/'))).toHaveLength(1);
    // The stale-marker branch writes the right marker back.
    t.setWrap((next) => next);
    await t.store.kv.put('schedules/doc/sc1', { ...s, nextAt: 300 });
    await t.store.ensureScheduleMarker({ ...s, nextAt: 300 });
    expect((await t.store.dueSchedules(400)).map((d) => d.at)).toContain(300);
  });
});

describe('agent call budget', () => {
  it('a hard budget refuses calls past the limit', () => {
    const b = new CallBudget(2, { hard: true });
    b.take();
    b.take();
    expect(() => b.take()).toThrow(/2 Cribl API calls/);
    const soft = new CallBudget(1);
    soft.take();
    expect(() => soft.take()).not.toThrow();
  });
});
