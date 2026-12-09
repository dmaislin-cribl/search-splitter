// Migrate from Splunk (shared/splunk.ts): SPL pass-through over Generic HTTP API datasets, either one
// oneshot call per chunk (capped by Splunk's maxresultrows) or a Splunk search job read page by page.
import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { chunkCountQuery } from '../shared/countCheck.ts';
import { driveRun } from '../shared/driver.ts';
import { chunkQuery } from '../shared/query.ts';
import { createRun, validateConfig } from '../shared/runs.ts';
import {
  cleanupStage, decodeSpl, encodeSpl, isSplunkUrl, jobQuery, oneshotQuery, pageQuery, pageRowCap, pageSize, readSid, readStatus,
  splForCount, splForSearch, splunkProblems, splunkRunQuery, splunkSizeQuery, statusQuery, testPaged, type SplunkConfig,
} from '../shared/splunk.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { DEFAULT_SETTINGS, type Run, type RunConfig } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const ONESHOT: SplunkConfig = { mode: 'oneshot', spl: 'index=tracemill sourcetype=app', dataset: 'splunkds' };
const PAGED: SplunkConfig = { mode: 'paged', spl: 'index=tracemill', dataset: 'splunk_job', statusDataset: 'splunk_status', resultsDataset: 'splunk_results', pageSize: 10_000 };

