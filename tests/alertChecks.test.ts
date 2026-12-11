// The 1.3.43 checks: alert targets at start, Cribl's notifications log after an alert, and Stream
// routing while a run sends. Uses the fake Cribl's notifications log (shared/fakeCribl.ts).
import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { CONFIRM_GIVE_UP_MS, confirmQuery, confirmText, newConfirm, readConfirm } from '../shared/alertConfirm.ts';
import { driveRun } from '../shared/driver.ts';
import { ROUTE_WATCH_MS } from '../shared/engine/stream.ts';
import { alertNotificationId } from '../shared/notify.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, RunStore, needsEngine } from '../shared/store.ts';
import { configFiles } from '../shared/streamRouting.ts';
import type { Run, RunConfig, StreamRouting } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const email = { id: 'system_email', type: 'smtp', to: 'ops@example.com' };
const slack = { id: 'ops_slack', type: 'slack' };

function setup(cfg: Partial<RunConfig>) {
  const cribl = new FakeCribl();
  cribl.notificationTargetList = [{ id: 'system_email', type: 'smtp' }, { id: 'ops_slack', type: 'slack' }];
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  cribl.planner = (j) => (/\| where sc_route == /.test(j.query) ? { polls: 1, final: 'completed', count: 30 } : { polls: 1, final: 'completed', count: 10, sent: 10 });
  const run = createRun(config(cfg), 'backend', 'r1', clock);
  const step = () => driveRun('r1', { api, store, engine: 'backend', now: () => clock });
  const until = async (pred: (r: Run) => boolean, stepMs = 5_000, max = 2_000) => {
    let r: Run | undefined;
    for (let i = 0; i < max; i++) {
      r = await step();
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
  return { cribl, store, run, until, step, now: () => clock, tick: (ms: number) => { clock += ms; } };
}

describe('alert confirm: pure', () => {
  const c = newConfirm('a1', 1_000_000, [email, slack]);
  it('searches notifications.log for the alert and the disabled warning', () => {
    expect(confirmQuery('a1')).toContain('channel startswith "search_splitter_alert_a1__"');
    expect(confirmQuery('a1')).toContain('its notifications will not be sent');
    expect(c.checkAt).toBe(1_000_000 + 120_000);
  });
  it('maps channels to targets, and reads a disabled target', () => {
    const rows = [
      { channel: alertNotificationId(slack, 'a1'), at: 1_060 },
      { channel: 'output:system_email', message: 'Email target system_email is disabled, its notifications will not be sent' },
      { channel: 'output:other', message: 'Email target other is disabled, its notifications will not be sent' },
    ];
    expect(readConfirm(c, rows)).toEqual({ sent: [{ id: 'ops_slack', at: 1_060_000 }], disabled: ['system_email'] });
  });
  it('says what was sent, what is turned off and what never came', () => {
    const sent = confirmText({ ...c, state: 'sent', targets: c.targets.filter((t) => t.id === 'system_email'), sent: [{ id: 'system_email', at: Date.UTC(2026, 11, 11, 18, 19) }] });
    expect(sent).toMatch(/Cribl sent the alert notification to system_email at 18:19 UTC/);
    expect(sent).toMatch(/criblcloud\.email/);
    expect(confirmText({ ...c, state: 'missing', disabled: ['system_email'], sent: [] })).toMatch(/system_email target is turned off.*Cribl hadn't sent the alert to ops_slack/);
  });
});

describe('alert confirm: engine', () => {
  it('confirms the finish alert from Cribl\'s log, then stops keeping the run active', async () => {
    const t = setup({ alert: { events: ['success'], notify: [email] } });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.alerted?.confirm?.state === 'sent');
    expect(done.log.some((l) => /Cribl sent the alert notification to system_email/.test(l.message))).toBe(true);
    expect(done.alerted!.confirm!.sent![0].id).toBe('system_email');
    expect(needsEngine(done)).toBe(false);
    // Not before the send time plus CONFIRM_AFTER_MS.
    const search = [...t.cribl.jobs.values()].find((j) => j.query.startsWith('dataset="cribl_internal_logs"'))!;
    expect(Number(search.latest) * 1000).toBeGreaterThanOrEqual(done.alerted!.confirm!.fireAt + 120_000);
  });

  it('reports a target Cribl says is turned off (PLAT-16905)', async () => {
    const t = setup({ alert: { events: ['success'], notify: [email] } });
    t.cribl.disabledTargets = ['system_email'];
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.alerted?.confirm?.state === 'missing', 30_000);
    expect(done.alerted!.confirm!.disabled).toEqual(['system_email']);
    expect(done.log.some((l) => l.level === 'warn' && /system_email target is turned off/.test(l.message))).toBe(true);
  });

  it('retries until CONFIRM_GIVE_UP_MS, then says the notification never came', async () => {
    const t = setup({ alert: { events: ['success'], notify: [slack] } });
    t.cribl.notificationsSilent = true;
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.alerted?.confirm?.state === 'missing', 30_000);
    const searches = [...t.cribl.jobs.values()].filter((j) => j.query.startsWith('dataset="cribl_internal_logs"'));
    expect(searches.length).toBeGreaterThan(2);
    expect(t.now()).toBeGreaterThanOrEqual(done.alerted!.confirm!.fireAt + CONFIRM_GIVE_UP_MS);
    expect(done.log.some((l) => /Cribl hadn't sent the alert to ops_slack 12 minutes after/.test(l.message))).toBe(true);
  });

  it('a log search Cribl refuses ends the check quietly', async () => {
    const t = setup({ alert: { events: ['success'], notify: [slack] } });
    t.cribl.internalLogsDenied = 'Access denied to dataset cribl_internal_logs';
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.alerted?.confirm?.state === 'unknown');
    expect(done.alerted!.confirm!.error).toMatch(/Access denied/);
    expect(done.log.some((l) => l.level === 'info' && /Couldn't check Cribl's logs/.test(l.message))).toBe(true);
  });
});

describe('alert targets at start', () => {
  it('warns once when a target is gone, and still alerts the others', async () => {
    const t = setup({ alert: { events: ['success'], notify: [email, { id: 'old_pager', type: 'pager_duty' }] } });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => !!r.alerted);
    expect(done.targetCheck?.missing).toEqual(['old_pager']);
    expect(done.log.filter((l) => /Alert target old_pager no longer exists in Cribl.*still go to system_email/.test(l.message))).toHaveLength(1);
    expect(t.cribl.systemMessages).toHaveLength(t.cribl.systemMessages.filter((m) => !String(m.id).endsWith('_targets')).length);
  });

  it('posts a System Message when no target is left', async () => {
    const t = setup({ stageMessages: false, alert: { events: ['success'], notify: [{ id: 'old_pager', type: 'pager_duty' }] } });
    await t.store.saveRun(t.run);
    await t.until((r) => !!r.targetCheck);
    expect(t.cribl.systemMessages.map((m) => m.id)).toEqual(['search_splitter_r1_targets']);
  });
});

