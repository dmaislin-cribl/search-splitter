import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import {
  countSaysReady, ddaaEndpoints, ddaaQuery, indexesInSpl, isSplunkCloudHost, normalizeRestoreStatus, overlappingRestores, readRestoreSize, readRestores,
  restoreCountQuery, restoreCountSpl, restoreProblems, splunkWebIndexesUrl, statusForRange, type RestoreConfig,
} from '../shared/ddaa.ts';
import { driveRun } from '../shared/driver.ts';
import { flowSources } from '../shared/flowModel.ts';
import { createRun } from '../shared/runs.ts';
import { splunkEndpoints } from '../shared/splunk.ts';
import { connectionRoles, describeConnect, providerHasDdaa, splunkProviderBody } from '../shared/splunkSetup.ts';
import { KvStore, RunStore, summarize } from '../shared/store.ts';
import type { Command, Run, RunConfig } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';


describe('DDAA helpers', () => {
  it('tells Splunk Cloud hosts from Enterprise ones', () => {
    expect(isSplunkCloudHost('https://acme.splunkcloud.com:8089')).toBe(true);
    expect(isSplunkCloudHost('es-acme.splunkcloud.com')).toBe(true);
    expect(isSplunkCloudHost('https://ec2-3-17-27-161.us-east-2.compute.amazonaws.com:8089')).toBe(false);
    expect(isSplunkCloudHost(undefined)).toBe(false);
    expect(splunkWebIndexesUrl('https://acme.splunkcloud.com:8089')).toBe('https://acme.splunkcloud.com/en-US/manager/search/data/indexes');
  });

  it('counts with tstats through the oneshot dataset, over the run range', () => {
    expect(restoreCountSpl(['fw'])).toBe('| tstats count where index=fw');
    expect(restoreCountSpl(['fw', 'my idx'])).toBe('| tstats count where (index=fw OR index="my idx")');
    const q = restoreCountQuery('search_splitter_splunk_oneshot', ['fw']);
    expect(q).toBe(`dataset="search_splitter_splunk_oneshot" query='| tstats count where index=fw' startTime='{{earliest:epoch}}' endTime='{{latest:epoch}}' | summarize n=sum(tolong(count))`);
  });

  it('builds one call per index for each DDAA step', () => {
    expect(ddaaQuery('search_splitter_splunk_ddaa_size', 'fw')).toBe(`dataset="search_splitter_splunk_ddaa_size" index='fw' startTime='{{earliest:epoch}}' endTime='{{latest:epoch}}'`);
    expect(ddaaQuery('search_splitter_splunk_ddaa_restore', 'fw', { email: 'a@b.c' })).toContain(`email='a@b.c'`);
    expect(ddaaQuery('search_splitter_splunk_ddaa_status', 'fw')).toBe(`dataset="search_splitter_splunk_ddaa_status" index='fw'`);
    expect(ddaaQuery('search_splitter_splunk_ddaa_clear', 'fw', { restoreId: 'r9' })).toBe(`dataset="search_splitter_splunk_ddaa_clear" index='fw' restoreId='r9'`);
    for (const e of ddaaEndpoints('https://h:8089')) expect(e.url).toContain('${index}');
  });

  it('reads Splunk\'s status words and restore entries in any shape', () => {
    expect(normalizeRestoreStatus('in_progress')).toBe('In progress');
    expect(normalizeRestoreStatus('SUCCEEDED')).toBe('Success');
    expect(normalizeRestoreStatus('Expired')).toBe('Expired');
    expect(normalizeRestoreStatus('weird')).toBeUndefined();
    const rows = [
      { entry: [{ name: 'r1', content: { status: 'Success', earliest_time: 100, latest_time: 200 } }] },
      { 'content.status': 'Pending', 'content.restore_id': 'r2', 'content.earliest_time': '1970-01-01T00:16:40Z', 'content.latest_time': 2000 },
    ];
    const e = readRestores(rows);
    expect(e).toEqual([{ status: 'Success', id: 'r1', earliest: 100, latest: 200 }, { status: 'Pending', id: 'r2', earliest: 1000, latest: 2000 }]);
    expect(statusForRange(e, 1500, 1800)?.id).toBe('r2');
    expect(statusForRange(e, 5000, 6000)?.id).toBe('r2');
  });

  it('reads Check size in bytes, GB or Splunk\'s warning', () => {
    expect(readRestoreSize([{ size_bytes: 2048 }])).toEqual({ bytes: 2048 });
    expect(readRestoreSize([{ entry: [{ content: { estimated_size_gb: 2 } }] }])?.bytes).toBe(2 * 1024 ** 3);
    expect(readRestoreSize([{ message: 'The restore is too large' }])).toEqual({ message: 'The restore is too large', tooLarge: true });
    expect(readRestoreSize([{}])).toBeUndefined();
  });

  it('is ready once the count rises above the baseline and holds', () => {
    expect(countSaysReady(10, undefined, 10, 0)).toEqual({ ready: false, stable: 0 });
    expect(countSaysReady(10, 10, 50, 0)).toEqual({ ready: false, stable: 1 });
    expect(countSaysReady(10, 50, 80, 1)).toEqual({ ready: false, stable: 1 });
    expect(countSaysReady(10, 80, 80, 1)).toEqual({ ready: true, stable: 2 });
  });

  it('finds restores another run asked for over the same indexes and range', () => {
    const now = 100 * 86_400_000;
    const runs = [
      { id: 'a', name: 'A', earliest: 0, latest: 100, restore: { indexes: ['fw', 'dns'], requestedAt: now - 86_400_000 } },
      { id: 'b', name: 'B', earliest: 500, latest: 600, restore: { indexes: ['fw'], requestedAt: now } },
      { id: 'c', name: 'C', earliest: 0, latest: 100, restore: { indexes: ['fw'], requestedAt: now - 40 * 86_400_000 } },
      { id: 'd', name: 'D', earliest: 0, latest: 100 },
    ];
    expect(overlappingRestores(runs, ['fw'], 50, 150, now)).toEqual([{ runId: 'a', runName: 'A', indexes: ['fw'], requestedAt: now - 86_400_000 }]);
    expect(overlappingRestores(runs, ['fw'], 50, 150, now, 'a')).toEqual([]);
  });

  it('pulls the indexes out of own SPL', () => {
    expect(indexesInSpl('(index=fw OR index="my idx") sourcetype=x | head 5')).toEqual(['fw', 'my idx']);
  });

  it('lists what a restore run is missing', () => {
    const rc: RestoreConfig = { indexes: [], via: 'splunk', requestedAt: 0, pollMinutes: 10, maxWaitHours: 48, countDataset: '' };
    const p = restoreProblems({ mode: 'oneshot', spl: 'index=fw', dataset: 'x', restore: rc }, { earliest: 0, latest: 4_000_000_000 }, 1_700_000_000_000);
    expect(p.join(' ')).toMatch(/pick the archived indexes/);
    expect(p.join(' ')).toMatch(/I requested the restore/);
    expect(p.join(' ')).toMatch(/connect to Splunk/);
    expect(p.join(' ')).toMatch(/before now/);
  });
});

