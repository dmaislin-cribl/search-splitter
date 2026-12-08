import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { diagnose, diagnosisQuery, FLOW_HOLD_MS, isStalled, recordProgress, slowestChunk, tuneFlow } from '../shared/flow.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import type { Chunk, Run, RunConfig } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

function setup(cfg: Partial<RunConfig> = {}) {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const run = createRun(config(cfg), 'browser', 'r1', clock);
  const drive = () => driveRun('r1', { api, store, engine: 'browser', now: () => clock });
  const until = async (pred: (r: Run) => boolean, stepMs = 60_000, max = 400) => {
    let r: Run | undefined;
    for (let i = 0; i < max; i++) {
      r = await drive();
      if (r && pred(r)) return r;
      clock += stepMs;
    }
    throw new Error(`condition not met; last status ${r?.status}`);
  };
  return { cribl, store, run, drive, until, advance: (ms: number) => (clock += ms), now: () => clock };
}

const done = (r: Run) => r.status !== 'running';

describe('stall detection', () => {
  it('progress that keeps changing is never a stall; frozen counters are, after stallMinutes', () => {
    const c: Chunk = { id: 'c1', earliest: 0, latest: 60, status: 'running', attempts: 1 };
    expect(isStalled(c, 15, 0)).toBe(false); // no metrics read yet
    recordProgress(c, 100, 0, 0);
    recordProgress(c, 200, 0, 10 * 60_000);
    expect(isStalled(c, 15, 20 * 60_000)).toBe(false);
    recordProgress(c, 200, 0, 24 * 60_000);
    expect(isStalled(c, 15, 25 * 60_000)).toBe(true);
    expect(isStalled(c, 0, 25 * 60_000)).toBe(false); // off
  });

  it('a search-only chunk that stops moving is canceled and retried; one that moves is left alone', async () => {
    const t = setup({ latest: 1_000 + 2 * 3600, chunkSeconds: 3600, concurrency: 2, stallMinutes: 5, jobTimeoutMinutes: 600 });
    t.cribl.planner = (_job, nth) => (nth === 1 ? { polls: 10_000, final: 'completed', count: 5, progress: 'stuck' } : { polls: 12, final: 'completed', count: 5, progress: 'moving' });
    await t.store.saveRun(t.run);
    const r = await t.until(done);
    expect(r.status).toBe('completed');
    const stuck = [...t.cribl.jobs.values()].find((j) => j.plan.progress === 'stuck')!;
    expect(stuck.canceled).toBe(true);
    // Only the stuck search was canceled; the moving ones ran past 5 minutes and finished.
    expect([...t.cribl.jobs.values()].filter((j) => j.canceled)).toHaveLength(1);
    expect(r.log.some((l) => /Made no progress for 5 minutes, so its search was canceled/.test(l.message))).toBe(true);
    expect(r.chunks.find((c) => c.stalls === 1)?.status).toBe('completed');
  });

  it('a chunk that stalls twice is split in half', async () => {
    const t = setup({ latest: 1_000 + 3600, chunkSeconds: 3600, concurrency: 1, stallMinutes: 5, jobTimeoutMinutes: 600, minChunkSeconds: 60 });
    t.cribl.planner = (_job, nth) => (nth <= 2 ? { polls: 10_000, final: 'completed', progress: 'stuck' } : { polls: 1, final: 'completed', count: 3 });
    await t.store.saveRun(t.run);
    const r = await t.until(done);
    expect(r.status).toBe('completed');
    expect(r.chunks[0]).toMatchObject({ status: 'split', stalls: 2 });
    expect(r.chunks.filter((c) => c.splitFrom === r.chunks[0].id)).toHaveLength(2);
  });

  it('Direct to Stream after something was sent: canceled but not rerun on its own', async () => {
    const t = setup({ latest: 1_000 + 3600, chunkSeconds: 3600, concurrency: 1, delivery: 'direct', send: { group: 'default', tee: false }, stallMinutes: 5, jobTimeoutMinutes: 600 });
    t.cribl.planner = () => ({ polls: 10_000, final: 'completed', progress: 'stuck' });
    const inner = t.cribl.fetch;
    // The job reports events already sent before it froze.
    t.cribl.fetch = async (u, i) => (u.endsWith('/metrics') ? new Response(JSON.stringify({ metrics: { totalMetrics: { eventsIn: 9 }, sendMetrics: { eventsOut: 4 } } })) : inner(u, i));
    await t.store.saveRun(t.run);
    const r = await t.until(done);
    expect(r.chunks[0].status).toBe('failed');
    expect(r.chunks[0].error).toMatch(/may already have sent some events/);
    expect([...t.cribl.jobs.values()]).toHaveLength(1);
  });

  it('without metrics from Cribl, nothing is called stalled', async () => {
    const t = setup({ latest: 1_000 + 3600, chunkSeconds: 3600, concurrency: 1, stallMinutes: 5, jobTimeoutMinutes: 600 });
    t.cribl.planner = () => ({ polls: 20, final: 'completed', count: 2 });
    await t.store.saveRun(t.run);
    const r = await t.until(done);
    expect(r.status).toBe('completed');
    expect([...t.cribl.jobs.values()].some((j) => j.canceled)).toBe(false);
  });
});

