// Cribl Search v2 provisioning compute ("Provisioning instances...") and the cancels that can't succeed.
import { describe, expect, it } from 'vitest';
import { CriblApi, PROVISIONING_GRACE_MS, ProvisioningError, isProvisioningFailure, provisioningOf } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { CANCEL_GIVE_UP_MS, retryCancels } from '../shared/engine/chunks.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import type { Run, RunConfig } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

function setup(cfg: Partial<RunConfig> = {}) {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const run = createRun(config(cfg), 'browser', 'r1', clock);
  const drive = () => driveRun('r1', { api, store, engine: 'browser', now: () => clock });
  return { cribl, api, store, run, drive, advance: (ms: number) => (clock += ms), now: () => clock };
}

describe('provisioning: reading Cribl', () => {
  it('reads cold and warm compute from the job status', () => {
    expect(provisioningOf({ status: 'running', pendingComputeNodeStatuses: { countCold: 2, countWarm: 0 } })).toBe('cold');
    expect(provisioningOf({ status: 'running', pendingComputeNodeStatuses: { countCold: 0, countWarm: 1 } })).toBe('warm');
    expect(provisioningOf({ items: [{ status: 'running' }] })).toBeUndefined();
  });

  it('knows a provisioning failure by its error category', () => {
    expect(isProvisioningFailure({ errorStateConfig: { errors: [{ category: 'cpe_cold_start_timeout' }] } })).toBe(true);
    expect(isProvisioningFailure({ errorStateConfig: { errors: [{ category: 'compute_provisioning_error' }] } })).toBe(true);
    expect(isProvisioningFailure({ errorStateConfig: { errors: [{ category: 'syntax_error' }] } })).toBe(false);
    expect(isProvisioningFailure(undefined)).toBe(false);
  });
});

describe('provisioning: Test query and small searches', () => {
  it('reports provisioning while it lasts, then clears it', async () => {
    const t = setup();
    t.cribl.planner = () => ({ polls: 0, final: 'completed', provisioningPolls: 2, rows: [{ a: 1 }] });
    const seen: Array<string | undefined> = [];
    const id = await t.api.createJob('dataset="logs"', 0, 100);
    expect(await t.api.waitForJob(id, { pollMs: 1, onProvisioning: (p) => seen.push(p) })).toBe(true);
    expect(seen).toContain('cold');
    expect(seen.at(-1)).toBeUndefined();
  });

  it('throws ProvisioningError when Cribl couldn\'t provision, and runAndWait tries once more', async () => {
    const t = setup();
    t.cribl.planner = (_j, nth) => (nth === 1 ? { final: 'failed', reason: 'cold start', provisionFail: true } : { polls: 0, final: 'completed', rows: [{ ok: 1 }] });
    const id = await t.api.createJob('dataset="logs"', 0, 100);
    await expect(t.api.waitForJob(id, { pollMs: 1 })).rejects.toBeInstanceOf(ProvisioningError);
    const r = await t.api.runAndWait('dataset="logs"', 0, 100, 10, 5_000, 1);
    expect(r.rows).toEqual([{ ok: 1 }]);
  });

  it('a grace of minutes, not forever', () => {
    expect(PROVISIONING_GRACE_MS).toBe(5 * 60_000);
  });
});

describe('provisioning: run chunks', () => {
  it('flags the chunk while Cribl provisions, logs it once, and still finishes', async () => {
    const t = setup({ latest: 1_000 + 86_400, concurrency: 1 });
    t.cribl.planner = () => ({ polls: 1, final: 'completed', count: 5, provisioningPolls: 3 });
    await t.store.saveRun(t.run);
    let flagged = false;
    let r: Run | undefined;
    for (let i = 0; i < 40; i++) {
      r = await t.drive();
      if (r?.chunks.some((c) => c.provisioning)) flagged = true;
      if (r && r.status !== 'running') break;
      t.advance(5_000);
    }
    expect(flagged).toBe(true);
    expect(r?.status).toBe('completed');
    expect(r?.chunks[0].provisioning).toBeUndefined();
    expect(r?.log.filter((l) => l.message.includes('provisioning compute')).length).toBe(1);
  });

  it('doesn\'t time a chunk out for time spent provisioning', async () => {
    // A one-minute timeout, and three minutes of provisioning: the chunk still completes.
    const t = setup({ latest: 1_000 + 86_400, concurrency: 1, jobTimeoutMinutes: 1, retries: 0 });
    t.cribl.planner = () => ({ polls: 0, final: 'completed', count: 5, provisioningPolls: 6 });
    await t.store.saveRun(t.run);
    let r: Run | undefined;
    for (let i = 0; i < 40; i++) {
      r = await t.drive();
      if (r && r.status !== 'running') break;
      t.advance(30_000);
    }
    expect(r?.status).toBe('completed');
    expect(r?.chunks[0].status).toBe('completed');
  });
});

describe('cancels that keep failing', () => {
  it('stop holding the run after CANCEL_GIVE_UP_MS, with a warning that says what to do', async () => {
    const t = setup();
    let clock = 1_000_000;
    const run = createRun(config(), 'browser', 'r2', clock);
    run.pendingCancels = ['stuck1'];
    run.pendingCancelSince = { stuck1: clock };
    const deps = { api: { cancelJob: async () => false } as unknown as CriblApi, store: t.store, engine: 'browser' as const, now: () => clock };
    await retryCancels(run, deps);
    expect(run.pendingCancels).toEqual(['stuck1']);
    clock += CANCEL_GIVE_UP_MS;
    await retryCancels(run, deps);
    expect(run.pendingCancels).toBeUndefined();
    expect(run.pendingCancelSince).toBeUndefined();
    expect(run.log.at(-1)?.message).toMatch(/refused to cancel search stuck1.*Cancel there/);
  });

  it('cancelJob counts a refused cancel as done when the job already finished', async () => {
    const t = setup();
    t.cribl.planner = () => ({ polls: 0, final: 'completed', count: 1 });
    const id = await t.api.createJob('dataset="logs"', 0, 100);
    await t.api.waitForJob(id, { pollMs: 1 });
    expect(await t.api.cancelJob(id)).toBe(true);
    expect(await t.api.cancelJob('no_such_job')).toBe(true);
  });

  it('a running job can only be deleted after it is canceled', async () => {
    const t = setup();
    t.cribl.planner = () => ({ polls: 50, final: 'completed', count: 1 });
    const id = await t.api.createJob('dataset="logs"', 0, 100);
    await expect(t.api.deleteJob(id)).rejects.toThrow(/Cancel the job first/);
    expect(await t.api.cancelAndWait(id, 100, 1)).toBe('canceled');
    await t.api.deleteJob(id);
    expect(t.cribl.jobs.has(id)).toBe(false);
  });

  it('reads a deleted job as 404, though Cribl answers its details with HTTP 500', async () => {
    const t = setup();
    const f = (u: string, i?: RequestInit) => (/\/jobs\/gone_1$/.test(u) ? Promise.resolve(new Response(JSON.stringify({ message: "Cannot read properties of null (reading 'type')" }), { status: 500 })) : t.cribl.fetch(u, i));
    const api = new CriblApi(f, '/api/v1');
    await expect(api.getJob('gone_1')).rejects.toMatchObject({ status: 404 });
  });
});
