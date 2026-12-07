import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { configFromSpec } from '../shared/agent/spec.ts';
import { driveRun } from '../shared/driver.ts';
import { ALERTS_DATASET, alertEventLabel, alertEvents, alertFor, alertsOnStatus, alertWhenText } from '../shared/notify.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { DEFAULT_SETTINGS, type Run, type RunConfig } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const lake = { lakeId: 'default', datasetId: 'SearchChunker2_Cache_r1', retentionDays: 7, exportClause: 'export to lake {dataset}', deleteAfterSend: true, autoSend: false };

function setup(cfg: Partial<RunConfig>) {
  const cribl = new FakeCribl();
  cribl.notificationTargetList = [{ id: 'ops_slack', type: 'slack' }];
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const run = createRun(config({ latest: 1_000 + 86_400, ...cfg }), 'browser', 'r1', clock);
  const until = async (pred: (r: Run) => boolean) => {
    let r: Run | undefined;
    for (let i = 0; i < 150; i++) {
      r = await driveRun('r1', { api, store, engine: 'browser', now: () => clock });
      if (r && pred(r)) return r;
      clock += 5_000;
    }
    throw new Error(`not met; last ${r?.status}`);
  };
  const alertEventsWritten = () => [...cribl.jobs.values()].filter((j) => j.query.includes(`export to lake ${ALERTS_DATASET}`)).map((j) => j.query);
  return { cribl, store, run, until, now: () => clock, alertEventsWritten };
}

describe('alert events', () => {
  it('reads runs saved before 1.3.12 and any combination after', () => {
    expect(alertEvents({ on: 'failure' })).toEqual(['failure']);
    expect(alertEvents({ on: 'always' })).toEqual(['failure', 'success']);
    expect(alertEvents({ events: ['success', 'cache_ready'] })).toEqual(['cache_ready', 'success']);
    expect(alertEvents(undefined)).toEqual([]);
  });

  it('alerts only on the ticked outcomes', () => {
    expect(alertsOnStatus({ events: ['success'] }, 'completed')).toBe(true);
    expect(alertsOnStatus({ events: ['success'] }, 'failed')).toBe(false);
    expect(alertsOnStatus({ events: ['failure'] }, 'completed_with_errors')).toBe(true);
    expect(alertsOnStatus({ events: ['cache_ready'] }, 'completed')).toBe(false);
    expect(alertsOnStatus({ on: 'always' }, 'cancelled')).toBe(true);
  });

  it('drops cache_ready outside Lake cache runs, and none ticked = no alert', () => {
    expect(alertFor(['cache_ready'], false, [])).toBeUndefined();
    expect(alertFor([], true, [])).toBeUndefined();
    expect(alertFor(['success', 'cache_ready'], true, [{ id: 'ops_slack', type: 'slack' }])).toEqual({ events: ['cache_ready', 'success'], notify: [{ id: 'ops_slack', type: 'slack' }] });
  });

  it('labels a Lake cache run’s success as delivered', () => {
    expect(alertEventLabel('success', true)).toMatch(/delivered/);
    expect(alertWhenText({ events: ['failure', 'cache_ready', 'success'] }, true)).toBe('When the cache is complete, when delivered or if it fails');
    expect(alertWhenText({ on: 'always' }, false)).toBe('When it finishes');
  });

  it('AI spec takes alertEvents, keeping cache_ready for lake only', () => {
    const base = { query: 'dataset="a"', earliest: '-1d', chunk: '1h' };
    expect(configFromSpec({ ...base, alertEvents: ['success', 'cache_ready'] }, DEFAULT_SETTINGS, { runId: 'x', nowSec: 100_000 }).config?.alert).toEqual({ events: ['success'] });
  });
});

