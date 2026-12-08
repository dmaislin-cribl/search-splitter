import {
  Alert,
  Breadcrumb,
  Breadcrumbs,
  Button,
  EmptyState,
  IconButton,
  Link,
  Modal,
  PageHeader,
  Pill,
  Spinner,
  Switch,
  Table,
  Text,
  Toast,
  defineColumns,
} from '@capra/core';
import { Plus, Reload, Trash } from '@capra/icons';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { describeSchedule, periodSeconds, type Schedule } from '../../shared/schedules';
import HelpTip from '../components/HelpTip';
import ScheduleModal from '../components/ScheduleModal';
import { useAppState } from '../lib/hooks';
import { store } from '../lib/clients';
import { fmtTime } from '../lib/format';
import { confirmDanger } from '../lib/confirm';

type Row = {
  id: string;
  name: string;
  when: string;
  next: string;
  last: string;
  status: 'On' | 'Off' | 'Done' | 'Turned off after an error';
  runs: number;
  s: Schedule;
};

const STATUS_APPEARANCE: Record<Row['status'], 'success' | 'default' | 'info' | 'danger'> = {
  On: 'success',
  Off: 'default',
  Done: 'info',
  'Turned off after an error': 'danger',
};

function toRow(s: Schedule): Row {
  const tz = s.config.timeZone;
  return {
    id: s.id,
    name: s.name,
    when: describeSchedule(s),
    next: s.enabled && s.nextAt ? fmtTime(s.nextAt, tz).slice(0, 16) : '—',
    last: s.lastAt ? fmtTime(s.lastAt, tz).slice(0, 16) : 'Not started yet',
    status: s.lastError && !s.enabled ? 'Turned off after an error' : s.enabled ? 'On' : s.nextAt === undefined ? 'Done' : 'Off',
    runs: s.runIds.length,
    s,
  };
}

/** Missed starts a repeat schedule would catch up if it were turned on now. */
function missedStarts(s: Schedule, nowSec: number): number {
  const p = periodSeconds(s);
  if (s.mode !== 'repeat' || !p || s.nextAt === undefined || s.nextAt > nowSec) return 0;
  return Math.floor((nowSec - s.nextAt) / p) + 1;
}

/**
 * Schedules page: every scheduled run, when it starts next, and what it last started. Turn a
 * schedule on or off, open its settings in New run, or delete it (runs it already started stay).
 */
