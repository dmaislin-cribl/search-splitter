import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { replanUnstarted, planChunks, leafChunks } from '../shared/chunking.ts';
import { driveRun } from '../shared/driver.ts';
import { adaptChunks, applyCommand, THROTTLE_RECOVER_MS } from '../shared/engine.ts';
import { alertQuery } from '../shared/query.ts';
import { createPartRuns, createRun, findOverlaps, splitIntoParts } from '../shared/runs.ts';
import { KvStore, RunStore, deliveryTarget, summarize } from '../shared/store.ts';
import { scanConfig, scanText } from '../shared/secrets.ts';
import { approvalReasons, costPreview } from '../shared/cost.ts';
import { undoCheck, undoGroup, usageGroupChange } from '../shared/audit.ts';
import { chunkQueries, runReport, TAG_PLACEHOLDER } from '../shared/report.ts';
import { runStats } from '../shared/stats.ts';
import { DEFAULT_SETTINGS, type Run, type RunConfig } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

function setup(cfg: Partial<RunConfig> = {}) {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const advance = (ms: number) => (clock += ms);
  const run = createRun(config(cfg), 'backend', 'r1', clock);
  const drive = (id = 'r1') => driveRun(id, { api, store, engine: 'backend', now });
  const until = async (pred: (r: Run) => boolean, id = 'r1', stepMs = 5_000, max = 400) => {
    let r: Run | undefined;
    for (let i = 0; i < max; i++) {
      r = await drive(id);
      if (r && pred(r)) return r;
      advance(stepMs);
    }
    throw new Error(`condition not met; last status ${r?.status}`);
  };
  return { cribl, api, store, run, drive, until, advance, now };
}

describe('pause and change the chunk size', () => {
  it('re-plans only unstarted chunks, covering exactly the same time', () => {
    const chunks = planChunks(0, 4 * 3600, 3600);
    chunks[0].status = 'completed';
    chunks[0].attempts = 1;
    chunks[1].status = 'running';
    chunks[1].attempts = 1;
    chunks[1].jobId = 'j';
    const r = replanUnstarted(chunks, 600, 'r_');
    expect(r.removed).toBe(2);
    expect(r.added).toBe(12);
    const leaves = leafChunks(r.chunks);
    for (let i = 1; i < leaves.length; i++) expect(leaves[i].earliest).toBe(leaves[i - 1].latest);
    expect(leaves[0].latest - leaves[0].earliest).toBe(3600);
    expect(leaves.at(-1)!.latest).toBe(4 * 3600);
    expect(new Set(r.chunks.map((c) => c.id)).size).toBe(r.chunks.length);
  });

  it('applies a resize command only while paused, then resumes where it left off', async () => {
    const t = setup({ earliest: 0, latest: 6 * 3600, chunkSeconds: 3600, chunkLabel: '1 hour', concurrency: 1 });
    t.cribl.planner = () => ({ polls: 0, final: 'completed', count: 5 });
    await t.store.saveRun(t.run);
    await t.drive(); // launches c1
    const deps = { api: t.api, now: t.now, engine: 'backend' as const };
    let r = (await t.store.getRun('r1'))!;
    const running = await applyCommand(r, { id: 'x0', runId: 'r1', type: 'resize', at: t.now(), chunkSeconds: 1800 }, deps);
    expect(running.config.chunkSeconds).toBe(3600);
    expect(running.log.at(-1)!.message).toMatch(/pause the run first/);
    r = await applyCommand(r, { id: 'x1', runId: 'r1', type: 'pause', at: t.now() }, deps);
    r = await applyCommand(r, { id: 'x2', runId: 'r1', type: 'resize', at: t.now(), chunkSeconds: 1800, chunkLabel: '30 minutes', concurrency: 2 }, deps);
    expect(r.config).toMatchObject({ chunkSeconds: 1800, chunkLabel: '30 minutes', concurrency: 2 });
    expect(leafChunks(r.chunks).length).toBe(1 + 10);
    r = await applyCommand(r, { id: 'x3', runId: 'r1', type: 'resume', at: t.now() }, deps);
    await t.store.saveRun(r);
    const done = await t.until((x) => x.status !== 'running');
    expect(done.status).toBe('completed');
    expect(leafChunks(done.chunks).reduce((a, c) => a + (c.latest - c.earliest), 0)).toBe(6 * 3600);
  });
});

