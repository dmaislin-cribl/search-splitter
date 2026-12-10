// Connect to Splunk (shared/splunkSetup.ts): the provider and datasets the app creates, the index list,
// and SPL from picks.
import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { readProvider } from '../shared/httpProvider.ts';
import { endpointParams } from '../shared/httpProvider.ts';
import { oneshotQuery } from '../shared/splunk.ts';
import {
  authHeader, authProblem, connectedConfig, connectionHost, describeConnect, indexSpan, normalizeHost, parseIndexes, splFromPicks,
  splunkDatasetBody, splunkProviderBody, SPLUNK_PROVIDER_ID,
} from '../shared/splunkSetup.ts';

describe('the search head', () => {
  it('adds https and port 8089, keeps another port, refuses http and bare names', () => {
    expect(normalizeHost('splunk.battlemoon.com')).toEqual({ host: 'https://splunk.battlemoon.com:8089' });
    expect(normalizeHost(' https://splunk.example.com:8090/en-US/app ')).toEqual({ host: 'https://splunk.example.com:8090' });
    expect(normalizeHost('http://splunk.example.com').error).toMatch(/https/);
    expect(normalizeHost('splunk').error).toMatch(/full host name/);
    expect(normalizeHost('').error).toMatch(/Enter your Splunk/);
  });
  it('signs in with a token or Basic', () => {
    expect(authHeader({ kind: 'token', token: ' abc ' })).toBe('Bearer abc');
    expect(authHeader({ kind: 'basic', user: 'admin', password: 'pä ss' })).toBe(`Basic ${btoa(String.fromCharCode(...new TextEncoder().encode('admin:pä ss')))}`);
    expect(authProblem({ kind: 'token', token: '' })).toMatch(/token/);
    expect(authProblem({ kind: 'basic', user: 'a', password: '' })).toMatch(/password/);
  });
});

describe('the provider and datasets', () => {
  const body = splunkProviderBody('https://splunk.example.com:8089', { kind: 'token', token: 't0k' });
  it('has five endpoints in Cribl\'s shape, with the Authorization header', () => {
    expect(body).toMatchObject({ id: SPLUNK_PROVIDER_ID, type: 'api_http', authenticationMethod: 'none', paginationMethod: 'none' });
    expect(body.availableEndpoints.map((e) => [e.name, e.method])).toEqual([['oneshot', 'POST_BODY'], ['job', 'POST_BODY'], ['status', 'GET'], ['results', 'GET'], ['indexes', 'GET']]);
    for (const e of body.availableEndpoints) expect(e.headers).toContainEqual({ name: 'Authorization', value: "'Bearer t0k'" });
    expect(body.availableEndpoints[0].headers).toContainEqual({ name: 'Content-Type', value: "'application/x-www-form-urlencoded'" });
    expect(body.availableEndpoints[3].url).toBe('https://splunk.example.com:8089/services/search/v2/jobs/${sid}/results?output_mode=json&offset=${offset}&count=${count}');
    expect(body.availableEndpoints[4]).toMatchObject({ url: 'https://splunk.example.com:8089/services/data/indexes?output_mode=json&count=0', dataField: 'entry' });
  });
  it('the oneshot endpoint takes exactly the arguments the run query passes', () => {
    const p = readProvider(body)!;
    const names = endpointParams(p, ['oneshot']).map((x) => x.name).sort();
    expect(names).toEqual(['endTime', 'query', 'startTime']);
    expect(oneshotQuery(connectedConfig('oneshot', 'index=fw'))).toMatch(/^dataset="search_splitter_splunk_oneshot" query='search index=fw/);
    expect(connectionHost(p)).toBe('https://splunk.example.com:8089');
  });
  it('one dataset per endpoint, on the app\'s provider', () => {
    expect(splunkDatasetBody('results', 'h')).toMatchObject({ id: 'search_splitter_splunk_results', type: 'api_http', provider: SPLUNK_PROVIDER_ID, enabledEndpoints: ['results'] });
    expect(connectedConfig('paged', 'index=fw', 5000)).toEqual({ mode: 'paged', spl: 'index=fw', dataset: 'search_splitter_splunk_job', statusDataset: 'search_splitter_splunk_status', resultsDataset: 'search_splitter_splunk_results', pageSize: 5000 });
  });
  it('says what it will create, and only what is missing', () => {
    const fresh = describeConnect('https://h:8089', false, []);
    expect(fresh[0]).toMatch(/^Create a Generic HTTP API provider, search_splitter_splunk/);
    expect(fresh[1]).toMatch(/Create 5 datasets/);
    expect(describeConnect('https://h:8089', true, ['search_splitter_splunk_oneshot', 'search_splitter_splunk_job', 'search_splitter_splunk_status', 'search_splitter_splunk_results'])[1]).toBe('Create the dataset on it: search_splitter_splunk_indexes.');
  });
  it('the API client only writes the app\'s own providers and datasets', async () => {
    const calls: string[] = [];
    const api = new CriblApi(async (u: string, i?: RequestInit) => { calls.push(`${i?.method} ${u}`); return new Response('{}', { status: 200 }); }, '/api/v1');
    await expect(api.saveHttpProvider({ id: 'exabeam' }, true)).rejects.toThrow(/only writes its own/);
    await expect(api.createHttpDataset({ id: 'mine', provider: 'x' })).rejects.toThrow(/only creates its own/);
    await api.saveHttpProvider({ id: SPLUNK_PROVIDER_ID }, false);
    await api.saveHttpProvider({ id: SPLUNK_PROVIDER_ID }, true);
    expect(calls).toEqual(['POST /api/v1/m/default_search/search/dataset-providers', 'PATCH /api/v1/m/default_search/search/dataset-providers/search_splitter_splunk']);
  });
});

describe('indexes and SPL', () => {
  it('reads Splunk\'s index list, nested or flattened, internal last', () => {
    const rows = [
      { name: '_internal', content: { totalEventCount: '900', minTime: '2026-01-01T00:00:00+00:00', maxTime: '2026-12-09T00:00:00+00:00' } },
      { name: 'fw', content: { totalEventCount: '12345', minTime: '2026-11-01T00:00:00+00:00', maxTime: '2026-12-01T10:00:00+00:00', disabled: false } },
      { name: 'web', 'content.totalEventCount': 50, 'content.minTime': '1764547200', 'content.disabled': '1' },
    ];
    const list = parseIndexes(rows);
    expect(list.map((i) => i.name)).toEqual(['fw', 'web', '_internal']);
    expect(list[0]).toMatchObject({ events: 12345, earliest: Date.UTC(2026, 10, 1) / 1000, internal: false, disabled: false });
    expect(list[1]).toMatchObject({ events: 50, earliest: 1764547200, disabled: true });
    expect(list[2].internal).toBe(true);
    expect(indexSpan(list, ['fw', '_internal'])).toEqual({ earliest: Date.UTC(2026, 0, 1) / 1000, latest: Date.UTC(2026, 11, 9) / 1000 + 1 });
    expect(indexSpan(list, [])).toBeUndefined();
  });
  it('builds SPL from the picks', () => {
    expect(splFromPicks({ indexes: ['fw'] })).toBe('index=fw');
    expect(splFromPicks({ indexes: ['fw', 'web logs'], sourcetype: 'pan:traffic', filter: 'action=blocked' })).toBe('(index=fw OR index="web logs") sourcetype=pan:traffic action=blocked');
    expect(splFromPicks({ indexes: [] })).toBe('');
  });
});
