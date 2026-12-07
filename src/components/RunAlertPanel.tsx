import { Alert, Button, Radio, RadioGroup, SelectField, Text, TextField, type Key } from '@capra/core';
import CreateTargetModal from './CreateTargetModal';
import { useEffect, useState } from 'react';
import { ALERT_DELAY_TEXT, NOTIFY_TYPES, normalizeRecipients, pickableTargets, SYSTEM_EMAIL_TARGET, SYSTEM_MESSAGES_TARGET, systemTestMessage, validateNotify, type NotificationTarget } from '../../shared/notify';
import { sendTestAlert } from '../../shared/engine';
import type { NotifyTarget, RunAlert } from '../../shared/types';
import { markAlertSearches } from '../../shared/alertCleanup';
import { api, store } from '../lib/clients';
import { HelpHeading } from './HelpTip';

export type AlertWhen = 'off' | RunAlert['on'];

interface Props {
  when: AlertWhen;
  setWhen: (v: AlertWhen) => void;
  /** Cribl notification targets to notify; empty = in the app only. */
  notify: NotifyTarget[];
  setNotify: (v: NotifyTarget[]) => void;
  /** The run this one was copied from sent its alert to Stream, which New run no longer offers. */
  legacySend?: boolean;
}

/** Builds the run's alert config from the panel's state. */
export function alertFrom(when: AlertWhen, notify: NotifyTarget[]): RunAlert | undefined {
  if (when === 'off') return undefined;
  const targets = notify.filter((t) => t.id).map((t) => (t.type === 'smtp' ? t : { id: t.id, type: t.type }));
  return { on: when, ...(targets.length ? { notify: targets } : {}) };
}

