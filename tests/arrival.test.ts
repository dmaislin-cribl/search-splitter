import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import {
  ARRIVAL_SETTLE_MS, LAKE_ARRIVAL_MIN_SECONDS, arrivalApplies, arrivalCountQuery, arrivalDelayText, arrivalState, arrivalTargets, arrivalWaitSeconds, describeArrival,
} from '../shared/arrival.ts';
import { configFromSpec } from '../shared/agent/spec.ts';
import { driveRun } from '../shared/driver.ts';
import { applyCommand } from '../shared/engine.ts';
import { lakeArrival, waitProgress } from '../shared/progress.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, needsEngine, RunStore } from '../shared/store.ts';
import { configFiles, sharedRouteKey } from '../shared/streamRouting.ts';
import { DEFAULT_SETTINGS, type ArrivalCheck, type Run, type RunConfig, type StreamRouting } from '../shared/types.ts';
import { runVerdict, validateRun } from '../shared/validate.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const lakeRoute = (over: Partial<StreamRouting> = {}): StreamRouting => ({ mode: 'route', outputs: ['search_splitter_lake_web'], lakeOutputs: [{ datasetId: 'web' }], cleanup: 'remove', ...over });
const direct = (r: StreamRouting, over: Partial<RunConfig> = {}): Partial<RunConfig> => ({ delivery: 'direct', send: { group: 'default', tee: false, routing: r }, ...over });
const isLakeCount = (q: string) => /\| where sc_route == /.test(q);

function setup(cfg: Partial<RunConfig>, lakeCounts: number[] = [30]) {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const now = () => clock;
  let round = 0;
  const lakeQueries: string[] = [];
  // Each chunk sends 10 events; the Lake count answers from lakeCounts, one per round (last one repeats).
  cribl.planner = (j) => {
    if (isLakeCount(j.query)) {
      lakeQueries.push(j.query);
      return { polls: 1, final: 'completed', count: lakeCounts[Math.min(round++, lakeCounts.length - 1)] };
    }
    return { polls: 1, final: 'completed', count: 10, sent: 10 };
  };
  const run = createRun(config(cfg), 'backend', 'r1', clock);
  const drive = () => driveRun('r1', { api, store, engine: 'backend', now });
  const user = (group = 'default') => {
    cribl.userCommitAndDeploy(group, configFiles(group, { router: true, input: true }), 'by hand in Stream', false);
    const latest = cribl.stream.get(group)!.commits.at(-1)?.commit;
    if (latest && cribl.stream.get(group)!.deployed !== latest) cribl.userDeploy(group, latest);
  };
  const until = async (pred: (r: Run) => boolean, stepMs = 5_000, max = 400) => {
    let r: Run | undefined;
    for (let i = 0; i < max; i++) {
      r = await drive();
      if (r && pred(r)) return r;
      for (const s of r?.streamSetup ?? []) if (s.awaiting && s.state === 'pending') user(s.group);
      clock += stepMs;
    }
    throw new Error(`condition not met; last status ${r?.status}, arrival ${r?.arrivalCheck?.state}`);
  };
  return { cribl, store, run, until, lakeQueries, g: cribl.stream.get('default')!, now };
}

