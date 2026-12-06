import { describe, expect, it, vi } from 'vitest';
import { deletability, lakeNameConflict } from '../shared/datasets.ts';
import { readOnlyQuery, vtResultsQuery, writesData } from '../shared/jobs.ts';

describe('job viewer helpers', () => {
  it('strips export and send stages, keeping pipes inside strings', () => {
    const q = 'dataset="fw" | where msg == "a | export b" | project _time, host | export to lake test1 tee=false';
    expect(writesData(q)).toBe(true);
    expect(readOnlyQuery(q)).toEqual({ query: 'dataset="fw" | where msg == "a | export b" | project _time, host', removed: ['export to lake test1 tee=false'] });
    expect(writesData('dataset="fw" | where x == "| send"')).toBe(false);
    expect(readOnlyQuery('dataset="fw" | send group=default').query).toBe('dataset="fw"');
  });

  it('builds a $vt_results query for a job', () => {
    expect(vtResultsQuery('1796.abc')).toBe('dataset="$vt_results" jobId="1796.abc" | limit 1000');
    expect(vtResultsQuery('1796.abc', '')).toBe('dataset="$vt_results" jobId="1796.abc"');
  });
});

describe('dataset delete rules', () => {
  const lh = (id: string, extra = {}) => ({ id, lakehouse: true, migratable: false, engine: 'e1', type: 'cribl_search', ...extra }) as never;
  const lake = (id: string) => ({ id, lakehouse: false, migratable: true, type: 'cribl_lake' }) as never;
  it('allows Lakehouse and own Lake datasets only', () => {
    expect(deletability(lh('fw_lh'), {})).toMatchObject({ ok: true, via: 'search' });
    expect(deletability(lh('main'), {}).ok).toBe(false);
    expect(deletability(lh('metrics_e1'), {}).ok).toBe(false);
    expect(deletability(lake('test1'), { lakeDatasetIds: new Set(['test1']) })).toMatchObject({ ok: true, via: 'lake' });
    expect(deletability(lake('default_logs'), { lakeDatasetIds: new Set(['default_logs']) }).ok).toBe(false);
    expect(deletability(lake('other'), { lakeDatasetIds: new Set(['test1']) }).ok).toBe(false);
    expect(deletability({ id: 's3x', lakehouse: false, migratable: true, type: 's3' } as never, {}).ok).toBe(false);
    expect(deletability(lh('fw_lh'), { inUseBy: 'Backfill' })).toMatchObject({ ok: false });
    expect(deletability(lh('SearchChunker2_Cache_r1'), {}).ok).toBe(false);
  });
});

describe('new Lake dataset names', () => {
  it('refuses names still being deleted or differing only in case, and allows writing into an exact match', () => {
    expect(lakeNameConflict('TEST', [{ id: 'test', deletionStartedAt: 1 }])).toMatch(/still being deleted/);
    expect(lakeNameConflict('test', [{ id: 'test', deletionStartedAt: 1 }])).toMatch(/still being deleted/);
    expect(lakeNameConflict('TEST', [{ id: 'test' }])).toMatch(/only in letter case/);
    expect(lakeNameConflict('test', [{ id: 'test' }])).toBeUndefined();
    expect(lakeNameConflict('fresh', [{ id: 'test', deletionStartedAt: 1 }])).toBeUndefined();
  });
});

