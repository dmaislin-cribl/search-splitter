import { Alert, Button, Radio, RadioGroup, SelectField, Text, TextField, type Key } from '@capra/core';
import CreateTargetModal from './CreateTargetModal';
import { useEffect, useState } from 'react';
import { ALERT_DELAY_TEXT, NOTIFY_TYPES, pickableTargets, type NotificationTarget } from '../../shared/notify';
import type { NotifyTarget, RunAlert } from '../../shared/types';
import { api } from '../lib/clients';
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
      <HelpHeading help={`When the run finishes, the Runs page shows a banner until someone dismisses it. You can also notify the notification targets set up in Cribl (Webhook, Slack, PagerDuty, Amazon SNS, Email), the same ones Cribl Search alerts use. Cribl only sends notifications from scheduled saved searches, so the app writes one alert event to the Lake dataset search_splitter_alerts and keeps one saved search per target, search_splitter_alert_<target>, that runs every 5 minutes and notifies the target when it finds an alert. Notifications arrive ${ALERT_DELAY_TEXT}.`}>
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
                : 'Nothing leaves the app. Choose notification targets to also get a Slack message, email, PagerDuty incident, SNS message or webhook call.'}
            </Text>
          </div>
          {error && <Alert appearance="warning" layout="inline">{`Could not list notification targets: ${error}. Notifications need a Cribl license that includes them.`}</Alert>}
          <div className="row-tight">
            <Button size="sm" variant="secondary" onClick={() => setCreating(true)}>New target…</Button>
            <Text variant="body-sm-normal" color="subtle">
              {targets && !targets.length && !error ? 'No targets yet: create a Slack, Webhook, PagerDuty, Amazon SNS or Email target here.' : 'Create a Slack, Webhook, PagerDuty, Amazon SNS or Email target without leaving the app.'}
            </Text>
          </div>
          {emails.map((n) => (
            <TextField key={n.id} label={`Email recipients for ${n.id}`} value={n.to ?? ''} onChange={(v) => setTo(n.id, v)} placeholder="ops@example.com, oncall@example.com" />
          ))}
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
