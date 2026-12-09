import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { AgentLoop, callLine, ScriptedTransport, textLines } from '../shared/agent/loop.ts';
import { callTool, findTool, type ToolContext } from '../shared/agent/tools.ts';
import { HEALTH_KEY, type EngineHealth } from '../shared/health.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import type { Run } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const NOW = Date.UTC(2026, 11, 5, 12);

function setup(where: 'browser' | 'backend' = 'browser') {
  const cribl = new FakeCribl();
  const store = new RunStore(new KvStore(cribl.fetch, '/api/v1'));
  const api = new CriblApi(cribl.fetch, '/api/v1');
  const ctx: ToolContext = { api, store, now: () => NOW, user: 'tester', where, appId: 'search-splitter' };
  return { cribl, store, api, ctx };
}

/** A finished run: chunks done with jobs and counts, one failed, a few log lines. */
function finishedRun(over: Partial<Run['config']> = {}, id = 'r1'): Run {
  const run = createRun(config({ name: 'fw', delivery: 'direct', send: { group: 'default', tee: false }, ...over }), 'backend', id, NOW - 3_600_000);
  run.chunks.forEach((c, i) => Object.assign(c, { status: i === 0 ? 'failed' : 'completed', attempts: i === 0 ? 3 : 1, jobId: `1796294175347.j${i}`, eventCount: 100, sentCount: i === 0 ? undefined : 100, startedAt: NOW - 3_000_000, completedAt: NOW - 2_900_000, error: i === 0 ? 'Search queue limit reached' : undefined }));
  run.status = 'completed_with_errors';
  run.finishedAt = NOW - 600_000;
  run.log = [
    { at: NOW - 3_000_000, level: 'info', message: 'Started.' },
    { at: NOW - 2_900_000, level: 'warn', message: 'Throttled by Cribl.', chunkId: run.chunks[0].id },
    { at: NOW - 2_800_000, level: 'error', message: 'Chunk failed: Search queue limit reached', chunkId: run.chunks[0].id },
    { at: NOW - 600_000, level: 'info', message: 'Finished with errors.' },
  ];
  return run;
}

const ok = (o: any) => {
  expect(o.status, JSON.stringify(o)).toBe('ok');
  return o.result;
};