describe('SPL', () => {
  it('adds search and the time copy, and leaves generating commands alone', () => {
    expect(splForSearch('index=fw')).toBe('search index=fw | eval _splunk_time=_time');
    expect(splForSearch('search index=fw | head 100')).toBe('search index=fw | head 100 | eval _splunk_time=_time');
    expect(splForSearch('| tstats count where index=fw')).toBe('| tstats count where index=fw | eval _splunk_time=_time');
    expect(splForCount('index=fw')).toBe('search index=fw | stats count');
  });
  it('encodes what would break a form body or the KQL quotes, and decodes back', () => {
    const spl = `search index=fw msg="a&b" | eval x=a+b | where y='z' | eval p="100%"`;
    const enc = encodeSpl(spl);
    expect(enc).not.toMatch(/[&+']/);
    expect(enc).toContain('index=fw msg="a%26b"');
    expect(decodeSpl(enc)).toBe(spl);
  });
});

describe('queries', () => {
  it('oneshot: one dataset, time tokens and the cleanup', () => {
    expect(oneshotQuery(ONESHOT)).toBe(`dataset="splunkds" query='search index=tracemill sourcetype=app | eval _splunk_time=_time' startTime='{{earliest:epoch}}' endTime='{{latest:epoch}}'${cleanupStage()}`);
    expect(cleanupStage()).toMatch(/^ \| extend _time=coalesce\(todouble\(_splunk_time\), _time\) \| project-away _splunk_time, _bkt, _cd/);
  });
  it('paged: the job, its status and one page', () => {
    expect(jobQuery(PAGED)).toBe(`dataset="splunk_job" query='search index=tracemill | eval _splunk_time=_time' startTime='{{earliest:epoch}}' endTime='{{latest:epoch}}'`);
    expect(statusQuery(PAGED, '1700.42')).toBe(`dataset="splunk_status" sid='1700.42'`);
    expect(pageQuery(PAGED, '1700.42', 20_000, 10_000)).toBe(`dataset="splunk_results" sid='1700.42' offset='20000' count='10000'${cleanupStage()}`);
    expect(splunkRunQuery(PAGED)).toBe(`dataset="splunk_results"${cleanupStage()}`);
  });
  it('uses the provider\'s own argument names', () => {
    expect(oneshotQuery({ ...ONESHOT, params: { spl: 'spl', start: 'et', end: 'lt' } })).toMatch(/^dataset="splunkds" spl='.*' et='\{\{earliest:epoch\}\}' lt='\{\{latest:epoch\}\}'/);
  });
  it('the job and status phases deliver nothing; a page gets the run\'s delivery', () => {
    const cfg = config({ delivery: 'direct', send: { group: 'default', tee: false }, splunk: PAGED, query: splunkRunQuery(PAGED) });
    expect(chunkQuery(cfg, 'r1', undefined, { splunk: { phase: 'job' } })).toBe(jobQuery(PAGED));
    expect(chunkQuery(cfg, 'r1', undefined, { splunk: { phase: 'wait', sid: 'S' } })).toBe(statusQuery(PAGED, 'S'));
    const page = chunkQuery(cfg, 'r1', undefined, { splunk: { phase: 'page', sid: 'S', offset: 0 } });
    expect(page).toMatch(/^dataset="splunk_results" sid='S' offset='0' count='10000' \| extend _time=.* \| send/);
  });
  it('counts with Splunk for oneshot, and refuses for paged (it uses the job\'s resultCount)', () => {
    const c = { id: 'c1', earliest: 0, latest: 60, status: 'completed' as const, attempts: 1 };
    expect(chunkCountQuery(config({ splunk: ONESHOT, query: oneshotQuery(ONESHOT) }), c)).toBe(`dataset="splunkds" query='search index=tracemill sourcetype=app | stats count' startTime='{{earliest:epoch}}' endTime='{{latest:epoch}}' | summarize n=sum(tolong(count))`);
    expect(() => chunkCountQuery(config({ splunk: PAGED }), c)).toThrow(/status dataset/);
  });
});

describe('reading Splunk', () => {
  it('finds the sid', () => {
    expect(readSid([{ sid: '1700000000.123' }])).toBe('1700000000.123');
    expect(readSid([{ entry: [{ name: 'abc' }] }])).toBe('abc');
    expect(readSid([{ messages: [] }])).toBeUndefined();
  });
  it('reads the job status, nested or flattened', () => {
    expect(readStatus([{ name: 'S', content: { isDone: true, dispatchState: 'DONE', resultCount: 25000, eventCount: 25000 } }])).toEqual({ done: true, resultCount: 25000, eventCount: 25000 });
    expect(readStatus([{ 'content.isDone': '0', 'content.dispatchState': 'RUNNING' }])).toMatchObject({ done: false });
    expect(readStatus([{ entry: [{ content: { isDone: false, dispatchState: 'FAILED', isFailed: true, messages: [{ type: 'FATAL', text: 'Unknown search command' }] } }] }])).toMatchObject({ done: true, failed: 'Unknown search command' });
    expect(readStatus([{ foo: 1 }])).toBeUndefined();
  });
  it('recognizes a Splunk endpoint', () => {
    expect(isSplunkUrl('https://splunk.example.com:8089/services/search/jobs')).toBe(true);
    expect(isSplunkUrl('https://h:8089/services/search/v2/jobs/${sid}/results')).toBe(true);
    expect(isSplunkUrl('https://api.example.com/v1/search')).toBe(false);
  });
});

describe('sizes and setup', () => {
  it('pages stay at or under 50,000 and the row limit where it caps the page job', () => {
    expect(pageSize({ pageSize: 80_000 })).toBe(50_000);
    expect(pageSize({}, 5_000)).toBe(5_000);
    expect(pageRowCap(config({ delivery: 'search', rowLimit: 20_000 }))).toBe(20_000);
    expect(pageRowCap(config({ delivery: 'export', export: { kind: 'lake', datasetId: 'x', tag: false, tee: false }, rowLimit: 20_000 }))).toBeUndefined();
  });
  it('names what is missing', () => {
    expect(splunkProblems({ ...PAGED, resultsDataset: undefined, spl: 'index=fw earliest=-1d' })).toEqual([
      'Migrate from Splunk: take earliest= and latest= out of the SPL. Each chunk passes its own window.',
      'Migrate from Splunk: choose the dataset that reads the job\'s results.',
    ]);
    expect(splunkProblems({ ...PAGED, statusDataset: undefined }, { verifyCounts: true })[0]).toMatch(/Verify counts needs the status dataset/);
    expect(validateConfig(config({ splunk: { ...ONESHOT, spl: ' ' }, query: oneshotQuery(ONESHOT) }), DEFAULT_SETTINGS).join(' ')).toMatch(/choose what to copy/);
  });
});

// ---- engine: job + pages ------------------------------------------------------------------------

function setup(cfg: Partial<RunConfig>) {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const run = createRun(config({ latest: 1_000 + 3600, chunkSeconds: 3600, ...cfg }), 'browser', 'r1', clock);
  const until = async (pred: (r: Run) => boolean) => {
    let r: Run | undefined;
    for (let i = 0; i < 400; i++) {
      r = await driveRun('r1', { api, store, engine: 'browser', now: () => clock });
      if (r && pred(r)) return r;
      clock += 5_000;
    }
    throw new Error(`not met; last ${r?.status}`);
  };
  return { cribl, store, run, until };
}

/** A Splunk search head behind three datasets: `total` events per job, done after `donePolls` status reads. */
function splunk(t: ReturnType<typeof setup>, total: number, opts: { donePolls?: number; resultCount?: number; failPageAt?: number } = {}) {
  let statusReads = 0;
  const seen = { jobs: 0, pages: [] as number[] };
  let failed = false;
  t.cribl.planner = (j) => {
    if (/^dataset="splunk_job"/.test(j.query)) { seen.jobs++; return { final: 'completed', rows: [{ sid: `S${seen.jobs}` }] }; }
    if (/^dataset="splunk_status"/.test(j.query)) {
      statusReads++;
      const done = statusReads > (opts.donePolls ?? 1);
      return { final: 'completed', rows: [{ name: 'S', content: { isDone: done, dispatchState: done ? 'DONE' : 'RUNNING', resultCount: opts.resultCount ?? total } }] };
    }
    const m = j.query.match(/offset='(\d+)' count='(\d+)'/);
    if (m) {
      const offset = Number(m[1]);
      const n = Math.max(0, Math.min(Number(m[2]), total - offset));
      seen.pages.push(offset);
      if (opts.failPageAt === offset && !failed) { failed = true; return { final: 'failed', reason: 'Splunk went away', sent: 0, dropped: 0 }; }
      return { final: 'completed', count: n, sent: n, dropped: 0 };
    }
    return { final: 'completed', count: 0 };
  };
  return seen;
}

describe('engine: Splunk job + pages', () => {
  it('Search only: creates the job, waits for it, reads every page, and checks Splunk\'s count', async () => {
    const t = setup({ delivery: 'search', rowLimit: 50_000, splunk: PAGED, query: splunkRunQuery(PAGED) });
    const seen = splunk(t, 25_000, { donePolls: 2 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    const [c] = done.chunks;
    expect(c).toMatchObject({ status: 'completed', eventCount: 25_000, attempts: 1, check: { source: 25_000 } });
    expect(c.maybeTruncated).toBeFalsy();
    expect(seen).toEqual({ jobs: 1, pages: [0, 10_000, 20_000] });
    expect(c.splunk).toMatchObject({ sid: 'S1', pages: 3, expected: 25_000 });
    expect(done.log.some((l) => /Splunk finished the search: 25,000 events; reading them 10,000 at a time/.test(l.message))).toBe(true);
    expect(done.log.some((l) => /Read all 3 pages of Splunk job S1 \(25,000 events\)/.test(l.message))).toBe(true);
  });

  it('flags a chunk that came through short of Splunk\'s count', async () => {
    const t = setup({ delivery: 'search', rowLimit: 50_000, splunk: PAGED, query: splunkRunQuery(PAGED) });
    splunk(t, 15_000, { resultCount: 18_000 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0]).toMatchObject({ status: 'completed', eventCount: 15_000, maybeTruncated: true, check: { source: 18_000 } });
    expect(done.log.some((l) => /Splunk found 18,000 events; 15,000 came through its 2 pages/.test(l.message))).toBe(true);
  });

  it('without a status dataset: reads pages until a short one', async () => {
    const s = { ...PAGED, statusDataset: undefined };
    const t = setup({ delivery: 'search', rowLimit: 50_000, splunk: s, query: splunkRunQuery(s) });
    const seen = splunk(t, 20_000);
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0]).toMatchObject({ status: 'completed', eventCount: 20_000 });
    expect(done.chunks[0].check).toBeUndefined();
    expect(seen.pages).toEqual([0, 10_000, 20_000]); // the third page is empty, so it was the last
  });

  it('pages are never bigger than the row limit that caps them', async () => {
    const t = setup({ delivery: 'search', rowLimit: 4_000, splunk: PAGED, query: splunkRunQuery(PAGED) });
    const seen = splunk(t, 9_000);
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(seen.pages).toEqual([0, 4_000, 8_000]);
    expect(done.chunks[0]).toMatchObject({ eventCount: 9_000 });
    expect(done.chunks[0].maybeTruncated).toBeFalsy(); // the total passes the row limit; pages didn't
  });

  it('Direct to Stream: a failed page is read again, not the whole job (earlier pages were sent)', async () => {
    const t = setup({ delivery: 'direct', send: { group: 'default', tee: false }, splunk: PAGED, query: splunkRunQuery(PAGED) });
    const seen = splunk(t, 25_000, { failPageAt: 10_000 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0]).toMatchObject({ status: 'completed', sentCount: 25_000, attempts: 2 });
    expect(seen.jobs).toBe(1);
    expect(seen.pages).toEqual([0, 10_000, 10_000, 20_000]);
  });

  it('Search only: a failed page starts a new Splunk job (a re-run can\'t duplicate)', async () => {
    const t = setup({ delivery: 'search', rowLimit: 50_000, splunk: PAGED, query: splunkRunQuery(PAGED) });
    const seen = splunk(t, 25_000, { failPageAt: 10_000 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0]).toMatchObject({ status: 'completed', eventCount: 25_000, attempts: 2 });
    expect(seen.jobs).toBe(2);
    expect(seen.pages).toEqual([0, 10_000, 0, 10_000, 20_000]);
    expect(done.chunks[0].splunk?.sid).toBe('S2');
  });

  it('Lake cache: every page of an attempt carries the same tag, so the cache count adds up', async () => {
    const lake = { lakeId: 'default', datasetId: 'SearchSplitter_Cache_r1', retentionDays: 7, exportClause: 'export to lake {dataset}', deleteAfterSend: true, autoSend: false };
    const t = setup({ delivery: 'lake', lake, send: { group: 'default', tee: false }, splunk: PAGED, query: splunkRunQuery(PAGED) });
    splunk(t, 25_000);
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    const c = done.chunks[0];
    expect(c).toMatchObject({ status: 'completed', eventCount: 25_000, writtenCount: 25_000 });
    const pageQueries = [...t.cribl.jobs.values()].map((j) => j.query).filter((q) => /^dataset="splunk_results"/.test(q));
    expect(pageQueries).toHaveLength(3);
    expect(new Set(pageQueries.map((q) => q.match(/sc_try="([^"]+)"/)?.[1])).size).toBe(1);
  });

  it('fails the attempt when Splunk gives no sid', async () => {
    const t = setup({ delivery: 'search', rowLimit: 50_000, retries: 0, splunk: PAGED, query: splunkRunQuery(PAGED) });
    t.cribl.planner = () => ({ final: 'completed', rows: [{ messages: [{ type: 'ERROR', text: 'Unauthorized' }] }] });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0]).toMatchObject({ status: 'failed' });
    expect(done.chunks[0].error).toMatch(/didn't return a search job id \(sid\)/);
  });
});

describe('Test query for job + pages', () => {
  it('creates the job, waits for it, and reads the first page', async () => {
    const queries: string[] = [];
    let polls = 0;
    const api = {
      async runAndWait(q: string) {
        queries.push(q);
        if (q.startsWith('dataset="splunk_job"')) return { rows: [{ sid: 'S9' }] };
        if (q.startsWith('dataset="splunk_status"')) return { rows: [{ content: { isDone: ++polls > 1, resultCount: 42 } }] };
        return { rows: [{ _raw: 'e1' }, { _raw: 'e2' }] };
      },
    };
    const r = await testPaged(api, PAGED, 0, 60, 20, 60_000, async () => undefined);
    expect(r).toEqual({ rows: [{ _raw: 'e1' }, { _raw: 'e2' }], sid: 'S9', expected: 42 });
    expect(queries.at(-1)).toMatch(/^dataset="splunk_results" sid='S9' offset='0' count='20'/);
    expect(polls).toBe(2);
  });
  it('says what is wrong when Splunk gives no sid', async () => {
    await expect(testPaged({ runAndWait: async () => ({ rows: [{}] }) }, PAGED, 0, 60)).rejects.toThrow(/didn't return a search job id/);
  });
  it('sizes oneshot with Splunk\'s count', () => {
    expect(splunkSizeQuery(ONESHOT)).toMatch(/\| stats count' .* \| summarize events=sum\(tolong\(count\)\)$/);
  });
});
