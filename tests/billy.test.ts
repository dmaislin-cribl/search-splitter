import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { agentRequest, advisorBriefing, agentMessages, chunkToSeconds, cleanKql, kqlRequest, parseRecommendation, replyProse, replyText, xContext, type AdvisorContext } from '../shared/billy.ts';

const ctx: AdvisorContext = {
  query: 'dataset="fw" action="deny"', datasets: ['fw'], availableDatasets: ['fw', 'proxy'], fields: ['_time', 'src'],
  earliestIso: '2026-11-01T00:00:00.000Z', latestIso: '2026-12-01T00:00:00.000Z', delivery: 'direct', destination: 'Worker Group default',
  chunk: '1 hour', chunks: 720, rowLimit: 50000, estimate: { rate: 50, events: 129_600_000, bytes: 2e11, peak: 2.5, cost: 0.01, coverage: 0.01 },
  tips: [{ id: 'x', level: 'info', title: 'Send only the fields you need', detail: '' }],
};

describe('agent request', () => {
  it('sends the context Cribl\'s own clients send, and no tools', () => {
    expect(agentRequest([{ role: 'user', content: 'hi' }], 's1', 't1')).toEqual({ messages: [{ role: 'user', content: 'hi' }], sessionId: 's1', turnId: 't1', stream: false, context: { resources: { availableDatasets: [] }, files: {} }, tools: [] });
  });
});

describe('Billy requests', () => {
  it('builds the /ai/q/kql body Cribl Search uses', () => {
    expect(kqlRequest('errors by host', ['fw'], 'dataset="fw"', ['host'])).toEqual({
      messages: [{ role: 'user', content: 'errors by host' }], datasets: [{ id: 'fw' }], fieldDescriptions: { host: {} }, currentKqlQuery: 'dataset="fw"',
    });
    expect(JSON.parse(atob(xContext('search-splitter')))).toEqual({ uiMode: 'search', app: { id: 'search-splitter' } });
  });

  it('calls the confirmed routes with the right shapes', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const api = new CriblApi(async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/ai/q/kql')) return new Response(JSON.stringify({ kql: '```kql\ncribl | dataset="fw" | summarize count() by host\n```' }));
      return new Response(JSON.stringify({ role: 'assistant', content: 'Use direct.', name: 'cribl_copilot' }));
    }, '/api/v1');
    expect(await api.billyKql('count by host', ['fw'], '', [], 'search-splitter')).toBe('dataset="fw" | summarize count() by host');
    expect(await api.billyChat('cribl_copilot', [{ role: 'user', content: 'hi' }], 'sess', 'search-splitter')).toBe('Use direct.');
    expect(calls.map((c) => c.url)).toEqual(['/api/v1/ai/q/kql', '/api/v1/ai/q/agents/cribl_copilot']);
    const body = JSON.parse(String(calls[1].init?.body));
    expect(body).toMatchObject({ messages: [{ role: 'user', content: 'hi' }], sessionId: 'sess', stream: false, tools: [] });
    expect(body.turnId).toMatch(/^[0-9a-f-]{36}$/);
    expect(((calls[1].init?.headers ?? {}) as Record<string, string>)['x-context']).toBeTruthy();
  });
});

describe('Billy replies', () => {
  it('reads JSON, NDJSON and SSE bodies', () => {
    expect(replyText('{"role":"assistant","content":"Hello"}')).toBe('Hello');
    expect(replyText('{"delta":{"content":"Hel"}}\n{"delta":{"content":"lo"}}\n')).toBe('Hello');
    expect(replyText('data: {"content":"a"}\ndata: {"content":"b"}\ndata: [DONE]')).toBe('ab');
    expect(replyText('plain words')).toBe('plain words');
    // NDJSON from the agent API: tool traffic first, the last assistant line with content is the answer.
    expect(replyText('{"role":"assistant","content":"","tool_calls":[{"id":"1"}]}\n{"role":"tool","content":"rows"}\n{"role":"assistant","content":"Use 1 day chunks."}\n')).toBe('Use 1 day chunks.');
    expect(replyText('{"role":"assistant","tool_calls":[{"id":"1"}]}\n')).toBe('');
    expect(cleanKql('cribl | dataset="a"')).toBe('dataset="a"');
  });

  it('reads recommended settings from the json block and ignores junk', () => {
    const reply = 'Use the Lake cache so nothing is sent twice.\n```json\n{"delivery":"lake","chunk":"6h","tee":false,"query":"dataset=\\"fw\\" action=\\"deny\\" | project _time, src","why":"exactly once"}\n```';
    expect(parseRecommendation(reply)).toEqual({ delivery: 'lake', chunk: '6h', tee: false, query: 'dataset="fw" action="deny" | project _time, src', why: 'exactly once' });
    expect(replyProse(reply)).toBe('Use the Lake cache so nothing is sent twice.');
    expect(parseRecommendation('```json\n{"delivery":"teleport","why":"x"}\n```')).toBeUndefined();
    expect(parseRecommendation('no block')).toBeUndefined();
    expect(chunkToSeconds('6h')).toBe(21_600);
    expect(chunkToSeconds('1w')).toBe(604_800);
  });
});

describe('Billy briefing', () => {
  it('tells Billy the deliveries, the rules, the settings and the scan', () => {
    const b = advisorBriefing(ctx);
    for (const s of ['- direct:', '- lake:', '- export-lake:', '- export-search:', '- search:', 'must not contain export or send', 'dataset="fw" action="deny"', '720 of 1 hour', 'busiest sample 2.5x', 'Send only the fields you need', '```json']) {
      expect(b).toContain(s);
    }
  });

  it('folds the briefing into the first user turn only', () => {
    const m = agentMessages('BRIEF', [{ role: 'user', content: 'replay to SIEM' }, { role: 'assistant', content: 'Which SIEM?' }, { role: 'user', content: 'Splunk' }]);
    expect(m[0].content).toBe('BRIEF\n\nMy question: replay to SIEM');
    expect(m.slice(1)).toEqual([{ role: 'assistant', content: 'Which SIEM?' }, { role: 'user', content: 'Splunk' }]);
  });
});
