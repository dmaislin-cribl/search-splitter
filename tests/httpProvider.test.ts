import { describe, expect, it } from 'vitest';
import { endpointParams, providerAdvice, readProvider, setsParam, stampedWithWindowEnd, withTimeArgs } from '../shared/httpProvider';
import { fillTimeTokens } from '../shared/query';

// Shaped like the real providers (GET …/dataset-providers/:id, live 2026-12-09); Exabeam's like its Search API.
const exabeam = readProvider({ id: 'exabeam', type: 'api_http', availableEndpoints: [{ name: 'events', method: 'POST_BODY', url: 'https://api.us-east.exabeam.cloud/search/v2/events', body: '{"filter": "${exaFilter}", "startTime": "${startTime}", "endTime": "${endTime}", "fields": ["*"], "limit": 3000}', dataField: 'rows' }] })!;
const poetry = readProvider({ id: 'PoetryDB', availableEndpoints: [{ name: 'random', url: 'https://poetrydb.org/random', method: 'GET' }, { name: 'title', url: 'https://poetrydb.org/title/${title}', method: 'GET' }] })!;
const reserved = readProvider({ id: 'bad', availableEndpoints: [{ name: 'e', url: 'https://x.example/q?from=${earliest}&to=${latest}' }] })!;
const DS = { id: 'exabeam_newscale_events_us_east' };

describe('provider params', () => {
  it('reads the variables and which are time', () => {
    expect(endpointParams(exabeam)).toEqual([{ name: 'exaFilter' }, { name: 'startTime', time: 'start' }, { name: 'endTime', time: 'end' }]);
    expect(endpointParams(poetry, ['random'])).toEqual([]);
    expect(endpointParams(poetry, ['title'])).toEqual([{ name: 'title' }]);
    expect(endpointParams(reserved).every((p) => p.reserved)).toBe(true);
  });
  it('sees an argument or a where clause', () => {
    expect(setsParam(`dataset="x" startTime='{{earliest}}'`, 'startTime')).toBe(true);
    expect(setsParam(`dataset="x" | where startTime == startISO`, 'startTime')).toBe(true);
    expect(setsParam(`dataset="x" mystartTime='a'`, 'startTime')).toBe(false);
    expect(setsParam(`dataset="x"`, 'startTime')).toBe(false);
  });
});

