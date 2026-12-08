import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { configFromSpec } from '../shared/agent/spec.ts';
import { driveRun } from '../shared/driver.ts';
import {
  ALERTS_DATASET, PROGRESS_MIN_GAP_MS, alertFor, alertPreviews, alertText, alertWhenText, progressCadence, progressDigestEstimate, progressDue, progressMessage,
} from '../shared/notify.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { DEFAULT_SETTINGS, type Run, type RunConfig, type StreamRouting } from '../shared/types.ts';
import { configFiles } from '../shared/streamRouting.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const slack = [{ id: 'ops_slack', type: 'slack' }];

function setup(cfg: Partial<RunConfig>, lakeCount = 30) {
  const cribl = new FakeCribl();
  cribl.notificationTargetList = slack;
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  cribl.planner = (j) => (/\| where sc_route == /.test(j.query) ? { polls: 1, final: 'completed', count: lakeCount } : { polls: 1, final: 'completed', count: 10, sent: 10 });
  const run = createRun(config(cfg), 'backend', 'r1', clock);
  const until = async (pred: (r: Run) => boolean, stepMs = 5_000, max = 2_000) => {
    let r: Run | undefined;
    for (let i = 0; i < max; i++) {
      r = await driveRun('r1', { api, store, engine: 'backend', now: () => clock });
      if (r && pred(r)) return r;
      for (const s of r?.streamSetup ?? []) {
        if (s.awaiting && s.state === 'pending') {
          cribl.userCommitAndDeploy(s.group, configFiles(s.group, { router: true, input: true }), 'by hand', false);
          const g = cribl.stream.get(s.group)!;
          const latest = g.commits.at(-1)?.commit;
          if (latest && g.deployed !== latest) cribl.userDeploy(s.group, latest);
        }
      }
      clock += stepMs;
    }
    throw new Error(`not met; last ${r?.status}`);
  };
  const alertEvents = () => [...cribl.jobs.values()].filter((j) => j.query.includes(`export to lake ${ALERTS_DATASET}`)).map((j) => ({ q: j.query, at: Number(/_time=(\d+)/.exec(j.query)![1]) * 1000 }));
  return { cribl, store, run, until, alertEvents, now: () => clock };
}

const running = (done: number, total: number, over: Partial<Run> = {}) => ({
  status: 'running' as const,
  startedAt: 0,
  config: { name: 'fw', alert: { events: ['progress' as const], progressEveryJobs: 10, progressEveryMinutes: 30 } },
  chunks: Array.from({ length: total }, (_, i) => ({ status: i < done ? 'completed' : 'pending', earliest: i * 3600, latest: (i + 1) * 3600, completedAt: 1_000, sentCount: 5 })) as Run['chunks'],
  ...over,
});

describe('progress digests: pure', () => {
  it('is due every N jobs or every X minutes, never closer than 5 minutes, and not for the last jobs', () => {
    expect(progressDue(running(9, 50), 60_000)).toBe(false);
    expect(progressDue(running(10, 50), 60_000)).toBe(true);
    // Time: 30 minutes with at least one job finished.
    expect(progressDue(running(1, 50), 30 * 60_000)).toBe(true);
    expect(progressDue(running(0, 50), 30 * 60_000)).toBe(false);
    // Never within 5 minutes of the last digest.
    expect(progressDue(running(30, 50, { progressAlerted: { at: 0, done: 10, count: 1 } }), PROGRESS_MIN_GAP_MS - 1)).toBe(false);
    expect(progressDue(running(30, 50, { progressAlerted: { at: 0, done: 10, count: 1 } }), PROGRESS_MIN_GAP_MS)).toBe(true);
    // Every job done: the finish alert says the rest.
    expect(progressDue(running(50, 50, { progressAlerted: { at: 0, done: 10, count: 1 } }), 3_600_000)).toBe(false);
    // Not ticked, or not running.
    expect(progressDue({ ...running(20, 50), config: { alert: { events: ['success'] } } }, 60_000)).toBe(false);
    expect(progressDue({ ...running(20, 50), status: 'paused' as never }, 60_000)).toBe(false);
  });

  it('says what finished since the last digest and where the run stands', () => {
    const r = running(12, 50, { progressAlerted: { at: 0, done: 2, count: 1 } });
    expect(progressMessage(r)).toBe('"fw": 10 more jobs finished covering 1970-01-01 00:00 to 1970-01-01 12:00 UTC, 60 events. 12 of 50 done.');
  });

  it('cadence defaults and limits; New run and the AI spec keep them', () => {
    expect(progressCadence(undefined)).toEqual({ jobs: 25, minutes: 30 });
    expect(progressCadence({ progressEveryJobs: 0, progressEveryMinutes: 1 })).toEqual({ jobs: 1, minutes: 5 });
    expect(alertFor(['progress', 'success'], false, slack, undefined, { progressEveryJobs: 50 })).toEqual({ events: ['progress', 'success'], progressEveryJobs: 50, progressEveryMinutes: 30, notify: slack });
    expect(alertFor(['success'], false, slack, undefined, { progressEveryJobs: 50 })).toEqual({ events: ['success'], notify: slack });
    const { config: c } = configFromSpec({ query: 'dataset="a"', earliest: '-1d', chunk: '1h', alertEvents: ['progress'], progressEveryJobs: 5, alertTargets: slack }, DEFAULT_SETTINGS, { runId: 'x', nowSec: 100_000 });
    expect(c?.alert).toMatchObject({ events: ['progress'], progressEveryJobs: 5, progressEveryMinutes: 30 });
    expect(progressDigestEstimate(500, { progressEveryJobs: 25 })).toBe(19);
    expect(alertWhenText({ events: ['failure', 'progress', 'success'] }, false)).toBe('Progress digests while it runs, when it finishes');
  });

  it('New run previews a digest', () => {
    const [p] = alertPreviews({ runId: 'r', name: 'fw', config: { delivery: 'direct' }, chunks: 100 }, ['progress'], false, { progressEveryJobs: 20 });
    expect(p.text.subject).toBe('Search Splitter: "fw" progress');
    expect(p.text.message).toMatch(/20 more jobs finished .* 240,000 events\. 20 of 100 done\./);
  });

  it('the success alert says what the Lake arrival check found', () => {
    const base = { id: 'r1', status: 'completed' as const, chunks: [{ status: 'completed' }] as Run['chunks'], config: { name: 'fw', delivery: 'direct' as const } };
    const ac = (found: number) => ({ state: 'completed' as const, dueAt: 0, sentAt: 0, waitSeconds: 300, targets: [{ key: 'send', group: 'default', outputId: 'o', dataset: 'web', marker: 'm', expected: 30, found }] });
    const ok = alertText({ ...base, arrivalCheck: ac(30) });
    expect(ok.body).toMatch(/Lake arrival: .*web \(o\): 30 of 30 sent/);
    expect(ok.subject).toBe('Search Splitter: "fw" finished');
    const bad = alertText({ ...base, arrivalCheck: ac(12) });
    expect(bad.subject).toBe('Search Splitter: "fw" finished, events missing in Lake');
    expect(bad.message).toMatch(/not in Lake yet/);
  });
});

