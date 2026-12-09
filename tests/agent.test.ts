import { afterEach, describe, expect, it, vi } from 'vitest';
import { onRequest } from '../backend/agent.ts';
import { CriblApi } from '../shared/api.ts';
import { configFromSpec, parseChunk, parseTime } from '../shared/agent/spec.ts';
import { operatorBriefing, parseToolCall, proseWithoutTool, resultMessage } from '../shared/agent/protocol.ts';
import { AGENT_TOOLS, callTool, toolCatalog, type ToolContext } from '../shared/agent/tools.ts';
import { ENGINE_GB_PER_DAY, recommendEngineSize } from '../shared/engineSizing.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { DEFAULT_SETTINGS, ENGINE_SIZES, ENGINE_SIZE_INFO } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import SKILL from '../skills/search-splitter/SKILL.md?raw';
import SHIPPED from '../public/search-splitter-skill.md?raw';
import { config } from './helpers.ts';

const NOW = Date.UTC(2026, 11, 5, 12);
const NOW_S = NOW / 1000;

function setup() {
  const cribl = new FakeCribl();
  const store = new RunStore(new KvStore(cribl.fetch, '/api/v1'));
  const api = new CriblApi(cribl.fetch, '/api/v1');
  const ctx: ToolContext = { api, store, now: () => NOW, user: 'tester', where: 'browser' };
  return { cribl, store, api, ctx };
}

const SPEC = { name: 'Backfill', query: 'dataset="fw" | where action=="deny"', earliest: '-3d', latest: 'now', delivery: 'direct', sendGroup: 'prod', chunk: '1h' };

describe('run spec', () => {
  it('reads times and chunk sizes', () => {
    expect(parseTime('-3d', NOW_S)).toBe(NOW_S - 3 * 86_400);
    expect(parseTime('now', NOW_S)).toBe(NOW_S);
    expect(parseTime('2026-11-01T00:00:00Z', NOW_S)).toBe(Date.UTC(2026, 10, 1) / 1000);
    expect(parseTime(1_700_000_000_000, NOW_S)).toBe(1_700_000_000);
    expect(parseTime('soon', NOW_S)).toBeUndefined();
    expect(parseChunk('15m')).toMatchObject({ seconds: 900, unit: 'minutes' });
    expect(parseChunk('1w')).toMatchObject({ seconds: 604_800, amount: 7, unit: 'days' });
    expect(parseChunk('x')).toBeUndefined();
  });

  it('builds the config New run would, with its defaults', () => {
    const { config: c, errors } = configFromSpec({ query: 'dataset="a"', earliest: '-1d', delivery: 'direct', chunk: '1h' }, DEFAULT_SETTINGS, { runId: 'r', nowSec: NOW_S });
    expect(errors).toEqual([]);
    expect(c).toMatchObject({
      delivery: 'direct',
      send: { group: 'default', tee: true },
      concurrency: DEFAULT_SETTINGS.defaultConcurrency,
      rowLimit: DEFAULT_SETTINGS.defaultRowLimit,
      retries: DEFAULT_SETTINGS.retries,
      order: 'oldest',
      adaptive: true,
      autoSplit: false,
      chunkSeconds: 3600,
      chunkLabel: '1 hour',
    });
    const lh = configFromSpec({ query: 'dataset="a"', earliest: '-1d', delivery: 'export-search', dataset: 'x', createDataset: true, engine: 'mig', newEngineSize: 'small', chunk: '1d' }, DEFAULT_SETTINGS, { runId: 'r', nowSec: NOW_S }).config!;
    expect(lh.export).toMatchObject({ kind: 'search', datasetId: 'x', tag: true, tee: true, create: { engineId: 'mig', newEngine: { tierSize: 'small' }, suffix: true, retentionDays: 30 } });
    const url = configFromSpec({ query: 'dataset="a"', earliest: '-1d', delivery: 'lake', sendUrl: 'https://10.0.0.5:10200', chunk: '1h' }, DEFAULT_SETTINGS, { runId: 'r1', nowSec: NOW_S }).config!;
    expect(url.send).toEqual({ group: '__url__', url: 'https://10.0.0.5:10200', tee: true });
    expect(url.lake).toMatchObject({ datasetId: expect.stringContaining('r1'), deleteAfterSend: true, autoSend: false });
  });

  it('reports what it cannot read', () => {
    const r = configFromSpec({ query: 'q', earliest: 'yesterday-ish', chunk: 'lots' }, DEFAULT_SETTINGS, { runId: 'r', nowSec: NOW_S });
    expect(r.config).toBeUndefined();
    expect(r.errors.join(' ')).toMatch(/start time.*chunk size/s);
  });
});