describe('Lake cache: two notifications', () => {
  it('notifies when the cache is complete, then again when it is delivered', async () => {
    const t = setup({ delivery: 'lake', lake, send: { group: 'default', tee: false }, alert: { events: ['cache_ready', 'success'], notify: [{ id: 'ops_slack', type: 'slack' }] } });
    await t.store.saveRun(t.run);
    const waiting = await t.until((r) => r.status === 'waiting_to_send' && !!r.cacheAlerted);
    expect(waiting.cacheAlerted).toMatchObject({ notified: ['ops_slack'] });
    expect(waiting.alerted).toBeUndefined();
    const first = t.alertEventsWritten();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(/status="cache_ready"/);
    expect(first[0]).toMatch(/cache ready, [0-9,]+ events. Choose Deliver in Search Splitter/);

    await t.store.queueCommand({ id: 'k1', runId: 'r1', type: 'send', at: t.now() });
    const done = await t.until((r) => r.status === 'completed' && !!r.alerted);
    expect(done.alerted).toMatchObject({ notified: ['ops_slack'] });
    const all = t.alertEventsWritten();
    expect(all).toHaveLength(2);
    expect(all[1]).toMatch(/status="completed"/);
  });

  it('with only failure ticked, a good Lake cache run sends nothing', async () => {
    const t = setup({ delivery: 'lake', lake: { ...lake, autoSend: true }, send: { group: 'default', tee: false }, alert: { events: ['failure'], notify: [{ id: 'ops_slack', type: 'slack' }] } });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => x.status === 'completed' && !!x.alerted);
    expect(r.cacheAlerted).toBeUndefined();
    expect(t.alertEventsWritten()).toHaveLength(0);
  });
});

describe('Lake datasets in route summaries', () => {
  it('shows the app Lake Destination as its dataset', async () => {
    const { routedText } = await import('../shared/deliver.ts');
    expect(routedText(['devnull', 'search_splitter_lake_fw_replay'], [{ datasetId: 'fw_replay' }])).toBe('devnull, Lake dataset fw_replay');
    expect(routedText(['search_splitter_lake_web_1'], [{ datasetId: 'web-1' }])).toBe('Lake dataset web-1');
  });
});

describe('System Messages at each stage', () => {
  it('posts one short message per stage of a Lake cache run, including ready to deliver', async () => {
    const t = setup({ delivery: 'lake', lake, send: { group: 'default', tee: false }, stageMessages: true });
    const posted: Array<{ title: string; text: string; id: string }> = [];
    const orig = t.cribl.fetch.bind(t.cribl);
    t.cribl.fetch = async (u: string, i?: RequestInit) => {
      if (u.endsWith('/system/messages') && i?.method === 'POST') { posted.push(JSON.parse(String(i.body))); return new Response(JSON.stringify({ count: 1, items: [] }), { status: 200 }); }
      return orig(u, i);
    };
    await t.store.saveRun(t.run);
    await t.until((r) => r.status === 'waiting_to_send' && !!r.stageMessages?.includes('ready'));
    await t.store.queueCommand({ id: 'k1', runId: 'r1', type: 'send', at: t.now() });
    await t.until((r) => r.status === 'completed' && !!r.stageMessages?.includes('completed'));
    expect(posted.map((m) => m.title)).toEqual(['Search Splitter: started', 'Search Splitter: ready to deliver', 'Search Splitter: delivering', 'Search Splitter: finished']);
    expect(posted[1].text).toMatch(/^".+": cache ready, [\d,]+ events\. Choose Deliver in Search Splitter\.$/);
    for (const m of posted) expect(m.text.length).toBeLessThan(110);
    expect(new Set(posted.map((m) => m.id)).size).toBe(posted.length);
  });

  it('is off unless asked, and the AI spec turns it on by default', () => {
    expect(configFromSpec({ query: 'dataset="a"', earliest: '-1d', chunk: '1h' }, DEFAULT_SETTINGS, { runId: 'x', nowSec: 100_000 }).config?.stageMessages).toBe(true);
  });
});

describe('Health: dig into API errors', () => {
  it('keeps the recent errors with Cribl’s message and explains them', async () => {
    const { ApiStats, explainApiError, errorText } = await import('../shared/health.ts');
    const stats = new ApiStats();
    const f = stats.wrap(async (u: string) => (u.includes('kvstore') ? new Response('', { status: 404 }) : new Response(JSON.stringify({ message: 'Dataset already exists' }), { status: 409 })), () => 5);
    await f('/api/v1/kvstore/settings');
    await f('/api/v1/products/lake/lakes/default/datasets', { method: 'POST' });
    expect(stats.byClass.lake?.recent?.[0]).toEqual({ at: 5, status: 409, method: 'POST', path: '/products/lake/lakes/default/datasets', message: 'Dataset already exists' });
    expect(explainApiError(stats.byClass.kv!.recent![0]).expected).toBe(true);
    expect(explainApiError(stats.byClass.lake!.recent![0]).expected).toBe(true);
    expect(explainApiError({ status: 403, method: 'GET', path: '/m/default/routes/default' })).toMatchObject({ expected: false });
    expect(errorText('x'.repeat(300))!.length).toBe(198);
  });
});