describe('time estimates', () => {
  it('reports total and time left, also while paused, and falls back to New run’s estimate', () => {
    const run = createRun(config({ earliest: 0, latest: 4 * 3600, chunkSeconds: 3600, concurrency: 1 }), 'backend', 'r', 0);
    run.estimate = { totalSeconds: 400 };
    run.startedAt = 0;
    let st = runStats(run, 10_000);
    expect(st.etaMs).toBe(400_000);
    run.chunks[0] = { ...run.chunks[0], status: 'completed', attempts: 1, startedAt: 0, completedAt: 100_000 };
    run.status = 'paused';
    run.pausedAt = 100_000;
    st = runStats(run, 500_000);
    expect(st.etaMs).toBe(300_000);
    expect(st.totalMs).toBe(400_000);
  });
});

describe('adaptive chunk sizing', () => {
  it('halves unstarted chunks when finished ones come close to the row limit', () => {
    const run = createRun(config({ earliest: 0, latest: 6 * 3600, chunkSeconds: 3600, rowLimit: 1000, adaptive: true }), 'backend', 'r', 0);
    for (const c of run.chunks.slice(0, 2)) Object.assign(c, { status: 'completed', attempts: 1, eventCount: 900, startedAt: 1, completedAt: 1000 });
    expect(adaptChunks(run, 1)).toBe(4);
    expect(leafChunks(run.chunks).length).toBe(2 + 8);
    expect(run.chunks.filter((c) => c.status === 'split').length).toBe(4);
  });

  it('splits a Search-only chunk that times out instead of retrying it whole', async () => {
    const t = setup({ adaptive: true, jobTimeoutMinutes: 1, chunkSeconds: 3 * 86_400, latest: 1_000 + 3 * 86_400 });
    t.cribl.planner = (_j, n) => (n === 1 ? { polls: 1000, final: 'completed' } : { polls: 0, final: 'completed', count: 1 });
    await t.store.saveRun(t.run);
    await t.drive();
    t.advance(2 * 60_000);
    await t.drive();
    const r = (await t.store.getRun('r1'))!;
    expect(r.chunks[0].status).toBe('split');
    expect(leafChunks(r.chunks).length).toBe(2);
  });
});

describe('throttle awareness', () => {
  it('lowers chunks at a time after a 429 and raises it again later', async () => {
    const t = setup({ concurrency: 4, chunkSeconds: 3600, latest: 1_000 + 86_400 });
    t.cribl.planner = () => ({ polls: 2, final: 'completed', count: 1 });
    await t.store.saveRun(t.run);
    t.cribl.throttleNext = 1;
    await t.drive(); // the first launch is refused
    let r = (await t.store.getRun('r1'))!;
    expect(r.throttle?.limit).toBeLessThan(4);
    expect(r.log.some((l) => /running at most \d at a time/.test(l.message))).toBe(true);
    let peak = 0;
    for (let i = 0; i < 20; i++) {
      t.advance(5_000);
      r = (await t.drive())!;
      peak = Math.max(peak, r.chunks.filter((c) => c.status === 'running').length);
    }
    expect(peak).toBeLessThanOrEqual(r.throttle?.limit ?? 4);
    const done = await t.until((x) => x.status !== 'running', 'r1', THROTTLE_RECOVER_MS / 2);
    expect(done.status).toBe('completed');
    expect(done.throttle).toBeUndefined();
    expect(done.log.some((l) => /stopped throttling/.test(l.message))).toBe(true);
  });
});

