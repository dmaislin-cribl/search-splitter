import { describe, expect, it } from 'vitest';
import { createRun } from '../shared/runs.ts';
import { failureGroups, runStats, timeline } from '../shared/stats.ts';
import type { Run } from '../shared/types.ts';
import { runAgainState, choiceFor } from '../src/lib/templates.ts';
import { config } from './helpers.ts';

const T0 = 1_700_000_000_000;

function run(chunks: number, concurrency = 2): Run {
  return createRun(config({ earliest: 0, latest: chunks * 3600, chunkSeconds: 3600, concurrency }), 'browser', 'r1', T0);
}

describe('run statistics', () => {
  it('estimates time left from the typical chunk and the waves still to run', () => {
    const r = run(10, 2);
    r.startedAt = T0;
    r.chunks.slice(0, 4).forEach((c, i) => Object.assign(c, { status: 'completed', startedAt: T0 + i * 60_000, completedAt: T0 + i * 60_000 + 60_000, eventCount: 100 }));
    r.chunks.slice(4, 6).forEach((c) => Object.assign(c, { status: 'running', startedAt: T0 }));
    const s = runStats(r, T0 + 5 * 60_000);
    expect([s.completed, s.running, s.pending]).toEqual([4, 2, 4]);
    expect(s.fraction).toBe(0.4);
    expect(s.typicalChunkMs).toBe(60_000);
    // 4 waiting / 2 slots = 2 waves of 60s, plus half a chunk for those running.
    expect(s.etaMs).toBe(150_000);
    expect(s.events).toBe(400);
    expect(s.eventsPerMinute).toBe(80);
  });

  it('has no estimate before any chunk finishes, or once the run is over', () => {
    const r = run(3);
    expect(runStats(r, T0).etaMs).toBeUndefined();
    r.status = 'completed';
    expect(runStats(r, T0).etaMs).toBeUndefined();
  });

  it('draws small runs one segment per chunk and groups big runs without hiding failures', () => {
    const small = run(5);
    expect(timeline(small).map((s) => s.chunks)).toEqual([1, 1, 1, 1, 1]);

    const big = run(1000);
    big.chunks.forEach((c) => (c.status = 'completed'));
    big.chunks[537].status = 'failed';
    const segs = timeline(big, 100);
    expect(segs.length).toBe(100);
    expect(segs.reduce((n, s) => n + s.chunks, 0)).toBe(1000);
    const bad = segs.filter((s) => s.status === 'failed');
    expect(bad.length).toBe(1);
    expect(bad[0].ids).toContain('c538');
  });

  it('groups failures by cause, ignoring attempt numbers', () => {
    const r = run(4);
    Object.assign(r.chunks[0], { status: 'failed', error: 'Attempt 3 failed: worker lost Retrying.' });
    Object.assign(r.chunks[1], { status: 'failed', error: 'worker lost' });
    Object.assign(r.chunks[2], { status: 'failed', error: 'Timed out after 60 minutes.' });
    expect(failureGroups(r)).toEqual([
      { reason: 'worker lost', chunks: ['c1', 'c2'] },
      { reason: 'Timed out after 60 minutes.', chunks: ['c3'] },
    ]);
  });
});

describe('run again', () => {
  it('copies the settings under a new name without stacking suffixes', () => {
    const r = run(2);
    const first = runAgainState(r);
    expect(first.from?.name).toBe(`${r.config.name} (again)`);
    const second = runAgainState({ ...r, config: first.from! });
    expect(second.from?.name).toBe(`${r.config.name} (again)`);
    expect(first.from?.query).toBe(r.config.query);
  });

  it('maps saved delivery back to the New run choice', () => {
    expect(choiceFor(config({ delivery: 'export', export: { kind: 'search', datasetId: 'x', tag: true } }))).toBe('export-search');
    expect(choiceFor(config({ delivery: 'direct' }))).toBe('direct');
  });
});
