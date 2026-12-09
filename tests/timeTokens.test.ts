import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api';
import { config } from './helpers';
import { checkQuery, fillTimeTokens, hasTimeTokens, searchTimeSeconds, withTimeTokens, httpTimeAdvice, chunkQuery, withDatasets } from '../shared/query';

// The Generic HTTP API case: the dataset takes the range as query arguments (SEARCH-15283).
const HTTP = `dataset="exabeam_newscale_events_us_east" startTime='{{earliest}}' endTime='{{latest}}' exaFilter='m_collector_type=="Webhook"' | limit 10`;
const E = Date.parse('2026-11-09T12:34:24Z') / 1000;
const L = Date.parse('2026-11-09T13:34:24Z') / 1000;

describe('time tokens', () => {
  it('fills the search window as ISO by default', () => {
    expect(fillTimeTokens(HTTP, E, L)).toBe(`dataset="exabeam_newscale_events_us_east" startTime='2026-11-09T12:34:24Z' endTime='2026-11-09T13:34:24Z' exaFilter='m_collector_type=="Webhook"' | limit 10`);
  });

  it('takes the other formats', () => {
    expect(fillTimeTokens('a={{earliest:epoch}} b={{latest:epoch_ms}} c={{ earliest : ms }}', E, L)).toBe(`a=${E} b=${L * 1000} c=2026-11-09T12:34:24.000Z`);
  });

  it('leaves a query without tokens alone', () => {
    expect(fillTimeTokens('dataset="x" | limit 1', 'bad', 'bad')).toBe('dataset="x" | limit 1');
    expect(hasTimeTokens('dataset="x"')).toBe(false);
  });

  it('reads relative and ISO times', () => {
    const now = Date.parse('2026-12-09T00:00:00Z');
    expect(searchTimeSeconds('now', now)).toBe(now / 1000);
    expect(searchTimeSeconds('-1h', now)).toBe(now / 1000 - 3600);
    expect(searchTimeSeconds('2026-11-09T12:34:24Z', now)).toBe(E);
    expect(searchTimeSeconds('1700000000', now)).toBe(1_700_000_000);
  });

  it('refuses a token it does not know', () => {
    expect(() => fillTimeTokens('a={{earliest:yyyy}}', E, L)).toThrow(/Unknown time token/);
    expect(checkQuery('dataset="x" a={{latest:nope}}', 'search').some((i) => i.level === 'error')).toBe(true);
  });

  it('advises only for Generic HTTP API datasets', () => {
    const fixed = `dataset="x" startTime='2026-11-09T12:34:24Z' endTime='2026-12-09T13:34:24Z'`;
    const http = [{ id: 'x', type: 'api_http' }];
    const a = httpTimeAdvice(fixed, http)!;
    expect(a.level).toBe('warning');
    expect(a.message).toMatch(/startTime='\{\{earliest\}\}'/);
    expect(a.fix).toBe(`dataset="x" startTime='{{earliest}}' endTime='{{latest}}'`);
    // Curly quotes pasted from a chat or a doc count too.
    expect(httpTimeAdvice('dataset="x" startTime=‘2026-11-09T12:34:24Z’', http)?.level).toBe('warning');
    expect(httpTimeAdvice('dataset="x" | limit 1', http)?.level).toBe('info');
    expect(httpTimeAdvice(HTTP, [{ id: 'exabeam_newscale_events_us_east', type: 'api_http' }])?.message).toMatch(/fills/);
    // S3 and other federated datasets get the job's range already: no advice.
    expect(httpTimeAdvice(fixed, [{ id: 'x', type: 's3' }])).toBeUndefined();
    expect(httpTimeAdvice(fixed, [{ id: 'x' }])).toBeUndefined();
    expect(checkQuery(fixed, 'search')).toEqual([]);
    expect(checkQuery(HTTP, 'search')).toEqual([]);
  });

  it('every search the app creates carries its own window', async () => {
    const sent: { query: string; earliest: number; latest: number }[] = [];
    const f = (async (_u: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ items: [{ id: `j${sent.length}` }] }), { status: 200 });
    }) as typeof fetch;
    const api = new CriblApi(f, '/api/v1');
    await api.createJob(HTTP, E, L);
    await api.createJob(HTTP, L, L + 3600);
    expect(sent[0].query).toContain(`startTime='2026-11-09T12:34:24Z' endTime='2026-11-09T13:34:24Z'`);
    expect(sent[1].query).toContain(`startTime='2026-11-09T13:34:24Z' endTime='2026-11-09T14:34:24Z'`);
    expect([sent[1].earliest, sent[1].latest]).toEqual([L, L + 3600]);
  });
});

