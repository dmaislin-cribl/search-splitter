import { describe, expect, it } from 'vitest';
import { approachAdvice, type AdviceInput } from '../shared/advice.ts';

const base: AdviceInput = { delivery: 'export', exportKind: 'lake', query: 'dataset="fw" | where action=="deny"', concurrency: 4, tuneConcurrency: true };
const ids = (i: Partial<AdviceInput>) => approachAdvice({ ...base, ...i }).map((a) => a.id);

describe('recommended approach', () => {
  it('a big export is recommended Direct to Stream, with why and what it costs; small ones are not', () => {
    const [a] = approachAdvice({ ...base, events: 2e9, bytes: 2e12 });
    expect(a).toMatchObject({ id: 'use-send', action: { kind: 'use-send', label: 'Use Direct to Stream' } });
    expect(a.why).toMatch(/2,000,000,000 events \([0-9.]+ TB\).*coordinator.*send, which runs on every executor/);
    expect(a.costs.join(' ')).toMatch(/route/);
    expect(ids({ events: 1e6 })).toEqual([]);
    // No scan: a month or more counts as big.
    expect(ids({ rangeSeconds: 365 * 86_400 })).toContain('use-send');
    expect(ids({ delivery: 'search', events: 2e9 })).toEqual([]);
  });

  it('Lake cache runs are told they lose the cache check and the several destinations', () => {
    const [a] = approachAdvice({ ...base, delivery: 'lake', events: 5e8, destinations: 3 });
    expect(a.costs.join(' ')).toMatch(/no longer checked in a Lake cache.*instead of 3 destinations/);
  });

  it('a query that gathers on the coordinator gets advice, not a switch', () => {
    const [a] = approachAdvice({ ...base, events: 5e8, query: 'dataset="fw" | summarize count() by host' });
    expect(a.id).toBe('use-send');
    expect(a.action).toBeUndefined();
    expect(a.why).toMatch(/ends with summarize/);
  });

  it('Direct to Stream: a sort can be removed in one click; summarize is explained only', () => {
    const [s] = approachAdvice({ ...base, delivery: 'direct', query: 'dataset="fw" | sort by _time | where x' });
    expect(s).toMatchObject({ id: 'drop-sort', action: { kind: 'drop-sort', query: 'dataset="fw" | where x' } });
    const [g] = approachAdvice({ ...base, delivery: 'direct', query: 'dataset="fw" | summarize count() by host' });
    expect(g.id).toBe('gather-stages');
    expect(g.action).toBeUndefined();
  });

  it('suggests throughput tuning when it is off and several chunks run at once', () => {
    expect(ids({ tuneConcurrency: false, concurrency: 6 })).toEqual(['tune-on']);
    expect(ids({ tuneConcurrency: false, concurrency: 2 })).toEqual([]);
    expect(ids({ tuneConcurrency: false, concurrency: 6, delivery: 'search' })).toEqual([]);
  });
});