describe('Stream routing while a run sends', () => {
  const routing: StreamRouting = { mode: 'route', outputs: ['search_splitter_lake_web'], lakeOutputs: [{ datasetId: 'web' }], cleanup: 'remove' };

  it('pauses and alerts when the Route is deleted, and Resume sets it up again', async () => {
    const t = setup({ delivery: 'direct', latest: 1_000 + 40 * 3600, chunkSeconds: 3600, concurrency: 1, send: { group: 'default', tee: false, routing }, alert: { events: ['failure'], notify: [slack] } });
    t.cribl.planner = (j) => (/\| where sc_route == /.test(j.query) ? { polls: 1, final: 'completed', count: 30 } : { polls: 6, final: 'completed', count: 10, sent: 10 });
    await t.store.saveRun(t.run);
    const ready = await t.until((r) => r.streamSetup?.[0].state === 'ready' && r.chunks.some((c) => c.status === 'completed'));
    const g = t.cribl.stream.get('default')!;
    const routeId = ready.streamSetup![0].routeId;
    g.routes.routes = g.routes.routes.filter((r) => r.id !== routeId);
    const paused = await t.until((r) => r.status === 'paused', 30_000, 40);
    expect(paused.streamSetup![0].state).toBe('pending');
    expect(paused.streamSetup![0].broken).toMatch(new RegExp(`Route ${routeId} is gone`));
    expect(paused.log.some((l) => l.level === 'warn' && /^Paused: the Route .* is gone/.test(l.message))).toBe(true);
    const n = [...t.cribl.notifications.values()].find((x) => /paused: the Route/.test(x.conf?.message ?? ''));
    expect(n?.targets).toEqual(['ops_slack']);
    expect(t.now() - ready.updatedAt!).toBeLessThanOrEqual(ROUTE_WATCH_MS + 60_000);
    // Resume: setup checks Stream again and puts the Route back.
    await t.store.saveRun({ ...paused, status: 'running', pausedAt: undefined });
    const back = await t.until((r) => r.streamSetup?.[0].state === 'ready');
    expect(back.streamSetup![0].broken).toBeUndefined();
    expect(g.routes.routes.some((r) => r.id === routeId)).toBe(true);
  });

  it('leaves a run alone while everything is in place', async () => {
    const t = setup({ delivery: 'direct', latest: 1_000 + 20 * 3600, chunkSeconds: 3600, concurrency: 1, send: { group: 'default', tee: false, routing } });
    t.cribl.planner = (j) => (/\| where sc_route == /.test(j.query) ? { polls: 1, final: 'completed', count: 30 } : { polls: 6, final: 'completed', count: 10, sent: 10 });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status === 'completed', 30_000);
    expect(done.log.some((l) => /^Paused/.test(l.message))).toBe(false);
    expect(t.cribl.calls.filter((c) => c === 'GET /m/default/routes/default').length).toBeGreaterThan(2);
  });
});