describe('withTimeTokens', () => {
  it('turns the pasted query into one with tokens', () => {
    const pasted = 'dataset=“exabeam_newscale_events_us_east”\nstartTime=‘2026-11-09T12:34:24Z’\nendTime=‘2026-12-09T13:34:24Z’\nexaFilter=‘m_collector_type==“Webhook”’\n| limit 10';
    const out = withTimeTokens(pasted);
    expect(out).toContain("startTime='{{earliest}}'");
    expect(out).toContain("endTime='{{latest}}'");
    expect(out).toContain('exaFilter=‘m_collector_type==“Webhook”’');
    expect(httpTimeAdvice(out, [{ id: 'e', type: 'api_http' }])?.level).toBe('info');
  });
  it('uses the names, then the order', () => {
    expect(withTimeTokens(`until="2026-12-09T00:00:00Z" from="2026-11-09T00:00:00.000Z"`)).toBe(`until='{{latest}}' from='{{earliest}}'`);
    expect(withTimeTokens(`a='2026-11-09 00:00:00' b='2026-12-09T00:00:00+00:00'`)).toBe(`a='{{earliest}}' b='{{latest}}'`);
  });
  it('fills the date format', () => {
    expect(fillTimeTokens('d={{earliest:date}}', E, L)).toBe('d=2026-11-09');
  });
});

// The pure-KQL way (a user's working query): earliestTime()/latestTime() follow each search's window
// (checked live: let + strftime(earliestTime()) returned the job's window, with Test query's stages too).
const KQL = `let startISO = strftime(earliestTime(), '%Y-%m-%dT%H:%M:%SZ');
let endISO = strftime(latestTime(), '%Y-%m-%dT%H:%M:%SZ');

dataset="exabeam_newscale_events_us_east"
exaFilter='m_collector_type=="Webhook" AND m_collector_name=="Cribl_code42_gen"'
| where startTime == startISO and endTime == endISO
| limit 100`;

describe('earliestTime() and latestTime()', () => {
  it('counts as handled for a Generic HTTP dataset', () => {
    const a = httpTimeAdvice(KQL, [{ id: 'exabeam_newscale_events_us_east', type: 'api_http' }])!;
    expect(a.level).toBe('info');
    expect(a.message).toMatch(/earliestTime\(\) and latestTime\(\)/);
    expect(a.fix).toBeUndefined();
  });
  it('is offered next to tokens', () => {
    expect(httpTimeAdvice('dataset="x" | limit 1', [{ id: 'x', type: 'api_http' }])?.message).toMatch(/earliestTime\(\).*\{\{earliest\}\}/s);
  });
  it('survives the app\'s rewrites', () => {
    expect(checkQuery(KQL, 'direct')).toEqual([]);
    expect(withDatasets(KQL, ['a'])).toBe(KQL.replace('dataset="exabeam_newscale_events_us_east"', 'dataset="a"'));
    expect(chunkQuery(config({ query: KQL, delivery: 'search', maxResults: 1000 }), 'r1')).toBe(`set max_results_per_search=1000; ${KQL}`);
    expect(fillTimeTokens(KQL, E, L)).toBe(KQL);
  });
});
