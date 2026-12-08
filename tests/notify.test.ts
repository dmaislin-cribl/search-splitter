import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { configFromSpec } from '../shared/agent/spec.ts';
import { callTool } from '../shared/agent/tools.ts';
import { driveRun } from '../shared/driver.ts';
import {
  ALERTS_DATASET,
  alertFireAt,
  alertId,
  alertNotification,
  alertNotificationId,
  alertSavedSearch,
  alertSavedSearchId,
  alertTargets,
  alertText,
  describeTarget,
  notifyEventQuery,
  onceCron,
  pickableTargets,
  systemTestMessage,
  targetOfChannel,
  validateNotify,
} from '../shared/notify.ts';
import { ALERT_FOREIGN_PREFIX, ALERT_IDLE_MS, ALERT_MARK_PREFIX, alertSearches, cleanupAlertSearches, deleteAlertSearch, idleAlertSearches, markAlertSearches } from '../shared/alertCleanup.ts';
import { queueAlert, sendTestAlert } from '../shared/engine.ts';
import { createRun, validateConfig } from '../shared/runs.ts';
import { describeTargetForm, targetBody, validateTargetForm } from '../shared/notifyTargets.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { DEFAULT_SETTINGS, type Run, type RunConfig } from '../shared/types.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

function setup(cfg: Partial<RunConfig>) {
  const cribl = new FakeCribl();
  cribl.notificationTargetList = [
    { id: 'ops_slack', type: 'slack' },
    { id: 'mail', type: 'smtp' },
    { id: 'system_notifications', type: 'bulletin_message' },
    { id: '_log', type: 'notifications_log' },
  ];
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const run = createRun(config({ latest: 1_000 + 86_400, ...cfg }), 'browser', 'r1', clock);
  const until = async (pred: (r: Run) => boolean) => {
    let r: Run | undefined;
    for (let i = 0; i < 100; i++) {
      r = await driveRun('r1', { api, store, engine: 'browser', now: () => clock });
      if (r && pred(r)) return r;
      clock += 5_000;
    }
    throw new Error(`not met; last ${r?.status}`);
  };
  return { cribl, api, store, run, until };
}