describe('send the alert again', () => {
  it('queues the finish alert again from the run as it is now, through the engine, and confirms it', async () => {
    const { issueCommand } = await import('../shared/commands.ts');
    const t = setup({ alert: { events: ['failure'], notify: [email] } });
    await t.store.saveRun(t.run);
    // A run that finished fine and alerts on failure only: no alert was sent.
    const done = await t.until((r) => r.status === 'completed' && !!r.alerted);
    expect(t.cribl.notifications.size).toBe(0);
    const f = (u: string, i?: RequestInit) => t.cribl.fetch(u, i);
    await issueCommand({ api: new CriblApi(f, '/api/v1'), store: t.store, user: 'dana', now: t.now }, done, 'resendAlert');
    const asked = (await t.store.getRun('r1'))!;
    expect(asked.alertResend?.by).toBe('dana');
    expect(needsEngine(asked)).toBe(true);
    // Applied in the browser, nothing sent yet: the engine sends it, as the app.
    expect(t.cribl.notifications.size).toBe(0);
    const sent = await t.until((r) => r.alerted?.confirm?.state === 'sent');
    expect(sent.alertResends).toBe(1);
    expect(sent.alertResend).toBeUndefined();
    const n = [...t.cribl.notifications.values()][0];
    expect(n.targets).toEqual(['system_email']);
    expect(n.targetConfigs[0].conf.subject).toMatch(/finished/);
    expect(sent.log.some((l) => /^Alert sent again for dana: queued for/.test(l.message))).toBe(true);
    expect(needsEngine(sent)).toBe(false);
  });

  it('does nothing for a run that is still going or has no targets', async () => {
    const { applyCommand } = await import('../shared/engine/commands.ts');
    const t = setup({ alert: { events: ['failure'], notify: [] } });
    const deps = { api: {} as CriblApi, now: t.now, engine: 'backend' as const };
    const cmd = { id: 'c1', runId: 'r1', type: 'resendAlert' as const, at: t.now() };
    expect((await applyCommand({ ...t.run, status: 'completed' }, cmd, deps)).alertResend).toBeUndefined();
    const t2 = setup({ alert: { events: ['failure'], notify: [slack] } });
    expect((await applyCommand({ ...t2.run, status: 'running' }, cmd, deps)).alertResend).toBeUndefined();
    expect((await applyCommand({ ...t2.run, status: 'failed' }, cmd, deps)).alertResend).toBeDefined();
  });

  it('sends to the targets picked in the dialog and keeps them as the run\'s targets', async () => {
    const { issueCommand } = await import('../shared/commands.ts');
    const t = setup({ alert: { events: ['failure'], notify: [email] } });
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status === 'completed' && !!r.alerted);
    const f = (u: string, i?: RequestInit) => t.cribl.fetch(u, i);
    const picked = [{ ...email, to: ' new@example.com ;other@example.com ' }, slack];
    await issueCommand({ api: new CriblApi(f, '/api/v1'), store: t.store, user: 'dana', now: t.now }, done, 'resendAlert', { notify: picked });
    const asked = (await t.store.getRun('r1'))!;
    expect(asked.config.alert?.notify?.map((x) => x.id)).toEqual(['system_email', 'ops_slack']);
    expect(asked.config.alert?.notify?.[0].to).toBe('new@example.com,other@example.com');
    expect(asked.config.alert?.events).toEqual(['failure']);
    expect(asked.log.some((l) => /^dana changed the alert targets from .* to /.test(l.message))).toBe(true);
    const sent = await t.until((r) => r.alerted?.confirm?.state === 'sent');
    const n = [...t.cribl.notifications.values()];
    expect(n.flatMap((x) => x.targets).sort()).toEqual(['ops_slack', 'system_email']);
    expect(JSON.stringify(n)).toContain('new@example.com');
    expect(sent.alertResends).toBe(1);
  });

  it('sends a run with no alert targets to new ones, without turning on automatic alerts', async () => {
    const { applyCommand } = await import('../shared/engine/commands.ts');
    const t = setup({});
    const deps = { api: {} as CriblApi, now: t.now, engine: 'backend' as const };
    const cmd = { id: 'c1', runId: 'r1', type: 'resendAlert' as const, at: t.now(), notify: [slack] };
    const next = await applyCommand({ ...t.run, status: 'completed' }, cmd, deps);
    expect(next.alertResend).toBeDefined();
    expect(next.config.alert).toEqual({ events: [], notify: [slack] });
    // An email target without a good recipient is refused.
    const bad = await applyCommand({ ...t.run, status: 'completed' }, { ...cmd, notify: [{ ...email, to: 'nope' }] }, deps);
    expect(bad.alertResend).toBeUndefined();
    expect(bad.config.alert).toBeUndefined();
  });
});

describe('Logs: known Cribl notes', () => {
  it("shows Cribl's func:clone warning as a harmless note", async () => {
    const { parseLogRow } = await import('../shared/appLogs.ts');
    const r = parseLogRow({ _time: 1, area: 'notification', level: 'warn', channel: 'func:clone', message: 'Parsing of value expression failed. Interpreting as a string literal.' });
    expect(r.level).toBe('info');
    expect(r.message).toMatch(/harmless/);
    expect(r.note).toMatch(/still sent/);
    const d = parseLogRow({ _time: 1, area: 'notification', level: 'warn', channel: 'conf:notifications', message: 'Error deleting notification' });
    expect(d.level).toBe('info');
    expect(d.note).toMatch(/notification service starts/);
  });
});
