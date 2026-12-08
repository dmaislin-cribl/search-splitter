import { Alert, Button, Checkbox, Modal, NumberField, Radio, RadioGroup, SelectField, Text, TextField, Toast, type Key } from '@capra/core';
import { ALERT_EVENT_ORDER, alertEventLabel, alertEvents, alertFor, describeTarget } from '../../shared/notify';
import { useEffect, useMemo, useState } from 'react';
import { countChunks } from '../../shared/chunking';
import { MAX_STAGGER_MINUTES, schedulesAtSameTime } from '../../shared/stagger';
import { CONTINUE_MAX_PERIODS, describeSchedule, newScheduleId, validateSchedule, windowFor, type RepeatUnit, type Schedule } from '../../shared/schedules';
import type { AlertEvent, RunConfig, Settings, TimeZoneMode } from '../../shared/types';
import { store } from '../lib/clients';
import { currentUser } from '../lib/env';
import { fmtNum, fmtTime, fromInputValue, toInputValue, tzLabel } from '../lib/format';
import HelpTip from './HelpTip';

const UNITS = [
  { id: 'hours', label: 'Hours' },
  { id: 'days', label: 'Days' },
  { id: 'weeks', label: 'Weeks' },
];

interface Props {
  isOpen: boolean;
  onClose: () => void;
  /** The run New run would start now. */
  config: RunConfig;
  settings: Settings;
  /** Problems with the run itself that aren't about its time range. */
  blockers: string[];
  onSaved: (s: Schedule) => void;
  /** Edit this schedule in place instead of creating a new one. */
  existing?: Schedule;
}

/** Next whole hour from now, a sensible first start. */
function nextHour(): number {
  return Math.ceil(Date.now() / 3_600_000) * 3600;
}

/**
 * Saves New run's settings as a schedule. "Once" starts that exact run later. "Repeat" starts a
 * run every N hours/days/weeks over the period that just ended, so data keeps flowing to the same
 * destination with no gaps between runs.
 */