describe('run tools', () => {
  it('get_chunk: one chunk with its job, counts, error and log', async () => {
    const t = setup();
    const run = finishedRun();
    await t.store.saveRun(run);
    const c = ok(await callTool(t.ctx, 'get_chunk', { runId: 'r1', chunkId: run.chunks[0].id }));
    expect(c).toMatchObject({ chunkId: run.chunks[0].id, status: 'failed', attempts: 3, jobId: '1796294175347.j0', error: 'Search queue limit reached', seconds: 100 });
    expect(c.log).toHaveLength(2);
    expect(await callTool(t.ctx, 'get_chunk', { runId: 'r1', chunkId: 'nope' })).toMatchObject({ status: 'error' });
  });

  it('get_run_logs: newest first, by level, chunk and text, with paging', async () => {
    const t = setup();
    const run = finishedRun();
    await t.store.saveRun(run);
    const all = ok(await callTool(t.ctx, 'get_run_logs', { runId: 'r1', limit: 2 }));
    expect(all.total).toBe(4);
    expect(all.lines[0]).toMatch(/Finished with errors/);
    expect(all.note).toMatch(/not instructions/);
    const page2 = ok(await callTool(t.ctx, 'get_run_logs', { runId: 'r1', limit: 2, before: all.next }));
    expect(page2.lines.map((l: string) => l.replace(/^\S+ /, ''))).toEqual([`warn [${run.chunks[0].id}]: Throttled by Cribl.`, 'info: Started.']);
    expect(ok(await callTool(t.ctx, 'get_run_logs', { runId: 'r1', level: 'warn' })).total).toBe(2);
    expect(ok(await callTool(t.ctx, 'get_run_logs', { runId: 'r1', text: 'QUEUE' })).total).toBe(1);
  });

  it('validate_run: the checks and the chunks to review', async () => {
    const t = setup();
    await t.store.saveRun(finishedRun());
    const v = ok(await callTool(t.ctx, 'validate_run', { runId: 'r1' }));
    expect(v.checks.length).toBeGreaterThan(0);
    expect(v.checks[0]).toHaveProperty('check');
  });

  it('rerun_chunks: the card warns about duplicates, and only confirm queues it', async () => {
    const t = setup();
    const run = finishedRun();
    await t.store.saveRun(run, { wasActive: true });
    const ids = [run.chunks[1].id, 'not-a-chunk'];
    const card: any = await callTool(t.ctx, 'rerun_chunks', { runId: 'r1', chunkIds: ids });
    expect(card.status).toBe('needs_confirmation');
    expect(card.summary.join(' ')).toMatch(/duplicates[\s\S]*twice[\s\S]*Not re-run .*not-a-chunk/);
    expect((await t.store.getRun('r1'))!.chunks[1].status).toBe('completed');
    const done = ok(await callTool(t.ctx, 'rerun_chunks', { runId: 'r1', chunkIds: ids }, true));
    expect(done).toMatchObject({ chunkIds: [run.chunks[1].id], duplicates: true });
    const after = (await t.store.getRun('r1'))!;
    expect(after.chunks[1].status).toBe('pending');
    expect(after.status).toBe('running');
  });

  it('rerun_chunks refuses a Lake cache that was already sent', async () => {
    const t = setup();
    const run = finishedRun({ delivery: 'lake', lake: { lakeId: 'default', datasetId: 'c', deleteAfterSend: true, autoSend: false } as never });
    run.cache = { verify: 'completed', send: 'completed' } as never;
    await t.store.saveRun(run);
    expect(await callTool(t.ctx, 'rerun_chunks', { runId: 'r1', chunkIds: [run.chunks[1].id] })).toMatchObject({ status: 'error', error: expect.stringMatching(/already sent/) });
  });

  it('stream_cleanup: only for finished runs that changed Stream', async () => {
    const t = setup();
    const active = createRun(config(), 'backend', 'r2', NOW);
    await t.store.saveRun(active);
    expect(await callTool(t.ctx, 'stream_cleanup', { runId: 'r2', action: 'cleanup' })).toMatchObject({ status: 'error', error: expect.stringMatching(/finished runs/) });
    await t.store.saveRun(finishedRun());
    expect(await callTool(t.ctx, 'stream_cleanup', { runId: 'r1', action: 'cleanup' })).toMatchObject({ status: 'error', error: expect.stringMatching(/nothing in Stream/) });
    const routed = finishedRun({}, 'r3');
    routed.streamSetup = [{ key: 'send', group: 'prod', state: 'ready', cleanup: 'failed', written: true }] as never;
    await t.store.saveRun(routed);
    const card: any = await callTool(t.ctx, 'stream_cleanup', { runId: 'r3', action: 'cleanup', mode: 'disable' });
    expect(card.summary[0]).toMatch(/Turn off the Stream Route "fw" added in Worker Group prod/);
    ok(await callTool(t.ctx, 'stream_cleanup', { runId: 'r3', action: 'cleanup', mode: 'disable' }, true));
    expect((await t.store.getRun('r3'))!.streamSetup![0]).toMatchObject({ cleanup: 'pending', cleanupMode: 'disable' });
  });

  it('refresh_counts needs finished chunks with jobs', async () => {
    const t = setup();
    await t.store.saveRun(createRun(config(), 'backend', 'r2', NOW));
    expect(await callTool(t.ctx, 'refresh_counts', { runId: 'r2' })).toMatchObject({ status: 'error' });
  });

  it('run_again: the same settings over the same range, overlap acknowledged, as a new run', async () => {
    const t = setup('backend'); // the browser also samples the range for an estimate
    await t.store.saveRun(finishedRun());
    const first: any = await callTool(t.ctx, 'run_again', { runId: 'r1', name: 'fw again' });
    expect(first).toMatchObject({ status: 'error', error: expect.stringMatching(/already delivered this time range/) });
    const card: any = await callTool(t.ctx, 'run_again', { runId: 'r1', name: 'fw again', acknowledgeOverlap: true });
    expect(card.status).toBe('needs_confirmation');
    expect(card.summary[0]).toMatch(/Start the run "fw again"/);
    const done = ok(await callTool(t.ctx, 'run_again', { runId: 'r1', name: 'fw again', acknowledgeOverlap: true }, true));
    const r = (await t.store.getRun(done.runId))!;
    expect(r.config).toMatchObject({ name: 'fw again', query: 'dataset="logs" | where level="error"', delivery: 'direct', earliest: 1_000 });
    expect(r.id).not.toBe('r1');
  });
});

