import { describe, expect, it } from 'vitest';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { fireDueSchedules } from '../shared/scheduler.ts';
import { CONTINUE_MAX_PERIODS, describeSchedule, lastGoodEnd, scheduledRunId, validateSchedule, windowFor, type Schedule } from '../shared/schedules.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';

const T0 = Date.UTC(2026, 11, 1) / 1000; // 2026-12-01 00:00 UTC

function schedule(over: Partial<Schedule> = {}): Schedule {
  return {
    id: 'abc',
    name: 'Nightly firewall',
    enabled: true,
    mode: 'repeat',
    config: config({ chunkSeconds: 3600 }),
    startAt: T0,
    nextAt: T0,
    every: { amount: 1, unit: 'days' },
    lagSeconds: 900,
    runIds: [],
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

const newStore = () => new RunStore(new KvStore(new FakeCribl().fetch, '/api/v1'));
const fire = (store: RunStore, nowSec: number) => fireDueSchedules(store, { now: nowSec * 1000, holder: 'tick', leaseMs: 60_000, canSpend: () => true });

describe('schedule windows', () => {
  it('repeat runs cover the period that just ended, minus the lag, back to back', () => {
    const s = schedule();
    const a = windowFor(s, T0);
    const b = windowFor(s, T0 + 86_400);
    expect(a).toEqual({ earliest: T0 - 86_400 - 900, latest: T0 - 900 });
    expect(b.earliest).toBe(a.latest); // no gap, no overlap
  });

  it('describes itself in plain words', () => {
    expect(describeSchedule(schedule())).toBe('Every day, covering the day before, starting 15 min after it ends');
    expect(describeSchedule(schedule({ every: { amount: 6, unit: 'hours' }, lagSeconds: 0 }))).toBe('Every 6 hours, covering the 6 hours before');
    expect(describeSchedule(schedule({ mode: 'once' }))).toBe('Once');
  });

  it('blocks schedules whose runs would be too big or that start in the past', () => {
    expect(validateSchedule(schedule(), DEFAULT_SETTINGS, T0)).toEqual([]);
    expect(validateSchedule(schedule({ config: config({ chunkSeconds: 1 }) }), DEFAULT_SETTINGS, T0).join(' ')).toMatch(/chunks; the limit/);
    expect(validateSchedule(schedule({ mode: 'once', startAt: T0 - 3600 }), DEFAULT_SETTINGS, T0).join(' ')).toMatch(/in the past/);
  });
});

describe('firing schedules', () => {
  it('starts the due run once, then moves to the next period', async () => {
    const store = newStore();
    await store.saveSchedule(schedule());
    expect(await fire(store, T0 - 60)).toEqual({ started: [], errors: [] }); // not due yet

    const r = await fire(store, T0 + 30);
    const id = scheduledRunId('abc', T0);
    expect(r.started).toEqual([id]);
    const run = await store.getRun(id);
    expect(run?.engine).toBe('backend');
    expect(run?.config.earliest).toBe(T0 - 86_400 - 900);
    expect(run?.config.latest).toBe(T0 - 900);
    expect(await store.activeRunIds('backend')).toContain(id);

    const s = await store.getSchedule('abc');
    expect(s?.nextAt).toBe(T0 + 86_400);
    expect(s?.runIds).toEqual([id]);
    // A second tick in the same minute does nothing.
    expect((await fire(store, T0 + 45)).started).toEqual([]);
    expect(await store.dueSchedules(T0 + 86_400)).toEqual([{ id: 'abc', at: T0 + 86_400, key: `schedules/next/abc/${T0 + 86_400}` }]);
  });

  it('catches up missed periods one per tick, so repeated runs leave no gaps', async () => {
    const store = newStore();
    await store.saveSchedule(schedule());
    const late = T0 + 3 * 86_400 + 10;
    await fire(store, late);
    await fire(store, late);
    await fire(store, late);
    await fire(store, late);
    const s = await store.getSchedule('abc');
    expect(s?.runIds.length).toBe(4);
    const runs = await Promise.all(s!.runIds.map((id) => store.getRun(id)));
    const windows = runs.map((r) => [r!.config.earliest, r!.config.latest]).sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < windows.length; i++) expect(windows[i][0]).toBe(windows[i - 1][1]);
  });

  it('a once schedule starts its saved range and then turns itself off', async () => {
    const store = newStore();
    const cfg = config({ earliest: T0 - 7200, latest: T0 - 3600, chunkSeconds: 600 });
    await store.saveSchedule(schedule({ mode: 'once', every: undefined, config: cfg }));
    const r = await fire(store, T0 + 1);
    const run = await store.getRun(r.started[0]);
    expect([run?.config.earliest, run?.config.latest]).toEqual([T0 - 7200, T0 - 3600]);
    const s = await store.getSchedule('abc');
    expect(s?.enabled).toBe(false);
    expect(s?.nextAt).toBeUndefined();
    expect(await store.dueSchedules(T0 + 10 ** 7)).toEqual([]);
  });

  it('keeps several schedules apart, and skips turned-off ones', async () => {
    const store = newStore();
    await store.saveSchedule(schedule({ id: 's1' }));
    await store.saveSchedule(schedule({ id: 's2', every: { amount: 6, unit: 'hours' } }));
    const off = schedule({ id: 's3' });
    await store.saveSchedule(off);
    await store.saveSchedule({ ...off, enabled: false }, off);
    const r = await fire(store, T0 + 5);
    expect(r.started.sort()).toEqual([scheduledRunId('s1', T0), scheduledRunId('s2', T0)].sort());
    expect((await store.getSchedule('s2'))?.nextAt).toBe(T0 + 6 * 3600);
    expect((await store.schedules()).length).toBe(3);
  });

  it('turns a schedule off with a reason instead of starting a run that would fail', async () => {
    const store = newStore();
    await store.saveSchedule(schedule({ config: config({ chunkSeconds: 3600, query: '' }) }));
    const r = await fire(store, T0 + 5);
    expect(r.started).toEqual([]);
    const s = await store.getSchedule('abc');
    expect(s?.enabled).toBe(false);
    expect(s?.lastError).toMatch(/turned off/);
  });

  it('deleting a schedule removes its next marker', async () => {
    const store = newStore();
    await store.saveSchedule(schedule());
    await store.deleteSchedule('abc');
    expect(await store.dueSchedules(T0 + 10 ** 7)).toEqual([]);
    expect(await store.getSchedule('abc')).toBeUndefined();
  });
});

describe('continue from the last good chunk', () => {
  const chunk = (earliest: number, latest: number, status: string) => ({ earliest, latest, status }) as never;
  const finished = (status: string, chunks: unknown[], delivery = 'search') =>
    ({ status, config: { earliest: 0, latest: 400, delivery }, chunks }) as never;

  it('finds where a finished run stopped completing chunks', () => {
    expect(lastGoodEnd(finished('completed', []))).toBe(400);
    expect(lastGoodEnd(finished('failed', [chunk(0, 100, 'completed'), chunk(100, 200, 'failed'), chunk(200, 300, 'completed')]))).toBe(100);
    expect(lastGoodEnd(finished('failed', [chunk(100, 200, 'completed'), chunk(0, 50, 'split'), chunk(0, 25, 'completed'), chunk(25, 50, 'completed'), chunk(50, 100, 'completed')]))).toBe(200);
    expect(lastGoodEnd(finished('completed_with_errors', [chunk(0, 400, 'completed')], 'lake'))).toBe(0);
    expect(lastGoodEnd({ status: 'running', config: { earliest: 0, latest: 1 }, chunks: [] } as never)).toBeUndefined();
  });

  it('moves the window back, never later than normal and at most 7 periods', () => {
    const s = schedule();
    const normal = windowFor(s, T0);
    expect(windowFor(s, T0, normal.earliest - 3600)).toEqual({ earliest: normal.earliest - 3600, latest: normal.latest });
    expect(windowFor(s, T0, normal.earliest + 3600)).toEqual(normal);
    expect(windowFor(s, T0, 0).earliest).toBe(normal.latest - CONTINUE_MAX_PERIODS * 86_400);
    expect(describeSchedule(schedule({ continueFromLastGood: true }))).toMatch(/continues from the last good chunk/);
  });

  it('the next run starts where the failed one stopped; without the option it does not', async () => {
    for (const on of [true, false]) {
      const store = newStore();
      await store.saveSchedule(schedule({ continueFromLastGood: on || undefined }));
      await fire(store, T0 + 60);
      const firstId = scheduledRunId('abc', T0);
      const first = (await store.getRun(firstId))!;
      // The first run fails after its first 5 hourly chunks.
      first.status = 'failed';
      first.chunks = first.chunks.map((c, i) => ({ ...c, status: i < 5 ? 'completed' : 'failed' }));
      await store.saveRun(first);
      await fire(store, T0 + 86_400 + 60);
      const second = (await store.getRun(scheduledRunId('abc', T0 + 86_400)))!;
      const normal = windowFor(schedule(), T0 + 86_400);
      if (on) {
        expect(second.config.earliest).toBe(first.config.earliest + 5 * 3600);
        expect((await store.getSchedule('abc'))!.lastGood).toEqual({ runId: firstId, until: first.config.earliest + 5 * 3600 });
      } else {
        expect(second.config.earliest).toBe(normal.earliest);
      }
      expect(second.config.latest).toBe(normal.latest);
    }
  });
});