describe('providerAdvice', () => {
  it('a query without the time arguments: warns and adds them with the real names', () => {
    const q = `dataset="exabeam_newscale_events_us_east" exaFilter='m_collector_type=="Webhook"' | limit 100`;
    const a = providerAdvice(q, DS, exabeam);
    expect(a.level).toBe('warning');
    expect(a.message).toMatch(/doesn't pass startTime and endTime/);
    expect(a.fix).toBe(`dataset="exabeam_newscale_events_us_east" startTime='{{earliest}}' endTime='{{latest}}' exaFilter='m_collector_type=="Webhook"' | limit 100`);
    expect(fillTimeTokens(a.fix!, 0, 3600)).toContain(`startTime='1970-01-01T00:00:00Z' endTime='1970-01-01T01:00:00Z'`);
  });
  it('the user\'s KQL way passes them', () => {
    const q = `let startISO = strftime(earliestTime(), '%Y-%m-%dT%H:%M:%SZ');\nlet endISO = strftime(latestTime(), '%Y-%m-%dT%H:%M:%SZ');\ndataset="exabeam_newscale_events_us_east" exaFilter='x' | where startTime == startISO and endTime == endISO | limit 100`;
    const a = providerAdvice(q, DS, exabeam);
    expect(a).toMatchObject({ level: 'info', missing: [] });
    expect(a.message).toMatch(/passes the time range \(startTime, endTime\)/);
  });
  it('names arguments still missing', () => {
    const a = providerAdvice(`dataset="exabeam_newscale_events_us_east" startTime='{{earliest}}' endTime='{{latest}}'`, DS, exabeam);
    expect(a).toMatchObject({ level: 'warning', missing: ['exaFilter'] });
  });
  it('an API with no time range: every chunk gets the same events', () => {
    const a = providerAdvice('dataset="PoetryDB_Title"', { id: 'PoetryDB_Title', enabledEndpoints: ['random'] }, poetry);
    expect(a.level).toBe('warning');
    expect(a.message).toMatch(/each chunk delivers another copy.*one chunk/);
  });
  it('a provider using earliest/latest, which Cribl refuses', () => {
    expect(providerAdvice('dataset="bad"', { id: 'bad' }, reserved).message).toMatch(/Cribl refuses/);
  });
  it('withTimeArgs falls back to the end when the dataset term is missing', () => {
    expect(withTimeArgs('| limit 1', 'x', [{ name: 'from', time: 'start' }])).toBe(`| limit 1 from='{{earliest}}'`);
  });
});

describe('stampedWithWindowEnd', () => {
  it('spots events stamped with the window end (no time of their own)', () => {
    expect(stampedWithWindowEnd([{ _time: 3600 }, { _time: 3600.2 }], 3600)).toBe(true);
    expect(stampedWithWindowEnd([{ _time: 1796829446000 }], 1796829446)).toBe(true);
    // What Cribl actually stamps (live, PoetryDB): one second before the window's end.
    expect(stampedWithWindowEnd([{ _time: 1796824799 }], 1796824800)).toBe(true);
    expect(stampedWithWindowEnd([{ _time: 100 }, { _time: 3600 }], 3600)).toBe(false);
    expect(stampedWithWindowEnd([], 3600)).toBe(false);
  });
});

describe('unset provider variables', () => {
  it('reads the reason Cribl puts in errorStateConfig (live shape) and says what to set', async () => {
    const { jobError } = await import('../shared/api');
    const item = { status: 'failed', errorStateConfig: { coordinated: false, errors: [{ message: 'Error running search: The following parameters must be set to exact values by Provider exabeam_newscale_us_east_provider: exaFilter', category: 'user_config_error' }] } };
    const m = jobError(item)!;
    expect(m).toMatch(/^The following parameters must be set to exact values by Provider exabeam_newscale_us_east_provider: exaFilter\. /);
    expect(m).toMatch(/must set exaFilter for provider exabeam_newscale_us_east_provider, for example exaFilter='…'/);
    expect(jobError({ completionInfo: 'boom' })).toBe('boom');
    expect(jobError({ status: 'failed' })).toBeUndefined();
  });
  it('the notice says Cribl fails the search when a provider variable is unset', () => {
    const a = providerAdvice(`dataset="x" startTime='{{earliest}}' endTime='{{latest}}'`, { id: 'x' }, exabeam);
    expect(a.level).toBe('warning');
    expect(a.missing).toEqual(['exaFilter']);
    expect(a.message).toMatch(/doesn't set exaFilter, so Cribl fails the search.*Add exaFilter='…'/);
  });
});

describe('a provider body written as a JS expression (the real Exabeam provider)', () => {
  const real = readProvider({ id: 'exabeam_newscale_us_east_provider', type: 'api_http', availableEndpoints: [{ name: 'events', method: 'POST_BODY', url: 'https://api.us-east.exabeam.cloud/search/v2/events', body: 'JSON.stringify({fields:["*"],startTime:`${startTime}`,endTime:`${endTime}`,filter:`${exaFilter}`,limit:3000})' }] })!;
  it('finds startTime, endTime and exaFilter', () => {
    expect(endpointParams(real)).toEqual([{ name: 'startTime', time: 'start' }, { name: 'endTime', time: 'end' }, { name: 'exaFilter' }]);
  });
  it('adds the time arguments, and still asks for exaFilter until the query sets it', () => {
    const a = providerAdvice('dataset="exabeam_newscale_events_us_east"', { id: 'exabeam_newscale_events_us_east' }, real);
    expect(a.fix).toBe(`dataset="exabeam_newscale_events_us_east" startTime='{{earliest}}' endTime='{{latest}}'`);
    const b = providerAdvice(a.fix!, { id: 'exabeam_newscale_events_us_east' }, real);
    expect(b.missing).toEqual(['exaFilter']);
    expect(b.message).toMatch(/Cribl fails the search/);
    const ok = providerAdvice(`${a.fix} exaFilter='m_collector_type=="Webhook" AND m_collector_name=="Cribl_code42_gen"'`, { id: 'x' }, real);
    expect(ok).toMatchObject({ level: 'info', missing: [] });
    // The user's KQL way sets all three too.
    const kql = providerAdvice(`let startISO = strftime(earliestTime(), '%Y-%m-%dT%H:%M:%SZ');\nlet endISO = strftime(latestTime(), '%Y-%m-%dT%H:%M:%SZ');\ndataset="exabeam_newscale_events_us_east"\nexaFilter='m_collector_type=="Webhook"'\n| where startTime == startISO and endTime == endISO`, { id: 'x' }, real);
    expect(kql).toMatchObject({ level: 'info', missing: [] });
  });
});
