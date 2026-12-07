import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { configFromSpec } from '../shared/agent/spec.ts';
import { callTool } from '../shared/agent/tools.ts';
import { driveRun } from '../shared/driver.ts';
import {
  ALERT_MESSAGE,
  ALERTS_DATASET,
  alertNotification,
  alertSavedSearch,
  alertSavedSearchId,
  describeTarget,
  notificationOutdated,
  notifyEventQuery,
  notifyKey,
  pickableTargets,
  systemTestMessage,
  validateNotify,
} from '../shared/notify.ts';
import { ALERT_IDLE_MS, ALERT_MARK_PREFIX, cleanupAlertSearches, idleAlertSearches, markAlertSearches } from '../shared/alertCleanup.ts';
import { sendTestAlert } from '../shared/engine.ts';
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

  it('the alert message has no Cribl results link (it opens "Pack … not found" for app-owned searches)', () => {
    const n = alertNotification({ id: 'system_email', type: 'smtp', to: 'a@x.io' });
    expect(n.conf.message).not.toContain('searchResultsUrl');
    expect(n.conf.message).toContain('{{resultSet}}');
    expect(n.targetConfigs[0]).toEqual({ id: 'system_email', conf: { includeResults: true, emailRecipient: { to: 'a@x.io' }, subject: 'Search Splitter run alert', body: n.conf.message } });
    const old = { ...n, conf: { ...n.conf, message: 'Search Splitter run alert.\n{{resultSet}}\nResults: {{searchResultsUrl}}' } };
    expect(notificationOutdated(old, { id: 'system_email', type: 'smtp', to: 'a@x.io' })).toBe(true);
    expect(notificationOutdated(n, { id: 'system_email', type: 'smtp', to: 'a@x.io' })).toBe(false);
  });

  it('keys are stable, and email recipients get their own saved search', () => {
    expect(notifyKey({ id: 'Ops Slack!' })).toBe('ops_slack');
    const a = alertSavedSearchId({ id: 'mail', type: 'smtp', to: 'a@x.io, b@x.io' });
    expect(a).toBe(alertSavedSearchId({ id: 'mail', type: 'smtp', to: 'a@x.io;b@x.io' }));
    expect(a).not.toBe(alertSavedSearchId({ id: 'mail', type: 'smtp', to: 'c@x.io' }));
  });

  it('email targets need valid recipients', () => {
    expect(validateNotify([{ id: 'mail', type: 'smtp' }])[0]).toMatch(/needs at least one recipient/);
    expect(validateNotify([{ id: 'mail', type: 'smtp', to: 'nope' }])[0]).toMatch(/doesn't look right/);
    expect(validateNotify([{ id: 'mail', type: 'smtp', to: 'a@x.io' }, { id: 's', type: 'slack' }])).toEqual([]);
    expect(validateConfig(config({ alert: { on: 'always', notify: [{ id: 'mail', type: 'smtp' }] } }), DEFAULT_SETTINGS).join(' ')).toMatch(/Alert: Email target/);
  });

  it('the saved search reads only events addressed to its target, on a schedule, and notifies on any result', () => {
    const t = { id: 'mail', type: 'smtp', to: 'a@x.io' };
    const s = alertSavedSearch(t);
    expect(s.query).toBe(`dataset="${ALERTS_DATASET}" | where notify contains "|${notifyKey(t)}|" | project _time, run_name, status, message, chunks, chunks_completed, chunks_failed, run_id`);
    expect(s.schedule).toMatchObject({ enabled: true, cronSchedule: '*/5 * * * *', notifications: { disabled: false } });
    expect(s).toMatchObject({ earliest: '-10m', latest: '-5m' });
    // Cribl only accepts letters, digits, spaces, _ and - in saved-search names (HTTP 400 otherwise).
    expect(s.name).toMatch(/^[a-zA-Z0-9 _-]+$/);
    expect(alertSavedSearch({ id: 'system_email', type: 'smtp', to: 'alerts@example.com' }).name).toMatch(/^Search Splitter alerts system_email [a-z0-9]+$/);
    const n = alertNotification(t);
    expect(n).toMatchObject({ condition: 'search', conf: { savedQueryId: s.id, triggerType: 'resultsCount', triggerComparator: '>', triggerCount: 0 }, targets: ['mail'] });
    expect(n.targetConfigs[0]).toMatchObject({ id: 'mail', conf: { emailRecipient: { to: 'a@x.io' } } });
    expect(alertNotification({ id: 'ops_slack', type: 'slack' }).targetConfigs[0]).toEqual({ id: 'ops_slack', conf: { includeResults: true } });
  });

  it('the alert event names every target and is written to the alerts dataset', () => {
    const run = createRun(config(), 'backend', 'r9', 0);
    const q = notifyEventQuery({ ...run, status: 'failed' }, [{ id: 'ops_slack' }, { id: 'mail', type: 'smtp', to: 'a@x.io' }], 1_700_000_000);
    expect(q).toMatch(/^print _time=1700000000, /);
    expect(q).toContain(`notify="|ops_slack|${notifyKey({ id: 'mail', type: 'smtp', to: 'a@x.io' })}|"`);
    expect(q).toMatch(/status="failed"/);
    expect(q.endsWith(`| export to lake ${ALERTS_DATASET}`)).toBe(true);
  });

  it('AI spec takes alertTargets; list_notification_targets filters system types', async () => {
    const { config: c } = configFromSpec({ query: 'dataset="a"', earliest: '-1d', chunk: '1h', alert: 'failure', alertTargets: [{ id: 'ops_slack', type: 'slack' }] }, DEFAULT_SETTINGS, { runId: 'x', nowSec: 100_000 });
    expect(c?.alert).toEqual({ on: 'failure', notify: [{ id: 'ops_slack', type: 'slack' }] });
    const t = setup({});
    const out = await callTool({ api: t.api, store: t.store, where: 'backend', now: () => 0 }, 'list_notification_targets', {}, false);
    expect((out as { result: Array<{ id: string }> }).result.map((x) => x.id)).toEqual(['system_notifications', 'mail', 'ops_slack']);
  });
});

