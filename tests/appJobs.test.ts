import { describe, expect, it } from 'vitest';
import type { SearchJobInfo } from '../shared/api';
import { appIdsOf, appJobs, jobSource } from '../shared/jobs';

const job = (id: string, created: number, over: Partial<SearchJobInfo> = {}): SearchJobInfo => ({ id, query: 'dataset="x"', status: 'completed', appOwned: false, created, raw: {}, ...over });

describe('appJobs', () => {
  it('keeps jobs tagged with the app id, adds recorded ones, marks missing as expired, newest first', () => {
    const scanned = [
      job('run1', 50, { appId: 'search-splitter', appOwned: true }),
      job('mine', 40),
      job('est', 30, { appId: 'search-splitter', query: '.show objects' }),
    ];
    const tracked = [{ id: 'old', query: 'q', at: 10 }, { id: 'gone', query: 'g', at: 5 }, { id: 'est', query: 'x', at: 30 }];
    const out = appJobs(scanned, tracked, [job('old', 10)], 'search-splitter');
    expect(out.map((j) => j.id)).toEqual(['run1', 'est', 'old', 'gone']);
    expect(out[3]!.status).toBe('expired');
  });
});

describe('jobSource', () => {
  it('names where a job came from', () => {
    expect(jobSource(job('a', 1), 'search-splitter', 'Results tab')).toBe('Results tab');
    expect(jobSource(job('a', 1, { appOwned: true }), 'search-splitter')).toBe('A run (server-side engine)');
    expect(jobSource(job('a', 1, { query: 'x | extend sc_run="1"' }), 'search-splitter')).toBe('A run');
    expect(jobSource(job('a', 1, { appId: 'search-splitter', query: '.show objects' }), 'search-splitter')).toBe('New run estimate');
    expect(jobSource(job('a', 1, { appId: 'search-splitter' }), 'search-splitter')).toBe('This app');
    expect(jobSource(job('a', 1), 'search-splitter')).toBe('—');
  });
});

describe('appIdsOf', () => {
  it('matches the dev id and the bare id', () => {
    expect(appIdsOf('__dev__search-splitter')).toEqual(['__dev__search-splitter', 'search-splitter']);
    expect(appIdsOf(undefined)).toEqual(['search-splitter']);
    expect(appJobs([{ id: 'a', query: '', status: 'completed', appOwned: false, appId: 'search-splitter', raw: {} }], [], [], appIdsOf('__dev__search-splitter'))).toHaveLength(1);
  });
});