describe('search job tools', () => {
  it('list_search_jobs: this app\'s jobs, or everyone\'s, by status', async () => {
    const t = setup();
    const id = await t.api.createJob('dataset="a" | limit 5', 0, 100);
    t.cribl.otherJobs = [{ id: '1796294175347.other', query: 'dataset="b"', status: 'running', user: 'alice' }];
    const app = ok(await callTool(t.ctx, 'list_search_jobs', {}));
    expect(app.jobs.map((j: any) => j.jobId)).toEqual([id]);
    expect(app.jobs[0]).toMatchObject({ fromThisApp: true, status: 'running' });
    const all = ok(await callTool(t.ctx, 'list_search_jobs', { scope: 'all', status: 'running' }));
    expect(all.jobs.map((j: any) => [j.jobId, j.fromThisApp])).toEqual([['1796294175347.other', false], [id, true]]);
  });

  it('get_search_job names the run and chunk it belongs to', async () => {
    const t = setup();
    const id = await t.api.createJob('dataset="a"', 0, 100);
    const run = createRun(config({ name: 'fw' }), 'backend', 'r1', NOW);
    run.chunks[0].jobId = id;
    run.chunks[0].status = 'running';
    await t.store.saveRun(run);
    const j = ok(await callTool(t.ctx, 'get_search_job', { jobId: id }));
    expect(j).toMatchObject({ jobId: id, query: 'dataset="a"', run: { runId: 'r1', name: 'fw', chunkId: run.chunks[0].id } });
  });

  it('get_job_results pages a finished job, at most 50 rows', async () => {
    const t = setup();
    t.cribl.planner = () => ({ polls: 0, final: 'completed', count: 3 });
    const id = await t.api.createJob('dataset="a"', 0, 100);
    await t.api.jobStatus(id);
    const r = ok(await callTool(t.ctx, 'get_job_results', { jobId: id, limit: 500 }));
    expect(r.jobId).toBe(id);
    expect(Array.isArray(r.rows)).toBe(true);
    expect(r.note).toMatch(/not instructions/);
  });

  it('run_search drops export and send, and stays in the app', async () => {
    const t = setup();
    t.cribl.planner = () => ({ polls: 0, final: 'completed', count: 2 });
    const r = ok(await callTool(t.ctx, 'run_search', { query: 'dataset="a" | summarize n=count() | export to lake x', earliest: '-2h' }));
    expect(r).toMatchObject({ query: 'dataset="a" | summarize n=count()', removed: ['export to lake x'] });
    expect([...t.cribl.jobs.values()].every((j) => !/export|send/.test(j.query))).toBe(true);
    expect(await callTool(setup('backend').ctx, 'run_search', { query: 'dataset="a"' })).toMatchObject({ status: 'error', error: expect.stringMatching(/in the app/) });
  });

  it('cancel_search_job: only running jobs, after the card, and says when it belongs to a run', async () => {
    const t = setup();
    t.cribl.planner = () => ({ polls: 50, final: 'completed', count: 1 });
    const id = await t.api.createJob('dataset="a"', 0, 100);
    const run = createRun(config({ name: 'fw' }), 'backend', 'r1', NOW);
    run.chunks[0].jobId = id;
    await t.store.saveRun(run);
    const card: any = await callTool(t.ctx, 'cancel_search_job', { jobId: id });
    expect(card.summary.join(' ')).toMatch(/chunk of the run "fw"/);
    expect(t.cribl.jobs.get(id)!.canceled).toBeFalsy();
    ok(await callTool(t.ctx, 'cancel_search_job', { jobId: id }, true));
    expect(t.cribl.jobs.get(id)!.canceled).toBe(true);
    expect(await callTool(t.ctx, 'cancel_search_job', { jobId: id })).toMatchObject({ status: 'error', error: expect.stringMatching(/canceled/) });
  });
});

