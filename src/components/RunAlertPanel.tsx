import { Alert, Button, Radio, RadioGroup, SelectField, Text, TextField, type Key } from '@capra/core';
import CreateTargetModal from './CreateTargetModal';
import { useEffect, useState } from 'react';
import { ALERT_DELAY_TEXT, EMAIL_SPAM_TIP, NOTIFY_TYPES, normalizeRecipients, pickableTargets, SYSTEM_EMAIL_TARGET, SYSTEM_MESSAGES_TARGET, systemTestMessage, validateNotify, type NotificationTarget } from '../../shared/notify';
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
        ? `Cribl's mail service accepted it. ${EMAIL_SPAM_TIP} If it is not there after about 10 minutes, open a Cribl Support case with your organization ID, the address and the time.`
        : `Cribl sent it. ${EMAIL_SPAM_TIP}` } }));
    } catch (e) {
      setTests((t) => ({ ...t, [id]: { error: e instanceof Error ? e.message : String(e) } }));
    }
  };

  /** System Messages: one bell message now (POST /system/messages). */
  const sendSystemTest = async () => {
    setTests((t) => ({ ...t, [SYSTEM_MESSAGES_TARGET]: { busy: true } }));
    try {
      await api.postSystemMessage(systemTestMessage(Date.now()));
      setTests((t) => ({ ...t, [SYSTEM_MESSAGES_TARGET]: { ok: 'Added. Open the bell (Messages) in Cribl to see it.' } }));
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
        ok: `Queued for ${r.ready.map((t) => t.id).join(', ')}. Logs shows "Cribl sent the test alert notification …" when Cribl sends it.${r.problems.length ? ` Not queued: ${r.problems.join('; ')}.` : ''}`,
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
      <HelpHeading help={`When the run finishes, the Runs page shows a banner until someone dismisses it. You can also notify Cribl's System Messages (the notification bell) and the notification targets set up in Cribl (Webhook, Slack, PagerDuty, Amazon SNS, Email, including Cribl.Cloud's system_email), the same ones Cribl Search alerts use. Email targets have Send test email. Logs shows each alert's saved search and when Cribl sent the notification. Cribl only sends notifications from scheduled saved searches, so for each alert the app writes one event to the Lake dataset search_splitter_alerts and creates a saved search for it, search_splitter_alert_<alert>, that runs once at the next minute and notifies every chosen target. Notifications arrive ${ALERT_DELAY_TEXT} after the run finishes, for successes, failures and errors alike, plus the target's own delivery time. The app deletes each alert search about 30 minutes later.`}>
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
                ? `Cribl notifies ${notify.length === 1 ? 'this target' : 'these targets'} ${ALERT_DELAY_TEXT} after the run finishes. Each alert creates a one-time saved search, search_splitter_alert_…, that the app deletes about 30 minutes later.`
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
          {emails.length > 0 && <Text variant="body-sm-normal" color="subtle">{EMAIL_SPAM_TIP}</Text>}
          {emails.map((n) => (
            <div key={n.id} className="field-pair">
              <TextField label={`Email recipients for ${n.id}`} value={n.to ?? ''} onChange={(v) => setTo(n.id, v)} placeholder="ops@example.com, oncall@example.com" />
              {n.id === SYSTEM_EMAIL_TARGET && (
                <Text variant="body-sm-normal" color="subtle">
                  system_email is Cribl.Cloud&apos;s managed email (Enterprise plans). It sends from do-not-reply@&lt;workspace&gt;-&lt;org&gt;.criblcloud.email: allow the criblcloud.email domain, or the message may land in spam or be blocked.
                </Text>
              )}
            </div>
          ))}
          {notify.length > 0 && (
            <div className="stack-sm">
              <Text variant="body-md-semibold">Test before the run</Text>
              <div className="test-list">
                {emails.map((n) => {
                  const to = normalizeRecipients(n.to);
                  const t = tests[n.id];
                  return (
                    <TestRow key={n.id} label="Send test email" busy={t?.busy} disabled={validateNotify([n]).length > 0} onPress={() => void sendTest(n.id, to)}
                      text={`Sends Cribl's test email through ${n.id} to ${to || 'the recipients above'} now.`}
                      ok={t?.ok} error={t?.error} errorTitle="Cribl could not send the test email" />
                  );
                })}
                {notify.some((n) => n.type === 'bulletin_message') && (
                  <TestRow label="Send test message" busy={tests[SYSTEM_MESSAGES_TARGET]?.busy} onPress={() => void sendSystemTest()}
                    text="Adds one test message to System Messages (the Cribl bell, seen by everyone in the workspace) now."
                    ok={tests[SYSTEM_MESSAGES_TARGET]?.ok} error={tests[SYSTEM_MESSAGES_TARGET]?.error} errorTitle="Cribl could not add the test message" />
                )}
                <TestRow label="Send test alert" busy={pathTest?.busy} disabled={validateNotify(notify).length > 0} onPress={() => void sendPathTest()}
                  text={`Sends a test alert to every target above through the same path as a run's alert (alert event, saved search, notification). It arrives ${ALERT_DELAY_TEXT}.`}
                  ok={pathTest?.ok} error={pathTest?.error} errorTitle="Could not queue the test alert" />
              </div>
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

/** One test: the button in the first column; what it does and its result in the second. */
function TestRow({ label, text, busy, disabled, onPress, ok, error, errorTitle }: {
  label: string; text: string; busy?: boolean; disabled?: boolean; onPress: () => void; ok?: string; error?: string; errorTitle: string;
}) {
  return (
    <>
      <div className="test-list-action">
        <Button size="sm" variant="secondary" pending={busy} disabled={disabled} onClick={onPress}>{label}</Button>
      </div>
      <div className="stack-xs">
        <Text variant="body-sm-normal" color="subtle">{text}</Text>
        {ok && <Alert appearance="success" layout="inline">{ok}</Alert>}
        {error && <Alert appearance="danger" layout="inline" title={errorTitle}>{error}</Alert>}
      </div>
    </>
  );
}
