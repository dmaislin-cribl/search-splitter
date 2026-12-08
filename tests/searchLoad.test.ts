import { describe, expect, it } from 'vitest';
import { CriblApi, toJobInfo } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { applyCommand } from '../shared/engine.ts';
import { createRun } from '../shared/runs.ts';
import { QUEUED_AFTER_MS, isQueuedSearch, loadText, otherSearches } from '../shared/searchLoad.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import type { Run } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

describe('search load: pure', () => {
  it('a search is queued when Cribl says so, or still not started 30 s after launch', () => {
    const c = { status: 'running', jobId: 'j', startedAt: 0 };
    expect(isQueuedSearch({ ...c, jobStatus: 'queued' }, 1)).toBe(true);
    expect(isQueuedSearch({ ...c, jobStatus: 'new' }, QUEUED_AFTER_MS - 1)).toBe(false);
    expect(isQueuedSearch({ ...c, jobStatus: 'new' }, QUEUED_AFTER_MS)).toBe(true);
    expect(isQueuedSearch({ ...c, jobStatus: 'running' }, 10 * QUEUED_AFTER_MS)).toBe(false);
    expect(isQueuedSearch({ ...c, status: 'completed', jobStatus: 'queued' }, 1)).toBe(false);
  });

  it('counts unfinished searches outside the app apart from this run and the app\'s other runs', () => {
    const jobs = [
      { id: 'mine1', status: 'running', user: 'app', appId: 'app' },
      { id: 'other-run', status: 'running', user: 'app', appId: 'app' },
      { id: 'dash', status: 'running', user: 'u1', displayUsername: 'Ana' },
      { id: 'sched', status: 'queued', user: 'u2' },
      { id: 'old', status: 'completed', user: 'u3' },
    ].map((j) => toJobInfo(j));
    expect(otherSearches(jobs, new Set(['mine1']))).toEqual({ outside: 2, outsideQueued: 1, app: 1, users: ['Ana', 'u2'] });
  });

  it('tells the user what is going on and what to do', () => {
    const t = loadText({ since: 0, queued: 2, outside: 3, outsideQueued: 1, app: 0, users: ['Ana'] }, 3);
    expect(t).toMatch(/^2 searches of this run are waiting in the Cribl Search queue/);
    expect(t).toMatch(/also running 3 other searches from outside this app \(Ana\), 1 of them queued too/);
    expect(t).toMatch(/lower Parallel searches at a time \(running searches are not interrupted\), pause the run/);
    expect(loadText({ since: 0, queued: 1, outside: 0, app: 0 }, 4)).toMatch(/probably this run alone: its parallel searches at a time is above what your Usage Group allows/);
  });
});

function setup(queuedPolls: number) {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  cribl.planner = () => ({ polls: 2, final: 'completed', count: 10, queuedPolls });
  cribl.otherJobs = [{ id: '1796766000000.dash', status: 'running', user: 'u1', displayUsername: 'Ana' }];
  const run = createRun(config({ latest: 1_000 + 6 * 3600, chunkSeconds: 3600, chunkLabel: '1 hour', concurrency: 3 }), 'backend', 'r1', clock);
  const until = async (pred: (r: Run) => boolean) => {
    let r: Run | undefined;
    for (let i = 0; i < 400; i++) {
      r = await driveRun('r1', { api, store, engine: 'backend', now: () => clock });
      if (r && pred(r)) return r;
      clock += 10_000;
    }
    throw new Error(`not met; last ${r?.status}`);
  };
  return { cribl, store, run, until, now: () => clock };
}

describe('search load: engine', () => {
  it('logs once when the run\'s searches sit queued, with the searches outside the app, and again when it clears', async () => {
    const t = setup(12); // each search waits about 2 minutes in the queue
    await t.store.saveRun(t.run);
    const queued = await t.until((r) => !!r.load?.noticedAt);
    expect(queued.load).toMatchObject({ queued: 3, outside: 1, users: ['Ana'] });
    const warn = queued.log.filter((l) => /waiting in the Cribl Search queue/.test(l.message));
    expect(warn).toHaveLength(1);
    expect(warn[0].level).toBe('warn');
    expect(warn[0].message).toMatch(/1 other search from outside this app \(Ana\)/);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.load).toBeUndefined();
    expect(done.log.some((l) => /no longer waiting in the Cribl Search queue/.test(l.message))).toBe(true);
    expect(done.log.filter((l) => /waiting in the Cribl Search queue instead/.test(l.message)).length).toBeGreaterThanOrEqual(1);
  });

  it('a short wait in the queue is not worth a warning', async () => {
    const t = setup(2);
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.log.some((l) => /Cribl Search queue/.test(l.message))).toBe(false);
  });

  it('lowering parallel searches while running leaves running searches alone and starts fewer next', async () => {
    const t = setup(0);
    t.cribl.planner = () => ({ polls: 6, final: 'completed', count: 10 });
    await t.store.saveRun(t.run);
    const three = await t.until((r) => r.chunks.filter((c) => c.status === 'running').length === 3);
    const lowered = await applyCommand(three, { id: 'c1', type: 'resize', concurrency: 2, at: t.now(), by: 'Ana' } as never, { now: t.now } as never);
    expect(lowered.chunks.filter((c) => c.status === 'running')).toHaveLength(3); // nothing canceled
    expect(lowered.config.concurrency).toBe(2);
    expect(lowered.log.at(-1)!.message).toMatch(/2 at a time/);
    await t.store.saveRun(lowered);
    let peakAfter = 0;
    const done = await t.until((r) => {
      const n = r.chunks.filter((c) => c.status === 'running').length;
      if (r.chunks.some((c) => c.status === 'completed')) peakAfter = Math.max(peakAfter, n);
      return r.status !== 'running';
    });
    expect(done.status).toBe('completed');
    expect(peakAfter).toBeLessThanOrEqual(3);
    // Once the first three are done, never more than 2 at a time.
    const after = done.chunks.filter((c) => (c.startedAt ?? 0) > three.chunks.filter((x) => x.status === 'running').reduce((a, x) => Math.max(a, x.startedAt ?? 0), 0));
    expect(after.length).toBeGreaterThan(0);
    for (const c of after) {
      const overlap = done.chunks.filter((o) => o !== c && (o.startedAt ?? 0) <= (c.startedAt ?? 0) && (o.completedAt ?? Infinity) > (c.startedAt ?? 0));
      expect(overlap.length).toBeLessThanOrEqual(1);
    }
  });
});

describe('Room to start now counts searches from outside the app', () => {
  it('adds them to the load and says so', async () => {
    const { startAdvice } = await import('../shared/stagger.ts');
    const a = startAdvice({ runs: 1, concurrency: 3, active: { runs: 0, searches: 0 }, outside: 4, limit: 6, settingsMax: 8 });
    expect(a.peak).toBe(7);
    expect(a.lines.join(' ')).toMatch(/also running 4 searches from outside this app/);
    expect(a.lines.join(' ')).toMatch(/Start it after the current searches finish, or lower its parallel searches/);
    expect(startAdvice({ runs: 1, concurrency: 3, active: { runs: 0, searches: 0 }, limit: 6, settingsMax: 8 }).peak).toBe(3);
  });
});