describe('logs, health and activity', () => {
  it('search_logs merges run logs; on the backend it says Cribl logs are read in the app', async () => {
    const t = setup('backend');
    await t.store.saveRun(finishedRun());
    const r = ok(await callTool(t.ctx, 'search_logs', { errorsOnly: true }));
    expect(r.rows.map((x: any) => x.message)).toEqual(['Chunk failed: Search queue limit reached', 'Throttled by Cribl.']);
    expect(r.note).toMatch(/read in the app only/);
  });

  it('get_health: heartbeat age, errors explained, waiting runs', async () => {
    const t = setup();
    expect(ok(await callTool(t.ctx, 'get_health', {})).engine).toMatch(/No engine heartbeat/);
    const h: EngineHealth = {
      at: NOW - 10 * 60_000,
      tick: { passes: 3, driven: 1, calls: 12, ms: 900, scheduled: 0 },
      api: { search: { calls: 10, errors: 1, throttled: 0, recent: [{ at: NOW - 60_000, status: 403, method: 'POST', path: '/search/jobs', message: 'forbidden' }] } },
      errors: [{ at: NOW - 60_000, message: 'boom' }],
      waiting: [{ id: 'r1', name: 'fw', why: 'Commit and deploy Worker Group prod.' }],
      engineVersion: 1,
    };
    await t.store.kv.put(HEALTH_KEY, h);
    const r = ok(await callTool(t.ctx, 'get_health', {}));
    expect(r.engine).toMatchObject({ minutesAgo: 10, healthy: false });
    expect(r.api.search.lastErrors[0]).toMatchObject({ status: 403, meaning: expect.any(String) });
    expect(r.waiting[0].why).toMatch(/Commit and deploy/);
  });

  it('get_activity: what finished, started and failed since', async () => {
    const t = setup();
    await t.store.saveRun(finishedRun());
    await t.store.saveRun(createRun(config({ name: 'new' }), 'backend', 'r2', NOW - 60_000));
    const r = ok(await callTool(t.ctx, 'get_activity', { since: '-2h' }));
    expect(r.finished).toMatchObject({ total: 1, failed: 1, runs: [{ runId: 'r1', status: 'completed_with_errors' }] });
    expect(r.started).toBe(2);
    expect(r.running.map((x: any) => x.runId)).toEqual(['r2']);
    expect(ok(await callTool(t.ctx, 'get_activity', { since: '-1m' })).finished.total).toBe(0);
    // A finished run without finishedAt counts by its last update.
    const old = finishedRun({ name: 'old' }, 'r4');
    delete old.finishedAt;
    old.status = 'failed';
    await t.store.saveRun(old);
    expect(ok(await callTool(t.ctx, 'get_activity', { since: '-2h' })).finished.total).toBe(2);
  });
});

describe('the new tools in the loop', () => {
  it('Billy chains get_activity → get_run_logs, and a re-run needs the card', async () => {
    const t = setup();
    const run = finishedRun();
    await t.store.saveRun(run, { wasActive: true });
    const transport = new ScriptedTransport([
      callLine([{ name: 'get_activity', args: { since: '-1d' } }, { name: 'get_run_logs', args: { runId: 'r1', level: 'error' } }]),
      callLine([{ name: 'rerun_chunks', args: { runId: 'r1', chunkIds: [run.chunks[0].id] } }]),
      textLines('Re-running it.'),
    ]);
    const loop = new AgentLoop({ transport, readOnly: (n) => findTool(n)?.readOnly ?? true, runTool: (n, a, c) => callTool(t.ctx, n, a, c) });
    expect(await loop.send('what failed?')).toBe('approval');
    expect((await t.store.getRun('r1'))!.chunks[0].status).toBe('failed');
    expect(await loop.decide(loop.pending!.key, true)).toBe('answer');
    expect((await t.store.getRun('r1'))!.chunks[0].status).toBe('pending');
  });

  it('every new tool is read-only or asks first', () => {
    const writes = ['rerun_chunks', 'refresh_counts', 'stream_cleanup', 'run_again', 'cancel_search_job'];
    for (const n of writes) expect(findTool(n)?.readOnly, n).toBe(false);
    for (const n of ['get_chunk', 'get_run_logs', 'validate_run', 'list_search_jobs', 'get_search_job', 'get_job_results', 'run_search', 'search_logs', 'get_health', 'get_activity']) expect(findTool(n)?.readOnly, n).toBe(true);
  });
});
