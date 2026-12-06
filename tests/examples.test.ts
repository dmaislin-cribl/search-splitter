import { describe, expect, it } from 'vitest';
import type { SearchDataset } from '../shared/api.ts';
import { deletability } from '../shared/datasets.ts';
import { binSpan, exampleSearches, runExamples } from '../shared/examples.ts';
import { createRun } from '../shared/runs.ts';
import { config } from './helpers.ts';

describe('example searches', () => {
  it('builds searches from the kept fields, the run tag and the chunk size', () => {
    const ex = exampleSearches({ datasetId: 'fw_lh', runId: 'r1', fields: ['_time', 'src_ip', 'action', 'bytes', 'user name'], chunkSeconds: 3600 });
    const by = Object.fromEntries(ex.map((e) => [e.title, e.query]));
    expect(by['Latest events']).toBe('dataset="fw_lh" | where sc_run == "r1" | sort by _time desc | limit 100');
    expect(by['Events over time']).toContain('bin(_time, 5m)');
    expect(by['Check the kept fields']).toBe('dataset="fw_lh" | where sc_run == "r1" | summarize events=count(), f1=countif(isnotnull(src_ip)), f2=countif(isnotnull(action)), f3=countif(isnotnull(bytes)), f4=countif(isnotnull(["user name"]))');
    expect(by['Top src_ip']).toContain('summarize events=count() by src_ip');
    expect(by['bytes over time']).toContain('sum(bytes)');
    expect(by['Events per chunk attempt']).toContain('by sc_try');
  });

  it('uses the profile roles and leaves out run filters for untagged data', () => {
    const ex = exampleSearches({
      datasetId: 'ds', fields: ['status', 'latency'],
      profile: [
        { name: 'status', role: 'dimension' } as never,
        { name: 'latency', role: 'measure' } as never,
      ],
    });
    expect(ex.every((e) => !e.query.includes('sc_run'))).toBe(true);
    expect(ex.map((e) => e.title)).toEqual(expect.arrayContaining(['Top status', 'latency over time']));
    expect(binSpan(86_400 * 30)).toBe('1d');
  });

  it('targets the export dataset of a run and its projected fields', () => {
    const run = createRun(config({ query: 'dataset="src" | project _time, host_name', delivery: 'export', export: { kind: 'search', datasetId: 'dest', tag: true } }), 'browser', 'r9', 0);
    const ex = runExamples(run);
    expect(ex[0].query.startsWith('dataset="dest" | where sc_run == "r9"')).toBe(true);
    expect(ex.some((e) => e.title === 'Top host_name')).toBe(true);
    const direct = createRun(config({ delivery: 'direct' }), 'browser', 'r10', 0);
    expect(runExamples(direct)).toEqual([]);
  });
});

describe('deleting datasets', () => {
  const ds = (d: Partial<SearchDataset>): SearchDataset => ({ id: 'x', lakehouse: false, migratable: false, ...d });
  it('allows Lakehouse and Lake datasets, and protects built-ins and datasets in use', () => {
    expect(deletability(ds({ id: 'fw', lakehouse: true, engine: 'e1' }), {})).toMatchObject({ ok: true, via: 'search' });
    expect(deletability(ds({ id: 'main', lakehouse: true }), {}).ok).toBe(false);
    expect(deletability(ds({ id: 'metrics_e1', lakehouse: true }), {}).ok).toBe(false);
    expect(deletability(ds({ id: 'fw_lake', type: 'cribl_lake' }), { lakeDatasetIds: new Set(['fw_lake']) })).toMatchObject({ ok: true, via: 'lake' });
    expect(deletability(ds({ id: 'default_logs', type: 'cribl_lake' }), {}).ok).toBe(false);
    expect(deletability(ds({ id: 'other', type: 'cribl_lake' }), { lakeDatasetIds: new Set() }).ok).toBe(false);
    expect(deletability(ds({ id: 's3_logs', type: 's3' }), {}).ok).toBe(false);
    expect(deletability(ds({ id: 'fw', lakehouse: true }), { inUseBy: 'Backfill' })).toMatchObject({ ok: false });
  });
});