describe('Splunk connection: DDAA only on Splunk Cloud', () => {
  it('leaves the restore calls out for Splunk Enterprise', () => {
    expect(splunkEndpoints('https://h:8089').map((e) => e.role)).toEqual(['oneshot', 'job', 'status', 'results', 'indexes']);
    expect(splunkEndpoints('https://h:8089', true).map((e) => e.role)).toContain('ddaa_restore');
    const ent = splunkProviderBody('https://h:8089', { kind: 'token', token: 't' });
    expect(ent.availableEndpoints.some((e) => e.name.startsWith('ddaa'))).toBe(false);
    const cloud = splunkProviderBody('https://acme.splunkcloud.com:8089', { kind: 'token', token: 't' }, true);
    expect(cloud.availableEndpoints.filter((e) => e.name.startsWith('ddaa')).map((e) => e.name)).toEqual(['ddaa_size', 'ddaa_restore', 'ddaa_status', 'ddaa_clear']);
    expect(providerHasDdaa({ endpoints: cloud.availableEndpoints })).toBe(true);
    expect(connectionRoles(false)).toHaveLength(5);
    expect(connectionRoles(true)).toHaveLength(9);
    expect(describeConnect('https://h:8089', false, []).join(' ')).not.toMatch(/DDAA/);
    expect(describeConnect('https://h:8089', false, [], true).join(' ')).toMatch(/DDAA restore calls/);
  });

  it('says on the flow diagram that the data is restored first', () => {
    const cfg = { query: '', splunk: { mode: 'oneshot' as const, spl: 'index=fw', dataset: 'x', restore: { indexes: ['fw'], via: 'app' as const, requestedAt: 1, pollMinutes: 10, maxWaitHours: 48, countDataset: 'x' } } };
    expect(flowSources(cfg).note).toBe('DDAA restore, then one SPL search');
  });
});

// ---- the engine's wait --------------------------------------------------------------------------

