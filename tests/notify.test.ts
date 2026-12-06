import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { configFromSpec } from '../shared/agent/spec.ts';
import { callTool } from '../shared/agent/tools.ts';
import { driveRun } from '../shared/driver.ts';
import {
  ALERTS_DATASET,
  alertNotification,
  alertSavedSearch,
  alertSavedSearchId,
  notifyEventQuery,
  notifyKey,
  pickableTargets,
  validateNotify,
} from '../shared/notify.ts';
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
    { id: 'system_messages', type: 'bulletin_message' },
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
  it('only user-creatable target types can be picked', () => {
    expect(pickableTargets([{ id: 'b', type: 'slack' }, { id: 'x', type: 'bulletin_message' }, { id: 'a', type: 'webhook' }]).map((t) => t.id)).toEqual(['a', 'b']);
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
    expect(alertNotification({ id: 'ops_slack', type: 'slack' }).targetConfigs[0]).toEqual({ id: 'ops_slack' });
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
    expect((out as { result: Array<{ id: string }> }).result.map((x) => x.id)).toEqual(['mail', 'ops_slack']);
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
