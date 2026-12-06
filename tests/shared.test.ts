import { describe, expect, it } from 'vitest';
import { countChunks, launchOrder, planChunks, splitChunk } from '../shared/chunking.ts';
import { checkQuery, chunkQuery, endsWithSend, finalSendQuery, sendClause, verifyQuery, withDataset, withDatasets, datasetsInQuery } from '../shared/query.ts';
import { normalizeKeyList } from '../shared/store.ts';
import { projectedFields, splitStages, withProject } from '../shared/schema.ts';
import { createRun, datasetSuffix, validateConfig, withDatasetSuffix } from '../shared/runs.ts';
import { findGapsAndOverlaps, validateRun } from '../shared/validate.ts';
import { DEFAULT_SETTINGS, type RunConfig } from '../shared/types.ts';
import { config } from './helpers.ts';


describe('chunking', () => {
  it('splits a range into back-to-back windows with the last one clipped', () => {
    const c = planChunks(0, 250, 100);
    expect(c.map((x) => [x.earliest, x.latest])).toEqual([[0, 100], [100, 200], [200, 250]]);
    expect(countChunks(0, 250, 100)).toBe(3);
    expect(countChunks(10, 10, 100)).toBe(0);
    expect(countChunks(0, 10, 0)).toBe(0);
  });

  it('orders launches newest-first without reordering storage', () => {
    const c = planChunks(0, 300, 100);
    expect(launchOrder(c, 'newest').map((x) => x.id)).toEqual(['c3', 'c2', 'c1']);
    expect(c.map((x) => x.id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('halves a chunk and refuses below the minimum size', () => {
    const [a, b] = splitChunk({ id: 'c1', earliest: 0, latest: 3600, status: 'completed', attempts: 1 }, 60)!;
    expect([a.earliest, a.latest, b.earliest, b.latest]).toEqual([0, 1800, 1800, 3600]);
    expect(a.id).toBe('c1a');
    expect(splitChunk({ id: 'x', earliest: 0, latest: 100, status: 'completed', attempts: 1 }, 60)).toBeUndefined();
  });
});

describe('query builders', () => {
  it('builds send clauses for default, a group, and a custom URL', () => {
    expect(sendClause({ group: 'default', tee: false })).toBe('send');
    expect(sendClause({ group: 'prod', tee: true })).toBe('send tee=true group=prod');
    expect(sendClause({ group: '__url__', url: 'https://in.example.com:10200', tee: false })).toBe('send "https://in.example.com:10200"');
    expect(() => sendClause({ group: 'bad group"', tee: false })).toThrow();
  });

  it('quotes extra field values and tags so they cannot break out of the query', () => {
    const q = chunkQuery(config({ extraFields: [{ name: 'src', value: 'a" | drop' }] }), 'r1');
    expect(q).toBe('dataset="logs" | where level="error" | extend src="a\\" | drop"');
    expect(() => chunkQuery(config({ extraFields: [{ name: 'bad-name', value: 'x' }] }), 'r1')).toThrow();
  });

  it('adds tags and the export stage in Lake mode', () => {
    const q = chunkQuery(
      config({ delivery: 'lake', lake: { lakeId: 'default', datasetId: 'DS', retentionDays: 7, exportClause: 'export to lake {dataset}', deleteAfterSend: true, autoSend: false } }),
      'r1',
      'r1-c1-1',
    );
    expect(q).toBe('dataset="logs" | where level="error" | extend sc_run="r1", sc_try="r1-c1-1" | export to lake DS');
  });

  it('adds tee=true to the Lake cache export and to exports when asked', () => {
    const lake = { lakeId: 'default', datasetId: 'DS', retentionDays: 7, exportClause: 'export to lake {dataset}', deleteAfterSend: true, autoSend: false, tee: true };
    expect(chunkQuery(config({ delivery: 'lake', lake }), 'r1', 'r1-c1-1')).toMatch(/\| export to lake DS tee=true$/);
    // An export clause from Settings that already sets tee is left alone.
    expect(chunkQuery(config({ delivery: 'lake', lake: { ...lake, exportClause: 'export to lake {dataset} tee=false' } }), 'r1', 'r1-c1-1')).toMatch(/export to lake DS tee=false$/);
    const exp = { kind: 'search' as const, datasetId: 'lh_ds', tag: false, tee: true };
    expect(chunkQuery(config({ delivery: 'export', export: exp }), 'r1')).toMatch(/\| export to search lh_ds tee=true$/);
    expect(chunkQuery(config({ delivery: 'export', export: { ...exp, tee: false } }), 'r1')).toMatch(/\| export to search lh_ds$/);
  });

  it('restricts verify and final send to the given attempt tags', () => {
    expect(verifyQuery('DS', ['a', 'b'])).toBe('cribl dataset="DS" | where sc_try in ("a", "b") | summarize n=count() by sc_try');
    expect(finalSendQuery('DS', [], { group: 'default', tee: false })).toContain('| where false');
  });

  it('flags a send the user typed and a time range in the query', () => {
    expect(endsWithSend('x | send group=a')).toBe(true);
    expect(endsWithSend('x | where send="1"')).toBe(false);
    const issues = checkQuery('dataset=x earliest=-1d | send', 'direct');
    expect(issues.map((i) => i.level)).toEqual(['warning', 'error']);
  });
});

describe('config validation', () => {
  it('rejects too many chunks and a missing send target', () => {
    const errs = validateConfig(config({ chunkSeconds: 1, delivery: 'direct' }), DEFAULT_SETTINGS);
    expect(errs.some((e) => e.includes('chunks. The limit is'))).toBe(true);
    expect(errs.some((e) => e.includes('where to send'))).toBe(true);
  });

  it('accepts a sensible config', () => {
    expect(validateConfig(config(), DEFAULT_SETTINGS)).toEqual([]);
  });
});

describe('run validation', () => {
  it('passes coverage for a planned run and spots a gap', () => {
    const run = createRun(config(), 'browser', 'r1', 0);
    expect(findGapsAndOverlaps(run).gaps).toEqual([]);
    run.chunks.splice(1, 1);
    expect(findGapsAndOverlaps(run).gaps).toHaveLength(1);
    expect(validateRun(run).find((c) => c.id === 'coverage')?.state).toBe('fail');
  });
});

describe('kv key list', () => {
  it('accepts the response shapes seen in the wild', () => {
    expect(normalizeKeyList(['a', 'b'])).toEqual(['a', 'b']);
    expect(normalizeKeyList({ items: [{ key: 'a' }, 'b'] })).toEqual(['a', 'b']);
    expect(normalizeKeyList({ keys: ['x'] })).toEqual(['x']);
    expect(normalizeKeyList(null)).toEqual([]);
  });
});

describe('export, schema and datasets', () => {
  it('builds export queries and rejects unsafe dataset ids', async () => {
    const { chunkQuery, checkQuery, validateExportTarget } = await import('../shared/query.ts');
    const cfg = config({ delivery: 'export', export: { kind: 'lake', datasetId: 'my_ds', tag: false } });
    expect(chunkQuery(cfg, 'r1')).toBe(`${cfg.query} | export to lake my_ds`);
    expect(validateExportTarget({ kind: 'search', datasetId: 'bad name"; drop', tag: true })).toMatch(/letters, digits/);
    expect(checkQuery('dataset="x" | export to lake y', 'export').some((i) => i.level === 'error')).toBe(true);
  });

  it('profiles fields and picks measures and group-by fields', async () => {
    const { profileFields } = await import('../shared/schema.ts');
    const rows = Array.from({ length: 100 }, (_, i) => ({ status: i % 3 ? '200' : '500', bytes: i * 13, host: `h${i % 4}`, msg: `m${i}`, ...(i % 2 ? { rare: true } : {}) }));
    const f = Object.fromEntries(profileFields(rows).map((p) => [p.name, p]));
    expect(f.bytes.role).toBe('measure');
    expect(f.host.role).toBe('dimension');
    expect(f.host.distinct).toBe(4);
    expect(f.rare.coverage).toBe(0.5);
    expect(f.status.top[0]).toEqual({ value: '200', count: 66 });
  });

  it('builds summarize stages with safe field references', async () => {
    const { summarizeStage, withSummarize } = await import('../shared/schema.ts');
    expect(summarizeStage({ aggregations: [{ fn: 'count' }, { fn: 'sum', field: 'bytes' }], by: ['host', 'weird field'], timeBinSeconds: 3600 }))
      .toBe('summarize count=count(), sum_bytes=sum(bytes) by _time=bin(_time, 3600s), host, ["weird field"]');
    expect(withSummarize('dataset="x" |', { aggregations: [{ fn: 'count' }], by: [] })).toBe('dataset="x" | summarize count=count()');
  });

  it('reads export statistics from a stats event', async () => {
    const { parseExportStats } = await import('../shared/api.ts');
    expect(parseExportStats([{ eventsSent: 12, eventsDropped: 1 }])).toEqual({ sent: 12, dropped: 1 });
    expect(parseExportStats([{ foo: 1 }])).toBeUndefined();
    // Lake export: one stream of stats per worker, eventsOut is the delta since that worker's last one.
    expect(parseExportStats([
      { status: 'Begin exporting' },
      { status: 'Begin exporting' },
      { status: 'Exporting', eventsOut: 400, totalEventsOut: 400 },
      { status: 'Exporting complete', eventsOut: 100, totalEventsOut: 500 },
      { status: 'Exporting complete', eventsOut: 250, totalEventsOut: 250 },
    ])).toEqual({ sent: 750, dropped: undefined });
  });

  it('prefers export statistics over send metrics, which read 0 for export', async () => {
    const { CriblApi } = await import('../shared/api.ts');
    const fetchFn = (async (url: string) => {
      if (url.endsWith('/metrics')) return new Response(JSON.stringify({ metrics: { sendMetrics: { eventsOut: 0 } } }));
      return new Response([
        JSON.stringify({ isFinished: true, job: {}, totalEventCount: 2 }),
        JSON.stringify({ status: 'Exporting complete', eventsOut: 42, totalEventsOut: 42 }),
        JSON.stringify({ status: 'Exporting complete', eventsOut: 8, totalEventsOut: 8 }),
      ].join('\n'));
    }) as never;
    expect(await new CriblApi(fetchFn, 'http://x').exportStats('j1')).toEqual({ sent: 50, dropped: undefined });
  });

  it('classifies Search datasets and drives Dataset Intelligence', async () => {
    const { FakeCribl } = await import('./fakeCribl.ts');
    const { CriblApi } = await import('../shared/api.ts');
    const cribl = new FakeCribl();
    cribl.searchDatasetList = [
      { id: 'lh', type: 'cribl_search', intelligenceEnabled: true },
      { id: 'lk', type: 'cribl_lake' },
      { id: 's3logs', type: 's3' },
      { id: 'okta', type: 'okta_api' },
    ];
    const api = new CriblApi((u, i) => cribl.fetch(u, i), '/api/v1');
    const ds = Object.fromEntries((await api.searchDatasets()).map((d) => [d.id, d]));
    expect([ds.lh.lakehouse, ds.lk.migratable, ds.s3logs.migratable, ds.okta.migratable]).toEqual([true, true, true, false]);
    expect(ds.lh.intelligenceEnabled).toBe(true);
    expect(await api.getIntelligence('lk')).toBeUndefined();
    expect(await api.enableIntelligence('lk')).toBe(true);
    expect(await api.enableIntelligence('lk')).toBe(false);
    expect((await api.getIntelligence('lk'))?.status).toBe('processing');
    await api.disableIntelligence('lk');
    expect(await api.getIntelligence('lk')).toBeUndefined();
  });
});

describe('withDataset', () => {
  it('adds, replaces and joins the dataset term', () => {
    expect(withDataset('', 'fw')).toBe('dataset="fw"');
    expect(withDataset('dataset="old" | where a > 1', 'fw')).toBe('dataset="fw" | where a > 1');
    expect(withDataset('dataset=old_ds status>=500', 'fw')).toBe('dataset="fw" status>=500');
    expect(withDataset('where status >= 500', 'fw')).toBe('dataset="fw" | where status >= 500');
    expect(withDataset('| summarize count()', 'fw')).toBe('dataset="fw" | summarize count()');
    expect(withDataset('status >= 500', 'fw')).toBe('dataset="fw" status >= 500');
  });
});

describe('project picker', () => {
  it('adds and replaces the final project stage', () => {
    expect(withProject('dataset="fw"', ['_time', 'src_ip'])).toBe('dataset="fw" | project _time, src_ip');
    expect(withProject('dataset="fw" | project _time, src_ip', ['_time', 'dst ip'])).toBe('dataset="fw" | project _time, ["dst ip"]');
    expect(withProject('dataset="fw" | project _time', [])).toBe('dataset="fw"');
    expect(withProject('dataset="fw" | project-away _raw', ['a'])).toBe('dataset="fw" | project-away _raw | project a');
  });
  it('reads the fields back, ignoring pipes in strings', () => {
    expect(projectedFields('dataset="fw" | where msg == "a|b" | project _time, ["dst ip"]')).toEqual(['_time', 'dst ip']);
    expect(projectedFields('dataset="fw"')).toBeUndefined();
    expect(splitStages('a | where x == "p|q" | b')).toEqual(['a', 'where x == "p|q"', 'b']);
  });
});

describe('lakehouse export targets', () => {
  const base = { kind: 'search' as const, datasetId: 'ds', tag: true };
  it('needs an engine and a valid size to create a dataset', async () => {
    const { validateExportTarget } = await import('../shared/query.ts');
    expect(validateExportTarget({ ...base, create: { retentionDays: 30 } })).toMatch(/engine/);
    expect(validateExportTarget({ ...base, create: { retentionDays: 30, engineId: 'main' } })).toMatch(/reserved/);
    expect(validateExportTarget({ ...base, create: { retentionDays: 30, engineId: '9bad' } })).toMatch(/Engine IDs/);
    expect(validateExportTarget({ ...base, create: { retentionDays: 30, engineId: 'e1', newEngine: { tierSize: 'huge' as never } } })).toMatch(/size/);
    expect(validateExportTarget({ ...base, create: { retentionDays: 4000, engineId: 'e1' } })).toMatch(/10 years/);
    expect(validateExportTarget({ ...base, create: { retentionDays: 30, engineId: 'e1', newEngine: { tierSize: 'small' } } })).toBeUndefined();
  });
});

describe('withDatasets / datasetsInQuery', () => {
  it('joins several datasets with or, the form Cribl Search reads in one search', () => {
    expect(withDatasets('dataset="a" | where x > 1', ['a', 'b'])).toBe('(dataset="a" or dataset="b") | where x > 1');
    expect(withDatasets('where x > 1', ['a', 'b'])).toBe('(dataset="a" or dataset="b") | where x > 1');
    expect(withDatasets('', ['a', 'a', 'b'])).toBe('(dataset="a" or dataset="b")');
  });
  it('replaces an existing group, narrows to one, or removes the term', () => {
    expect(withDatasets('(dataset="a" or dataset=b_2) error | limit 5', ['c'])).toBe('dataset="c" error | limit 5');
    expect(withDatasets('(dataset="a" or dataset="b") | where x', ['c', 'd'])).toBe('(dataset="c" or dataset="d") | where x');
    expect(withDatasets('dataset="a" error', [])).toBe('error');
  });
  it('reads one or several datasets back', () => {
    expect(datasetsInQuery('(dataset="a" or dataset=b_2) error')).toEqual(['a', 'b_2']);
    expect(datasetsInQuery('dataset="x y" | limit 1')).toEqual(['x y']);
    expect(datasetsInQuery('error')).toEqual([]);
  });
});

describe('dataset name suffix', () => {
  const at = Date.UTC(2026, 11, 5, 9, 41); // 2026-12-05 09:41 UTC
  const base = { name: 'r', query: 'dataset="fw"', earliest: 0, latest: 3600, chunkSeconds: 600, chunkLabel: '10 minutes', order: 'oldest', concurrency: 2, delivery: 'export' } as const;
  it('formats _YYYYmmddHH in UTC', () => expect(datasetSuffix(at)).toBe('_2026120509'));
  it('stamps a new dataset when on, keeps the typed name, and never stamps twice', () => {
    const cfg = { ...base, export: { kind: 'lake', datasetId: 'fw_backfill', tag: true, create: { retentionDays: 30, suffix: true } } } as RunConfig;
    const once = withDatasetSuffix(cfg, at);
    expect(once.export!.datasetId).toBe('fw_backfill_2026120509');
    expect(once.export!.create!.baseId).toBe('fw_backfill');
    const again = withDatasetSuffix(once, at + 3_600_000);
    expect(again.export!.datasetId).toBe('fw_backfill_2026120510');
    expect(createRun(cfg, 'backend', 'x', at).config.export!.datasetId).toBe('fw_backfill_2026120509');
  });
  it('leaves existing datasets and suffix-off creates alone', () => {
    const existing = { ...base, export: { kind: 'search', datasetId: 'main', tag: true } } as RunConfig;
    expect(withDatasetSuffix(existing, at)).toBe(existing);
    const off = { ...base, export: { kind: 'lake', datasetId: 'x', tag: true, create: { retentionDays: 1 } } } as RunConfig;
    expect(withDatasetSuffix(off, at).export!.datasetId).toBe('x');
  });
});