describe('Lake arrival check: pure', () => {
  it('applies only to runs routed to a Cribl Lake Destination, and can be turned off', () => {
    expect(arrivalApplies(config(direct(lakeRoute())))).toBe(true);
    expect(arrivalApplies(config(direct(lakeRoute(), { lakeArrivalCheck: false })))).toBe(false);
    expect(arrivalApplies(config(direct({ mode: 'route', outputs: ['splunk_hec'], cleanup: 'remove' })))).toBe(false);
    expect(arrivalApplies(config({ delivery: 'search' }))).toBe(false);
    // An existing Lake Destination the user picked counts too.
    expect(arrivalApplies(config(direct({ mode: 'route', outputs: ['my_lake'], lakeDestinations: ['my_lake'], cleanup: 'remove' })))).toBe(true);
  });

  it('never waits less than 300 seconds', () => {
    expect(LAKE_ARRIVAL_MIN_SECONDS).toBe(300);
    expect(arrivalWaitSeconds({})).toBe(300);
    expect(arrivalWaitSeconds({ lakeArrivalWaitSeconds: 60 })).toBe(300);
    expect(arrivalWaitSeconds({ lakeArrivalWaitSeconds: 600 })).toBe(600);
    expect(arrivalWaitSeconds({ lakeArrivalWaitSeconds: 99_999 })).toBe(3600);
  });

  it('tells the user how long the check adds', () => {
    const text = arrivalDelayText(config(direct(lakeRoute(), { lakeArrivalWaitSeconds: 450 })));
    expect(text).toMatch(/adds at least 7 min 30 s after the last send/);
    expect(text).toMatch(/search_splitter_lake_web/);
    expect(text).toMatch(/Not fully verified/);
    expect(text).toMatch(/Stream cleanup/);
  });

  it('counts by the run\'s sc_route marker; a reusable Route is flagged as shared', () => {
    const run = createRun(config(direct(lakeRoute())), 'backend', 'r1', 0);
    expect(arrivalTargets(run)).toEqual([{ key: 'send', group: 'default', outputId: 'search_splitter_lake_web', dataset: 'web', marker: 'r1_send' }]);
    expect(arrivalCountQuery('web', 'r1_send')).toBe('dataset="web" | where sc_route == "r1_send" | summarize n=count()');
    const shared = createRun(config(direct(lakeRoute({ reuse: true }))), 'backend', 'r2', 0);
    expect(arrivalTargets(shared)[0]).toMatchObject({ shared: true, marker: sharedRouteKey('default', ['search_splitter_lake_web']) });
  });

  it('Lake cache runs: the expected count and the last send come from that destination\'s delivery batches', async () => {
    const { lastSentAt, sentTo } = await import('../shared/arrival.ts');
    const run = createRun(config({ delivery: 'lake', lake: { datasetId: 'cache1', retentionDays: 1, destinations: [{ id: 'd1', kind: 'stream', send: { group: 'default', tee: false, routing: lakeRoute() } }] } as never }), 'backend', 'r9', 0);
    run.cache = { ...run.cache, send: 'completed', deliveries: [
      { dest: 'd1', n: 1, tags: [], earliest: 0, latest: 1, status: 'completed', tries: 1, events: 40, completedAt: 5_000 },
      { dest: 'd1', n: 2, tags: [], earliest: 1, latest: 2, status: 'completed', tries: 1, events: 2, completedAt: 9_000 },
      { dest: 'other', n: 1, tags: [], earliest: 0, latest: 1, status: 'completed', tries: 1, events: 999, completedAt: 20_000 },
    ] } as never;
    expect(sentTo(run, 'd1')).toBe(42);
    expect(arrivalTargets(run)[0]).toMatchObject({ key: 'd1', marker: 'r9_d1', dataset: 'web', expected: 42 });
    expect(lastSentAt(run)).toBe(20_000);
  });

  it('states: missing fails, extra or uncounted warns, waiting is unknown', () => {
    const ac = (t: Partial<ArrivalCheck['targets'][0]>, state: ArrivalCheck['state'] = 'completed'): ArrivalCheck => ({
      state, dueAt: 0, sentAt: 0, waitSeconds: 300, targets: [{ key: 'send', group: 'default', outputId: 'o', dataset: 'web', marker: 'm', ...t }],
    });
    expect(arrivalState(ac({ expected: 30, found: 30 }))).toBe('pass');
    expect(arrivalState(ac({ expected: 30, found: 20 }))).toBe('fail');
    expect(arrivalState(ac({ expected: 30, found: 31 }))).toBe('warn');
    expect(arrivalState(ac({ expected: 30, found: 31, shared: true }))).toBe('pass');
    expect(arrivalState(ac({ expected: 30 }))).toBe('warn');
    expect(arrivalState(ac({ expected: 30 }, 'pending'))).toBe('unknown');
    expect(describeArrival(ac({ expected: 30, found: 20 }))).toMatch(/20 of 30 sent, 10 not there yet/);
  });

  it('the AI spec: on by default, a wait under 300 is refused, false turns it off', () => {
    const base = { name: 'x', query: 'dataset="fw"', earliest: '-1d', delivery: 'direct' as const, chunk: '1h', routeToLake: [{ dataset: 'web' }] };
    const on = configFromSpec(base, DEFAULT_SETTINGS, { runId: 'r', nowSec: 1_800_000_000 });
    expect(on.errors).toEqual([]);
    expect(arrivalApplies(on.config!)).toBe(true);
    expect(arrivalWaitSeconds(on.config!)).toBe(300);
    expect(configFromSpec({ ...base, lakeArrivalWaitSeconds: 120 }, DEFAULT_SETTINGS, { runId: 'r', nowSec: 1_800_000_000 }).errors.join(' ')).toMatch(/between 300 and 3600/);
    expect(configFromSpec({ ...base, lakeArrivalWaitSeconds: 600 }, DEFAULT_SETTINGS, { runId: 'r', nowSec: 1_800_000_000 }).config!.lakeArrivalWaitSeconds).toBe(600);
    expect(configFromSpec({ ...base, checkLakeArrival: false }, DEFAULT_SETTINGS, { runId: 'r', nowSec: 1_800_000_000 }).config!.lakeArrivalCheck).toBe(false);
  });
});

