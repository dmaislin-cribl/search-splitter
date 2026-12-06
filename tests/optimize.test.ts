import { describe, expect, it } from 'vitest';
import { queryTips, splitPipes } from '../shared/optimize.ts';

const ids = (q: string, more: Partial<Parameters<typeof queryTips>[0]> = {}) => queryTips({ query: q, delivery: 'direct', ...more }).map((t) => t.id);
const tip = (q: string, id: string, more: Partial<Parameters<typeof queryTips>[0]> = {}) => queryTips({ query: q, delivery: 'direct', ...more }).find((t) => t.id === id);

describe('splitPipes', () => {
  it('ignores pipes in quotes and brackets', () => {
    expect(splitPipes('dataset="a|b" x | where f == "c|d" | extend y=iff(a, "|", "")')).toEqual(['dataset="a|b" x', 'where f == "c|d"', 'extend y=iff(a, "|", "")']);
  });
});

describe('query tips', () => {
  it('asks for a dataset, and flags wildcards', () => {
    expect(ids('error | limit 5')).toContain('no-dataset');
    expect(ids('dataset="fw*" error')).toContain('wildcard-dataset');
    expect(ids('dataset="fw" error')).not.toContain('no-dataset');
    expect(ids('(dataset="a" or dataset="b") error')).not.toContain('no-dataset');
  });

  it('moves leading where-equalities into the first line (docs: place filters early)', () => {
    const t = tip('dataset="k8s" | where tenantId == "foo-1" | where proc == "bash" and code == 5 | project a', 'filters-early');
    expect(t?.fix).toBe('dataset="k8s" tenantId="foo-1" proc="bash" code=5 | project a');
    expect(t?.changesMatches).toBe(true);
    // Not for inequalities or functions.
    expect(ids('dataset="k8s" | where status >= 500')).not.toContain('filters-early');
    expect(ids('dataset="k8s" | where isnotnull(x)')).not.toContain('filters-early');
  });

  it('suggests has for whole-word contains', () => {
    expect(tip('dataset="a" | where _raw contains "timeout"', 'has-not-contains')?.fix).toBe('dataset="a" | where _raw has "timeout"');
    expect(ids('dataset="a" | where _raw contains "time-out"')).not.toContain('has-not-contains');
  });

  it('puts lookup and sort after filters, and removes per-chunk sorting for sends', () => {
    expect(ids('dataset="a" | lookup svc on port | where x == 1')).toContain('heavy-last');
    expect(tip('dataset="a" x | sort by _time desc | project a', 'sort-per-chunk')?.fix).toBe('dataset="a" x | project a');
    expect(tip('dataset="a" x | sort by _time', 'sort-per-chunk', { delivery: 'search' })?.fix).toBeUndefined();
  });

  it('warns that limit and averages are per chunk', () => {
    expect(ids('dataset="a" | limit 100')).toContain('limit-per-chunk');
    expect(ids('dataset="a" | summarize avg(x) by h', { delivery: 'search' })).toContain('summarize-per-chunk');
    expect(ids('dataset="a" | summarize count() by h', { delivery: 'search' })).not.toContain('summarize-per-chunk');
  });

  it('combines extends with commas', () => {
    expect(tip('dataset="a" | extend a=1 | extend b=2 | extend c=3 | project a', 'extend-commas')?.fix).toBe('dataset="a" | extend a=1, b=2, c=3 | project a');
  });

  it('uses the scan: no events, wide events, slow reads, bursts', () => {
    const est = { rate: 10, events: 0, peak: 1, coverage: 0.01 };
    expect(ids('dataset="a"', { estimate: est })).toContain('no-events');
    expect(ids('dataset="a"', { estimate: { ...est, events: 1000, bytes: 3_000_000 } })).toContain('keep-fields');
    expect(ids('dataset="a" | project x', { estimate: { ...est, events: 1000, bytes: 3_000_000 } })).not.toContain('keep-fields');
    expect(ids('dataset="a"', { estimate: { ...est, events: 9, cost: 0.02 } })).toContain('slow-scan');
    expect(ids('dataset="a" host="h1"', { estimate: { ...est, events: 9, cost: 0.02 } })).not.toContain('slow-scan');
    expect(ids('dataset="a"', { estimate: { ...est, events: 9, peak: 6 } })).toContain('bursty');
  });

  it('suggests send without tee for replays', () => {
    expect(ids('dataset="a"', { tee: true })).toContain('send-no-tee');
    expect(ids('dataset="a"', { tee: false })).not.toContain('send-no-tee');
  });

  it('says nothing for a clean query', () => {
    expect(queryTips({ query: 'dataset="fw" action="deny" | project _time, src, dst', delivery: 'export' })).toEqual([]);
  });
});