export default function ScheduleModal({ isOpen, onClose, config: runConfig, settings, blockers, onSaved, existing }: Props) {
  const tz: TimeZoneMode = runConfig.timeZone;
  const [name, setName] = useState(existing?.name ?? runConfig.name);
  const [mode, setMode] = useState<Schedule['mode']>(existing?.mode ?? 'repeat');
  const [startText, setStartText] = useState(toInputValue(existing?.nextAt ?? existing?.startAt ?? nextHour(), tz));
  const [amount, setAmount] = useState(existing?.every?.amount ?? 1);
  const [unit, setUnit] = useState<RepeatUnit>(existing?.every?.unit ?? 'days');
  const [lagMin, setLagMin] = useState(existing?.lagSeconds !== undefined ? existing.lagSeconds / 60 : 15);
  const lakeCache = runConfig.delivery === 'lake';
  const [alertEvs, setAlertEvs] = useState<AlertEvent[]>(alertEvents(runConfig.alert));
  const [jitterMin, setJitterMin] = useState(existing?.jitterMinutes ?? 0);
  const [continueGood, setContinueGood] = useState(!!existing?.continueFromLastGood);
  const [others, setOthers] = useState<Schedule[]>([]);
  const config: RunConfig = useMemo(
    // Keeps the targets chosen in New run; only what to alert on is set here.
    () => ({ ...runConfig, alert: alertFor(alertEvs, lakeCache, runConfig.alert?.notify ?? [], runConfig.alert?.send, runConfig.alert) }),
    [runConfig, alertEvs, lakeCache],
  );
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setName(existing?.name ?? runConfig.name);
    setMode(existing?.mode ?? 'repeat');
    setStartText(toInputValue(existing?.nextAt ?? existing?.startAt ?? nextHour(), tz));
    setAmount(existing?.every?.amount ?? 1);
    setUnit(existing?.every?.unit ?? 'days');
    setLagMin(existing?.lagSeconds !== undefined ? existing.lagSeconds / 60 : 15);
    setAlertEvs(alertEvents(runConfig.alert));
    setJitterMin(existing?.jitterMinutes ?? 0);
    setContinueGood(!!existing?.continueFromLastGood);
    setSubmitted(false);
    store.schedules().then(setOthers, () => setOthers([]));
  }, [isOpen, existing, runConfig.name, runConfig.alert, tz]);

  const startAt = fromInputValue(startText, tz) ?? 0;
  const draft: Schedule = useMemo(
    () => ({
      id: '',
      name,
      enabled: true,
      mode,
      config,
      startAt,
      nextAt: startAt,
      every: mode === 'repeat' ? { amount, unit } : undefined,
      lagSeconds: mode === 'repeat' ? Math.max(0, lagMin) * 60 : undefined,
      jitterMinutes: jitterMin > 0 ? jitterMin : undefined,
      continueFromLastGood: mode === 'repeat' && continueGood ? true : undefined,
      runIds: [],
      createdAt: 0,
      updatedAt: 0,
    }),
    [name, mode, config, startAt, amount, unit, lagMin, jitterMin, continueGood],
  );
  const sameTime = startAt ? schedulesAtSameTime(others, startAt, existing?.id) : [];
  const problems = useMemo(() => [...blockers, ...validateSchedule(draft, settings)], [blockers, draft, settings]);
  const first = startAt ? windowFor(draft, startAt) : undefined;
  const chunksEach = first ? countChunks(first.earliest, first.latest, config.chunkSeconds) : 0;

  async function save() {
    setSubmitted(true);
    if (problems.length) return;
    setSaving(true);
    try {
      const now = Date.now();
      if (existing) {
        // Keep its history; the next start becomes the time shown in the form.
        const s: Schedule = { ...existing, ...draft, id: existing.id, name: name.trim(), enabled: existing.enabled || !!existing.lastError, lastError: undefined, runIds: existing.runIds, createdAt: existing.createdAt, createdBy: existing.createdBy, lastAt: existing.lastAt, lastRunId: existing.lastRunId, startAt: existing.lastAt ? existing.startAt : startAt, nextAt: startAt, updatedAt: now };
        await store.saveSchedule(s, existing);
        Toast.success(`Schedule "${s.name}" updated. Next start ${fmtTime(startAt, tz).slice(0, 16)}.`);
        onSaved(s);
        return;
      }
      const s: Schedule = { ...draft, name: name.trim(), id: newScheduleId(now), createdAt: now, updatedAt: now, createdBy: await currentUser() };
      await store.saveSchedule(s);
      Toast.success(`Schedule "${s.name}" saved. Cribl starts it at ${fmtTime(startAt, tz).slice(0, 16)}.`);
      onSaved(s);
    } catch (e) {
      Toast.error(`Could not save the schedule: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      size="md"
      title={existing ? `Edit schedule "${existing.name}"` : 'Schedule this run'}
      onIsOpenChange={(o) => !o && onClose()}
      onClose={onClose}
      footer={
        <Modal.FooterActions>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void save()} pending={saving}>{existing ? 'Save changes' : 'Save schedule'}</Button>
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        <TextField label="Schedule name" value={name} onChange={setName} required />
        <RadioGroup name="schedule-mode" aria-label="When" layout="vertical" value={mode} onChange={(e) => setMode(e.target.value as Schedule['mode'])}>
          <Radio value="once">{`Once: start this run (${fmtTime(config.earliest, tz).slice(0, 16)} to ${fmtTime(config.latest, tz).slice(0, 16)}) later`}</Radio>
          <Radio value="repeat">Repeat: keep sending new data on a cadence</Radio>
        </RadioGroup>
        <TextField label={`${mode === 'once' ? 'Start at' : existing ? 'Next start' : 'First start'} (${tzLabel(tz)})`} type="datetime-local" value={startText} onChange={setStartText} />
        <div className="row">
          <NumberField label="Spread start by up to (minutes)" min={0} max={MAX_STAGGER_MINUTES} value={jitterMin}
            onChange={(v) => setJitterMin(Number.isFinite(v) ? Math.min(MAX_STAGGER_MINUTES, Math.max(0, Math.round(v))) : 0)} />
          <HelpTip label="Spread start" text="Each start moves by a stable 0 to N minutes, so schedules due at the same time don't launch their searches together. The time range each run covers does not change. 0 starts on time." />
        </div>
        {sameTime.length > 0 && !jitterMin && (
          <Alert appearance="info" layout="inline" title={`${sameTime.length} other ${sameTime.length === 1 ? 'schedule starts' : 'schedules start'} at this time of day`}
            action={{ label: 'Spread by up to 10 minutes', onClick: () => setJitterMin(10) }}>
            {`${sameTime.slice(0, 3).join(', ')}${sameTime.length > 3 ? ` and ${sameTime.length - 3} more` : ''}. Starting together launches all their searches at once; a spread, or a different start time, avoids that.`}
          </Alert>
        )}
        {mode === 'repeat' && (
          <>
            <div className="row">
              <NumberField label="Repeat every" min={1} value={amount} onChange={(v) => setAmount(Number.isFinite(v) ? Math.max(1, Math.round(v)) : 1)} />
              <SelectField label="Unit" items={UNITS} value={unit} onChange={(k: Key | null) => k && setUnit(String(k) as RepeatUnit)} />
              <NumberField label="Wait for late data (minutes)" min={0} value={lagMin} onChange={(v) => setLagMin(Number.isFinite(v) ? Math.max(0, v) : 0)} />
              <HelpTip label="Wait for late data" text="Each run ends this long before it starts, so events that arrive a little late are already searchable. The next run picks up exactly where this one ended." />
            </div>
            <Alert appearance="info" layout="inline" title={describeSchedule(draft)}>
              {first
                ? `The first run starts ${fmtTime(startAt, tz).slice(0, 16)} and covers ${fmtTime(first.earliest, tz).slice(0, 16)} to ${fmtTime(first.latest, tz).slice(0, 16)} (${fmtNum(chunksEach)} ${chunksEach === 1 ? 'chunk' : 'chunks'} of ${config.chunkLabel}). Each later run covers the next ${amount} ${amount === 1 ? unit.slice(0, -1) : unit}, back to back, so nothing is missed or sent twice. If Cribl misses a start, it catches up one run a minute.`
                : 'Choose the first start.'}
            </Alert>
            <div className="row">
              <Checkbox checked={continueGood} onChange={(e) => setContinueGood(e.target.checked)}>Continue from the last good chunk</Checkbox>
              <HelpTip label="Continue from the last good chunk" text={`When a run ends without completing every chunk, the next run starts where its completed chunks stop, so the period it missed is searched again (at most ${CONTINUE_MAX_PERIODS} periods back). Chunks of that run after the first gap are searched again too, so their events can arrive twice. A Lake-cache run that did not complete is searched again in full.`} />
            </div>
            {continueGood && existing?.lastGood && (
              <Text variant="body-sm-normal" color="subtle">{`The last finished run was complete up to ${fmtTime(existing.lastGood.until, tz).slice(0, 16)}.`}</Text>
            )}
          </>
        )}
        <div className="stack-xs" role="group" aria-label="Alert">
          <Text variant="body-sm-semibold">Alert each run (any combination; none = no alert)</Text>
          <div className="alert-events">
            {ALERT_EVENT_ORDER.filter((e) => e !== 'cache_ready' || lakeCache).map((e) => (
              <Checkbox key={e} checked={alertEvs.includes(e)} onChange={(ev) => setAlertEvs(ev.target.checked ? [...alertEvs.filter((x) => x !== e), e] : alertEvs.filter((x) => x !== e))}>{alertEventLabel(e, lakeCache)}</Checkbox>
            ))}
          </div>
        </div>
        {!!config.alert && (
          <Text variant="body-sm-normal" color="subtle">{config.alert?.notify?.length ? `Alerts also go to ${config.alert.notify.map(describeTarget).join(', ')}, as set in New run.` : 'Alerts show on the Runs page. To notify Slack, email, PagerDuty, SNS or a webhook as well, choose notification targets under Alerts in New run.'}</Text>
        )}
        {existing && <Text variant="body-sm-normal" color="subtle">{`Editing keeps the schedule's history (${existing.runIds.length} ${existing.runIds.length === 1 ? 'run' : 'runs'} so far). The next start is the time above.`}</Text>}
        <Text variant="body-sm-normal" color="subtle">
          Scheduled runs start on Cribl (server-side) with the settings shown in New run, including the destination. They appear in Runs like any other run, and you can pause or stop each one there.
        </Text>
        {submitted && problems.length > 0 && (
          <Alert appearance="danger" layout="inline" title="Fix these before saving">
            <ul className="tight-list">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          </Alert>
        )}
      </div>
    </Modal>
  );
}
