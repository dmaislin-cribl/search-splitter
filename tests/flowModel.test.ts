import { describe, expect, it } from 'vitest';
import { planChunks } from '../shared/chunking.ts';
import {
  chunkCells, DEMO_DEFAULTS, fitNotifyLine, notifyPhrase, NOTIFY_LINE_MAX, flowLabels, demoConfig, demoModel, exampleRows, FLOW_STEPS, MAX_CELLS, methodOf, modelFromRun, SIM, simulatedRun, stepExplanation, type FlowMethod,
} from '../shared/flowModel.ts';
import { createRun } from '../shared/runs.ts';
import type { Chunk, Run } from '../shared/types.ts';
import { config } from './helpers.ts';

const opts = { fmtRow: (s: number) => `t${s}`, rangeLabel: 'range' };
const METHODS: FlowMethod[] = ['direct', 'lake', 'export-lake', 'export-search', 'search'];

describe('flow model', () => {
  it('names the method from the delivery', () => {
    expect(methodOf({ delivery: 'export', export: { kind: 'search', datasetId: 'x', tag: true } })).toBe('export-search');
    expect(methodOf({ delivery: 'export', export: { kind: 'lake', datasetId: 'x', tag: true } })).toBe('export-lake');
    expect(methodOf({ delivery: 'direct' })).toBe('direct');
  });

  it('draws one square per chunk up to the grid, then groups them, showing the worst state', () => {
    const few = planChunks(0, 10 * 60, 60);
    expect(chunkCells(few)).toMatchObject({ perCell: 1 });
    const many = planChunks(0, 720 * 3600, 3600);
    const g = chunkCells(many);
    expect(g.perCell).toBe(10);
    expect(g.cells).toHaveLength(MAX_CELLS);
    many[5].status = 'failed';
    many[15].status = 'running';
    const g2 = chunkCells(many).cells;
    expect(g2[0]).toBe('failed');
    expect(g2[1]).toBe('running');
    expect(g2[2]).toBe('pending');
  });

  it('example rows follow the work: first and last chunk before, the running ones during', () => {
    const cs = planChunks(0, 10, 1);
    expect(exampleRows(cs, String).map((r) => r.label)).toEqual(['0', '1', '2', '9']);
    expect(exampleRows(cs, String)[3].gap).toBe(true);
    cs.slice(0, 5).forEach((c) => (c.status = 'completed'));
    cs[5].status = 'running';
    cs[6].status = 'running';
    cs[6].attempts = 2;
    const rows = exampleRows(cs, String);
    expect(rows.map((r) => r.status)).toEqual(['done', 'running', 'retry', 'pending']);
  });

  it('a live direct run: run and deliver progress together; check and notify follow', () => {
    const run = createRun(config({ delivery: 'direct', send: { group: 'g1', tee: false }, alert: { on: 'always' } }), 'backend', 'r1', 0);
    let m = modelFromRun(run, opts);
    expect(m.steps.run.state).toBe('idle');
    expect(m.steps.notify.detail).toMatch(/When it finishes: In the app/);
    run.startedAt = 1;
    run.chunks[0] = { ...run.chunks[0], status: 'completed', sentCount: 10 } as Chunk;
    run.chunks[1] = { ...run.chunks[1], status: 'running' } as Chunk;
    m = modelFromRun(run, opts);
    expect(m.steps.run).toMatchObject({ state: 'active', progress: 1 / 3 });
    expect(m.destinations[0]).toMatchObject({ label: 'Stream: g1', progress: 1 / 3, state: 'active' });
    expect(m.steps.deliver.detail).toMatch(/10 events sent to Stream/);
    run.chunks.forEach((c) => (c.status = 'completed'));
    run.status = 'completed';
    run.alerted = { at: 1, sent: true };
    m = modelFromRun(run, opts);
    expect(m.steps.run.state).toBe('done');
    expect(m.steps.notify.state).toBe('done');
  });

  it('a Lake cache run waits at deliver until you choose it, and shows each destination', () => {
    const run: Run = { ...createRun(demoConfig({ ...DEMO_DEFAULTS, method: 'lake', notify: false }), 'backend', 'r1', 0), startedAt: 1, status: 'waiting_to_send' };
    run.chunks.forEach((c) => Object.assign(c, { status: 'completed', eventCount: 5, writtenCount: 5 }));
    run.cache = { create: 'completed', verify: 'completed', verifyCount: 5 * run.chunks.length, send: 'pending', cleanup: 'pending' };
    const m = modelFromRun(run, opts);
    expect(m.steps.check).toMatchObject({ state: 'done', progress: 1 });
    expect(m.check).toMatchObject({ kind: 'cache', matched: true });
    expect(m.steps.deliver.state).toBe('waiting');
    expect(m.destinations.map((d) => d.label)).toEqual(['Stream: siem_replay', 'Lake: fw_archive', 'Lakehouse: fw_lakehouse']);
    expect(m.steps.notify.state).toBe('skipped');
  });

  it('every method simulates from nothing to done, in order, with no Cribl calls', () => {
    for (const method of METHODS) {
      const c = { ...DEMO_DEFAULTS, method };
      const start = demoModel(c, 0);
      expect(FLOW_STEPS.every((s) => ['idle', 'skipped'].includes(start.steps[s].state))).toBe(true);
      const mid = demoModel(c, (SIM.start + SIM.runEnd) / 2);
      expect(mid.steps.run.state).toBe('active');
      expect(mid.cells.some((x) => x === 'running' || x === 'retry')).toBe(true);
      const end = demoModel(c, 0.99);
      expect(end.steps.run.state).toBe('done');
      expect(end.steps.deliver.state).toBe('done');
      expect(end.steps.notify.state).toBe('done');
      expect(end.status).toBe('completed');
      for (const s of FLOW_STEPS) expect(stepExplanation(s, method).length).toBeGreaterThan(40);
    }
  });

  it('the demo follows the choices: range, chunk size, datasets and chunks at a time', () => {
    const m = demoModel({ ...DEMO_DEFAULTS, days: 7, chunkSeconds: 3600, datasets: ['firewall', 'proxy', 'auth'], concurrency: 3 }, 0.3);
    expect(m.chunks).toBe(168);
    expect(m.perCell).toBe(3);
    expect(m.sources).toEqual(['firewall', 'proxy', 'auth']);
    expect(m.steps.plan.detail).toMatch(/168 chunks of 1 hour \(each square is 3\)/);
    expect(m.rows[0].label).toMatch(/^Nov \d+ \d\d:00$/);
    expect(m.lanes).toBe(3);
    const running = simulatedRun(demoConfig({ ...DEMO_DEFAULTS, concurrency: 3 }), 0.3).chunks.filter((c) => c.status === 'running').length;
    expect(running).toBe(3);
  });

  it('verify counts draws the source against what was delivered', () => {
    const m = demoModel({ ...DEMO_DEFAULTS, method: 'direct', verify: true }, 0.99);
    expect(m.check.kind).toBe('verify');
    expect(m.check.source).toBe(m.check.delivered);
    expect(m.check.matched).toBe(true);
  });

  it('labels real runs in their time zone, with the year only when the range crosses one', () => {
    const day = Date.UTC(2026, 10, 1) / 1000;
    const a = flowLabels({ earliest: day, latest: day + 30 * 86_400, chunkSeconds: 86_400, timeZone: 'utc' });
    expect(a.rangeLabel).toBe('Nov 1 – Nov 30, 30 days');
    expect(a.fmtRow(day + 86_400)).toBe('Nov 2');
    const h = flowLabels({ earliest: day, latest: day + 86_400, chunkSeconds: 3600, timeZone: 'utc' });
    expect(h.fmtRow(day + 5 * 3600)).toBe('Nov 1 05:00');
    expect(h.rangeLabel).toBe('Nov 1, 24 hours');
    const y = flowLabels({ earliest: Date.UTC(2025, 11, 1) / 1000, latest: Date.UTC(2026, 1, 1) / 1000, chunkSeconds: 86_400, timeZone: 'utc' });
    expect(y.rangeLabel).toBe('Dec 1 2025 – Jan 31 2026');
  });

  it('says what each alert target gets in the Notify box', () => {
    expect(notifyPhrase({ id: 'system_email', type: 'smtp', to: 'someuser@co.com' })).toBe('email someuser@co.com via system_email');
    expect(notifyPhrase({ id: 'ops', type: 'smtp', to: 'a@co.com; b@co.com, c@co.com' })).toBe('email a@co.com +2 via ops');
    expect(notifyPhrase({ id: 'ops', type: 'smtp' })).toBe('email (no recipient yet) via ops');
    expect(notifyPhrase({ id: 'slack_soc', type: 'slack' })).toBe('a Slack message via slack_soc');
    expect(notifyPhrase({ id: 'pd', type: 'pager_duty' })).toBe('a PagerDuty incident via pd');
    expect(notifyPhrase({ id: 'hook', type: 'webhook' })).toBe('a webhook call via hook');
    expect(notifyPhrase({ id: 'topic', type: 'sns' })).toBe('an Amazon SNS message via topic');
    expect(notifyPhrase({ id: 'system_notifications', type: 'bulletin_message' })).toBe('a message in the Cribl bell (System Messages)');
    expect(notifyPhrase({ id: 'old' })).toBe('target old');

    const run = createRun(config({ alert: { on: 'failure', notify: [{ id: 'system_email', type: 'smtp', to: 'someuser@co.com' }, { id: 'slack_soc', type: 'slack' }] } }), 'backend', 'r1', 0);
    let m = modelFromRun(run, opts);
    expect(m.notifyLine).toBe('If it fails, send email someuser@co.com via system_email; a Slack message via slack_soc');
    run.alerted = { at: 1, sent: true };
    expect(modelFromRun(run, opts).notifyLine).toMatch(/^Sent email someuser@co\.com/);
    run.alerted = { at: 1, sent: false, error: 'HTTP 403' };
    expect(modelFromRun(run, opts).notifyLine).toBe('Notification problem: HTTP 403');
    m = modelFromRun(createRun(config({ alert: { on: 'always' } }), 'backend', 'r2', 0), opts);
    expect(m.notifyLine).toMatch(/banner on the Runs page only/);
    expect(modelFromRun(createRun(config(), 'backend', 'r3', 0), opts).notifyLine).toMatch(/off for this run/);
  });

  it('keeps the Notify line to one line, ending in +N more', () => {
    const parts = Array.from({ length: 8 }, (_, i) => `a Slack message via channel_number_${i}`);
    const line = fitNotifyLine('When it finishes (success or failure), send', parts);
    expect(line.length).toBeLessThanOrEqual(NOTIFY_LINE_MAX);
    expect(line).toMatch(/; \+\d+ more$/);
    expect(fitNotifyLine('Send', ['x'.repeat(200)])).toBe(`Send ${'x'.repeat(200)}`);
  });
});
