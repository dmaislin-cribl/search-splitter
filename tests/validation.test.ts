import { describe, expect, it } from 'vitest';
import { applyCommand } from '../shared/engine.ts';
import { refreshCounts } from '../shared/engine/refresh.ts';
import { createRun } from '../shared/runs.ts';
import type { Run, RunConfig } from '../shared/types.ts';
import { chunkVerdicts, edgeQueries, edgeVerdict, refreshableChunks, rowTime, runVerdict, validateRun } from '../shared/validate.ts';
import { config } from './helpers.ts';

/** A finished run whose three chunks all completed and sent cleanly. */
function done(over: Partial<RunConfig> = {}): Run {
  const r = createRun(config({ delivery: 'direct', send: { group: 'default', tee: false }, ...over }), 'backend', 'v1', 1_000);
  r.status = 'completed';
  r.chunks.forEach((c, i) => Object.assign(c, { status: 'completed', attempts: 1, jobId: `j${i}`, eventCount: 100, sentCount: 100, droppedCount: 0 }));
  return r;
}

describe('Validation: chunk by chunk and the run verdict', () => {
  it('a clean direct run: every chunk verified, No dropped data found', () => {
    const r = done();
    expect(chunkVerdicts(r).map((c) => c.verdict)).toEqual(['verified', 'verified', 'verified']);
    expect(runVerdict(r)).toMatchObject({ verdict: 'verified', title: 'No dropped data found', verified: 3, total: 3 });
    // Verify counts is off: that check is optional and doesn't hold the verdict back.
    expect(validateRun(r).find((c) => c.id === 'source-counts')).toMatchObject({ state: 'unknown', optional: true });
  });

  it('dropped events, the row limit and a source mismatch each need review, with the reason', () => {
    const r = done();
    r.chunks[0].droppedCount = 7;
    r.chunks[1].maybeTruncated = true;
    r.countCheck = { state: 'completed', then: 'completed', startedAt: 1, mismatched: [r.chunks[2].id] };
    r.chunks[2].check = { source: 120 };
    const v = chunkVerdicts(r);
    expect(v.map((c) => c.verdict)).toEqual(['review', 'review', 'review']);
    expect(v[0].reasons.join(' ')).toMatch(/7 events dropped by send/);
    expect(v[1].reasons.join(' ')).toMatch(/Reached the row limit \(50,000\)/);
    expect(v[2].reasons.join(' ')).toMatch(/source count \(120\) differs from what was delivered/);
    expect(runVerdict(r).verdict).toBe('review');
  });

  it('missing send metrics: not verified, and Refresh counts from Cribl is offered for those chunks', () => {
    const r = done();
    delete r.chunks[1].sentCount;
    expect(chunkVerdicts(r)[1]).toMatchObject({ verdict: 'unchecked' });
    expect(chunkVerdicts(r)[1].reasons[0]).toMatch(/Refresh counts from Cribl/);
    expect(runVerdict(r)).toMatchObject({ verdict: 'unchecked', title: 'Not fully verified', verified: 2 });
    expect(refreshableChunks(r)).toEqual([r.chunks[1].id]);
  });

  it('a running run is not verified yet; a stopped one needs review', () => {
    const r = done();
    r.chunks[2].status = 'pending';
    r.status = 'running';
    expect(chunkVerdicts(r)[2]).toMatchObject({ verdict: 'unchecked', reasons: ['Not finished yet.'] });
    r.status = 'canceled';
    r.chunks[2].status = 'canceled';
    expect(chunkVerdicts(r)[2].verdict).toBe('review');
  });

  it('a search-only run has no send step', () => {
    const r = done({ delivery: 'search', send: undefined });
    expect(runVerdict(r)).toMatchObject({ verdict: 'no-send', title: 'Every window was searched' });
  });
});

describe('Validation: first and last events', () => {
  it('reads the query without its send or export, sorted each way', () => {
    expect(edgeQueries('dataset="fw" action="deny" | send group="default"')).toEqual({
      first: 'dataset="fw" action="deny" | sort by _time asc | limit 5',
      last: 'dataset="fw" action="deny" | sort by _time desc | limit 5',
    });
  });

  it('inside, outside (end excluded), no _time and empty', () => {
    expect(edgeVerdict([{ _time: 100 }], [{ _time: 199.5 }], 100, 200)).toEqual({ state: 'inside', earliest: 100, latest: 199.5 });
    expect(edgeVerdict([{ _time: 100 }], [{ _time: 200 }], 100, 200).state).toBe('outside');
    expect(edgeVerdict([{ _time: '99' }], [{ _time: 150 }], 100, 200).state).toBe('outside');
    expect(edgeVerdict([{ count: 3 }], [{ count: 3 }], 100, 200).state).toBe('no-time');
    expect(edgeVerdict([], [], 100, 200).state).toBe('empty');
    expect(rowTime({ _time: 1_700_000_000_000 })).toBe(1_700_000_000);
  });
});

describe('Validation: Refresh counts from Cribl', () => {
  const api = (metrics: Record<string, { sent?: number; dropped?: number } | undefined>, counts: Record<string, number | undefined> = {}) => ({
    sendMetrics: async (id: string) => metrics[id],
    exportStats: async (id: string) => metrics[id],
    resultCount: async (id: string) => counts[id],
  });

  it('reads the missing send metrics again and says what Cribl no longer has', async () => {
    const r = done();
    delete r.chunks[0].sentCount;
    delete r.chunks[1].sentCount;
    const res = await refreshCounts(r, { api: api({ j0: { sent: 90, dropped: 2 }, j1: undefined }) as never, now: () => 5, engine: 'browser' });
    expect(res).toEqual({ updated: 1, missing: 1 });
    expect(r.chunks[0]).toMatchObject({ sentCount: 90, droppedCount: 2 });
    expect(r.chunks[1].sentCount).toBeUndefined();
  });

  it('as a command on a finished run: records the result and logs it; nothing to do is said too', async () => {
    const r = done({ delivery: 'search', send: undefined });
    delete r.chunks[2].eventCount;
    const deps = { api: api({}, { j2: 60_000 }) as never, now: () => 9, engine: 'browser' as const };
    const next = await applyCommand(r, { id: 'rc1', runId: r.id, type: 'refreshCounts', at: 9 }, deps);
    expect(next.countsRefresh).toEqual({ at: 9, updated: 1, missing: 0 });
    expect(next.chunks[2]).toMatchObject({ eventCount: 60_000, maybeTruncated: true });
    expect(next.log.at(-1)!.message).toMatch(/updated 1 chunk/);
    const again = await applyCommand(next, { id: 'rc2', runId: r.id, type: 'refreshCounts', at: 10 }, deps);
    expect(again.log.at(-1)!.message).toMatch(/nothing to update/);
  });
});