describe('alerts', () => {
  it('builds one print event and sends it', () => {
    const run = createRun(config({ name: 'Nightly "fw"' }), 'backend', 'r9', 0);
    run.status = 'completed_with_errors';
    const q = alertQuery(run, { group: 'alerts' });
    expect(q).toMatch(/^print sourcetype="search_splitter:alert", run_id="r9", run_name="Nightly \\"fw\\"", status="completed_with_errors"/);
    expect(q).toMatch(/\| send group=alerts$/);
  });

  it('sends on failure, records it, and only once', async () => {
    const t = setup({ alert: { on: 'failure', send: { group: 'default' } }, retries: 0 });
    t.cribl.planner = (j) => (j.query.startsWith('print') ? { polls: 0, final: 'completed' } : { polls: 0, final: 'failed', reason: 'boom' });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed_with_errors');
    expect(done.alerted?.sent).toBe(true);
    expect([...t.cribl.jobs.values()].filter((j) => j.query.startsWith('print')).length).toBe(1);
  });

  it('does not alert a success when only failures alert', async () => {
    const t = setup({ alert: { on: 'failure', send: { group: 'default' } } });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect([...t.cribl.jobs.values()].some((j) => j.query.startsWith('print'))).toBe(false);
  });
});

describe('split runs back to back', () => {
  it('cuts on chunk boundaries and covers the range exactly', () => {
    const c = config({ earliest: 0, latest: 2500 * 60, chunkSeconds: 60 });
    const parts = splitIntoParts(c, 1000);
    expect(parts.length).toBe(3);
    expect(parts[0].earliest).toBe(0);
    expect(parts.at(-1)!.latest).toBe(2500 * 60);
    for (let i = 1; i < parts.length; i++) expect(parts[i].earliest).toBe(parts[i - 1].latest);
    expect(parts[1].name).toBe('test (part 2 of 3)');
    const runs = createPartRuns(parts, 'backend', 0);
    expect(runs[1].after).toBe(runs[0].id);
    expect(runs[2].part).toEqual({ n: 3, of: 3 });
  });

  it('waits for the previous part to finish', async () => {
    const t = setup();
    t.cribl.planner = () => ({ polls: 2, final: 'completed', count: 1 });
    const [a, b] = createPartRuns(splitIntoParts(config({ earliest: 0, latest: 4 * 86_400 }), 2), 'backend', t.now());
    await t.store.saveRun(a);
    await t.store.saveRun(b);
    let rb = (await t.drive(b.id))!;
    expect(rb.chunks.every((c) => c.attempts === 0)).toBe(true);
    expect(rb.log.at(-1)!.message).toMatch(/Waiting for "test \(part 1 of 2\)"/);
    await t.until((r) => r.status === 'completed', a.id);
    rb = await t.until((r) => r.status === 'completed', b.id);
    expect(rb.status).toBe('completed');
  });
});

describe('duplicate guard', () => {
  it('finds earlier runs that sent the same range to the same place', () => {
    const send = { group: 'default', tee: false };
    const prev = createRun(config({ delivery: 'direct', send }), 'backend', 'p1', 0);
    prev.chunks[0].status = 'completed';
    const other = createRun(config({ delivery: 'direct', send: { group: 'prod', tee: false } }), 'backend', 'p2', 0);
    other.chunks[0].status = 'completed';
    const next = config({ delivery: 'direct', send, earliest: 1_000 + 86_400 });
    const o = findOverlaps(next, [summarize(prev), summarize(other)], deliveryTarget(next));
    expect(o.map((x) => x.id)).toEqual(['p1']);
    expect(o[0]).toMatchObject({ sameQuery: true, seconds: 2 * 86_400 });
    expect(findOverlaps(config(), [summarize(prev)], deliveryTarget(config()))).toEqual([]);
  });
});