describe('alert notification targets: pure parts', () => {
  it('user-creatable targets and System Messages can be picked (System Messages first); internal ones cannot', () => {
    expect(pickableTargets([{ id: 'b', type: 'slack' }, { id: 'system_notifications', type: 'bulletin_message' }, { id: '_log', type: 'notifications_log' }, { id: 'a', type: 'webhook' }]).map((t) => t.id)).toEqual(['system_notifications', 'a', 'b']);
    expect(describeTarget({ id: 'system_notifications', type: 'bulletin_message' })).toMatch(/System Messages/);
  });

  it('the alert text is written in full: no Cribl template variables, a subject naming the run, a short body', () => {
    const run = { ...createRun(config({ name: 'test_{{to}}_lake', delivery: 'export', export: { kind: 'lake', datasetId: 'fw_copy' } as never }), 'backend', 'r9', 0), status: 'completed' as const };
    run.chunks = run.chunks.slice(0, 2).map((c) => ({ ...c, status: 'completed' as const }));
    const text = alertText(run);
    const n = alertNotification({ id: 'system_email', type: 'smtp', to: 'a@x.io' }, 'aabc', text);
    expect(n.conf.message).toBe('Search Splitter: "test_to_lake" finished: 2 of 2 chunks.');
    expect(JSON.stringify(n)).not.toMatch(/\{\{|searchResultsUrl/);
    expect(text.subject).toBe('Search Splitter: "test_to_lake" finished');
    expect(text.body.split('\n')).toEqual(['"test_to_lake" finished: 2 of 2 chunks.', 'Chunks: 2 of 2 done.', 'Delivery: Export to Lake (fw_copy).', 'Run id: r9.', 'Open Search Splitter, Runs, for details.']);
    expect(n.targetConfigs[0]).toEqual({ id: 'system_email', conf: { includeResults: false, emailRecipient: { to: 'a@x.io' }, subject: text.subject, body: text.body } });
  });

  it('System Messages is left out when other targets are chosen (Cribl copies every alert to the bell)', () => {
    const bell = { id: 'system_notifications', type: 'bulletin_message' };
    const mail = { id: 'mail', type: 'smtp', to: 'a@x.io' };
    expect(alertTargets([bell, mail])).toEqual([mail]);
    expect(alertTargets([bell])).toEqual([bell]);
  });

  it('ids: one per alert, letters and digits only; email recipients get their own notification', () => {
    expect(alertId('r1', 1_700_000_000_000)).toBe(alertId('r1', 1_700_000_000_000));
    expect(alertId('r1', 1_700_000_000_000)).not.toBe(alertId('r1', 1_700_000_060_000));
    expect(alertId('Run-1_x', 1)).toMatch(/^a[0-9a-z]+$/);
    const n = (to: string) => alertNotificationId({ id: 'mail', type: 'smtp', to }, 'aabc');
    expect(n('a@x.io, b@x.io')).toBe(n('a@x.io;b@x.io'));
    expect(n('a@x.io')).not.toBe(n('c@x.io'));
    expect(alertNotificationId({ id: 'Ops Slack!' }, 'aabc')).toBe('search_splitter_alert_aabc__ops_slack_notify');
    // Logs reads the target from the channel, in this build's form and the older per-target one.
    expect(targetOfChannel('search_splitter_alert_aabc__ops_slack_notify')).toBe('ops_slack');
    expect(targetOfChannel('search_splitter_alert_system_email_8nxobv_notify')).toBe('system_email_8nxobv');
  });

  it('email targets need valid recipients', () => {
    expect(validateNotify([{ id: 'mail', type: 'smtp' }])[0]).toMatch(/needs at least one recipient/);
    expect(validateNotify([{ id: 'mail', type: 'smtp', to: 'nope' }])[0]).toMatch(/doesn't look right/);
    expect(validateNotify([{ id: 'mail', type: 'smtp', to: 'a@x.io' }, { id: 's', type: 'slack' }])).toEqual([]);
    expect(validateConfig(config({ alert: { on: 'always', notify: [{ id: 'mail', type: 'smtp' }] } }), DEFAULT_SETTINGS).join(' ')).toMatch(/Alert: Email target/);
  });

  it('one saved search per alert: reads only its own event, runs once at the next whole minute a minute away', () => {
    const at = Date.UTC(2026, 11, 7, 12, 20, 53);
    expect(alertFireAt(at)).toBe(Date.UTC(2026, 11, 7, 12, 22, 0));
    expect(alertFireAt(Date.UTC(2026, 11, 7, 12, 20, 0))).toBe(Date.UTC(2026, 11, 7, 12, 21, 0));
    expect(onceCron(Date.UTC(2026, 11, 31, 23, 59, 0))).toBe('59 23 31 12 *');
    const s = alertSavedSearch('aabc', 'Nightly fw (prod)!', at);
    expect(s.id).toBe(alertSavedSearchId('aabc'));
    expect(s.query).toBe(`dataset="${ALERTS_DATASET}" | where alert_id == "aabc" | project message, run_id`);
    expect(s).toMatchObject({ earliest: '-1h', latest: 'now' });
    expect(s.schedule).toMatchObject({ enabled: true, cronSchedule: '22 12 7 12 *', tz: 'UTC', jitterPercent: 0, notifications: { disabled: false } });
    // Cribl only accepts letters, digits, spaces, _ and - in saved-search names (HTTP 400 otherwise).
    expect(s.name).toMatch(/^[a-zA-Z0-9 _-]+$/);
    expect(s.name).toBe('Search Splitter alert Nightly fw prod aabc');
    const n = alertNotification({ id: 'mail', type: 'smtp', to: 'a@x.io' }, 'aabc', { message: 'm', subject: 's', body: 'b' });
    expect(n).toMatchObject({ condition: 'search', conf: { savedQueryId: s.id, triggerType: 'resultsCount', triggerComparator: '>', triggerCount: 0 }, targets: ['mail'] });
    expect(n.targetConfigs[0]).toMatchObject({ id: 'mail', conf: { emailRecipient: { to: 'a@x.io' } } });
    expect(alertNotification({ id: 'ops_slack', type: 'slack' }, 'aabc', { message: 'm', subject: 's', body: 'b' }).targetConfigs[0]).toEqual({ id: 'ops_slack', conf: { includeResults: false } });
  });

  it('the alert event carries its alert_id, and not the notify field older per-target searches matched', () => {
    const run = createRun(config(), 'backend', 'r9', 0);
    const q = notifyEventQuery({ ...run, status: 'failed' }, 'aabc', 1_700_000_000);
    expect(q).toMatch(/^print _time=1700000000, /);
    expect(q).toContain('alert_id="aabc"');
    expect(q).not.toContain('notify=');
    expect(q).toMatch(/status="failed"/);
    expect(q.endsWith(`| export to lake ${ALERTS_DATASET}`)).toBe(true);
  });

  it('AI spec takes alertTargets; list_notification_targets filters system types', async () => {
    const { config: c } = configFromSpec({ query: 'dataset="a"', earliest: '-1d', chunk: '1h', alert: 'failure', alertTargets: [{ id: 'ops_slack', type: 'slack' }] }, DEFAULT_SETTINGS, { runId: 'x', nowSec: 100_000 });
    expect(c?.alert).toEqual({ events: ['failure'], notify: [{ id: 'ops_slack', type: 'slack' }] });
    const t = setup({});
    const out = await callTool({ api: t.api, store: t.store, where: 'backend', now: () => 0 }, 'list_notification_targets', {}, false);
    expect((out as { result: Array<{ id: string }> }).result.map((x) => x.id)).toEqual(['system_notifications', 'mail', 'ops_slack']);
  });
});

describe('alert notification targets: engine', () => {
  it('writes one event, then one saved search for the alert with a notification per target', async () => {
    const t = setup({ alert: { on: 'always', notify: [{ id: 'ops_slack', type: 'slack' }, { id: 'mail', type: 'smtp', to: 'a@x.io' }] } });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => !!x.alerted);
    expect(r.status).toBe('completed');
    expect(r.alerted).toMatchObject({ notified: ['ops_slack', 'mail'] });
    expect(r.alerted?.error).toBeUndefined();
    expect(t.cribl.datasets.has(ALERTS_DATASET)).toBe(true);
    const ids = [...t.cribl.saved.keys()];
    expect(ids).toHaveLength(1);
    const saved = t.cribl.saved.get(ids[0])!;
    const alert = ids[0].slice('search_splitter_alert_'.length);
    expect(saved.query).toContain(`alert_id == "${alert}"`);
    expect([...t.cribl.notifications.keys()].sort()).toEqual([alertNotificationId({ id: 'mail', type: 'smtp', to: 'a@x.io' }, alert), alertNotificationId({ id: 'ops_slack' }, alert)].sort());
    const events = [...t.cribl.jobs.values()].filter((j) => j.query.includes(`export to lake ${ALERTS_DATASET}`));
    expect(events).toHaveLength(1);
    expect(events[0].query).toContain(`alert_id="${alert}"`);
    // The event is written before the search that reads it.
    const calls = t.cribl.calls;
    expect(calls.findIndex((c) => c.startsWith('POST /m/default_search/search/jobs'))).toBeLessThan(calls.findIndex((c) => c === 'POST /m/default_search/search/saved'));
    expect(r.log.some((l) => /Alert queued for Slack ops_slack, Email mail \(to a@x.io\)\. Cribl runs the alert search search_splitter_alert_a\w+ at \d\d:\d\d UTC/.test(l.message))).toBe(true);
  });

  it('each run gets its own alert search; the same alert queued twice is still one search', async () => {
    const t = setup({});
    const slack = { id: 'ops_slack', type: 'slack' };
    const run = (id: string) => ({ ...createRun(config(), 'backend', id, 0), status: 'failed' as const });
    const a = await queueAlert(t.api, run('r1'), [slack], 1_700_000_000_000);
    const again = await queueAlert(t.api, run('r1'), [slack], 1_700_000_000_000);
    expect(again).toEqual(a);
    expect(again.ready).toEqual([slack]);
    expect(t.cribl.saved.size).toBe(1);
    await queueAlert(t.api, run('r2'), [slack], 1_700_000_000_000);
    expect(t.cribl.saved.size).toBe(2);
  });

  it('only on failure: a clean run notifies nobody', async () => {
    const t = setup({ alert: { on: 'failure', notify: [{ id: 'ops_slack', type: 'slack' }] } });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => !!x.alerted);
    expect(r.alerted?.notified).toBeUndefined();
    expect(t.cribl.saved.size).toBe(0);
  });

  it('a target Cribl refuses is reported; the others still get the alert', async () => {
    const t = setup({ alert: { on: 'always', notify: [{ id: 'gone', type: 'slack' }, { id: 'ops_slack', type: 'slack' }] } });
    const inner = t.cribl.fetch;
    t.cribl.fetch = async (u: string, i: RequestInit = {}) => {
      if ((i.method ?? 'GET') === 'POST' && u.includes('/notifications') && String(i.body).includes('"targets":["gone"]')) return new Response('Target gone does not exist', { status: 400 });
      return inner(u, i);
    };
    await t.store.saveRun(t.run);
    const r = await t.until((x) => !!x.alerted);
    expect(r.alerted?.notified).toEqual(['ops_slack']);
    expect(r.alerted?.error).toMatch(/Slack gone: .*Target gone does not exist/);
    expect(r.log.some((l) => l.level === 'warn' && /Could not alert Slack gone/.test(l.message))).toBe(true);
  });
});

describe('creating notification targets', () => {
  const ok = {
    slack: { id: 'ops_slack', type: 'slack' as const, url: 'https://hooks.slack.com/services/T0/B0/xyz' },
    webhook: { id: 'hook', type: 'webhook' as const, url: 'https://example.com/h', authType: 'token' as const, token: 'abc' },
    pager_duty: { id: 'pd', type: 'pager_duty' as const, routingKey: 'a'.repeat(32) },
    sns: { id: 'sns1', type: 'sns' as const, region: 'us-east-1', topicArn: 'arn:aws:sns:us-east-1:123456789012:alerts', topicType: 'fifo' as const, messageGroupId: 'ss' },
    smtp: { id: 'mail', type: 'smtp' as const, host: 'smtp.example.com', port: 587, from: 'a@example.com' },
  };

  it('valid forms pass; each type checks its own fields', () => {
    for (const f of Object.values(ok)) expect(validateTargetForm(f)).toEqual([]);
    expect(validateTargetForm({ ...ok.slack, id: 'bad id' })[0]).toMatch(/letters, numbers/);
    expect(validateTargetForm(ok.slack, ['OPS_SLACK'])[0]).toMatch(/already exists/);
    expect(validateTargetForm({ ...ok.slack, url: 'nope' })[0]).toMatch(/Slack Incoming Webhook URL/);
    expect(validateTargetForm({ ...ok.webhook, token: '' })[0]).toMatch(/needs a token/);
    expect(validateTargetForm({ ...ok.pager_duty, routingKey: 'short' })[0]).toMatch(/32 letters/);
    expect(validateTargetForm({ ...ok.sns, messageGroupId: '' })[0]).toMatch(/FIFO topic needs/);
    expect(validateTargetForm({ ...ok.sns, destinationType: 'phoneNumber', phoneNumber: '555' })[0]).toMatch(/international format/);
    expect(validateTargetForm({ ...ok.smtp, from: 'x' })[0]).toMatch(/sender email/);
  });

  it('bodies carry only the fields for their type, in Cribl\'s names', () => {
    expect(targetBody(ok.slack)).toEqual({ id: 'ops_slack', type: 'slack', url: ok.slack.url });
    expect(targetBody(ok.webhook)).toEqual({ id: 'hook', type: 'webhook', url: 'https://example.com/h', method: 'POST', format: 'json_array', authType: 'token', token: 'abc' });
    expect(targetBody(ok.pager_duty)).toMatchObject({ routingKey: 'a'.repeat(32), severity: 'error' });
    expect(targetBody(ok.sns)).toEqual({ id: 'sns1', type: 'sns', region: 'us-east-1', destinationType: 'topic', topicArn: ok.sns.topicArn, topicType: 'fifo', messageGroupId: "'ss'", awsAuthenticationMethod: 'auto' });
    expect(targetBody(ok.smtp)).toEqual({ id: 'mail', type: 'smtp', host: 'smtp.example.com', port: 587, from: 'a@example.com', encryptionOption: 'STARTTLS' });
  });

  it('the confirmation names the target and never shows the secret part', () => {
    const lines = describeTargetForm(ok.slack).join(' ');
    expect(lines).toMatch(/Creates the Slack notification target ops_slack/);
    expect(lines).toContain('https://hooks.slack.com/…');
    expect(lines).not.toContain('xyz');
    expect(describeTargetForm(ok.pager_duty).join(' ')).not.toContain('a'.repeat(32));
  });

  it('AI tool: asks first, then creates; refuses a duplicate', async () => {
    const t = setup({});
    const fresh = { ...ok.slack, id: 'team_slack' };
    const c = { api: t.api, store: t.store, where: 'backend' as const, now: () => 0 };
    const ask = await callTool(c, 'create_notification_target', fresh, false);
    expect(ask.status).toBe('needs_confirmation');
    expect(t.cribl.createdTargets).toHaveLength(0);
    const done = await callTool(c, 'create_notification_target', fresh, true);
    expect(done.status).toBe('ok');
    expect(t.cribl.createdTargets[0]).toEqual(targetBody(fresh));
    const again = await callTool(c, 'create_notification_target', fresh, true);
    expect(again.status).not.toBe('ok');
    expect(JSON.stringify(again)).toMatch(/already exists/);
  });
});

describe('alert notifications: System Messages, updates and test email', () => {
  it('a run can alert System Messages, through the same saved search route', async () => {
    const t = setup({ alert: { on: 'always', notify: [{ id: 'system_notifications', type: 'bulletin_message' }] } });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => !!x.alerted);
    expect(r.alerted).toMatchObject({ notified: ['system_notifications'] });
    const [n] = [...t.cribl.notifications.values()];
    expect(n.id).toMatch(/^search_splitter_alert_a\w+__system_notifications_notify$/);
    expect(n.targets).toEqual(['system_notifications']);
    expect(n.targetConfigs).toEqual([{ id: 'system_notifications', conf: { includeResults: false } }]);
  });

  it('Send test email goes through Cribl\'s Test Target and reports its delivery error', async () => {
    const t = setup({});
    await t.api.testNotificationTarget('mail', 'a@x.io');
    expect(t.cribl.testEmails).toEqual([{ id: 'mail', to: 'a@x.io' }]);
    t.cribl.testEmailError = "Sending failed to a@x.io; couldn't access specified domain.";
    await expect(t.api.testNotificationTarget('mail', 'a@x.io')).rejects.toThrow(/couldn't access specified domain/);
    await expect(t.api.testNotificationTarget('ops_slack', 'a@x.io')).rejects.toThrow(/does not support/);
  });
});

describe('alert tests and alert search cleanup', () => {
  const slack = { id: 'ops_slack', type: 'slack' } as const;
  const bell = { id: 'system_notifications', type: 'bulletin_message' } as const;

  it('turns "Include search results" on for every target type', () => {
    for (const t of [slack, bell, { id: 'mail', type: 'smtp', to: 'a@x.io' } as const]) {
      expect(alertNotification(t, 'aabc', { message: 'm', subject: 's', body: 'b' }).targetConfigs[0].conf).toMatchObject({ includeResults: false });
    }
  });

  it('Send test alert writes a test event through the same path, and marks its search', async () => {
    const t = setup({});
    const marks: string[] = [];
    const r = await sendTestAlert(t.api, [slack, bell], 1_800_000_000_000, async (ids) => void marks.push(...ids));
    expect(r.ready.map((x) => x.id)).toEqual(['ops_slack']);
    expect(r.runId).toMatch(/^testalert/);
    expect(marks).toEqual([r.savedId]);
    expect(r.fireAt).toBe(alertFireAt(1_800_000_000_000));
    expect(t.cribl.saved.has(r.savedId!)).toBe(true);
    const q = [...t.cribl.jobs.values()].map((j) => j.query).find((x) => x.includes(ALERTS_DATASET))!;
    expect(q).toContain('status="test"');
    expect(q).toMatch(/Test alert: run alerts reach /);
  });

  it('Send test message posts one System Message', async () => {
    const t = setup({});
    await t.api.postSystemMessage(systemTestMessage(1_800_000_000_000, 'someone'));
    expect(t.cribl.systemMessages).toHaveLength(1);
    expect(t.cribl.systemMessages[0]).toMatchObject({ severity: 'info', title: 'Search Splitter test message' });
  });

  it('idle alert searches: none recorded, or last alert over 30 minutes ago', () => {
    const now = 10 * ALERT_IDLE_MS;
    const ids = ['search_splitter_alert_a', 'search_splitter_alert_b', 'search_splitter_alert_c', 'someone_else'];
    const keys = [`${ALERT_MARK_PREFIX}search_splitter_alert_a/${now - 60_000}`, `${ALERT_MARK_PREFIX}search_splitter_alert_b/${now - ALERT_IDLE_MS - 1}`, `${ALERT_MARK_PREFIX}search_splitter_alert_b/1`];
    expect(idleAlertSearches(ids, keys, now)).toEqual(['search_splitter_alert_b', 'search_splitter_alert_c']);
  });

  it('cleanup deletes idle alert searches (and leftover per-target ones) and stale markers, keeps busy ones, and never touches others', async () => {
    const t = setup({});
    const now = 1_800_000_000_000;
    const busy = alertSavedSearchId('abusy');
    const idle = alertSavedSearchId('aidle');
    const leftover = 'search_splitter_alert_ops_slack';
    for (const id of [busy, idle, leftover]) t.cribl.saved.set(id, { id });
    t.cribl.notifications.set(alertNotificationId(bell, 'aidle'), { ...alertNotification(bell, 'aidle', { message: 'm', subject: 's', body: 'b' }) });
    t.cribl.saved.set('my_report', { id: 'my_report' });
    await markAlertSearches(t.store.kv, [busy], now - 60_000);
    await markAlertSearches(t.store.kv, [busy], now - 2 * ALERT_IDLE_MS);
    await markAlertSearches(t.store.kv, [idle], now - ALERT_IDLE_MS - 1);
    const r = await cleanupAlertSearches(t.api, t.store.kv, now);
    expect(r.deleted.sort()).toEqual([idle, leftover].sort());
    expect(r.errors).toEqual([]);
    expect([...t.cribl.saved.keys()].sort()).toEqual([busy, 'my_report'].sort());
    expect(t.cribl.notifications.size).toBe(0);
    expect(await t.store.kv.keys(ALERT_MARK_PREFIX)).toEqual([`${ALERT_MARK_PREFIX}${busy}/${now - 60_000}`]);
    await expect(t.api.deleteSavedSearch('my_report')).rejects.toThrow(/Refusing/);
  });

  it('cleanup stays within the calls it is given and leaves the rest for the next check', async () => {
    const t = setup({});
    const now = 1_800_000_000_000;
    for (const id of ['aone', 'atwo']) t.cribl.saved.set(alertSavedSearchId(id), { id: alertSavedSearchId(id) });
    expect(await cleanupAlertSearches(t.api, t.store.kv, now, 1)).toEqual({ deleted: [], errors: [] });
    expect(t.cribl.saved.size).toBe(2);
    expect((await cleanupAlertSearches(t.api, t.store.kv, now, 3)).deleted).toHaveLength(0);
    expect((await cleanupAlertSearches(t.api, t.store.kv, now, 4)).deleted).toHaveLength(1);
    expect((await cleanupAlertSearches(t.api, t.store.kv, now)).deleted).toHaveLength(1);
    expect(t.cribl.saved.size).toBe(0);
  });

  it('a search the engine may not delete (made in the browser) is tried once, then left for Health', async () => {
    const t = setup({});
    const now = 1_800_000_000_000;
    const mine = alertSavedSearchId('auser');
    t.cribl.saved.set(mine, { id: mine });
    const inner = t.cribl.fetch;
    let deletes = 0;
    t.cribl.fetch = async (u: string, i: RequestInit = {}) => {
      if (i.method === 'DELETE' && u.includes(`/search/saved/${mine}`)) { deletes++; return new Response('Forbidden', { status: 403 }); }
      return inner(u, i);
    };
    const first = await cleanupAlertSearches(t.api, t.store.kv, now);
    expect(first.deleted).toEqual([]);
    expect(first.errors[0]).toMatch(/403/);
    expect(await cleanupAlertSearches(t.api, t.store.kv, now + 600_000)).toEqual({ deleted: [], errors: [] });
    expect(deletes).toBe(1);
    expect(await alertSearches(t.api, t.store.kv)).toEqual([{ id: mine, appCantDelete: true }]);
    // Health's Delete runs as the user who made it.
    t.cribl.fetch = inner;
    await deleteAlertSearch(t.api, t.store.kv, mine);
    expect(t.cribl.saved.has(mine)).toBe(false);
    expect(await t.store.kv.keys(ALERT_FOREIGN_PREFIX)).toEqual([]);
  });

  it('a run alert marks its alert search, so cleanup keeps it', async () => {
    const t = setup({ alert: { on: 'always', notify: [slack] } });
    await t.store.saveRun(t.run);
    await t.until((x) => !!x.alerted);
    const [id] = [...t.cribl.saved.keys()];
    const keys = await t.store.kv.keys(ALERT_MARK_PREFIX);
    expect(keys.some((k) => k.startsWith(`${ALERT_MARK_PREFIX}${id}/`))).toBe(true);
  });
});

describe('alert previews (New run)', () => {
  it('shows what each ticked alert says, from the same text the engine sends', async () => {
    const { alertPreviews } = await import('../shared/notify.ts');
    const p = alertPreviews({ runId: 'r9', name: 'Nightly', config: { delivery: 'direct' }, chunks: 24 }, ['success', 'failure', 'cache_ready'], false);
    expect(p.map((x) => x.event)).toEqual(['failure', 'success']);
    expect(p[0].text.message).toMatch(/"Nightly" failed: 22 of 24 chunks done, 2 failed/);
    expect(p[1].text.subject).toMatch(/"Nightly"/);
    expect(p[1].text.body).toMatch(/Run id: r9/);
    expect(alertPreviews({ runId: 'r9', name: 'N', config: { delivery: 'lake' }, chunks: 3 }, ['cache_ready'], true)[0].text.message).toMatch(/cache ready/);
  });
});
