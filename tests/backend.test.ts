import { afterEach, describe, expect, it, vi } from 'vitest';
import { onRequest } from '../backend/engine.ts';
import { CALL_BUDGET_PER_TICK } from '../backend/env.ts';
import { createRun } from '../shared/runs.ts';
import { scheduledRunId } from '../shared/schedules.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const ctx = { appId: 'search-splitter', invocationId: 'inv-1' };

async function tick(body: unknown = { scheduleId: 'engine-tick', scheduledFor: new Date().toISOString() }) {
  const p = onRequest(new Request('https://leader.test/endpoints/engine', { method: 'POST', body: JSON.stringify(body) }), ctx);
  // Let the handler's internal sleeps elapse instantly.
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(10_000);
  return (await p).json();
}

describe('backend engine endpoint', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('answers the capability probe', async () => {
    const res = await onRequest(new Request('https://leader.test/endpoints/engine'), ctx);
    expect(await res.json()).toMatchObject({ ok: true, app: 'search-splitter' });
  });

  it('is cheap when idle', async () => {
    const cribl = new FakeCribl();
    vi.stubGlobal('fetch', cribl.fetch);
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 6, 12, 3));
    // One list for due schedules, one for active runs.
    expect(await tick()).toMatchObject({ idle: true, calls: 2 });
  });

  it('checks for idle alert searches every 10 minutes, within the call budget', async () => {
    const cribl = new FakeCribl();
    vi.stubGlobal('fetch', cribl.fetch);
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 6, 12, 10));
    // Plus one list of saved searches, one of alert markers and one of searches it may not delete.
    expect(await tick()).toMatchObject({ idle: true, calls: 5 });
  });

  it('drives a server-side run to completion across cron ticks with no browser', async () => {
    const cribl = new FakeCribl();
    cribl.planner = () => ({ polls: 1, final: 'completed', count: 3 });
    vi.stubGlobal('fetch', cribl.fetch);
    vi.useFakeTimers();
    // A cleanup minute, so the alert search check shares the budget with the run.
    vi.setSystemTime(Date.UTC(2026, 11, 6, 12, 0));
    const store = new RunStore(new KvStore(cribl.fetch, '/api/v1'));
    await store.saveRun(createRun(config({ latest: 1_000 + 10 * 86_400, concurrency: 3 }), 'backend', 'r1', Date.now()));

    let last: { calls: number } | undefined;
    for (let i = 0; i < 10; i++) {
      last = await tick();
      expect(last!.calls).toBeLessThanOrEqual(CALL_BUDGET_PER_TICK);
      const run = await store.getRun('r1');
      if (run?.status !== 'running') break;
    }
    const run = await store.getRun('r1');
    expect(run?.status).toBe('completed');
    expect(run?.heartbeat?.by).toBe('backend');
    expect(run?.chunks.every((c) => c.eventCount === 3)).toBe(true);
    expect(cribl.maxConcurrentRunning).toBeLessThanOrEqual(3);
    // Lease released, marker gone.
    expect([...cribl.kv.keys()].filter((k) => k.startsWith('lease/') || k.startsWith('active/'))).toEqual([]);
  });

  it('skips when another tick holds the lease', async () => {
    const cribl = new FakeCribl();
    vi.stubGlobal('fetch', cribl.fetch);
    vi.useFakeTimers();
    const store = new RunStore(new KvStore(cribl.fetch, '/api/v1'));
    await store.saveRun(createRun(config(), 'backend', 'r1', Date.now()));
    await store.acquireLease('backend', 'someone-else', 60_000);
    expect(await tick()).toMatchObject({ skipped: 'another tick is running' });
  });

  it('starts a due schedule and drives its run in the same tick, within the call budget', async () => {
    const cribl = new FakeCribl();
    cribl.planner = () => ({ polls: 1, final: 'completed', count: 5 });
    vi.stubGlobal('fetch', cribl.fetch);
    vi.useFakeTimers();
    const store = new RunStore(new KvStore(cribl.fetch, '/api/v1'));
    const at = Math.floor(Date.now() / 1000) - 30;
    await store.saveSchedule({
      id: 'nightly', name: 'Nightly', enabled: true, mode: 'repeat', config: config({ chunkSeconds: 3600 }),
      startAt: at, nextAt: at, every: { amount: 6, unit: 'hours' }, lagSeconds: 600, runIds: [], createdAt: 1, updatedAt: 1,
    });
    const first = await tick();
    const id = scheduledRunId('nightly', at);
    expect(first.scheduled).toEqual([id]);
    expect(first.calls).toBeLessThanOrEqual(CALL_BUDGET_PER_TICK);
    for (let i = 0; i < 10 && (await store.getRun(id))?.status === 'running'; i++) await tick();
    const run = await store.getRun(id);
    expect(run?.status).toBe('completed');
    expect(run?.chunks.length).toBe(6);
    expect(run?.createdBy).toBe('schedule "Nightly"');
    expect((await store.getSchedule('nightly'))?.nextAt).toBe(at + 6 * 3600);
  });

  it('runs N searches at a time on the server-side engine, within its 25 calls a minute (seen live: 3 at a time ran 1)', async () => {
    const cribl = new FakeCribl();
    // Each search finishes within about a minute, as in the report.
    cribl.planner = () => ({ polls: 2, final: 'completed', count: 1900 });
    vi.stubGlobal('fetch', cribl.fetch);
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 6, 12, 1));
    const store = new RunStore(new KvStore(cribl.fetch, '/api/v1'));
    await store.saveRun(createRun(config({ earliest: 0, latest: 600, chunkSeconds: 60, concurrency: 3, launchGapSeconds: 10, stallMinutes: 15, retries: 2 }), 'backend', 'r1', Date.now()));
    const peaks: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await tick();
      expect(res.calls).toBeLessThanOrEqual(CALL_BUDGET_PER_TICK);
      const r = (await store.getRun('r1'))!;
      peaks.push(r.chunks.filter((c) => c.status === 'running').length);
      if (r.status !== 'running') break;
    }
    expect(peaks[0]).toBe(3);
    expect(Math.max(...peaks.slice(0, 3))).toBe(3);
  });

  it('cancels and deletes the app\'s own searches for the browser, and refuses anyone else\'s', async () => {
    const cribl = new FakeCribl();
    cribl.planner = () => ({ polls: 50, final: 'completed', count: 1 });
    vi.stubGlobal('fetch', cribl.fetch);
    const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
    const { CriblApi } = await import('../shared/api.ts');
    const id = await new CriblApi(f, '/api/v1').createJob('dataset="logs"', 0, 100);
    cribl.otherJobs = [{ id: 'theirs_1', query: 'dataset="x"', status: 'running', user: 'bob', appId: 'another-app' }];
    const call = async (body: unknown) => (await onRequest(new Request('https://leader.test/endpoints/engine', { method: 'POST', body: JSON.stringify(body) }), ctx)).json();
    const out = await call({ jobAction: 'delete', jobIds: [id, 'theirs_1', 'gone_1', '../etc'] });
    expect(out.results).toEqual([
      expect.objectContaining({ id, done: true, status: 'deleted' }),
      expect.objectContaining({ id: 'theirs_1', done: false, error: 'Not a search this app started.' }),
      expect.objectContaining({ id: 'gone_1', done: true, status: 'gone' }),
    ]);
    expect(cribl.jobs.has(id)).toBe(false);
    expect(cribl.otherJobs[0].status).toBe('running');
  });
});