export default function SchedulesPage() {
  const navigate = useNavigate();
  const [rows, setRows] = useState<Row[]>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [resume, setResume] = useState<{ s: Schedule; missed: number }>();
  const [edit, setEdit] = useState<Schedule>();
  const { settings } = useAppState();

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      setRows((await store.schedules()).map(toRow));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);

  async function save(next: Schedule, prev: Schedule, message: string) {
    try {
      await store.saveSchedule({ ...next, updatedAt: Date.now() }, prev);
      Toast.success(message);
    } catch (e) {
      Toast.error(`Could not update "${prev.name}": ${e instanceof Error ? e.message : String(e)}`);
    }
    await load();
  }

  function toggle(s: Schedule, on: boolean) {
    if (!on) return void save({ ...s, enabled: false }, s, `"${s.name}" is off. Runs it already started keep going.`);
    const missed = missedStarts(s, Date.now() / 1000);
    if (missed > 0) return setResume({ s, missed });
    void save({ ...s, enabled: true, lastError: undefined }, s, `"${s.name}" is on.`);
  }

  function resumeWith(catchUp: boolean) {
    if (!resume) return;
    const { s, missed } = resume;
    const p = periodSeconds(s);
    const nextAt = catchUp ? s.nextAt : (s.nextAt ?? 0) + missed * p;
    setResume(undefined);
    void save(
      { ...s, enabled: true, lastError: undefined, nextAt },
      s,
      catchUp ? `"${s.name}" is on and catches up ${missed} missed ${missed === 1 ? 'run' : 'runs'}, one a minute.` : `"${s.name}" is on. The next run starts ${fmtTime(nextAt!, s.config.timeZone).slice(0, 16)}.`,
    );
  }

  const remove = (s: Schedule) =>
    confirmDanger({
      title: `Delete schedule "${s.name}"?`,
      content: `No more runs start from it. The ${s.runIds.length} ${s.runIds.length === 1 ? 'run' : 'runs'} it already started, and any events they sent, are not touched. This can't be undone.`,
      confirmButtonText: 'Delete schedule',
      onConfirm: async () => {
        try {
          await store.deleteSchedule(s.id);
          Toast.success(`Deleted schedule "${s.name}".`);
        } catch (e) {
          Toast.error(`Could not delete "${s.name}": ${e instanceof Error ? e.message : String(e)}`);
        }
        await load();
      },
    });

  const columns = defineColumns<Row>([
    { id: 'name', label: 'Schedule', allowsHiding: false },
    { id: 'when', label: 'Repeats' },
    { id: 'status', label: 'Status', render: (v) => <Pill appearance={STATUS_APPEARANCE[v as Row['status']]}>{String(v)}</Pill> },
    { id: 'next', label: 'Next start' },
    {
      id: 'last',
      label: 'Last start',
      render: (v, r) => (r.s.lastRunId ? <Link href={`/runs/${r.s.lastRunId}`}>{String(v)}</Link> : String(v)),
    },
    { id: 'runs', label: 'Runs started' },
  ]);

  const errored = rows?.filter((r) => r.s.lastError && !r.s.enabled) ?? [];

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb>Schedules</Breadcrumb></Breadcrumbs>}
        actions={
          <div className="row-tight">
            <HelpTip placement="bottom" label="Schedules" text="Each schedule starts a run on Cribl at a set time, once or on repeat. Create one from New run with Schedule…. A repeating schedule covers the period that just ended each time, so the destination gets every event once." />
            <IconButton icon={Reload} aria-label="Refresh" variant="tertiary" onClick={() => void load()} />
            <Button variant="primary" leadingIcon={Plus} onClick={() => navigate('/runs/new')}>New schedule</Button>
          </div>
        }
      />
      <div className="content">
        <div className="span-12">
          <Text variant="body-sm-normal" color="subtle">
            Cribl checks for due schedules every minute and starts each as an ordinary run, so the browser can be closed. You can have as many schedules as you like, each with its own query, datasets and destination. To create one, set up the run in New run and choose Schedule….
          </Text>
        </div>
        {error && <div className="span-12"><Alert appearance="danger" title="Could not list schedules">{error}</Alert></div>}
        {errored.map((r) => (
          <div className="span-12" key={r.id}>
            <Alert appearance="danger" layout="inline" title={`"${r.name}" was turned off`}>{r.s.lastError}</Alert>
          </div>
        ))}
        <div className="span-12 stack-sm">
          {!rows && loading ? (
            <Spinner title="Loading schedules" />
          ) : rows && rows.length === 0 ? (
            <EmptyState
              illustration="EmptyFolder"
              title="No schedules yet"
              description="Set up a run in New run, then choose Schedule… to start it later or repeat it every few hours, days or weeks."
            />
          ) : rows ? (
            <Table
              aria-label="Schedules"
              columns={columns}
              items={rows}
              visibleColumns={['name', 'when', 'status', 'next', 'last', 'runs']}
              density="compact"
              renderActionColumn={(r) => (
                <div className="row-tight">
                  <Switch
                    size="sm"
                    aria-label={`Turn "${r.name}" ${r.s.enabled ? 'off' : 'on'}`}
                    checked={r.s.enabled}
                    disabled={!r.s.enabled && r.s.nextAt === undefined}
                    onChange={(e) => toggle(r.s, e.target.checked)}
                  />
                  <Button size="sm" variant="tertiary" onClick={() => setEdit(r.s)}>Edit</Button>
                  <Button size="sm" variant="tertiary" onClick={() => navigate('/runs/new', { state: { from: r.s.config, scheduleId: r.s.id } })}>Edit run settings</Button>
                  <IconButton icon={Trash} size="sm" variant="tertiary" aria-label={`Delete schedule ${r.name}`} onClick={() => remove(r.s)} />
                </div>
              )}
            />
          ) : null}
        </div>
      </div>
      {edit && (
        <ScheduleModal
          isOpen
          onClose={() => setEdit(undefined)}
          config={edit.config}
          settings={settings}
          blockers={[]}
          existing={edit}
          onSaved={() => { setEdit(undefined); void load(); }}
        />
      )}
      <Modal
        isOpen={!!resume}
        size="sm"
        title={resume ? `Turn "${resume.s.name}" back on` : ''}
        onIsOpenChange={(o) => !o && setResume(undefined)}
        onClose={() => setResume(undefined)}
        footer={
          <Modal.FooterActions>
            <Button variant="tertiary" onClick={() => setResume(undefined)}>Cancel</Button>
            <Button variant="secondary" onClick={() => resumeWith(false)}>Skip them</Button>
            <Button variant="primary" onClick={() => resumeWith(true)}>Catch up</Button>
          </Modal.FooterActions>
        }
      >
        {resume && (
          <Text>
            {`${resume.missed} ${resume.missed === 1 ? 'start was' : 'starts were'} missed while it was off. Catch up starts one run a minute for each missed period, so the destination has no gap. Skip them to leave the gap and start from the next period.`}
          </Text>
        )}
      </Modal>
    </>
  );
}