function setup(restore: Partial<RestoreConfig> = {}, plan: { counts?: number[]; status?: string[] } = {}) {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const rc: RestoreConfig = { indexes: ['fw'], via: 'app', requestedAt: clock, baseline: 0, pollMinutes: 10, maxWaitHours: 48, countDataset: 'search_splitter_splunk_oneshot', ...restore };
  const cfg: Partial<RunConfig> = { latest: 1_000 + 2 * 86_400, splunk: { mode: 'oneshot', spl: 'index=fw', dataset: 'search_splitter_splunk_oneshot', restore: rc } };
  const run = createRun(config(cfg), 'browser', 'r1', clock);
  const counts = [...(plan.counts ?? [])];
  const statuses = [...(plan.status ?? [])];
  const seen = { tstats: 0, status: 0, clear: 0, chunks: 0 };
  cribl.planner = (j) => {
    if (j.query.includes('tstats')) { seen.tstats++; return { final: 'completed', rows: [{ n: counts.length > 1 ? counts.shift() : counts[0] ?? 0 }] }; }
    if (j.query.includes('ddaa_status')) { seen.status++; const s = statuses.length > 1 ? statuses.shift() : statuses[0]; return { final: 'completed', rows: s ? [{ entry: [{ name: 'rid1', content: { status: s } }] }] : [] }; }
    if (j.query.includes('ddaa_clear')) { seen.clear++; return { final: 'completed', rows: [] }; }
    seen.chunks++;
    return { final: 'completed', count: 3 };
  };
  const drive = () => driveRun('r1', { api, store, engine: 'browser', now });
  const until = async (pred: (r: Run) => boolean, stepMs = 60_000, max = 2000) => {
    let r: Run | undefined;
    for (let i = 0; i < max; i++) {
      r = await drive();
      if (r && pred(r)) return r;
      clock += stepMs;
    }
    throw new Error(`condition not met; last status ${r?.status}`);
  };
  const command = async (type: Command['type']) => store.queueCommand({ id: `c${clock}`, runId: 'r1', type, at: clock, by: 'tester' });
  return { cribl, store, run, drive, until, seen, command, advance: (ms: number) => (clock += ms) };
}

describe('engine: restore from DDAA, then copy', () => {
  it('launches nothing until the count rises and holds, then copies', async () => {
    const t = setup({ baseline: 5 }, { counts: [5, 5, 40, 90, 90] });
    await t.store.saveRun(t.run);
    const held = await t.until((r) => (r.restore?.checks ?? 0) >= 3);
    expect(held.restore?.state).toBe('waiting');
    expect(t.seen.chunks).toBe(0);
    expect(held.chunks.every((c) => c.status === 'pending')).toBe(true);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.restore).toMatchObject({ state: 'ready', readyBy: 'count', lastCount: 90 });
    expect(t.seen.chunks).toBeGreaterThan(0);
    expect(done.log.some((l) => l.message.startsWith('Restore ready'))).toBe(true);
    // After the copy: the reminder to Clear the restore.
    expect(done.log.some((l) => /clear the DDAA restore of fw in Splunk/.test(l.message))).toBe(true);
    expect(summarize(done).restore).toMatchObject({ indexes: ['fw'], state: 'ready' });
  });

  it('checks no more often than the poll interval', async () => {
    const t = setup({ pollMinutes: 30 }, { counts: [0] });
    await t.store.saveRun(t.run);
    await t.until((r) => (r.restore?.checks ?? 0) >= 2);
    // One check about every 30 minutes, driven once a minute.
    expect(t.seen.tstats).toBeLessThanOrEqual(3);
  });

  it('ends the wait when Splunk says Success', async () => {
    const t = setup({ statusDataset: 'search_splitter_splunk_ddaa_status' }, { counts: [0], status: ['In progress', 'Success'] });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.restore).toMatchObject({ state: 'ready', readyBy: 'status', ids: { fw: 'rid1' } });
  });

  it('fails the run when Splunk reports Failed or Expired', async () => {
    const t = setup({ statusDataset: 'search_splitter_splunk_ddaa_status' }, { counts: [0], status: ['Pending', 'Failed'] });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('failed');
    expect(done.restore?.error).toMatch(/fw as Failed/);
    expect(t.seen.chunks).toBe(0);
  });

  it('gives up after the longest wait, and Retry waits again', async () => {
    const t = setup({ maxWaitHours: 2 }, { counts: [0] });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running', 10 * 60_000);
    expect(done.status).toBe('failed');
    expect(done.restore?.error).toMatch(/not searchable after 2 hours/);
    await t.command('retry');
    const again = await t.drive();
    expect(again?.status).toBe('running');
    expect(again?.restore?.state).toBe('waiting');
  });

  it('Start copying now skips the wait; Restore failed ends it', async () => {
    const t = setup({}, { counts: [0] });
    await t.store.saveRun(t.run);
    await t.until((r) => (r.restore?.checks ?? 0) >= 1);
    await t.command('restoreReady');
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.restore?.readyBy).toBe('user');

    const u = setup({}, { counts: [0] });
    await u.store.saveRun(u.run);
    await u.until((r) => (r.restore?.checks ?? 0) >= 1);
    await u.command('restoreFailed');
    const failed = await u.drive();
    expect(failed?.status).toBe('failed');
    expect(failed?.log.some((l) => /marked failed by tester/.test(l.message))).toBe(true);
  });

  it('Clear restore asks Splunk to clear each index', async () => {
    const t = setup({ clearDataset: 'search_splitter_splunk_ddaa_clear', indexes: ['fw', 'dns'] }, { counts: [7, 7] });
    await t.store.saveRun(t.run);
    await t.until((r) => r.status !== 'running');
    await t.command('clearRestore');
    const r = await t.drive();
    const after = r ?? (await t.store.getRun('r1'));
    expect(after?.restore?.cleared).toBeDefined();
    expect(after?.restore?.cleared?.error).toBeUndefined();
    expect([...t.cribl.jobs.values()].filter((j) => j.query.includes('ddaa_clear')).length).toBe(2);
  });
});
