import { describe, expect, it } from 'vitest';
import { applyCommand } from '../shared/engine';
import { createRun } from '../shared/runs';
import type { Run, RunConfig } from '../shared/types';
import { logText, rerunAdvice } from '../shared/validate';
import { runStats, totals, fmtBytes } from '../shared/runStats';

const cfg = (over: Partial<RunConfig> = {}): RunConfig => ({
  name: 'R', query: 'dataset="fw"', earliest: 0, latest: 7200, chunkSeconds: 3600, chunkLabel: '1 hour', order: 'oldest', concurrency: 1, rowLimit: 50000,
  autoSplit: false, minChunkSeconds: 60, retries: 1, jobTimeoutMinutes: 60, timeZone: 'utc', extraFields: [], delivery: 'search', ...over,
} as RunConfig);

function finished(delivery: RunConfig['delivery'], extra: Partial<RunConfig> = {}): Run {
  const r = createRun(cfg({ delivery, ...extra }), 'browser', 'r1', 1000, 'Ada');
  r.status = 'completed';
  r.finishedAt = 9000;
  r.chunks.forEach((c, i) => Object.assign(c, { status: 'completed', attempts: 1, jobId: `j${i}`, eventCount: 10, sentCount: delivery === 'search' ? undefined : 10, startedAt: 2000, completedAt: 5000, bytesRead: 1024, eventsScanned: 50 }));
  return r;
}

describe('rerunAdvice', () => {
  it('says Search only has no duplicates', () => {
    const a = (() => { const r = finished('search'); return rerunAdvice(r, [r.chunks[0]!.id]); })();
    expect(a).toMatchObject({ allowed: true, duplicates: false });
  });
  it('warns that Direct and Export send duplicates', () => {
    expect((() => { const r = finished('direct'); return rerunAdvice(r, [r.chunks[0]!.id]); })()).toMatchObject({ allowed: true, duplicates: true });
    const ex = finished('export');
    const e = rerunAdvice(ex, ex.chunks.map((c) => c.id));
    expect(e.duplicates).toBe(true);
    expect(e.text).toMatch(/20 events/);
  });
  it('refuses a Lake cache that was already sent', () => {
    const r = finished('lake');
    r.cache = { send: 'completed' } as Run['cache'];
    expect(rerunAdvice(r, [r.chunks[0]!.id])).toMatchObject({ allowed: false });
  });
  it('ignores chunks that are still running', () => {
    const r = finished('search');
    r.chunks[0]!.status = 'running';
    expect(rerunAdvice(r, [r.chunks[0]!.id]).allowed).toBe(false);
  });
});

describe('rerunChunks command', () => {
  it('resets only the picked chunks, keeps the old job as an earlier attempt and restarts the run', async () => {
    const r = finished('direct');
    const id = r.chunks[0]!.id;
    const next = await applyCommand(r, { id: 'x', runId: r.id, type: 'rerunChunks', at: 10_000, by: 'Ada', chunkIds: [id] }, { api: {} as never, now: () => 10_000, engine: 'browser' });
    const c = next.chunks.find((x) => x.id === id)!;
    expect(c).toMatchObject({ status: 'pending', lastJobId: 'j0', reruns: 1 });
    expect(c.jobId).toBeUndefined();
    expect(c.bytesRead).toBeUndefined();
    expect(next.chunks[1]!.status).toBe('completed');
    expect(next.status).toBe('running');
    expect(next.log.at(-1)!.message).toMatch(/arrive a second time/);
  });
  it('refuses a sent Lake cache', async () => {
    const r = finished('lake');
    r.cache = { send: 'completed' } as Run['cache'];
    const next = await applyCommand(r, { id: 'x', runId: r.id, type: 'rerunChunks', at: 10_000, chunkIds: [r.chunks[0]!.id] }, { api: {} as never, now: () => 10_000, engine: 'browser' });
    expect(next.chunks[0]!.status).toBe('completed');
    expect(next.log.at(-1)!.message).toMatch(/refused/);
  });
});

describe('run stats and totals', () => {
  it('adds up what runs read, found and delivered, by period', () => {
    const a = runStats(finished('direct'));
    expect(a).toMatchObject({ chunks: 2, done: 2, found: 20, delivered: 20, bytes: 2048, scanned: 100, measured: 2, searchMs: 6000, windowSec: 7200 });
    expect(a.verdict).toBeDefined();
    const now = 100 * 86_400_000;
    const sums = [
      { id: 'a', name: 'A', createdAt: now - 1000, delivery: 'direct' as const, stats: a },
      { id: 'b', name: 'B', createdAt: now - 10 * 86_400_000, delivery: 'search' as const, stats: runStats(finished('search')) },
      { id: 'c', name: 'C', createdAt: now - 2000, delivery: 'search' as const },
    ];
    const day = totals(sums, 'day', now);
    expect(day).toMatchObject({ runs: 2, counted: 1, found: 20, delivered: 20, bytes: 2048 });
    const all = totals(sums, 'all', now);
    expect(all).toMatchObject({ runs: 3, counted: 2, found: 40, chunks: 4 });
    expect(all.byDelivery.search?.runs).toBe(1);
    expect(fmtBytes(1536)).toBe('1.5 KB');
    expect(fmtBytes(5 * 1024 ** 4)).toBe('5.0 TB');
  });
  it('writes the log as text', () => {
    const r = finished('search');
    r.log.push({ at: 0, level: 'error', message: 'boom', chunkId: 'c0' });
    expect(logText(r, 'c0').split('\n')).toEqual(['# R (r1), chunk c0', 'time\tlevel\tchunk\tmessage', '1970-01-01T00:00:00.000Z\tERROR\tc0\tboom', '']);
  });
});
