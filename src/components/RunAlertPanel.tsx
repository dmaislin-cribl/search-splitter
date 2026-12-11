import { DISABLED_LOOKBACK_S, DISABLED_TEXT } from '../../shared/alertConfirm';
import { Alert, Button, Checkbox, NumberField, SelectField, Text, TextField, type Key } from '@capra/core';
import CreateTargetModal from './CreateTargetModal';
import { useEffect, useState } from 'react';
import { PROGRESS_JOBS_RANGE, PROGRESS_MINUTES_RANGE, PROGRESS_MIN_GAP_MS, progressCadence, progressDigestEstimate, ALERT_DELAY_TEXT, ALERT_EVENT_ORDER, alertEventLabel, alertPreviews, alertFor, EMAIL_SPAM_TIP, NOTIFY_TYPES, normalizeRecipients, pickableTargets, SYSTEM_EMAIL_TARGET, SYSTEM_MESSAGES_TARGET, systemTestMessage, validateNotify, type NotificationTarget } from '../../shared/notify';
import { sendTestAlert } from '../../shared/engine';
import type { AlertEvent, NotifyTarget, RunAlert, RunConfig } from '../../shared/types';
import { markAlertSearches } from '../../shared/alertCleanup';
import { api, store } from '../lib/clients';
import { HelpHeading } from './HelpTip';

interface Props {
  /** What the run alerts on; none ticked = no alert. */
  events: AlertEvent[];
  setEvents: (v: AlertEvent[]) => void;
  /** Lake cache runs: offer "cache complete", and success reads "delivered". */
  lakeCache: boolean;
  /** A short System Message (the Cribl bell) at each stage. */
  stageMessages: boolean;
  setStageMessages: (v: boolean) => void;
  /** Cribl notification targets to notify; empty = in the app only. */
  notify: NotifyTarget[];
  setNotify: (v: NotifyTarget[]) => void;
  /** The run this one was copied from sent its alert to Stream, which New run no longer offers. */
  legacySend?: boolean;
  /** Progress digests: every this many jobs, or this many minutes. */
  cadence?: Pick<RunAlert, 'progressEveryJobs' | 'progressEveryMinutes'>;
  setCadence?: (v: Pick<RunAlert, 'progressEveryJobs' | 'progressEveryMinutes'>) => void;
  /** The run being set up, for the preview of what each alert says. */
  sample?: { runId: string; name: string; config: Partial<Pick<RunConfig, 'delivery' | 'export'>>; chunks: number };
}

/** Builds the run's alert config from the panel's state. */
export function alertFrom(events: AlertEvent[], lakeCache: boolean, notify: NotifyTarget[], cadence?: Pick<RunAlert, 'progressEveryJobs' | 'progressEveryMinutes'>): RunAlert | undefined {
  return alertFor(events, lakeCache, notify, undefined, cadence);
}

/** Help text for what each ticked event sends. */
function eventsNote(events: AlertEvent[], lakeCache: boolean): string {
  if (lakeCache && events.includes('cache_ready') && events.includes('success')) return 'Two notifications for a run that goes well: one when the cache is complete and checked, one when it has been delivered.';
  if (lakeCache && events.includes('cache_ready')) return 'One notification when the cache is complete and checked, before anything is delivered.';
  return '';
}