describe('alert notification targets: engine', () => {
  it('creates the dataset, one saved search and notification per target, then writes one event', async () => {
    const t = setup({ alert: { on: 'always', notify: [{ id: 'ops_slack', type: 'slack' }, { id: 'mail', type: 'smtp', to: 'a@x.io' }] } });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => !!x.alerted);
    expect(r.status).toBe('completed');
    expect(r.alerted).toMatchObject({ notified: ['ops_slack', 'mail'] });
    expect(r.alerted?.error).toBeUndefined();
    expect(t.cribl.datasets.has(ALERTS_DATASET)).toBe(true);
    expect([...t.cribl.saved.keys()].sort()).toEqual([alertSavedSearchId({ id: 'mail', type: 'smtp', to: 'a@x.io' }), 'search_splitter_alert_ops_slack'].sort());
    expect(t.cribl.notifications.size).toBe(2);
    const events = [...t.cribl.jobs.values()].filter((j) => j.query.includes(`export to lake ${ALERTS_DATASET}`));
    expect(events).toHaveLength(1);
    expect(r.log.some((l) => /Alert queued for Slack ops_slack, Email mail \(to a@x.io\)/.test(l.message))).toBe(true);
  });

  it('a second run reuses the saved searches and only writes its event', async () => {
    const t = setup({ alert: { on: 'always', notify: [{ id: 'ops_slack', type: 'slack' }] } });
    await t.store.saveRun(t.run);
    await t.until((x) => !!x.alerted);
    const posts = () => t.cribl.calls.filter((c) => c.startsWith('POST /m/default_search/search/saved')).length;
    const before = posts();
    const run2 = createRun(config({ latest: 1_000 + 86_400, alert: { on: 'always', notify: [{ id: 'ops_slack', type: 'slack' }] } }), 'browser', 'r2', 1_700_000_000_000);
    await t.store.saveRun(run2);
    let r: Run | undefined;
    for (let i = 0; i < 50 && !r?.alerted; i++) r = await driveRun('r2', { api: t.api, store: t.store, engine: 'browser', now: () => 1_700_000_500_000 + i * 5_000 });
    expect(r?.alerted?.notified).toEqual(['ops_slack']);
    expect(posts()).toBe(before);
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
      if ((i.method ?? 'GET') === 'POST' && u.includes('/search/saved/search_splitter_alert_gone/notifications')) return new Response('Target gone does not exist', { status: 400 });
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
    const n = t.cribl.notifications.get('search_splitter_alert_system_notifications_notify');
    expect(n?.targets).toEqual(['system_notifications']);
    expect(n?.targetConfigs).toEqual([{ id: 'system_notifications', conf: { includeResults: true } }]);
  });

  it('updates an alert notification an older version made, in place', async () => {
    const target = { id: 'mail', type: 'smtp', to: 'a@x.io' } as const;
    const t = setup({ alert: { on: 'always', notify: [target] } });
    const old = alertNotification(target);
    t.cribl.saved.set(alertSavedSearchId(target), alertSavedSearch(target));
    t.cribl.notifications.set(old.id, { ...old, conf: { ...old.conf, message: 'Search Splitter run alert.\n{{resultSet}}\nResults: {{searchResultsUrl}}' } });
    await t.store.saveRun(t.run);
    const r = await t.until((x) => !!x.alerted);
    expect(t.cribl.notifications.get(old.id)?.conf.message).toBe(ALERT_MESSAGE);
    expect(r.log.some((l) => /Updated the alert notification/.test(l.message))).toBe(true);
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

  it('turns "Include search results" on, and updates notifications that have it off', () => {
    for (const t of [slack, bell, { id: 'mail', type: 'smtp', to: 'a@x.io' } as const]) {
      const n = alertNotification(t);
      expect(n.targetConfigs[0].conf).toMatchObject({ includeResults: true });
      expect(notificationOutdated(n, t)).toBe(false);
      const off = { ...n, targetConfigs: [{ id: t.id, conf: { ...n.targetConfigs[0].conf, includeResults: false } }] };
      expect(notificationOutdated(off, t)).toBe(true);
      expect(notificationOutdated({ ...n, targetConfigs: [{ id: t.id }] }, t)).toBe(true);
    }
  });

  it('Send test alert writes a test event through the same saved searches, and marks them', async () => {
    const t = setup({});
    const marks: string[] = [];
    const r = await sendTestAlert(t.api, [slack, bell], 1_800_000_000_000, async (ids) => void marks.push(...ids));
    expect(r.ready.map((x) => x.id)).toEqual(['ops_slack', 'system_notifications']);
    expect(r.runId).toMatch(/^testalert/);
    expect(marks).toEqual([alertSavedSearchId(slack), alertSavedSearchId(bell)]);
    expect(t.cribl.saved.has(alertSavedSearchId(bell))).toBe(true);
    const q = [...t.cribl.jobs.values()].map((j) => j.query).find((x) => x.includes(ALERTS_DATASET))!;
    expect(q).toContain('status="test"');
    expect(q).toContain('notify="|ops_slack|system_notifications|"');
    expect(q).toMatch(/Search Splitter test alert for/);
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

  it('cleanup deletes idle alert searches and stale markers, keeps busy ones, and never touches others', async () => {
    const t = setup({});
    const now = 1_800_000_000_000;
    for (const tg of [slack, bell]) {
      t.cribl.saved.set(alertSavedSearchId(tg), alertSavedSearch(tg));
      t.cribl.notifications.set(alertNotification(tg).id, alertNotification(tg));
    }
    t.cribl.saved.set('my_report', { id: 'my_report' });
    await markAlertSearches(t.store.kv, [alertSavedSearchId(slack)], now - 60_000);
    await markAlertSearches(t.store.kv, [alertSavedSearchId(slack)], now - 2 * ALERT_IDLE_MS);
    await markAlertSearches(t.store.kv, [alertSavedSearchId(bell)], now - ALERT_IDLE_MS - 1);
    const r = await cleanupAlertSearches(t.api, t.store.kv, now);
    expect(r).toEqual({ deleted: [alertSavedSearchId(bell)], errors: [] });
    expect([...t.cribl.saved.keys()].sort()).toEqual([alertSavedSearchId(slack), 'my_report'].sort());
    expect(t.cribl.notifications.has(alertNotification(bell).id)).toBe(false);
    expect(await t.store.kv.keys(ALERT_MARK_PREFIX)).toEqual([`${ALERT_MARK_PREFIX}${alertSavedSearchId(slack)}/${now - 60_000}`]);
    await expect(t.api.deleteSavedSearch('my_report')).rejects.toThrow(/Refusing/);
    // The next alert creates it again.
    await sendTestAlert(t.api, [bell], now);
    expect(t.cribl.saved.has(alertSavedSearchId(bell))).toBe(true);
  });

  it('cleanup stays within the calls it is given and leaves the rest for the next check', async () => {
    const t = setup({});
    const now = 1_800_000_000_000;
    for (const tg of [slack, bell]) t.cribl.saved.set(alertSavedSearchId(tg), alertSavedSearch(tg));
    expect(await cleanupAlertSearches(t.api, t.store.kv, now, 1)).toEqual({ deleted: [], errors: [] });
    expect(t.cribl.saved.size).toBe(2);
    expect((await cleanupAlertSearches(t.api, t.store.kv, now, 3)).deleted).toHaveLength(1);
    expect((await cleanupAlertSearches(t.api, t.store.kv, now)).deleted).toHaveLength(1);
    expect(t.cribl.saved.size).toBe(0);
  });

  it('a run alert marks its alert searches, so cleanup keeps them', async () => {
    const t = setup({ alert: { on: 'always', notify: [slack] } });
    await t.store.saveRun(t.run);
    await t.until((x) => !!x.alerted);
    const keys = await t.store.kv.keys(ALERT_MARK_PREFIX);
    expect(keys.some((k) => k.startsWith(`${ALERT_MARK_PREFIX}${alertSavedSearchId(slack)}/`))).toBe(true);
  });
});