describe('secret and personal data checks', () => {
  it('finds secrets and personal data, masked', () => {
    expect(scanText('AKIAABCDEFGHIJKLMNOP', 'x')[0]).toMatchObject({ kind: 'AWS access key ID', severity: 'secret' });
    expect(scanText('4111 1111 1111 1111', 'x')[0]).toMatchObject({ kind: 'Payment card number', severity: 'pii' });
    expect(scanText('4111 1111 1111 1112', 'x')).toEqual([]);
    expect(scanText('ss_26120514', 'x')).toEqual([]);
    expect(scanText('jane@example.com', 'x')[0].sample).not.toContain('jane@example.com');
    const f = scanConfig({
      extraFields: [{ name: 'api_key', value: '"abc123xyz"' }, { name: 'user', value: 'tolower(user)' }, { name: 'auth', value: '"Bearer abcdefghijklmnopqrstuvwxyz"' }],
      tags: { field: 'ss_tags', templates: ['replay', 'owner:jane@example.com'], values: [] },
      send: { group: '__url__', url: 'https://in.example.com/?token=abcdef123456', tee: false },
    });
    expect(f.map((x) => `${x.where}|${x.kind}`)).toEqual([
      'Extra field "api_key"|Sensitive field name with a fixed value',
      'Extra field "auth"|Bearer token',
      expect.stringMatching(/^Tag 2 .*\|Email address$/),
      'Send URL|Secret in a URL parameter',
    ]);
  });
});

describe('cost preview and approval', () => {
  it('needs approval above the thresholds', () => {
    const p = costPreview(config({ earliest: 0, latest: 86_400 }), { events: 1e9, bytes: 2e12, searchCost: 2, writeFactor: 2, chunks: 100 });
    expect(p.searchSeconds).toBe(2 * 86_400 * 2);
    const why = approvalReasons(p, DEFAULT_SETTINGS);
    expect(why.length).toBe(2);
    expect(why[0]).toMatch(/2\.0 TB, more than the 1\.0 TB/);
    expect(approvalReasons(p, { approvalBytes: 0, approvalSearchHours: 0 })).toEqual([]);
  });
});

describe('usage group audit and undo', () => {
  const before = { id: 'default', rules: { maxResultsPerSearch: { type: 'maxResultsPerSearch', limit: 50_000 }, other: { limit: 3 } }, usersCount: 2 };
  const after = { ...before, rules: { ...before.rules, maxResultsPerSearch: { type: 'maxResultsPerSearch', limit: 2_000_000 } } };
  it('records a change and undoes only the results limit', () => {
    const e = usageGroupChange(before, after, 'me', 1);
    expect(e.summary).toBe('Results limit of Usage Group "default" from 50,000 to 2,000,000');
    expect(e.before).not.toHaveProperty('usersCount');
    const current = { ...after, rules: { ...after.rules, other: { limit: 9 } } };
    expect(undoCheck(e, current).ok).toBe(true);
    expect(undoGroup(e, current).rules).toEqual({ maxResultsPerSearch: { type: 'maxResultsPerSearch', limit: 50_000 }, other: { limit: 9 } });
  });
  it('refuses when the limit changed since', () => {
    const e = usageGroupChange(before, after, 'me', 1);
    expect(undoCheck(e, { ...after, rules: { maxResultsPerSearch: { limit: 7 } } }).reason).toMatch(/changed since/);
    expect(undoCheck({ ...e, undoneAt: 2 }, after).reason).toBe('Already undone.');
  });
});

