import { Checkbox, NumberField, Text } from '@capra/core';
import AlertTargetsPicker from './AlertTargetsPicker';
import { PROGRESS_JOBS_RANGE, PROGRESS_MINUTES_RANGE, PROGRESS_MIN_GAP_MS, progressCadence, progressDigestEstimate, ALERT_DELAY_TEXT, ALERT_EVENT_ORDER, alertEventLabel, alertPreviews, alertFor, SYSTEM_EMAIL_TARGET, SYSTEM_MESSAGES_TARGET } from '../../shared/notify';
import type { AlertEvent, NotifyTarget, RunAlert, RunConfig } from '../../shared/types';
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
      {on && <AlertTargetsPicker notify={notify} setNotify={setNotify} legacySend={legacySend} />}
      {sample && on && <AlertPreviewBox sample={sample} events={active} lakeCache={lakeCache} notify={notify} cadence={cadence} />}
    </div>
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
