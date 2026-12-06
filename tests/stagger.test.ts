import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { callTool, type ToolContext } from '../shared/agent/tools.ts';
import { driveRun } from '../shared/driver.ts';
import { createPartRuns, createRun, splitIntoParts } from '../shared/runs.ts';
import { runFor, validateSchedule, type Schedule } from '../shared/schedules.ts';
import { activeLoad, applyStart, capacityOf, jitterOffsetMs, linkRuns, schedulesAtSameTime, searchLimitOf, startAdvice } from '../shared/stagger.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const NOW = 1_700_000_000_000;

describe('linking several runs', () => {
  const runs: { id: string; after?: string; startAt?: number }[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  it('back to back, staggered, all at once', () => {
    expect(linkRuns(runs, 'sequential', NOW).map((r) => r.after)).toEqual([undefined, 'a', 'b']);
    expect(linkRuns(runs, 'staggered', NOW, 10).map((r) => r.startAt)).toEqual([undefined, NOW + 600_000, NOW + 1_200_000]);
    expect(linkRuns(runs, 'parallel', NOW).every((r) => !r.after && !r.startAt)).toBe(true);
  });

  it('split parts use the chosen mode (back to back by default)', () => {
    const parts = splitIntoParts(config({ latest: 1_000 + 10 * 86_400 }), 4);
    const seq = createPartRuns(parts, 'backend', NOW);
    expect(seq.slice(1).every((r, i) => r.after === seq[i].id)).toBe(true);
    const staggered = createPartRuns(parts, 'backend', NOW, undefined, 'staggered', 5);
    expect(staggered.every((r) => !r.after)).toBe(true);
    expect(staggered[2].startAt).toBe(NOW + 10 * 60_000);
  });

  it('one run: a delay, a time, or after another run', () => {
    const r = createRun(config(), 'backend', 'x', NOW);
    expect(applyStart(r, { delayMinutes: 15 }, NOW).startAt).toBe(NOW + 900_000);
    expect(applyStart(r, { afterRunId: 'y' }, NOW).after).toBe('y');
    expect(applyStart(r, { at: NOW - 1 }, NOW).startAt).toBeUndefined(); // in the past: start now
  });
});

describe('recommendation', () => {
  it('all at once when it fits, staggered when part fits, back to back otherwise', () => {
    expect(startAdvice({ runs: 3, concurrency: 2, active: { runs: 0, searches: 0 }, limit: 10, settingsMax: 8 }).mode).toBe('parallel');
    expect(startAdvice({ runs: 5, concurrency: 2, active: { runs: 0, searches: 0 }, limit: 20, settingsMax: 8 })).toMatchObject({ mode: 'staggered', staggerMinutes: 2 });
    expect(startAdvice({ runs: 6, concurrency: 2, active: { runs: 1, searches: 2 }, limit: 8, settingsMax: 8 })).toMatchObject({ mode: 'staggered', staggerMinutes: 15, peak: 14 });
    expect(startAdvice({ runs: 4, concurrency: 4, active: { runs: 1, searches: 4 }, limit: 8, settingsMax: 8 }).mode).toBe('sequential');
    const unknown = startAdvice({ runs: 1, concurrency: 2, active: { runs: 0, searches: 0 }, settingsMax: 8 });
    expect(unknown.capacityFrom).toBe('settings');
  });

  it('reads the Usage Group limit only when it is a number', () => {
    expect(searchLimitOf({ maxConcurrentSearches: { limit: '50%' } })).toBeUndefined();
    expect(searchLimitOf({ maxConcurrentAdhocSearchesPerUser: { limit: 6 }, maxConcurrentSearches: { limit: '50%' } })).toBe(6);
    const groups = [
      { id: 'system', rules: { maxConcurrentSearches: { limit: 12 } } },
      { id: 'default', rules: { maxConcurrentAdhocSearchesPerUser: { limit: 20 } } },
    ];
    expect(capacityOf(groups, ['me'])).toBe(12); // capped by system
  });

  it('active load counts only runs that are searching now', () => {
    const load = activeLoad([
      { id: '1', name: 'a', status: 'running', concurrency: 3 },
      { id: '2', name: 'b', status: 'running', concurrency: 2, after: '1' },
      { id: '3', name: 'c', status: 'running', concurrency: 2, startAt: NOW + 60_000 },
      { id: '4', name: 'd', status: 'completed', concurrency: 8 },
    ], NOW);
    expect(load).toMatchObject({ runs: 1, searches: 3, latestId: '1' });
  });
});

describe('engine honours a delayed start', () => {
  it('launches nothing before startAt, then runs', async () => {
    const cribl = new FakeCribl();
    const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
    const api = new CriblApi(f, '/api/v1');
    const store = new RunStore(new KvStore(f, '/api/v1'));
    let clock = NOW;
    const run = { ...createRun(config({ latest: 1_000 + 86_400 }), 'browser', 'r1', clock), startAt: clock + 10 * 60_000 };
    await store.saveRun(run);
    const r1 = (await driveRun('r1', { api, store, engine: 'browser', now: () => clock }))!;
    expect(cribl.jobs.size).toBe(0);
    expect(r1.log.some((l) => l.message.startsWith('Starts at'))).toBe(true);
    clock += 11 * 60_000;
    let r = r1;
    for (let i = 0; i < 20 && r.status === 'running'; i++) {
      r = (await driveRun('r1', { api, store, engine: 'browser', now: () => clock }))!;
      clock += 5_000;
    }
    expect(r.status).toBe('completed');
  });
});

describe('schedule spread', () => {
  const s: Schedule = { id: 'sc1', name: 'x', enabled: true, mode: 'repeat', config: config({ chunkSeconds: 3600, chunkLabel: '1 hour' }), startAt: 86_400 * 20_000, every: { amount: 1, unit: 'days' }, lagSeconds: 900, nextAt: 86_400 * 20_000, runIds: [], createdAt: 0, updatedAt: 0 };

  it('is stable per schedule and start, within the spread, and leaves the range alone', () => {
    const a = jitterOffsetMs('sc1@100', 10);
    expect(a).toBe(jitterOffsetMs('sc1@100', 10));
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(600_000);
    expect(new Set(['a', 'b', 'c', 'd', 'e'].map((x) => jitterOffsetMs(x, 60))).size).toBeGreaterThan(1);
    const plain = runFor(s, s.nextAt!);
    const spread = runFor({ ...s, jitterMinutes: 30 }, s.nextAt!);
    expect(spread.config.earliest).toBe(plain.config.earliest);
    expect(spread.config.latest).toBe(plain.config.latest);
    expect(plain.startAt).toBeUndefined();
  });

  it('must be shorter than the interval', () => {
    expect(validateSchedule({ ...s, every: { amount: 1, unit: 'hours' }, jitterMinutes: 60 }, DEFAULT_SETTINGS, 0).join(' ')).toMatch(/shorter than the repeat interval/);
  });

  it('finds schedules due at the same time of day', () => {
    const others = [
      { id: 'a', name: 'A', enabled: true, nextAt: 86_400 * 5 + 120 },
      { id: 'b', name: 'B', enabled: true, nextAt: 86_400 * 9 + 3600 },
      { id: 'c', name: 'C', enabled: false, nextAt: 86_400 * 2 },
    ];
    expect(schedulesAtSameTime(others, 86_400 * 7, 'sc1')).toEqual(['A']);
  });
});

describe('AI tools', () => {
  function ctx(): ToolContext {
    const cribl = new FakeCribl();
    const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
    return { api: new CriblApi(f, '/api/v1'), store: new RunStore(new KvStore(f, '/api/v1')), where: 'backend', now: () => NOW, user: 'claude' };
  }

  it('plan_run recommends a start mode; start_run staggers a single run', async () => {
    const c = ctx();
    const spec = { query: 'dataset="logs"', earliest: '-2d', latest: 'now', chunk: '1d' };
    const plan = await callTool(c, 'plan_run', { spec, estimate: false }, false);
    expect(plan.status).toBe('ok');
    expect((plan as { result: { startAdvice: { recommendedStartMode: string } } }).result.startAdvice.recommendedStartMode).toBe('parallel');
    const ask = await callTool(c, 'start_run', { spec, estimate: false, startDelayMinutes: 20 }, false);
    expect(ask.status).toBe('needs_confirmation');
    expect((ask as { summary: string[] }).summary[0]).toMatch(/in 20 minutes/);
    const done = await callTool(c, 'start_run', { spec, estimate: false, startDelayMinutes: 20 }, true);
    expect(done.status).toBe('ok');
    const run = await c.store.getRun((done as { result: { runId: string } }).result.runId);
    expect(run?.startAt).toBe(NOW + 20 * 60_000);
  });

  it('create_schedule takes jitterMinutes', async () => {
    const c = ctx();
    const out = await callTool(c, 'create_schedule', { name: 'nightly', mode: 'repeat', spec: { query: 'dataset="logs"', earliest: '-1d', chunk: '1h' }, everyAmount: 1, everyUnit: 'days', jitterMinutes: 10 }, true);
    expect(out.status).toBe('ok');
    const [s] = await c.store.schedules();
    expect(s.jitterMinutes).toBe(10);
  });
});