describe('progress digests: engine', () => {
  it('sends digests while a long run goes, at least 5 minutes apart, then the finish alert', async () => {
    const t = setup({ latest: 1_000 + 60 * 3600, chunkSeconds: 3600, chunkLabel: '1 hour', concurrency: 4, alert: { events: ['progress', 'success'], progressEveryJobs: 10, progressEveryMinutes: 30, notify: slack } });
    t.cribl.planner = () => ({ polls: 20, final: 'completed', count: 10, sent: 10 }); // about 100 s a job
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status === 'completed' && !!r.alerted);
    const ev = t.alertEvents();
    const progress = ev.filter((e) => e.q.includes('status="progress"'));
    expect(progress.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < progress.length; i++) expect(progress[i].at - progress[i - 1].at).toBeGreaterThanOrEqual(PROGRESS_MIN_GAP_MS);
    expect(progress[0].q).toMatch(/more jobs finished/);
    expect(done.progressAlerted?.count).toBe(progress.length);
    expect(ev.filter((e) => e.q.includes('status="completed"'))).toHaveLength(1);
    expect(done.log.some((l) => /Progress digest 1 queued for Slack ops_slack/.test(l.message))).toBe(true);
  });

  it('a run routed to a Lake Destination sends its success alert after the Lake arrival check, with the result', async () => {
    const routing: StreamRouting = { mode: 'route', outputs: ['search_splitter_lake_web'], lakeOutputs: [{ datasetId: 'web' }], cleanup: 'remove' };
    const t = setup({ delivery: 'direct', send: { group: 'default', tee: false, routing }, alert: { events: ['failure', 'success'], notify: slack } }, 30);
    await t.store.saveRun(t.run);
    const ended = await t.until((r) => r.status === 'completed');
    expect(ended.alerted).toBeUndefined();
    expect(ended.log.some((l) => /so does the success alert/.test(l.message))).toBe(true);
    const done = await t.until((r) => !!r.alerted);
    expect(done.arrivalCheck?.state).toBe('completed');
    const fin = t.alertEvents().filter((e) => e.q.includes('status="completed"'));
    expect(fin).toHaveLength(1);
    expect(fin[0].at).toBeGreaterThanOrEqual(done.arrivalCheck!.finishedAt! - 1000);
    const n = [...t.cribl.notifications.values()].find((x) => x.targets?.includes('ops_slack'));
    expect(n?.conf?.message).toMatch(/finished/);
  });

  it('a run that finishes with errors alerts at once, without waiting for the Lake check', async () => {
    const routing: StreamRouting = { mode: 'route', outputs: ['search_splitter_lake_web'], lakeOutputs: [{ datasetId: 'web' }], cleanup: 'remove' };
    const t = setup({ delivery: 'direct', retries: 0, send: { group: 'default', tee: false, routing }, alert: { events: ['failure', 'success'], notify: slack } });
    let n = 0;
    t.cribl.planner = (j) => (/\| where sc_route == /.test(j.query) || j.query.includes(ALERTS_DATASET) ? { polls: 1, final: 'completed', count: 10 } : n++ === 0 ? { polls: 1, final: 'failed' } : { polls: 1, final: 'completed', count: 10, sent: 10 });
    await t.store.saveRun(t.run);
    const ended = await t.until((r) => r.status !== 'running');
    expect(ended.status).toBe('completed_with_errors');
    expect(ended.alerted).toBeDefined();
    expect(t.alertEvents().filter((e) => e.q.includes('status="completed_with_errors"'))).toHaveLength(1);
  });
});