describe('run report and chunk queries', () => {
  it('lists the exact query per chunk, with a placeholder for attempt tags', () => {
    const c = config({ delivery: 'export', export: { kind: 'lake', datasetId: 'web', tag: true } });
    const q = chunkQueries(c, 'r1', planChunks(c.earliest, c.latest, c.chunkSeconds));
    expect(q.length).toBe(3);
    expect(q[0].query).toContain(`sc_try="${TAG_PLACEHOLDER}"`);
  });
  it('writes a Markdown report', () => {
    const run = createRun(config(), 'backend', 'r1', 0);
    Object.assign(run.chunks[0], { status: 'failed', attempts: 2, error: 'worker lost' });
    const md = runReport(run, 1000);
    expect(md).toMatch(/^# Run report: test/);
    expect(md).toContain('## Needs attention');
    expect(md).toContain('failed; worker lost');
    expect(md).toContain('| c1 |');
  });
});

import { describeObjects, objectsQuery, parseObjects } from '../shared/objects.ts';
import { fmtBytes } from '../shared/suggest.ts';
describe('.show objects sizing', () => {
  it('builds the query and reads the summary, leaving out Lakehouse datasets', () => {
    expect(objectsQuery(['fw', 'dns'])).toBe('.show objects("fw", "dns") | summarize objects=countif(success != false), bytes=sum(size), largest=max(size), failed=countif(success == false) by dataset, datasetType');
    const s = parseObjects([
      { dataset: 'fw', datasetType: 'cribl_lake', objects: 100, bytes: 5e9, largest: 2e8, failed: 0 },
      { dataset: 'dns', datasetType: 'cribl_search', objects: 0, bytes: 0, largest: 0, failed: 1 },
    ], ['fw', 'dns', 'zeek']);
    expect(s.unsupported).toEqual(['dns']);
    expect(s.objects).toBe(100);
    expect(s.datasets.map((d) => d.id)).toEqual(['fw', 'zeek']);
    const lines = describeObjects(s, 86_400, 3600, fmtBytes);
    expect(lines[0]).toMatch(/^Storage: 100 objects, 4.7 GB as stored \(largest .*\), so each chunk reads about 199 MB/);
  });
});

import { observedRate, sizeForEvents } from '../shared/suggest.ts';
describe('size chunks by events per search', () => {
  it('turns events per search into a chunk length and a number of searches', () => {
    // 1,000 events/s over a day: 100,000 per search -> 100 s -> 2 minutes, 720 searches.
    expect(sizeForEvents(100_000, 1000, 86_400)).toMatchObject({ amount: 2, unit: 'minutes', chunks: 720, perChunk: 120_000 });
    // More events per search means fewer, bigger searches.
    expect(sizeForEvents(3_600_000, 1000, 86_400)).toMatchObject({ amount: 1, unit: 'hours', chunks: 24 });
    expect(sizeForEvents(5_000_000, 10, 86_400)).toMatchObject({ amount: 1, unit: 'days', chunks: 1 });
    expect(sizeForEvents(1, 1000, 86_400)).toMatchObject({ amount: 1, unit: 'minutes' });
    expect(sizeForEvents(100, 0, 86_400)).toBeUndefined();
    expect(sizeForEvents(1_000_000, 1000, 86_400, 2)!.busiestPerChunk).toBe(2 * sizeForEvents(1_000_000, 1000, 86_400)!.perChunk);
  });

  it('reads the event rate from finished chunks', () => {
    const r = observedRate([
      { status: 'completed', earliest: 0, latest: 100, eventCount: 1000 },
      { status: 'completed', earliest: 100, latest: 200, eventCount: 3000 },
      { status: 'pending', earliest: 200, latest: 300 },
    ])!;
    expect(r.rate).toBe(20);
    expect(r.busiest).toBe(1.5);
  });

  it('resizing a paused run by events records the target, and adaptive sizing uses it', async () => {
    const run = createRun(config({ earliest: 0, latest: 6 * 3600, chunkSeconds: 3600, rowLimit: 0, adaptive: true }), 'backend', 'r', 0);
    run.status = 'paused';
    const deps = { api: {} as never, now: () => 1, engine: 'backend' as const };
    const r = await applyCommand(run, { id: 'a', runId: 'r', type: 'resize', at: 1, chunkSeconds: 600, chunkLabel: '10 minutes', targetEvents: 5000 }, deps);
    expect(r.config.targetEvents).toBe(5000);
    expect(leafChunks(r.chunks).length).toBe(36);
    // Two finished 10-minute chunks returned 9,000 each, well over 5,000: unstarted ones are halved.
    leafChunks(r.chunks).slice(0, 2).forEach((c) => Object.assign(c, { status: 'completed', attempts: 1, eventCount: 9000, startedAt: 1, completedAt: 100 }));
    expect(adaptChunks(r, 2)).toBeGreaterThan(0);
  });
});