describe('search job history', () => {
  it('lists jobs newest first, filtered by id, and reads either response shape', async () => {
    const { CriblApi } = await import('../shared/api.ts');
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ count: 2, items: [{ id: 'a', status: 'running', query: 'q', timeCreated: 5 }, { id: 'b', status: 'completed', query: 'q2' }] }));
    }) as never;
    const res = await new CriblApi(fetchFn, 'http://x').listJobs({ ids: ['a', 'b'], limit: 10 });
    expect(res.total).toBe(2);
    expect(res.items.map((j) => [j.id, j.status, j.created])).toEqual([['a', 'running', 5], ['b', 'completed', undefined]]);
    const u = new URL(urls[0]);
    expect(u.pathname).toBe('/m/default_search/search/jobs');
    expect(u.searchParams.getAll('id')).toEqual(['a', 'b']);
    expect(u.searchParams.get('sortDir')).toBe('desc');
  });

  it('tracks app searches in the KV store', async () => {
    const { FakeCribl } = await import('./fakeCribl.ts');
    const { KvStore, RunStore } = await import('../shared/store.ts');
    const cribl = new FakeCribl();
    const store = new RunStore(new KvStore(cribl.fetch, '/api/v1'));
    await store.trackJob({ id: 'j1', query: 'dataset="x"', source: 'Dataset x · Search', at: 1 });
    await store.trackJob({ id: 'j2', query: 'dataset="y"', source: 'Dataset y · Search', at: 2 });
    expect((await store.trackedJobs()).map((j) => j.id)).toEqual(['j2', 'j1']);
    await store.untrackJob('j2');
    expect((await store.trackedJobs()).map((j) => j.id)).toEqual(['j1']);
  });
});

describe('real Cribl responses (captured from Cribl.Cloud)', () => {
  it('counts the events an export chunk wrote: 19,060, where the old code said 0', async () => {
    const { default: text } = await import('./fixtures/export-results-QpiZLM.ndjson?raw');
    const { CriblApi, parseResults, parseExportStats } = await import('../shared/api.ts');
    expect(parseExportStats(parseResults(text).rows)).toEqual({ sent: 19060, dropped: undefined });
    // Through the same call the engine makes, with send metrics reporting 0 as they do for export.
    const fetchFn = (async (url: string) =>
      url.endsWith('/metrics') ? new Response(JSON.stringify({ metrics: { sendMetrics: { eventsOut: 0 } } })) : new Response(text)) as never;
    expect((await new CriblApi(fetchFn, 'http://x').exportStats('1796422861056.QpiZLM'))?.sent).toBe(19060);
  });

  it('tells jobs the server-side engine ran (owned by the app) from your own', async () => {
    const { default: jobs } = await import('./fixtures/jobs-owners.json');
    const { toJobInfo } = await import('../shared/api.ts');
    const [engineJob, appSearch, coreSearch] = (jobs as Record<string, unknown>[]).map(toJobInfo);
    // Real job from a server-side run: user == appId, display name "unknown". Core History's
    // My History filters on user === you, so it only shows under All History.
    expect(engineJob.appOwned).toBe(true);
    expect(engineJob.displayUser).toBeUndefined();
    // Started from the app in the browser: owned by the person, listed under My History.
    expect(appSearch.appOwned).toBe(false);
    expect(appSearch.displayUser).toBe('Example User');
    // Started in Cribl Search itself: no appId.
    expect(coreSearch.appOwned).toBe(false);
    expect(coreSearch.appId).toBeUndefined();
  });
});

describe('links into the Cribl UI', () => {
  it('builds absolute Cribl URLs from CRIBL_API_URL, on the real Search routes', async () => {
    // The app's frame has its own origin; links must use Cribl's (from CRIBL_API_URL).
    vi.stubGlobal('window', { CRIBL_API_URL: 'https://main-acme.cribl.cloud/api/v1', location: { href: 'https://apps.example.net/app-ui/x/' } });
    const { searchJobUrl, searchHistoryUrl } = await import('../src/lib/criblLinks.ts');
    expect(searchJobUrl('1796429041067.8NgokV')).toBe('https://main-acme.cribl.cloud/search/1796429041067.8NgokV');
    expect(searchHistoryUrl('1796429041067.8NgokV')).toBe('https://main-acme.cribl.cloud/search/history?scope=all-history&filter=1796429041067.8NgokV');
    vi.unstubAllGlobals();
  });
});
