import { afterEach, describe, expect, it, vi } from 'vitest';
import { onRequest } from '../backend/engine.ts';
import { ApiStats, classifyPath, HEALTH_ERRORS_KEPT, HEALTH_KEY, nextHealth, waitingReason, type EngineHealth } from '../shared/health.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

describe('engine health', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('classifies every Cribl path the app calls', () => {
    expect(classifyPath('/api/v1/m/default_search/search/jobs/abc/status')).toBe('search');
    expect(classifyPath('/api/v1/m/default/routes/default')).toBe('stream');
    expect(classifyPath('/api/v1/version/commit')).toBe('stream');
    expect(classifyPath('/api/v1/products/stream/groups/default/deploy')).toBe('stream');
    expect(classifyPath('/api/v1/products/lake/lakes/default/datasets')).toBe('lake');
    expect(classifyPath('/api/v1/m/default_search/search/datasets/x')).toBe('lakehouse');
    expect(classifyPath('/api/v1/m/default_search/search/saved/x/notifications')).toBe('alerts');
    expect(classifyPath('/api/v1/kvstore/runs/doc/r1')).toBe('kv');
    expect(classifyPath('/api/v1/ai/q/kql')).toBe('ai');
  });

  it('counts calls, errors and throttling per area, and keeps the last error', async () => {
    const stats = new ApiStats();
    const answers = [200, 429, 500];
    const f = stats.wrap(async () => new Response('', { status: answers.shift() }), () => 42);
    for (let i = 0; i < 3; i++) await f('/api/v1/m/default_search/search/jobs?x=1');
    await expect(stats.wrap(async () => { throw new Error('down'); })('/api/v1/m/default/routes/default')).rejects.toThrow('down');
    expect(stats.byClass.search).toMatchObject({ calls: 3, errors: 2, throttled: 1, last: { status: 500, at: 42, path: '/m/default_search/search/jobs' } });
    expect(stats.byClass.search?.recent?.map((e) => e.status)).toEqual([500, 429]);
    expect(stats.byClass.stream).toMatchObject({ calls: 1, errors: 1, last: { status: 0 } });
  });

  it('keeps the newest errors across ticks, up to a limit', () => {
    let h: EngineHealth | undefined;
    for (let i = 0; i < HEALTH_ERRORS_KEPT + 5; i++) {
      h = nextHealth(h, { at: i, tick: { passes: 1, driven: 1, calls: 1, ms: 1, scheduled: 0 }, api: {}, waiting: [], engineVersion: 2, newErrors: [`e${i}`] });
    }
    expect(h!.errors).toHaveLength(HEALTH_ERRORS_KEPT);
    expect(h!.errors[0].message).toBe(`e${HEALTH_ERRORS_KEPT + 4}`);
  });

  it('says why a run is waiting', () => {
    const run = createRun(config({ concurrency: 4 }), 'backend', 'r1', 0);
    expect(waitingReason(run, 0)).toBeUndefined();
    expect(waitingReason({ ...run, throttle: { limit: 1, at: 0 } }, 0)).toMatch(/running 1 of 4/);
    const s = { key: 'send', group: 'default', marker: 'm', routeId: 'search_splitter_r1_send', outputs: ['devnull'], state: 'pending' as const, cleanup: 'pending' as const };
    expect(waitingReason({ ...run, streamSetup: [{ ...s, awaiting: 'deploy' }] }, 0)).toMatch(/deploy Worker Group default/);
  });

  it('a tick that drives runs writes the health record; an idle tick does not', async () => {
    const cribl = new FakeCribl();
    cribl.planner = () => ({ polls: 1, final: 'completed', count: 3 });
    vi.stubGlobal('fetch', cribl.fetch);
    vi.useFakeTimers();
    const tick = async () => {
      const p = onRequest(new Request('https://leader.test/endpoints/engine', { method: 'POST', body: '{}' }), { appId: 'a' });
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(10_000);
      return (await p).json();
    };
    await tick();
    expect(cribl.kv.has(HEALTH_KEY)).toBe(false);
    const store = new RunStore(new KvStore(cribl.fetch, '/api/v1'));
    await store.saveRun(createRun(config({ latest: 1_000 + 2 * 86_400 }), 'backend', 'r1', Date.now()));
    await tick();
    const h = await store.kv.get<EngineHealth>(HEALTH_KEY);
    expect(h).toMatchObject({ tick: { driven: expect.any(Number) }, waiting: [], errors: [] });
    expect(h!.tick.driven).toBeGreaterThan(0);
    expect(h!.api.search!.calls).toBeGreaterThan(0);
    expect(h!.api.kv!.calls).toBeGreaterThan(0);
  });
});