describe('Lake arrival check: engine', () => {
  it('waits at least 300 s after the last send, then confirms every event reached Lake; cleanup waits for it', async () => {
    const t = setup(direct(lakeRoute()), [30]);
    await t.store.saveRun(t.run);
    const ended = await t.until((x) => x.status !== 'running');
    expect(ended.status).toBe('completed');
    const ac = ended.arrivalCheck!;
    expect(ac).toMatchObject({ state: 'pending', waitSeconds: 300, targets: [{ dataset: 'web', marker: 'r1_send', expected: 30 }] });
    expect(ac.dueAt - ac.sentAt).toBe(300_000);
    expect(needsEngine(ended)).toBe(true);
    expect(ended.streamSetup![0].cleanup).toBe('pending');
    expect(t.g.outputs.has('search_splitter_lake_web')).toBe(true);
    // Verdict and the run page while waiting.
    expect(validateRun(ended).find((c) => c.id === 'lake-arrival')).toMatchObject({ state: 'unknown', waiting: true });
    expect(runVerdict(ended).verdict).toBe('unchecked');
    expect(waitProgress(ended, t.now())?.kind).toBe('lake-arrival');
    expect(lakeArrival(ended, t.now())!.text).toMatch(/counts them in Lake in about/);
    expect(ended.log.some((l) => /Checking that the events arrived in Lake at .* 5 minutes after the last send/.test(l.message))).toBe(true);

    // Nothing is counted before the wait is over.
    const early = await t.until((x) => x.arrivalCheck!.dueAt - t.now() < 60_000);
    expect(t.lakeQueries).toHaveLength(0);
    expect(early.arrivalCheck!.state).toBe('pending');

    const done = await t.until((x) => x.arrivalCheck?.state === 'completed');
    expect(t.lakeQueries).toEqual(['dataset="web" | where sc_route == "r1_send" | summarize n=count()']);
    expect(done.arrivalCheck!.startedAt! - done.arrivalCheck!.sentAt).toBeGreaterThanOrEqual(300_000);
    expect(done.arrivalCheck!.targets[0]).toMatchObject({ found: 30, expected: 30 });
    expect(validateRun(done).find((c) => c.id === 'lake-arrival')!.state).toBe('pass');
    expect(done.log.some((l) => /Lake arrival: Counted in Lake 5 minutes or more after the last send\. web \(search_splitter_lake_web\): 30 of 30 sent/.test(l.message))).toBe(true);
    const cleaned = await t.until((x) => x.streamSetup![0].cleanup === 'completed');
    expect(cleaned.streamSetup![0].removedOutputs).toEqual(['search_splitter_lake_web']);
  });

  it('counts again once a minute while events are still landing, and reports what is still missing', async () => {
    const t = setup(direct(lakeRoute()), [12, 18, 18]);
    await t.store.saveRun(t.run);
    const done = await t.until((x) => x.arrivalCheck?.state === 'completed', 10_000);
    expect(t.lakeQueries.length).toBeGreaterThan(3); // once a minute for ARRIVAL_SETTLE_MS
    expect(t.lakeQueries.length).toBeLessThanOrEqual(ARRIVAL_SETTLE_MS / 60_000 + 1);
    expect(done.arrivalCheck!.targets[0]).toMatchObject({ found: 18, expected: 30 });
    expect(validateRun(done).find((c) => c.id === 'lake-arrival')!.state).toBe('fail');
    expect(runVerdict(done).verdict).toBe('review');
    expect(done.log.some((l) => l.level === 'warn' && /12 not there yet/.test(l.message))).toBe(true);
  });

  it('waits longer when the Lake Destination keeps files open longer than 300 s', async () => {
    const t = setup(direct({ mode: 'route', outputs: ['my_lake'], lakeDestinations: ['my_lake'], cleanup: 'remove' }), [30]);
    t.g.outputs.set('my_lake', { id: 'my_lake', type: 'cribl_lake', destPath: 'fw_archive', maxFileOpenTimeSec: 900 });
    await t.store.saveRun(t.run);
    const done = await t.until((x) => x.arrivalCheck?.state === 'completed', 10_000);
    expect(done.arrivalCheck).toMatchObject({ waitSeconds: 900, targets: [{ dataset: 'fw_archive', found: 30 }] });
    expect(done.arrivalCheck!.startedAt! - done.arrivalCheck!.sentAt).toBeGreaterThanOrEqual(900_000);
    expect(done.log.some((l) => /keeps files open up to 15 minutes/.test(l.message))).toBe(true);
    expect(t.lakeQueries[0]).toBe('dataset="fw_archive" | where sc_route == "r1_send" | summarize n=count()');
  });

  it('turned off: no Lake count, but cleanup still waits 300 s after the last send', async () => {
    const t = setup(direct(lakeRoute(), { lakeArrivalCheck: false }), [30]);
    await t.store.saveRun(t.run);
    const ended = await t.until((x) => x.status !== 'running');
    expect(ended.arrivalCheck).toBeUndefined();
    expect(ended.streamSetup![0].cleanup).toBe('pending');
    expect(validateRun(ended).find((c) => c.id === 'lake-arrival')).toMatchObject({ optional: true });
    const cleaned = await t.until((x) => x.streamSetup![0].cleanup === 'completed');
    const sent = Math.max(...cleaned.chunks.map((c) => c.completedAt ?? 0));
    const cleanedAt = cleaned.log.find((l) => /Removed|removed/.test(l.message) && /Route/.test(l.message))?.at ?? t.now();
    expect(cleanedAt - sent).toBeGreaterThanOrEqual(300_000);
    expect(t.lakeQueries).toHaveLength(0);
  });

  it('Retry starts the check again from the new last send', async () => {
    const t = setup(direct(lakeRoute()), [30]);
    await t.store.saveRun(t.run);
    const done = await t.until((x) => x.arrivalCheck?.state === 'completed');
    const again = await applyCommand(done, { id: 'c1', type: 'retry', at: t.now() } as never, { now: t.now } as never);
    expect(again.arrivalCheck).toBeUndefined();
  });
});