describe('tool catalog', () => {
  it('has unique names, MCP shape, and no delete tools', () => {
    const names = AGENT_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.some((n) => /delete|remove|usage/i.test(n))).toBe(false);
    for (const t of toolCatalog()) {
      expect(t.inputSchema).toMatchObject({ type: 'object' });
      expect(typeof t.annotations.readOnlyHint).toBe('boolean');
      if (!t.annotations.readOnlyHint) expect((t.inputSchema as any).properties.confirm).toBeDefined();
    }
  });

  it('answers an unknown tool without throwing', async () => {
    const { ctx } = setup();
    expect(await callTool(ctx, 'drop_everything', {})).toMatchObject({ status: 'error', error: expect.stringMatching(/^Unknown tool/) });
  });
});

describe('plan_run and start_run', () => {
  it('adds a Generic HTTP provider\'s missing time arguments to the query by itself', async () => {
    const { ctx, api } = setup();
    vi.spyOn(api, 'searchDatasets').mockResolvedValue([{ id: 'exa', type: 'api_http', provider: 'exabeam' } as never]);
    vi.spyOn(api, 'httpProvider').mockResolvedValue({ id: 'exabeam', endpoints: [{ name: 'events', url: 'https://x.example/search/v2/events', body: '{"filter":"${exaFilter}","startTime":"${startTime}","endTime":"${endTime}"}' }] });
    const out: any = await callTool(ctx, 'plan_run', { spec: { query: 'dataset="exa" exaFilter=\'a\'', earliest: '-1d', chunk: '1h' }, events: 1000 });
    expect(out.status).toBe('ok');
    const q = out.result.startRunArgs.spec.query;
    expect(q).toBe(`dataset="exa" startTime='{{earliest}}' endTime='{{latest}}' exaFilter='a'`);
    expect(out.result.warnings.join(' ')).toMatch(/Added the API's time arguments/);
    expect(out.result.warnings.join(' ')).not.toMatch(/ask the user first/);
  });
  it('plans a Splunk migration from spec.splunk (paged: no API limit; oneshot: 50,000)', async () => {
    const { ctx } = setup();
    const paged = { mode: 'paged', spl: 'index=fw', dataset: 'splunk_job', statusDataset: 'splunk_status', resultsDataset: 'splunk_results' };
    const out: any = await callTool(ctx, 'plan_run', { spec: { earliest: '-1d', chunk: '1h', delivery: 'export-lake', lakeDataset: 'fw_copy', splunk: paged } });
    expect(out.status).toBe('ok');
    const spec = out.result.startRunArgs.spec;
    expect(spec.query).toMatch(/^dataset="splunk_results" \| extend _time=/);
    expect(spec.sourceLimit).toBeUndefined();
    expect(out.result.warnings.join(' ')).toMatch(/job and pages/);
    const one: any = await callTool(ctx, 'plan_run', { spec: { earliest: '-1d', chunk: '1h', splunk: { mode: 'oneshot', spl: 'index=fw', dataset: 'splunkds' } } });
    expect(one.result.startRunArgs.spec).toMatchObject({ sourceLimit: 50_000 });
    expect(one.result.startRunArgs.spec.query).toMatch(/^dataset="splunkds" query='search index=fw/);
  });
  it('a Splunk plan without datasets uses the app\'s connection, or says to connect', async () => {
    const { ctx, api } = setup();
    const none: any = await callTool(ctx, 'plan_run', { spec: { earliest: '-1d', chunk: '1h', splunk: { mode: 'oneshot', spl: 'index=fw' } } });
    expect(none.status).toBe('error');
    expect(JSON.stringify(none)).toMatch(/Connect to Splunk/);
    vi.spyOn(api, 'searchDatasets').mockResolvedValue([{ id: 'search_splitter_splunk_oneshot', type: 'api_http', provider: 'search_splitter_splunk' } as never]);
    const out: any = await callTool(ctx, 'plan_run', { spec: { earliest: '-1d', chunk: '1h', splunk: { mode: 'paged', spl: 'index=fw' } } });
    expect(out.result.startRunArgs.spec.splunk).toMatchObject({ dataset: 'search_splitter_splunk_job', resultsDataset: 'search_splitter_splunk_results', statusDataset: 'search_splitter_splunk_status' });
  });
  it('plans without changing anything, using a given event count', async () => {
    const { ctx, store, cribl } = setup();
    const out = await callTool(ctx, 'plan_run', { spec: SPEC, events: 7_200_000 });
    expect(out.status).toBe('ok');
    const r = (out as any).result;
    expect(r.errors).toEqual([]);
    expect(r.run).toMatchObject({ chunks: 72, chunk: '1 hour', delivery: 'direct' });
    expect(r.run.destination).toContain('Worker Group prod');
    expect(r.startRunArgs.spec.chunk).toBe('1h');
    expect(await store.summaries()).toEqual([]);
    expect(cribl.jobs.size).toBe(0);
  });

  it('recommends a chunk size when none is given', async () => {
    const { ctx } = setup();
    const out: any = await callTool(ctx, 'plan_run', { spec: { ...SPEC, chunk: undefined }, events: 50_000_000 });
    expect(out.result.recommendation).toBeTruthy();
    expect(out.result.startRunArgs.spec.chunk).toMatch(/^\d+[mhd]$/);
  });

  it('samples the range itself when no count is given', async () => {
    const { ctx, api } = setup();
    const spy = vi.spyOn(api, 'runAndWait').mockResolvedValue({ rows: [{ events: 6000, bytes: 6e6 }] });
    const out: any = await callTool(ctx, 'plan_run', { spec: { ...SPEC, chunk: undefined, earliest: '-30d' } });
    expect(spy).toHaveBeenCalledTimes(6);
    expect(out.result.estimate.events).toBeGreaterThan(0);
    expect(out.result.estimate.note).toMatch(/6 sample windows/);
  });

  it('asks to confirm, then starts the run only with confirm', async () => {
    const { ctx, store } = setup();
    const first = await callTool(ctx, 'start_run', { spec: SPEC, events: 1000 });
    expect(first.status).toBe('needs_confirmation');
    expect((first as any).summary.join('\n')).toMatch(/Start the run "Backfill"[\s\S]*72 chunks of 1 hour[\s\S]*Worker Group prod/);
    expect(await store.summaries()).toEqual([]);
    const done: any = await callTool(ctx, 'start_run', { spec: SPEC, events: 1000 }, true);
    expect(done.status).toBe('ok');
    const run = await store.getRun(done.result.runId);
    expect(run).toMatchObject({ engine: 'backend', status: 'running', createdBy: 'tester' });
    expect(run!.config.send).toMatchObject({ group: 'prod' });
  });

  it('refuses a run with problems, even with confirm', async () => {
    const { ctx, store } = setup();
    const out = await callTool(ctx, 'start_run', { spec: { ...SPEC, query: 'dataset="fw" | send' }, events: 1 }, true);
    expect(out.status).toBe('error');
    expect(await store.summaries()).toEqual([]);
  });

  it('needs approve when the cost passes the approval threshold, before the confirmation card', async () => {
    const { ctx, store } = setup();
    const args = { spec: SPEC, events: 1e9, bytes: 5e12 };
    expect(await callTool(ctx, 'start_run', args)).toMatchObject({ status: 'error', error: expect.stringMatching(/needs approval/), details: { needsApproval: expect.any(Array) } });
    expect(await callTool(ctx, 'start_run', args, true)).toMatchObject({ status: 'error', error: expect.stringMatching(/approval/) });
    const ask: any = await callTool(ctx, 'start_run', { ...args, approve: true });
    expect(ask.summary.join(' ')).toMatch(/Needs approval/);
    expect(await store.summaries()).toEqual([]);
    const ok: any = await callTool(ctx, 'start_run', { ...args, approve: true }, true);
    expect(ok.status).toBe('ok');
    expect((await store.getRun(ok.result.runId))!.approval).toMatchObject({ by: 'tester' });
  });

  it('stops at overlapping deliveries and possible secrets until acknowledged', async () => {
    const { ctx, store } = setup();
    await callTool(ctx, 'start_run', { spec: SPEC, events: 1 }, true);
    const runs = await store.summaries();
    const r = await store.getRun(runs[0].id);
    r!.chunks[0].status = 'completed';
    await store.saveRun(r!);
    expect(await callTool(ctx, 'start_run', { spec: SPEC, events: 1 })).toMatchObject({ status: 'error', error: expect.stringMatching(/already delivered/) });
    const secret = { ...SPEC, earliest: '-10d', latest: '-5d', extraFields: [{ name: 'token', value: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }] };
    expect(await callTool(ctx, 'start_run', { spec: secret, events: 1 })).toMatchObject({ status: 'error', error: expect.stringMatching(/secrets/) });
    expect(await callTool(ctx, 'start_run', { spec: secret, events: 1, acknowledgeSecrets: true })).toMatchObject({ status: 'needs_confirmation' });
  });

  it('splits a run that needs too many chunks only with splitParts', async () => {
    const { ctx, store } = setup();
    const big = { ...SPEC, earliest: '-60d', chunk: '1m' };
    expect(await callTool(ctx, 'start_run', { spec: big, events: 1 }, true)).toMatchObject({ status: 'error' });
    const out: any = await callTool(ctx, 'start_run', { spec: big, events: 1, splitParts: true }, true);
    expect(out.result.runIds.length).toBeGreaterThan(1);
    expect((await store.summaries()).length).toBe(out.result.runIds.length);
  });
});

describe('run commands', () => {
  it('queues commands for an active run and applies them to an idle one', async () => {
    const { ctx, store } = setup();
    await store.saveRun(createRun(config(), 'backend', 'r1', NOW));
    expect(await callTool(ctx, 'pause_run', { runId: 'r1' })).toMatchObject({ status: 'needs_confirmation' });
    expect(await store.takeCommands('r1')).toEqual([]);
    expect(await callTool(ctx, 'pause_run', { runId: 'r1' }, true)).toMatchObject({ status: 'ok', result: { applied: 'queued' } });
    expect((await store.takeCommands('r1')).map((c) => c.type)).toEqual(['pause']);

    const idle = createRun(config(), 'backend', 'r2', NOW);
    idle.status = 'failed';
    idle.chunks[0].status = 'failed';
    idle.chunks[0].attempts = 2;
    for (const c of idle.chunks.slice(1)) c.status = 'completed';
    await store.saveRun(idle, { wasActive: true });
    const out = await callTool(ctx, 'retry_failed_chunks', { runId: 'r2' }, true);
    expect(out).toMatchObject({ status: 'ok', result: { applied: 'now', status: 'running' } });
  });

  it('refuses commands that do not fit the run state', async () => {
    const { ctx, store } = setup();
    await store.saveRun(createRun(config(), 'backend', 'r1', NOW));
    expect(await callTool(ctx, 'resume_run', { runId: 'r1' }, true)).toMatchObject({ status: 'error' });
    expect(await callTool(ctx, 'send_cache', { runId: 'r1' }, true)).toMatchObject({ status: 'error' });
    expect(await callTool(ctx, 'resize_run', { runId: 'r1', chunk: '1h' }, true)).toMatchObject({ status: 'error', error: expect.stringMatching(/Pause/) });
    expect(await callTool(ctx, 'get_run', { runId: 'nope' })).toMatchObject({ status: 'error' });
  });

  it('resizes parallel searches at a time on a running run', async () => {
    const { ctx, store } = setup();
    await store.saveRun(createRun(config(), 'backend', 'r1', NOW));
    const ask: any = await callTool(ctx, 'resize_run', { runId: 'r1', concurrency: 4 });
    expect(ask.summary.join(' ')).toMatch(/4 parallel searches at a time/);
    await callTool(ctx, 'resize_run', { runId: 'r1', concurrency: 4 }, true);
    expect(await store.takeCommands('r1')).toMatchObject([{ type: 'resize', concurrency: 4 }]);
  });

  it('reads runs, reports and chunk queries', async () => {
    const { ctx, store } = setup();
    await store.saveRun(createRun(config({ name: 'Errors' }), 'backend', 'r1', NOW));
    expect(await callTool(ctx, 'list_runs', {})).toMatchObject({ status: 'ok', result: [{ runId: 'r1', name: 'Errors' }] });
    const g: any = await callTool(ctx, 'get_run', { runId: 'r1', report: true });
    expect(g.result.progress.total).toBe(3);
    expect(g.result.report).toContain('Errors');
    const q: any = await callTool(ctx, 'chunk_queries', { runId: 'r1' });
    expect(q.result).toHaveLength(3);
  });
});

describe('schedules and settings', () => {
  it('creates, changes and turns off a schedule only on confirm', async () => {
    const { ctx, store } = setup();
    const args = { name: 'Daily', mode: 'repeat', everyAmount: 1, everyUnit: 'days', lagMinutes: 15, spec: { ...SPEC, earliest: '-1d' } };
    const ask: any = await callTool(ctx, 'create_schedule', args);
    expect(ask.summary.join(' ')).toMatch(/Every day/);
    expect(await store.schedules()).toEqual([]);
    const made: any = await callTool(ctx, 'create_schedule', args, true);
    const id = made.result.scheduleId;
    expect((await store.schedules())[0]).toMatchObject({ id, enabled: true, mode: 'repeat' });
    await callTool(ctx, 'update_schedule', { scheduleId: id, name: 'Daily v2' }, true);
    expect((await store.schedules())[0].name).toBe('Daily v2');
    await callTool(ctx, 'set_schedule_enabled', { scheduleId: id, enabled: false }, true);
    expect((await store.schedules())[0].enabled).toBe(false);
    expect(await callTool(ctx, 'create_schedule', { ...args, spec: { ...SPEC, chunk: undefined } }, true)).toMatchObject({ status: 'error' });
  });

  it('changes only allowed settings, within range', async () => {
    const { ctx, store } = setup();
    const ask: any = await callTool(ctx, 'update_settings', { changes: { defaultConcurrency: 4, exportClause: 'evil' } });
    expect(ask.summary.join(' ')).toMatch(/defaultConcurrency: 2 → 4[\s\S]*Ignored.*exportClause/);
    await callTool(ctx, 'update_settings', { changes: { defaultConcurrency: 4, exportClause: 'evil' } }, true);
    const s = await store.settings();
    expect(s.defaultConcurrency).toBe(4);
    expect(s.exportClause).toBe(DEFAULT_SETTINGS.exportClause);
    expect(await callTool(ctx, 'update_settings', { changes: { maxChunks: 1e9 } }, true)).toMatchObject({ status: 'error' });
  });
});

describe('engines', () => {
  it('keeps the sizing table in step with the size labels', () => {
    for (const s of ENGINE_SIZES) expect(ENGINE_SIZE_INFO[s].perDay.replace(/,/g, '')).toBe(`${ENGINE_GB_PER_DAY[s]} GB`);
  });

  it('recommends the smallest size with headroom', () => {
    expect(recommendEngineSize({})).toBeUndefined();
    expect(recommendEngineSize({ ongoingGbPerDay: 50 })!.size).toBe('3xsmall'); // 62.5 ≤ 75
    expect(recommendEngineSize({ ongoingGbPerDay: 70 })!.size).toBe('2xsmall'); // 87.5 > 75
    // 2 TB written in 12 hours = 4 TB a day, x1.25 = 5 TB: 2X-Large.
    expect(recommendEngineSize({ runBytes: 2e12, runSeconds: 12 * 3600 })!.size).toBe('2xlarge');
    // The same 2 TB covering 30 days at its original pace: ~67 GB a day, plus 100 ongoing = 167 → X-Small.
    const slow = recommendEngineSize({ runBytes: 2e12, rangeSeconds: 30 * 86_400, ongoingGbPerDay: 100 })!;
    expect(slow.size).toBe('xsmall');
    expect(slow.reasons.join(' ')).toMatch(/original pace/);
    expect(recommendEngineSize({ runBytes: 50e12, runSeconds: 3600 })!.overLargest).toBe(true);
    // A short burst is averaged over 6 hours: 52 GB in a minute = 208 GB a day, x1.25 = 260 → X-Small.
    const burst = recommendEngineSize({ runBytes: 52e9, runSeconds: 60 })!;
    expect(burst.size).toBe('xsmall');
    expect(burst.reasons[0]).toMatch(/about 1 minute: .*averaged over 6 hours/);
    expect(recommendEngineSize({ runBytes: 2e12, runSeconds: 86_400, subject: 'load' })!.reasons[0]).toMatch(/^Loading about 2.0 TB in about 24 hours/);
  });

  it('creates an engine only on confirm and refuses duplicates', async () => {
    const { ctx, cribl } = setup();
    expect(await callTool(ctx, 'create_engine', { engineId: 'mig', size: 'small' })).toMatchObject({ status: 'needs_confirmation' });
    expect(cribl.engines.size).toBe(0);
    expect(await callTool(ctx, 'create_engine', { engineId: 'mig', size: 'small' }, true)).toMatchObject({ status: 'ok' });
    expect(cribl.engines.get('mig')).toMatchObject({ tierSize: 'small' });
    expect(await callTool(ctx, 'create_engine', { engineId: 'mig', size: 'small' }, true)).toMatchObject({ status: 'error', error: expect.stringMatching(/already exists/) });
    expect(await callTool(ctx, 'create_engine', { engineId: 'main', size: 'small' }, true)).toMatchObject({ status: 'error' });
    expect(await callTool(ctx, 'create_engine', { engineId: 'x1', size: 'huge' }, true)).toMatchObject({ status: 'error' });
  });

  it('adds engine sizing to Lakehouse plans', async () => {
    const { ctx } = setup();
    const out: any = await callTool(ctx, 'plan_run', { spec: { query: 'dataset="lake_fw"', earliest: '-30d', delivery: 'export-search', dataset: 'fw', createDataset: true, engine: 'mig', newEngineSize: '3xsmall', chunk: '1d' }, events: 1e9, bytes: 3e12 });
    expect(out.result.engineSizing.size).toBeDefined();
  });
});

describe('Billy protocol', () => {
  it('reads the last tool block and ignores unknown tools', () => {
    const reply = 'Let me check.\n```tool\n{"tool": "list_runs", "args": {"status": "running"}}\n```';
    expect(parseToolCall(reply)).toEqual({ tool: 'list_runs', args: { status: 'running' } });
    expect(proseWithoutTool(reply)).toBe('Let me check.');
    expect(parseToolCall('```json\n{"tool": "get_run", "arguments": {"runId": "r1"}}\n```')).toEqual({ tool: 'get_run', args: { runId: 'r1' } });
    expect(parseToolCall('```tool\n{"tool": "rm_rf"}\n```')).toBeUndefined();
    expect(parseToolCall('```json\n{"query": "x"}\n```')).toBeUndefined();
    expect(parseToolCall('no blocks')).toBeUndefined();
  });

  it('briefs Billy on every tool and trims long results', () => {
    const b = operatorBriefing('Runs');
    for (const t of AGENT_TOOLS) expect(b).toContain(t.name);
    expect(b).toContain('[changes something]');
    const long = resultMessage({ tool: 'list_runs', args: {} }, { status: 'ok', result: 'x'.repeat(20_000) });
    expect(long.length).toBeLessThan(6200);
    expect(long).toMatch(/^Tool result \(list_runs\):/);
  });
});

describe('agent endpoint', () => {
  afterEach(() => vi.unstubAllGlobals());
  const ctx = { appId: 'search-splitter', user: { username: 'claude' } };

  it('lists the tools in MCP shape', async () => {
    const res = await onRequest(new Request('https://leader.test/endpoints/agent'), ctx);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, app: 'search-splitter' });
    expect(body.tools.map((t: { name: string }) => t.name)).toContain('start_run');
  });

  it('runs a tool and asks before changes', async () => {
    const cribl = new FakeCribl();
    vi.stubGlobal('fetch', cribl.fetch);
    const store = new RunStore(new KvStore(cribl.fetch, '/api/v1'));
    await store.saveRun(createRun(config({ name: 'Nightly' }), 'backend', 'r1', Date.now()));
    const post = (b: unknown) => onRequest(new Request('https://leader.test/endpoints/agent', { method: 'POST', body: JSON.stringify(b) }), ctx).then((r) => r.json());
    expect(await post({ tool: 'list_runs' })).toMatchObject({ status: 'ok', result: [{ runId: 'r1' }] });
    expect(await post({ tool: 'stop_run', args: { runId: 'r1' } })).toMatchObject({ status: 'needs_confirmation' });
    expect(await store.takeCommands('r1')).toEqual([]);
    expect(await post({ tool: 'stop_run', args: { runId: 'r1' }, confirm: true })).toMatchObject({ status: 'ok' });
    expect(await store.takeCommands('r1')).toMatchObject([{ type: 'stop', by: 'claude' }]);
    const bad = await onRequest(new Request('https://leader.test/endpoints/agent', { method: 'POST', body: 'nope' }), ctx);
    expect(bad.status).toBe(400);
  });
});

describe('skill', () => {
  it('ships the same skill in the package and keeps it generic', () => {
    const src = SKILL;
    expect(SHIPPED).toBe(src);
    expect(src).toMatch(/^---\nname: search-splitter\ndescription: /);
    for (const t of AGENT_TOOLS) expect(src).toContain(t.name);
    expect(src).not.toMatch(/demo-|maislin|david|taktak|\/Users\//i);
  });
});
