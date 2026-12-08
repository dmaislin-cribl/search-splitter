import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { splitChunk, replanUnstarted } from '../shared/chunking.ts';
import { driveRun } from '../shared/driver.ts';
import { asHistoryRun, chunkSourceQuery, historyChunks, historyQuery, historySummary, isJobId, validateHistory } from '../shared/historySource.ts';
import { chunkQuery } from '../shared/query.ts';
import { createRun, splitIntoParts, validateConfig } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { DEFAULT_SETTINGS, type HistoryJob, type Run, type RunConfig } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const jobs: HistoryJob[] = [
  { jobId: '1796294175347.1BDGWl', earliest: 1_000, latest: 4_600, label: 'chunk c1' },
  { jobId: '1796294175347.4Pcs69', earliest: 4_600, latest: 8_200, label: 'chunk c2' },
  { jobId: '1796294175347.4Pcs69', earliest: 4_600, latest: 8_200 }, // picked twice: kept once
];
const exportLake = { kind: 'lake' as const, lakeId: 'default', datasetId: 'fw_copy', tag: false };

function drive(cfg: RunConfig) {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  cribl.planner = () => ({ polls: 1, final: 'completed', count: 100, sent: 100 });
  const run = createRun(cfg, 'backend', 'r1', clock);
  const until = async (pred: (r: Run) => boolean) => {
    let r: Run | undefined;
    for (let i = 0; i < 300; i++) {
      r = await driveRun('r1', { api, store, engine: 'backend', now: () => clock });
      if (r && pred(r)) return r;
      clock += 5_000;
    }
    throw new Error(`not met; last ${r?.status}`);
  };
  return { cribl, store, run, until };
}

describe('history source: pure', () => {
  it('one chunk per job, each reading that job with $vt_results', () => {
    const cfg = asHistoryRun(config({ delivery: 'export', export: exportLake }), jobs, { runId: 'old', runName: 'fw replay' });
    const chunks = historyChunks(cfg.source!);
    expect(chunks.map((c) => [c.id, c.sourceJobId])).toEqual([['h1', '1796294175347.1BDGWl'], ['h2', '1796294175347.4Pcs69']]);
    expect(cfg).toMatchObject({ earliest: 1_000, latest: 8_200, query: 'dataset="$vt_results"', autoSplit: false });
    expect(chunkQuery(cfg, 'r1', undefined, chunks[0])).toBe('dataset="$vt_results" jobId="1796294175347.1BDGWl" | export to lake fw_copy');
    expect(() => chunkSourceQuery(cfg)).toThrow(/needs the search job/);
    expect(historyQuery('1"; drop')).toBe('dataset="$vt_results" jobId="1;drop"');
    expect(historySummary(cfg.source!)).toMatch(/^2 searches from Search history from the run "fw replay"/);
  });

  it('a history chunk never splits or resizes: $vt_results ignores time, so halves would send it all twice', () => {
    const [c] = historyChunks({ kind: 'history', jobs });
    expect(splitChunk(c, 1)).toBeUndefined();
    const all = historyChunks({ kind: 'history', jobs });
    expect(replanUnstarted(all, 60, 'p')).toEqual({ chunks: all, removed: 0, added: 0 });
  });

  it('needs a destination and real job ids', () => {
    expect(validateHistory(asHistoryRun(config({ delivery: 'search' }), jobs))).toEqual([expect.stringMatching(/needs a destination/)]);
    expect(validateHistory(asHistoryRun(config({ delivery: 'export', export: exportLake }), [{ jobId: 'nope', earliest: 0, latest: 1 }])).join(' ')).toMatch(/don't look like Cribl Search job ids/);
    expect(validateHistory(asHistoryRun(config({ delivery: 'export', export: exportLake }), []))).toEqual(['Pick at least one search from Search history.']);
    expect(validateConfig(asHistoryRun(config({ delivery: 'export', export: exportLake }), jobs), DEFAULT_SETTINGS)).toEqual([]);
    expect(isJobId('1796757240501.iWrPEn')).toBe(true);
  });

  it('too many searches for one run: parts by job count', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ jobId: `179629417534${i}.abc`, earliest: i * 10, latest: i * 10 + 10 }));
    const parts = splitIntoParts(asHistoryRun(config({ delivery: 'export', export: exportLake, name: 'h' }), many), 2);
    expect(parts.map((p) => [p.name, p.source!.jobs.length])).toEqual([['h (part 1 of 3)', 2], ['h (part 2 of 3)', 2], ['h (part 3 of 3)', 1]]);
  });
});

describe('history source: engine', () => {
  it('delivers each picked search to an Export to Lake dataset, and verify counts read the same job', async () => {
    const t = drive(asHistoryRun(config({ delivery: 'export', export: exportLake, verifyCounts: true, lateRecountMinutes: 30 }), jobs));
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    const qs = [...t.cribl.jobs.values()].map((j) => j.query);
    expect(qs.filter((q) => q.endsWith('| export to lake fw_copy'))).toEqual([
      'dataset="$vt_results" jobId="1796294175347.1BDGWl" | export to lake fw_copy',
      'dataset="$vt_results" jobId="1796294175347.4Pcs69" | export to lake fw_copy',
    ]);
    expect(qs.some((q) => q.startsWith('dataset="$vt_results" jobId="1796294175347.1BDGWl"') && /count/.test(q) && !q.includes('export'))).toBe(true);
    expect(qs.some((q) => q.startsWith('dataset="$vt_results" |') || q.startsWith('dataset="$vt_results"  '))).toBe(false);
    expect(done.lateCheck).toBeUndefined();
  });

  it('Direct to Stream sends each search to Stream', async () => {
    const t = drive(asHistoryRun(config({ delivery: 'direct', send: { group: 'default', tee: false } }), jobs.slice(0, 1)));
    await t.store.saveRun(t.run);
    await t.until((r) => r.status !== 'running');
    const send = [...t.cribl.jobs.values()].map((j) => j.query).find((q) => q.includes('| send'));
    expect(send).toMatch(/^dataset="\$vt_results" jobId="1796294175347\.1BDGWl" .*\| send/);
  });
});
