// The data source's own limit per request (RunConfig.sourceLimit): Generic HTTP APIs such as
// Exabeam's Search API return at most 3,000 events per call and can't page, so a chunk that returns
// that many was cut off by the API, whatever the delivery.
import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { retrySafe, sourceCapped } from '../shared/limits.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { evaluateChunkSize, suggestChunking, describeChunkSize } from '../shared/suggest.ts';
import type { Run, RunConfig } from '../shared/types.ts';
import { validateRun, chunkVerdicts } from '../shared/validate.ts';
import { configFromSpec } from '../shared/agent/spec.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';

function setup(cfg: Partial<RunConfig>) {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const run = createRun(config(cfg), 'browser', 'r1', clock);
  const until = async (pred: (r: Run) => boolean) => {
    let r: Run | undefined;
    for (let i = 0; i < 400; i++) {
      r = await driveRun('r1', { api, store, engine: 'browser', now: () => clock });
      if (r && pred(r)) return r;
      clock += 5_000;
    }
    throw new Error(`not met; last ${r?.status}`);
  };
  return { cribl, store, run, until };
}

// An API that returns at most 3,000 per call: 0.1 events a second, so a day (8,640) is cut to 3,000.
const API_CAP = 3000;
const apiPlanner = (j: { earliest: number; latest: number }) => {
  const n = Math.min(API_CAP, Math.floor((j.latest - j.earliest) * 0.1));
  return { final: 'completed' as const, count: n, sent: n };
};

describe('sourceCapped', () => {
  it('flags a count at or over the limit, only when a limit is set', () => {
    expect(sourceCapped({ sourceLimit: 3000 }, 3000)).toBe(true);
    expect(sourceCapped({ sourceLimit: 3000 }, 2999)).toBe(false);
    expect(sourceCapped({}, 1e9)).toBe(false);
    expect(sourceCapped({ sourceLimit: 3000 }, undefined)).toBe(false);
  });
  it('knows where a re-run is safe', () => {
    expect(retrySafe({ config: config({ delivery: 'search' }) })).toBe(true);
    expect(retrySafe({ config: config({ delivery: 'direct', send: { group: 'g', tee: false } }) })).toBe(false);
  });
});

describe('engine: a source limit per request', () => {
  it('Search only: splits a chunk the API cut off until every part fits', async () => {
    const t = setup({ latest: 1_000 + 86_400, sourceLimit: API_CAP, rowLimit: 500_000, autoSplit: false, minChunkSeconds: 3600 });
    t.cribl.planner = apiPlanner;
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    const leaves = done.chunks.filter((c) => c.status !== 'split');
    expect(leaves.length).toBe(4); // a day → halves (4,320 each, still cut) → quarters (2,160)
    expect(leaves.every((c) => !c.maybeTruncated && !c.sourceCapped && c.eventCount === 2160)).toBe(true);
    expect(done.log.some((l) => /data source's limit per request/.test(l.message))).toBe(true);
    expect(validateRun(done).find((c) => c.id === 'source-limit')?.state).toBe('pass');
  });

  it('Direct to Stream: flags it and does not re-run (it may have sent already)', async () => {
    const t = setup({ delivery: 'direct', send: { group: 'default', tee: false }, latest: 1_000 + 86_400, sourceLimit: API_CAP });
    t.cribl.planner = apiPlanner;
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks).toHaveLength(1);
    expect(done.chunks[0]).toMatchObject({ status: 'completed', sentCount: 3000, maybeTruncated: true, sourceCapped: true });
    expect(done.log.some((l) => /API probably cut it off.*not re-run on its own/.test(l.message))).toBe(true);
    expect(validateRun(done).find((c) => c.id === 'source-limit')).toMatchObject({ state: 'fail' });
    expect(chunkVerdicts(done)[0].reasons.join(' ')).toMatch(/data source's limit per request \(3,000\)/);
  });

  it('without a source limit nothing changes', async () => {
    const t = setup({ latest: 1_000 + 86_400, rowLimit: 500_000 });
    t.cribl.planner = apiPlanner;
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.chunks[0]).toMatchObject({ eventCount: 3000, maybeTruncated: false });
    expect(validateRun(done).find((c) => c.id === 'source-limit')).toBeUndefined();
  });
});

describe('sizing under a source limit', () => {
  // The screenshot's case: about 721 events over 30 days, busiest period 6× the average.
  const range = 30 * 86_400;
  const base = { earliest: 0, latest: range, rowLimit: 500_000, maxChunks: 10_000, maxConcurrency: 8, estimatedEvents: 72_100, peakFactor: 6, rowBound: true };
  it('keeps the busiest chunk at half the API limit', () => {
    const rec = suggestChunking({ ...base, sourceLimit: 3000 })!;
    expect(rec.limitedBy).toBe('source');
    const busiest = (72_100 / range) * rec.seconds * 6;
    expect(busiest).toBeLessThanOrEqual(1500);
    expect(rec.reason).toMatch(/data source's 3,000 events per request/);
    expect(rec.chunks).toBeGreaterThan(1);
  });
  it('marks a size whose busy periods reach it as risky, and says so', () => {
    const rec = suggestChunking({ ...base, sourceLimit: 3000 })!;
    const opt = evaluateChunkSize({ ...base, sourceLimit: 3000 }, { amount: 30, unit: 'days', seconds: range }, 4, rec);
    expect(opt.verdict).toBe('risky');
    expect(opt.note).toMatch(/3,000 per request/);
    expect(describeChunkSize({ ...base, sourceLimit: 3000 }, opt, 4, rec).join(' ')).toMatch(/API will cut most chunks off/);
  });
  it('gives no search time when the source has no time cost (Generic HTTP)', () => {
    const rec = suggestChunking({ ...base, sourceLimit: 3000, searchCost: undefined })!;
    expect(rec.chunkSearchSeconds).toBeUndefined();
  });
});

describe('agent spec', () => {
  it('carries sourceLimit into the run config', () => {
    const { config: c } = configFromSpec({ query: 'dataset="x"', earliest: '-1d', chunk: '1h', sourceLimit: 3000 }, DEFAULT_SETTINGS, { runId: 'r1', nowSec: 1_000_000 });
    expect(c?.sourceLimit).toBe(3000);
  });
});