/** When the run finishes: flag it in the app, and optionally notify Cribl notification targets. */
export default function RunAlertPanel({ events, setEvents, lakeCache, stageMessages, setStageMessages, notify, setNotify, legacySend, sample, cadence, setCadence }: Props) {
  const cad = progressCadence(cadence);
  const shown = ALERT_EVENT_ORDER.filter((e) => e !== 'cache_ready' || lakeCache);
  const active = events.filter((e) => shown.includes(e));
  const on = active.length > 0;
  const toggle = (e: AlertEvent, v: boolean) => setEvents(v ? [...events.filter((x) => x !== e), e] : events.filter((x) => x !== e));
  const [targets, setTargets] = useState<NotificationTarget[]>();
  const [error, setError] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [tests, setTests] = useState<Record<string, { busy?: boolean; ok?: string; error?: string }>>({});

  /** Cribl's Test Target: sends now and reports the delivery error, if any. */
  const sendTest = async (id: string, to: string) => {
    setTests((t) => ({ ...t, [id]: { busy: true } }));
    try {
      await api.testNotificationTarget(id, to);
      // Cribl answers OK for system_email even when email is turned off for the workspace (and sends
      // nothing), so look for Cribl's own "is disabled" warning before saying it worked.
      const off = id === SYSTEM_EMAIL_TARGET ? await targetTurnedOff(id) : false;
      if (off) throw new Error(`Cribl answered OK, but its log says ${id} is turned off for this workspace, so nothing is sent (a known Cribl issue). Pick another email target, or ask Cribl Support to turn ${id} on.`);
      setTests((t) => ({ ...t, [id]: { ok: id === SYSTEM_EMAIL_TARGET
        ? `Cribl answered OK and its log doesn't say ${id} is turned off. ${EMAIL_SPAM_TIP} If it is not there after about 10 minutes, open a Cribl Support case with your organization ID, the address and the time.`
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
    if (!on || targets) return;
    api.notificationTargets()
      .then((all) => setTargets(pickableTargets(all)))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [on, targets]);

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
      <div className="stack-xs" role="group" aria-label="Alert when">
        <Text variant="body-sm-normal" color="subtle">Tick any combination. Nothing ticked means no alert.</Text>
        <div className="alert-events">
          {shown.map((e) => (
            <Checkbox key={e} checked={active.includes(e)} onChange={(ev) => toggle(e, ev.target.checked)}>{alertEventLabel(e, lakeCache)}</Checkbox>
          ))}
        </div>
        {eventsNote(active, lakeCache) && <Text variant="body-sm-normal" color="subtle">{eventsNote(active, lakeCache)}</Text>}
        {active.includes('progress') && (
          <div className="stack-xs">
            <div className="field-pair">
              <NumberField
                label="Digest every this many jobs"
                min={PROGRESS_JOBS_RANGE[0]}
                max={PROGRESS_JOBS_RANGE[1]}
                value={cad.jobs}
                onChange={(v) => setCadence?.({ ...cad, progressEveryJobs: v, progressEveryMinutes: cad.minutes })}
              />
              <NumberField
                label="Or every this many minutes"
                min={PROGRESS_MINUTES_RANGE[0]}
                max={PROGRESS_MINUTES_RANGE[1]}
                value={cad.minutes}
                onChange={(v) => setCadence?.({ progressEveryJobs: cad.jobs, progressEveryMinutes: v })}
              />
            </div>
            <Text variant="body-sm-normal" color="subtle">
              {`One notification lists the jobs finished since the last one: every ${cad.jobs.toLocaleString('en-US')} ${cad.jobs === 1 ? 'job' : 'jobs'}, or every ${cad.minutes} minutes if at least one finished, whichever comes first, and never closer than ${PROGRESS_MIN_GAP_MS / 60_000} minutes apart. The finish alert covers the last jobs.${sample ? ` For this run's ${sample.chunks.toLocaleString('en-US')} chunks that is about ${progressDigestEstimate(sample.chunks, cadence).toLocaleString('en-US')} digests, more on a slow run.` : ''} Each digest is one saved search that the app deletes later.`}
            </Text>
          </div>
        )}
      </div>
      <div className="stack-xs">
        <Checkbox checked={stageMessages} onChange={(e) => setStageMessages(e.target.checked)}>Post a short System Message (the Cribl bell) at each stage</Checkbox>
        <Text variant="body-sm-normal" color="subtle">
          {stageMessages
            ? `One line each, at once: started, on hold in Stream, ${lakeCache ? 'cache ready to deliver, delivering, ' : ''}finished or failed. For example: "fw replay": cache ready, 30,000 events. Choose Deliver in Search Splitter.`
            : 'Off: the bell gets nothing unless System Messages is picked under Notify.'}
        </Text>
      </div>
      {on && (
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
                ? `Cribl notifies ${notify.length === 1 ? 'this target' : 'these targets'} ${ALERT_DELAY_TEXT} after the run finishes (not when it starts), with a one-line summary (email: a subject naming the run and a short body)${emails.length ? '. Email then takes its own time, often a few more minutes, so allow up to about 10 minutes before checking Spam' : ''}. Cribl also shows every alert in the bell${notify.some((n) => n.type === 'bulletin_message') && notify.length > 1 ? ', so System Messages is not sent separately' : ''}. Each alert creates a one-time saved search, search_splitter_alert_…, that the app deletes about 30 minutes later.`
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
      {sample && on && <AlertPreviewBox sample={sample} events={active} lakeCache={lakeCache} notify={notify} cadence={cadence} />}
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

/** What each ticked alert says: the line for the bell, Slack, Teams and webhooks, and the email subject and body. */
function AlertPreviewBox({ sample, events, lakeCache, notify, cadence }: { sample: NonNullable<Props['sample']>; events: AlertEvent[]; lakeCache: boolean; notify: NotifyTarget[]; cadence?: Props['cadence'] }) {
  const previews = alertPreviews(sample, events, lakeCache, cadence);
  const email = notify.some((t) => t.type === 'smtp' || t.id === SYSTEM_EMAIL_TARGET);
  const other = notify.filter((t) => t.type !== 'smtp' && t.id !== SYSTEM_EMAIL_TARGET);
  const where = [
    'the Runs page banner',
    'the Cribl bell',
    ...other.filter((t) => t.id !== SYSTEM_MESSAGES_TARGET).map((t) => t.id),
  ];
  return (
    <div className="stack-sm">
      <Text variant="body-sm-semibold">What the alerts say</Text>
      <Text variant="body-xs-normal" color="subtle">{`With this run's name and its ${sample.chunks.toLocaleString('en-US')} chunks. Sent ${ALERT_DELAY_TEXT} after the run finishes${email ? '; email can take a few minutes more' : ''}.`}</Text>
      {previews.map((p) => (
        <div key={p.event} className="panel stack-xs">
          <Text variant="body-sm-semibold">{alertEventLabel(p.event, lakeCache)}</Text>
          <Text variant="body-xs-normal" color="subtle">{`Message (${where.join(', ')}):`}</Text>
          <code className="mono">{p.text.message}</code>
          {email && (
            <>
              <Text variant="body-xs-normal" color="subtle">Email:</Text>
              <pre className="diff-view">{`Subject: ${p.text.subject}\n\n${p.text.body}`}</pre>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

/** Cribl logged "Email target <id> is disabled, its notifications will not be sent" in the last day. */
async function targetTurnedOff(id: string): Promise<boolean> {
  try {
    const now = Math.floor(Date.now() / 1000);
    const { rows } = await api.runAndWait(`dataset="cribl_internal_logs" "${DISABLED_TEXT}" | where message contains "target ${id} is disabled" | summarize n=count()`, now - DISABLED_LOOKBACK_S, now, 1, 30_000);
    return Number(rows[0]?.n ?? 0) > 0;
  } catch {
    return false; // can't read the log: say nothing either way
  }
}
