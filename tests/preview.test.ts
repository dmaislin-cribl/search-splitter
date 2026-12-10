import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { FakeCribl } from '../shared/fakeCribl.ts';
import { PREVIEW_SPLUNK_HOST, eventsIn, newMemory, previewPlan, previewRouter, restore, sampleRows, seedPreview, snapshot, type Providers } from '../shared/preview.ts';
import { createRun } from '../shared/runs.ts';
import { readProvider } from '../shared/httpProvider.ts';
import { providerHasDdaa, splunkDatasetId } from '../shared/splunkSetup.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import type { Run, RunConfig } from '../shared/types.ts';
import { config } from './helpers.ts';

function preview() {
  const cribl = new FakeCribl();
  const providers: Providers = new Map();
  const mem = newMemory();
  seedPreview(cribl, providers, mem);
  let kicks = 0;
  const f = previewRouter(cribl, providers, () => kicks++);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = Date.UTC(2026, 11, 10, 12);
  const run = async (cfg: Partial<RunConfig>): Promise<Run> => {
    const r = createRun(config({ earliest: clock / 1000 - 6 * 3600, latest: clock / 1000 - 3600, chunkSeconds: 3600, chunkLabel: '1 hour', ...cfg }), 'backend', `p${clock}`, clock);
    await store.saveRun(r);
    for (let i = 0; i < 400; i++) {
      const out = await driveRun(r.id, { api, store, engine: 'backend', now: () => clock });
      // As the preview's engine does: a DDAA check every pass instead of every few minutes.
      if (out?.restore?.state === 'waiting' && out.restore.nextAt) { out.restore.nextAt = clock; await store.saveRun(out); }
      clock += 5_000;
      if (out && !['running', 'pending', 'waiting_to_send'].includes(out.status) && !out.countCheck?.state?.match(/pending|running/)) return out;
    }
    throw new Error('the preview run did not finish');
  };
  return { cribl, providers, mem, f, api, store, run, kicks: () => kicks };
}

describe('preview mode: a made-up Cribl where everything is set up', () => {
  it('counts add up: chunks sum to the whole range', () => {
    const q = 'dataset="firewall_logs"';
    expect(eventsIn(q, 0, 3600) + eventsIn(q, 3600, 7200)).toBe(eventsIn(q, 0, 7200));
    expect(eventsIn(q, 0, 3600)).toBeGreaterThan(1000);
    // The Splunk count and the chunk read the same source.
    const spl = `dataset="search_splitter_splunk_oneshot" query='search index=fw'`;
    expect(eventsIn(`${spl} | summarize n=sum(tolong(count))`, 0, 60)).toBe(eventsIn(`${spl} | export to lake x`, 0, 60));
    expect(sampleRows(q, 100, 200, 3).map((r) => r._time)).toEqual([100, 133, 166]);
  });

  it('is connected to Splunk Cloud with the DDAA calls, and to every other tool', async () => {
    const t = preview();
    const p = await t.api.httpProvider('search_splitter_splunk');
    expect(providerHasDdaa(p!)).toBe(true);
    expect(readProvider([...t.providers.values()][0])?.endpoints[0].url).toContain(new URL(PREVIEW_SPLUNK_HOST).host);
    const ids = (await t.api.searchDatasets()).map((d) => d.id);
    expect(ids).toContain(splunkDatasetId('ddaa_restore'));
    expect(ids.some((id) => id.startsWith('search_splitter_exabeam'))).toBe(true);
    expect(t.providers.size).toBeGreaterThan(5);
    const res = await t.f('/api/v1/endpoints/engine', { method: 'POST' });
    expect((await res.json()).ok).toBe(true);
    expect(t.kicks()).toBe(1);
  });

  it('answers Splunk index lists, Test query samples and DDAA steps', () => {
    const mem = newMemory();
    expect(previewPlan({ query: `dataset="${splunkDatasetId('indexes')}"`, earliest: 0, latest: 0 }, mem).rows?.map((r) => r.name)).toContain('_audit');
    expect(previewPlan({ query: 'dataset="web_access" | limit 20', earliest: 0, latest: 600 }, mem).rows).toHaveLength(20);
    expect(previewPlan({ query: `dataset="${splunkDatasetId('ddaa_size')}" index='fw'`, earliest: 0, latest: 600 }, mem).rows?.[0].size_bytes).toBeGreaterThan(0);
    const status = () => (previewPlan({ query: `dataset="${splunkDatasetId('ddaa_status')}" index='fw'`, earliest: 0, latest: 600 }, mem).rows?.[0] as any)?.entry?.[0]?.content?.status;
    expect([status(), status()]).toEqual(['In progress', 'Success']);
  });

  it('runs Direct to Stream with verified counts', async () => {
    const t = preview();
    const done = await t.run({ query: 'dataset="firewall_logs"', delivery: 'direct', send: { group: 'default', tee: false }, verifyCounts: true });
    expect(done.status).toBe('completed');
    expect(done.countCheck?.mismatched ?? []).toEqual([]);
    expect(done.chunks.every((c) => c.status === 'completed')).toBe(true);
  });

  it('runs an export to a new Lake dataset, counted from its tags', async () => {
    const t = preview();
    const done = await t.run({ query: 'dataset="web_access"', delivery: 'export', export: { kind: 'lake', datasetId: 'web_copy', lakeId: 'default', create: { retentionDays: 30 }, tag: true }, verifyCounts: true });
    expect(done.status).toBe('completed');
    expect(done.countCheck?.mismatched ?? []).toEqual([]);
  });

  it('restores from DDAA in seconds, then copies from Splunk', async () => {
    const t = preview();
    const spl = 'search index=fw';
    const done = await t.run({
      query: `dataset="search_splitter_splunk_oneshot" query='${spl}' earliest='{{earliest:epoch}}' latest='{{latest:epoch}}'`,
      delivery: 'export',
      export: { kind: 'lake', datasetId: 'fw_from_splunk', lakeId: 'default', create: { retentionDays: 30 }, tag: true },
      splunk: {
        mode: 'oneshot', spl, dataset: 'search_splitter_splunk_oneshot',
        restore: { indexes: ['fw'], via: 'app', requestedAt: Date.UTC(2026, 11, 10, 12), baseline: 0, pollMinutes: 10, maxWaitHours: 48, countDataset: 'search_splitter_splunk_oneshot', statusDataset: splunkDatasetId('ddaa_status'), clearDataset: splunkDatasetId('ddaa_clear') },
      },
    });
    expect(done.status).toBe('completed');
    expect(done.restore?.state).toBe('ready');
    expect(done.chunks.every((c) => c.status === 'completed')).toBe(true);
  });

  it('keeps its runs across a reload of the tab', async () => {
    const t = preview();
    await t.run({ query: 'dataset="firewall_logs"', delivery: 'search' });
    const snap = JSON.parse(JSON.stringify(snapshot(t.cribl, t.providers, t.mem)));
    const cribl = new FakeCribl();
    const providers: Providers = new Map();
    const mem = newMemory();
    seedPreview(cribl, providers, mem);
    restore(cribl, providers, mem, snap);
    const store = new RunStore(new KvStore(previewRouter(cribl, providers, () => undefined), '/api/v1'));
    expect((await store.summaries()).length).toBe(1);
    expect(cribl.seq).toBe(t.cribl.seq);
  });
});
