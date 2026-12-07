import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { canDrive, docVersion, migrateRun, RUN_SCHEMA_VERSION } from '../shared/migrate.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

describe('stored run migrations', () => {
  it('new runs are written at the current version', () => {
    expect(createRun(config({}), 'backend', 'r1', 0).v).toBe(RUN_SCHEMA_VERSION);
  });

  it('a document without a version reads as version 1 and is upgraded', () => {
    const { v: _v, ...old } = createRun(config({}), 'backend', 'r1', 0);
    expect(docVersion(old)).toBe(1);
    const m = migrateRun(old);
    expect(m).toMatchObject({ from: 1, newer: false });
    expect(m.doc.v).toBe(RUN_SCHEMA_VERSION);
    expect(m.doc.config).toEqual(old.config);
  });

  it('getRun returns migrated runs', async () => {
    const cribl = new FakeCribl();
    const store = new RunStore(new KvStore(cribl.fetch, '/api/v1'));
    const { v: _v, ...old } = createRun(config({}), 'backend', 'r1', 0);
    await store.kv.put('runs/doc/r1', old);
    expect((await store.getRun('r1'))?.v).toBe(RUN_SCHEMA_VERSION);
  });

  it('a run written by a newer version of the app is never changed by this one', async () => {
    const cribl = new FakeCribl();
    const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
    const store = new RunStore(new KvStore(f, '/api/v1'));
    const run = { ...createRun(config({}), 'backend', 'r1', 0), v: RUN_SCHEMA_VERSION + 1 };
    expect(canDrive(run)).toBe(false);
    expect(migrateRun(run)).toMatchObject({ newer: true, doc: run });
    await store.saveRun(run);
    const before = JSON.stringify(await store.kv.get('runs/doc/r1'));
    const calls = cribl.calls.length;
    await driveRun('r1', { api: new CriblApi(f, '/api/v1'), store, engine: 'backend', now: () => 1_000 });
    expect(JSON.stringify(await store.kv.get('runs/doc/r1'))).toBe(before);
    expect(cribl.calls.slice(calls).filter((c) => !c.startsWith('GET /kvstore'))).toEqual([]);
  });
});