describe('throughput tuning', () => {
  const mk = (n: number, at: number, events: number): Chunk => ({ id: `c${n}`, earliest: n, latest: n + 1, status: 'completed', attempts: 1, eventCount: events, startedAt: at - 60_000, completedAt: at });
  const runWith = (concurrency: number): Run => ({ ...createRun(config({ concurrency, tuneConcurrency: true }), 'browser', 'r1', 0), chunks: [] });

  it('starts at half, climbs while events per minute rise, steps back and holds when they stop', () => {
    const r = runWith(4);
    let now = 0;
    expect(tuneFlow(r, now, true)).toMatchObject({ limit: 2 });
    // 5 minutes at 2: 1000 events/minute.
    r.chunks.push(mk(1, 1, 2500), mk(2, 2, 2500));
    now += 5 * 60_000;
    expect(tuneFlow(r, now, true).limit).toBe(3);
    // At 3: 2000/minute, a clear gain.
    r.chunks.push(mk(3, now + 1, 5000), mk(4, now + 2, 5000));
    now += 5 * 60_000;
    expect(tuneFlow(r, now, true).limit).toBe(4);
    // At 4: 2050/minute, under 10% more than 3: step back to 3 and hold.
    r.chunks.push(mk(5, now + 1, 5125), mk(6, now + 2, 5125));
    now += 5 * 60_000;
    const back = tuneFlow(r, now, true);
    expect(back.limit).toBe(3);
    expect(back.message).toMatch(/looks saturated/);
    // During the hold it stays at 3, then tries 4 again.
    r.chunks.push(mk(7, now + 1, 5000), mk(8, now + 2, 5000));
    now += 5 * 60_000;
    expect(tuneFlow(r, now, true).limit).toBe(3);
    now += FLOW_HOLD_MS;
    r.chunks.push(mk(9, now - 2, 5000), mk(10, now - 1, 5000));
    expect(tuneFlow(r, now, true)).toMatchObject({ limit: 4, message: expect.stringMatching(/trying 4/) });
  });

  it('is off for older runs, never exceeds the run setting, and waits while nothing is pending', () => {
    const old = { ...runWith(4), config: { ...runWith(4).config, tuneConcurrency: undefined } };
    expect(tuneFlow(old, 0, true)).toEqual({ limit: 4 });
    const r = runWith(3);
    tuneFlow(r, 0, true);
    r.flow!.limit = 9;
    expect(tuneFlow(r, 1, true).limit).toBe(3);
    r.chunks.push(mk(1, 2, 100), mk(2, 3, 100));
    expect(tuneFlow(r, 60 * 60_000, false).limit).toBe(3); // nothing pending: no change
  });

  it('the engine honours the tuned limit and the launch gap', async () => {
    const t = setup({ latest: 1_000 + 8 * 3600, chunkSeconds: 3600, concurrency: 4, tuneConcurrency: true, launchGapSeconds: 10 });
    t.cribl.planner = () => ({ polls: 3, final: 'completed', count: 100 });
    await t.store.saveRun(t.run);
    let peak = 0;
    let r = await t.drive();
    // The first step fills the tuned limit; a step sooner than the gap starts nothing more.
    expect(r!.chunks.filter((c) => c.status === 'running')).toHaveLength(2);
    const firstLaunch = r!.lastLaunchAt;
    t.advance(3_000);
    r = await t.drive();
    expect(r!.lastLaunchAt).toBe(firstLaunch);
    r = await t.until((x) => {
      peak = Math.max(peak, x.chunks.filter((c) => c.status === 'running').length);
      return done(x);
    }, 11_000);
    expect(r.status).toBe('completed');
    expect(peak).toBeLessThanOrEqual(2); // started at half of 4
    expect(r.log.some((l) => /Throughput tuning: starting at 2 of up to 4/.test(l.message))).toBe(true);
  });
});

describe('diagnosis', () => {
  it('reruns the chunk read-only as a count, and tells slow delivery from a slow source', () => {
    const c = config({ delivery: 'export', export: { kind: 'lake', datasetId: 'archive', tag: true } });
    const q = diagnosisQuery(c, 'r1');
    expect(q).not.toMatch(/export|send/);
    expect(q.endsWith('| summarize events=count()')).toBe(true);
    const base = { runId: 'r1', chunkId: 'c1', at: 0, delivery: 'export' as const };
    expect(diagnose({ ...base, chunkMs: 600_000, readMs: 120_000 })).toMatchObject({ verdict: 'delivery', summary: expect.stringMatching(/80% of the time went to exporting/) });
    expect(diagnose({ ...base, chunkMs: 600_000, readMs: 540_000 }).verdict).toBe('source');
    expect(diagnose({ ...base, chunkMs: 600_000, readMs: 400_000 }).verdict).toBe('both');
    expect(diagnose({ ...base, chunkMs: 600_000, readMs: 100_000 }).advice.join(' ')).toMatch(/Direct to Stream/);
    // Direct to Stream: names the stages that gather on the coordinator, or points at Stream.
    const direct = { ...base, delivery: 'direct' as const, chunkMs: 600_000, readMs: 60_000 };
    expect(diagnose({ ...direct, query: 'dataset="a" | sort by _time' }).advice[0]).toMatch(/^Remove sort before send/);
    expect(diagnose({ ...direct, query: 'dataset="a" | where x' }).advice[0]).toMatch(/Stream Worker Group keeps up/);
  });

  it('picks the slowest finished chunk', () => {
    const r = createRun(config({}), 'browser', 'r1', 0);
    r.chunks = [
      { id: 'a', earliest: 0, latest: 1, status: 'completed', attempts: 1, startedAt: 1, completedAt: 10 },
      { id: 'b', earliest: 1, latest: 2, status: 'completed', attempts: 1, startedAt: 1, completedAt: 90 },
      { id: 'c', earliest: 2, latest: 3, status: 'failed', attempts: 1, startedAt: 1, completedAt: 500 },
    ];
    expect(slowestChunk(r)?.id).toBe('b');
  });
});