/** When the run finishes: flag it in the app, and optionally notify Cribl notification targets. */
export default function RunAlertPanel({ when, setWhen, notify, setNotify, legacySend }: Props) {
  const [targets, setTargets] = useState<NotificationTarget[]>();
  const [error, setError] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [tests, setTests] = useState<Record<string, { busy?: boolean; ok?: string; error?: string }>>({});

  /** Cribl's Test Target: sends now and reports the delivery error, if any. */
  const sendTest = async (id: string, to: string) => {
    setTests((t) => ({ ...t, [id]: { busy: true } }));
    try {
      await api.testNotificationTarget(id, to);
      setTests((t) => ({ ...t, [id]: { ok: id === SYSTEM_EMAIL_TARGET
        ? `Cribl accepted the test email to ${to}. For system_email, Cribl also answers this way when its managed email is turned off or not ready, so this doesn't prove it was sent. If nothing arrives in about 10 minutes (check spam), open a Cribl Support case with your organization ID, the address and the time: delivery happens outside your workspace.`
        : `Cribl sent a test email to ${to}. If it doesn't arrive in a few minutes, check spam.` } }));
    } catch (e) {
      setTests((t) => ({ ...t, [id]: { error: e instanceof Error ? e.message : String(e) } }));
    }
  };

  /** System Messages: one bell message now (POST /system/messages). */
  const sendSystemTest = async () => {
    setTests((t) => ({ ...t, [SYSTEM_MESSAGES_TARGET]: { busy: true } }));
    try {
      await api.postSystemMessage(systemTestMessage(Date.now()));
      setTests((t) => ({ ...t, [SYSTEM_MESSAGES_TARGET]: { ok: 'Cribl added a test message to System Messages. Open the bell (Messages) in Cribl to see it.' } }));
    } catch (e) {
      setTests((t) => ({ ...t, [SYSTEM_MESSAGES_TARGET]: { error: e instanceof Error ? e.message : String(e) } }));
    }
  };

  /** The whole alert path for every picked target: alert event, saved search, notification. */
  const [pathTest, setPathTest] = useState<{ busy?: boolean; ok?: string; error?: string }>();
  const sendPathTest = async () => {
    setPathTest({ busy: true });
    try {
      const r = await sendTestAlert(api, notify.filter((n) => n.id), Date.now(), (ids, at) => markAlertSearches(store.kv, ids, at));
      if (!r.ready.length) throw new Error(r.problems.join('; ') || 'No target was ready');
      setPathTest({
        ok: `Test alert queued for ${r.ready.map((t) => t.id).join(', ')}. Cribl notifies ${r.ready.length === 1 ? 'it' : 'them'} ${ALERT_DELAY_TEXT}, exactly as it would after a run. Logs shows "Cribl sent the test alert notification …" when it fires.${r.problems.length ? ` Not queued: ${r.problems.join('; ')}.` : ''}`,
      });
    } catch (e) {
      setPathTest({ error: e instanceof Error ? e.message : String(e) });
    }
  };

  useEffect(() => {
    if (when === 'off' || targets) return;
    api.notificationTargets()
      .then((all) => setTargets(pickableTargets(all)))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [when, targets]);

  const byId = new Map((targets ?? []).map((t) => [t.id, t]));
  // Keep a picked target that is no longer listed, so it isn't silently dropped.
  const items = [
    ...(targets ?? []).map((t) => ({ id: t.id, label: t.id, description: NOTIFY_TYPES[t.type] })),
    ...notify.filter((n) => !byId.has(n.id)).map((n) => ({ id: n.id, label: n.id, description: 'Not found in Cribl' })),
  ];
  const choose = (keys: Set<Key>) => {
    const ids = [...keys].map(String);
    setNotify(ids.map((id) => notify.find((n) => n.id === id) ?? { id, type: byId.get(id)?.type }));
  };
  const setTo = (id: string, to: string) => setNotify(notify.map((n) => (n.id === id ? { ...n, to } : n)));
  const emails = notify.filter((n) => n.type === 'smtp');

  return (
    <div className="panel stack-md">
      <HelpHeading help={`When the run finishes, the Runs page shows a banner until someone dismisses it. You can also notify Cribl's System Messages (the notification bell) and the notification targets set up in Cribl (Webhook, Slack, PagerDuty, Amazon SNS, Email, including Cribl.Cloud's system_email), the same ones Cribl Search alerts use. Email targets have Send test email. Logs shows each alert's saved search and when Cribl sent the notification. Cribl only sends notifications from scheduled saved searches, so the app writes one alert event to the Lake dataset search_splitter_alerts and keeps one saved search per target, search_splitter_alert_<target>, that runs every 5 minutes and notifies the target when it finds an alert. Notifications arrive ${ALERT_DELAY_TEXT}.`}>
        Alerts
      </HelpHeading>
      <RadioGroup name="alert-when" aria-label="Alert when" layout="horizontal" value={when} onChange={(e) => setWhen(e.target.value as AlertWhen)}>
        <Radio value="off">No alert</Radio>
        <Radio value="failure">If it fails or finishes with errors</Radio>
        <Radio value="always">Whenever it finishes</Radio>
      </RadioGroup>
      {when !== 'off' && (
        <div className="stack-sm">
          {legacySend && !notify.length && (
            <Alert appearance="info" layout="inline">The run you copied sent its alert to Stream. Pick notification targets instead, or leave it in the app only.</Alert>
          )}
          <div className="field-pair">
            <SelectField
              label="Notify"
              selectionMode="multiple"
              canSearch
              showSelectAllButton={false}
              placeholder={error ? 'Could not list notification targets' : targets ? (targets.length ? 'Only in the app (Runs page)' : 'No notification targets in Cribl yet') : 'Loading notification targets…'}
              items={items}
              value={notify.map((n) => n.id)}
              onChange={choose}
            />
            <Text variant="body-sm-normal" color="subtle">
              {notify.length
                ? `Cribl notifies ${notify.length === 1 ? 'this target' : 'these targets'} ${ALERT_DELAY_TEXT} after the run finishes. The first alert to a target also creates its saved search, search_splitter_alert_….`
                : 'Nothing leaves the app. Choose System Messages or a notification target to also get a Cribl bell message, Slack message, email, PagerDuty incident, SNS message or webhook call.'}
            </Text>
          </div>
          {error && <Alert appearance="warning" layout="inline">{`Could not list notification targets: ${error}. Notifications need a Cribl license that includes them.`}</Alert>}
          <div className="row-tight">
            <Button size="sm" variant="secondary" onClick={() => setCreating(true)}>New target…</Button>
            <Text variant="body-sm-normal" color="subtle">
              {targets && !targets.length && !error ? 'No targets yet: create a Slack, Webhook, PagerDuty, Amazon SNS or Email target here.' : 'Create a Slack, Webhook, PagerDuty, Amazon SNS or Email target without leaving the app.'}
            </Text>
          </div>
          {emails.map((n) => {
            const to = normalizeRecipients(n.to);
            const bad = validateNotify([n]).length > 0;
            const t = tests[n.id];
            return (
              <div key={n.id} className="stack-sm">
                <div className="field-pair">
                  <TextField label={`Email recipients for ${n.id}`} value={n.to ?? ''} onChange={(v) => setTo(n.id, v)} placeholder="ops@example.com, oncall@example.com" />
                  <div className="row-tight">
                    <Button size="sm" variant="secondary" disabled={bad} pending={t?.busy} onClick={() => void sendTest(n.id, to)}>Send test email</Button>
                    <Text variant="body-sm-normal" color="subtle">Sends Cribl&apos;s test message now, so you know email works before the run ends.</Text>
                  </div>
                </div>
                {n.id === SYSTEM_EMAIL_TARGET && (
                  <Text variant="body-sm-normal" color="subtle">
                    system_email is Cribl.Cloud&apos;s managed email (Enterprise plans). It sends from do-not-reply@&lt;workspace&gt;-&lt;org&gt;.criblcloud.email: allow the criblcloud.email domain, or the message may land in spam or be blocked.
                  </Text>
                )}
                {t?.ok && <Alert appearance="success" layout="inline">{t.ok}</Alert>}
                {t?.error && <Alert appearance="danger" layout="inline" title="Cribl could not send the test email">{t.error}</Alert>}
              </div>
            );
          })}
          {notify.some((n) => n.type === 'bulletin_message') && (() => {
            const t = tests[SYSTEM_MESSAGES_TARGET];
            return (
              <div className="stack-sm">
                <div className="row-tight">
                  <Button size="sm" variant="secondary" pending={t?.busy} onClick={() => void sendSystemTest()}>Send test message</Button>
                  <Text variant="body-sm-normal" color="subtle">System Messages shows the alert in Cribl&apos;s notification bell (Messages) for everyone in the workspace; Cribl also copies every notification there. This adds one test message there now.</Text>
                </div>
                {t?.ok && <Alert appearance="success" layout="inline">{t.ok}</Alert>}
                {t?.error && <Alert appearance="danger" layout="inline" title="Cribl could not add the test message">{t.error}</Alert>}
              </div>
            );
          })()}
          {notify.length > 0 && (
            <div className="stack-sm">
              <div className="row-tight">
                <Button size="sm" variant="secondary" pending={pathTest?.busy} disabled={validateNotify(notify).length > 0} onClick={() => void sendPathTest()}>Send test alert</Button>
                <Text variant="body-sm-normal" color="subtle">{`Sends a test through the same path as a run's alert (alert event, saved search, notification) to every target above. It arrives ${ALERT_DELAY_TEXT}.`}</Text>
              </div>
              {pathTest?.ok && <Alert appearance="success" layout="inline">{pathTest.ok}</Alert>}
              {pathTest?.error && <Alert appearance="danger" layout="inline" title="Could not queue the test alert">{pathTest.error}</Alert>}
            </div>
          )}
        </div>
      )}
      <CreateTargetModal
        isOpen={creating}
        onClose={() => setCreating(false)}
        existingIds={(targets ?? []).map((t) => t.id)}
        onCreated={(t) => {
          setTargets((all) => pickableTargets([...(all ?? []), t]));
          setNotify([...notify, { id: t.id, type: t.type }]);
        }}
      />
    </div>
  );
}
