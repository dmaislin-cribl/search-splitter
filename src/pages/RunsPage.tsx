import {
  Alert,
  BooleanPillter,
  Breadcrumb,
  Breadcrumbs,
  Button,
  ButtonLink,
  Card,
  Checkbox,
  EMPTY_CELL_PLACEHOLDER,
  EmptyState,
  FilterToolbar,
  Link,
  Modal,
  PageHeader,
  Pill,
  Table,
  Text,
  Toast,
  defineColumns,
  Spinner,
  IconButton,
} from '@capra/core';
import { BellOutlined, Copy, Database, Lakehouse, PartitionOutlined, Plus, Search, Stream, Trash, Upload } from '@capra/icons';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Selection } from 'react-aria-components';
import { useNavigate } from 'react-router-dom';
import type { RunStatus, RunSummary } from '../../shared/types';
import { EnginePill, Metric, RunProgress, RunStatusPill } from '../components/common';
import EngineBanner from '../components/EngineBanner';
import RunTotals from '../components/RunTotals';
import { sendCommand } from '../lib/actions';
import { api, store } from '../lib/clients';
import { currentUserKey } from '../lib/env';
import { fmtAgo, fmtNum, fmtTime } from '../lib/format';
import { useRuns } from '../lib/hooks';
import { TEMPLATES, runAgainState, type TemplateId } from '../lib/templates';
import { DELIVERY_GUIDE } from '../../shared/deliveryGuide';
import HelpTip, { WithHelp } from '../components/HelpTip';
import { confirmWarning } from '../lib/confirm';

const FINISHED_RUN = new Set<RunStatus>(['completed', 'completed_with_errors', 'failed', 'canceled']);

type Row = {
  id: string;
  name: string;
  status: RunStatus;
  engine: 'backend' | 'browser';
  delivery: string;
  range: string;
  chunks: string;
  progress: number;
  events: string;
  created: string;
  done: number;
  total: number;
  failed: number;
  hold?: string;
};

const DELIVERY: Record<string, string> = { search: 'Search only', direct: 'Direct to Stream', lake: 'Lake cache', export: 'Export to dataset' };

const ICONS: Partial<Record<TemplateId, ReactNode>> = {
  backfill: <Stream />,
  stage: <Database />,
  migrate: <Lakehouse />,
  splunk: <Upload />,
  repartition: <PartitionOutlined />,
  'export-lake': <Upload />,
  summarize: <Search />,
  search: <Search />,
};

type Filter = 'all' | 'active' | 'paused' | 'attention' | 'ready' | 'done';
const FILTERS: { id: Filter; label: string; test: (s: RunSummary) => boolean }[] = [
  { id: 'all', label: 'All runs', test: () => true },
  { id: 'active', label: 'Running', test: (s) => s.status === 'running' },
  { id: 'paused', label: 'Paused', test: (s) => s.status === 'paused' },
  { id: 'attention', label: 'Needs attention', test: (s) => s.status === 'completed_with_errors' || s.status === 'failed' || (s.status === 'running' && (s.failed > 0 || !!s.streamHold?.length)) || !!s.streamCleanup?.length },
  { id: 'ready', label: 'Ready to send', test: (s) => s.status === 'waiting_to_send' },
  { id: 'done', label: 'Completed', test: (s) => s.status === 'completed' || s.status === 'canceled' },
];

const columns = defineColumns<Row>([
  { id: 'name', label: 'Name', allowsHiding: false, allowsSorting: true, render: (v, r) => <Link href={`/runs/${r.id}`}>{String(v)}</Link> },
  { id: 'status', label: 'Status', render: (v, r) => (
    <div className="stack-xs">
      <RunStatusPill status={v as RunStatus} />
      {r.hold && <Pill variant="muted" appearance="warning" inline>{r.hold}</Pill>}
    </div>
  ) },
  { id: 'progress', label: 'Progress', render: (_v, r) => (
    <div className="stack-xs progress-cell">
      <RunProgress done={r.done} total={r.total} failed={r.failed} />
      <Text variant="body-sm-normal" color="subtle">{r.chunks}</Text>
    </div>
  ) },
  { id: 'engine', label: 'Engine', render: (v) => <EnginePill engine={v as Row['engine']} /> },
  { id: 'delivery', label: 'Delivery' },
  { id: 'range', label: 'Time range' },
  { id: 'events', label: 'Events' },
  { id: 'created', label: 'Updated' },
]);

export default function RunsPage() {
  const navigate = useNavigate();
  const { data, error, loading, refresh } = useRuns();
  const [filter, setFilter] = useState<Filter>('all');
  const [text, setText] = useState('');
  const [selected, setSelected] = useState<Selection>(new Set());
  const [deleting, setDeleting] = useState<RunSummary[]>();
  const [dismissed, setDismissed] = useState<string[]>();
  useEffect(() => {
    void currentUserKey().then((u) => store.userPrefs(u)).then((p) => setDismissed(p.dismissedAlerts ?? []), () => setDismissed([]));
  }, []);
  const dismiss = async (ids: string[]) => {
    const u = await currentUserKey();
    const next = [...new Set([...(dismissed ?? []), ...ids])].slice(-200);
    setDismissed(next);
    // Never save over prefs that couldn't be read: then the dismissal lasts until the page reloads.
    try {
      const p = await store.userPrefs(u);
      await store.saveUserPrefs(u, { ...p, dismissedAlerts: next });
    } catch {
      /* not saved */
    }
  };

  const all = useMemo(() => data ?? [], [data]);
  const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f.id, all.filter(f.test).length])) as Record<Filter, number>, [all]);
  const moved = useMemo(() => all.reduce((s, r) => s + (r.events ?? 0), 0), [all]);
  const serverSide = all.filter((s) => s.status === 'running' && s.engine === 'backend').length;
  const chunksLeft = all.filter((s) => s.status === 'running').reduce((n, s) => n + (s.total - s.done), 0);

  const rows: Row[] = useMemo(() => {
    const t = text.trim().toLowerCase();
    const test = FILTERS.find((f) => f.id === filter)!.test;
    return all
      .filter((s) => test(s) && (!t || `${s.name} ${s.datasetId ?? ''} ${DELIVERY[s.delivery]}`.toLowerCase().includes(t)))
      .map((s) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        engine: s.engine,
        delivery: DELIVERY[s.delivery] ?? s.delivery,
        range: `${fmtTime(s.earliest, s.timeZone)} → ${fmtTime(s.latest, s.timeZone)}${s.timeZone === 'utc' ? ' UTC' : ''}`,
        chunks: `${fmtNum(s.done)} of ${fmtNum(s.total)} · ${s.chunkLabel}`,
        progress: s.total ? s.done / s.total : 0,
        events: s.events === undefined ? EMPTY_CELL_PLACEHOLDER : fmtNum(s.events),
        created: fmtAgo(s.updatedAt),
        done: s.done,
        total: s.total,
        failed: s.failed,
        hold: s.streamHold?.length ? (s.streamHold.some((h) => h.awaiting === 'commit') ? 'On hold: commit and deploy in Stream' : 'On hold: deploy in Stream') : s.streamCleanup?.length ? 'Cleanup: commit and deploy in Stream' : undefined,
      }));
  }, [all, filter, text]);

  async function runAgain(id: string) {
    const run = await store.getRun(id);
    if (run) navigate('/runs/new', { state: runAgainState(run) });
  }

  async function stop(id: string, name: string) {
    confirmWarning({
      title: `Stop "${name}"?`,
      content: 'Running searches are canceled and waiting chunks are skipped. You can retry the unfinished chunks later.',
      confirmButtonText: 'Stop run',
      onConfirm: async () => {
        const run = await store.getRun(id);
        if (!run) return;
        await sendCommand(run, 'stop').then(() => Toast.success('Stop requested.'), (e) => Toast.error(`Could not stop: ${e instanceof Error ? e.message : String(e)}`));
        await refresh();
      },
    });
  }

  /** Send the finish alert again, with the run's results, to its targets (the engine sends it). */
  async function resend(id: string, name: string) {
    const run = await store.getRun(id);
    const targets = run?.config.alert?.notify ?? [];
    if (!run || !targets.length) {
      Toast.error(`"${name}" has no alert targets to send to. Run again to pick some.`);
      return;
    }
    confirmWarning({
      title: `Send the alert for "${name}" again?`,
      content: `The app sends the run's finish alert, with its results as they are now (outcome, chunks, events and delivery), to ${targets.map((t) => (t.to ? `${t.id} (${t.to})` : t.id)).join(', ')}. Cribl sends it about 1 to 3 minutes later, and the run's Activity says when Cribl sent it.`,
      confirmButtonText: 'Send alert',
      onConfirm: async () => {
        await sendCommand(run, 'resendAlert').then(() => Toast.success('Alert queued. Cribl sends it in 1 to 3 minutes.'), (e) => Toast.error(`Could not send the alert: ${e instanceof Error ? e.message : String(e)}`));
        await refresh();
      },
    });
  }
  const canResend = (id: string) => { const r = all.find((x) => x.id === id); return !!r && FINISHED_RUN.has(r.status) && !!(r.alertTargets?.length || (r.alertTargets === undefined && r.alertOn?.length)); };

  const selectedRuns = (): RunSummary[] => {
    const ids = selected === 'all' ? new Set(rows.map((r) => r.id)) : new Set([...selected].map(String));
    return all.filter((r) => ids.has(r.id));
  };
  const isActive = (r: Pick<RunSummary, 'status'>) => r.status === 'running' || r.status === 'waiting_to_send';

  const start = (id: TemplateId) => navigate('/runs/new', { state: { template: id } });
  const migrate = () => navigate('/runs/new', { state: { migrate: true } });

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb>Runs</Breadcrumb></Breadcrumbs>}
        actions={<div className="row-tight"><HelpTip placement="bottom" label="Runs" text="Every run the app has started. A run splits one query over a long time range into chunks and runs them on Cribl. Open one to follow it, or start a new one." /><ButtonLink href="/runs/new" variant="primary" leadingIcon={Plus}>New run</ButtonLink></div>}
      />
      {deleting && (
        <DeleteRunsModal
          runs={deleting}
          onClose={() => setDeleting(undefined)}
          onDone={() => { setSelected(new Set()); setDeleting(undefined); void refresh(); }}
        />
      )}
      <div className="content">
        <div className="span-12"><EngineBanner /></div>
        {error && <div className="span-12"><Alert appearance="danger" title="Could not load runs">{error}</Alert></div>}
        {(() => {
          const weekAgo = Date.now() - 7 * 86_400_000;
          const alerts = dismissed
            ? all.filter((r) => r.alertOn?.length && (r.finishedAt ?? 0) > weekAgo && !dismissed.includes(r.id) && (r.status === 'failed' || r.status === 'completed_with_errors' ? r.alertOn.includes('failure') : r.status === 'completed' && r.alertOn.includes('success')))
            : [];
          if (!alerts.length) return null;
          const bad = alerts.filter((r) => r.status !== 'completed');
          return (
            <div className="span-12">
              <Alert appearance={bad.length ? 'danger' : 'success'} title={bad.length ? `${bad.length} ${bad.length === 1 ? 'run' : 'runs'} with alerts did not finish cleanly` : `${alerts.length} ${alerts.length === 1 ? 'run' : 'runs'} with alerts finished`}
                action={{ label: 'Dismiss', onClick: () => void dismiss(alerts.map((r) => r.id)) }}>
                <ul className="tight-list">
                  {alerts.slice(0, 5).map((r) => (
                    <li key={r.id}><Link href={`/runs/${r.id}`}>{r.name}</Link>{`: ${r.status.replaceAll('_', ' ')}, ${r.done} of ${r.total} chunks${r.failed ? `, ${r.failed} failed` : ''}${r.finishedAt ? `, ${fmtAgo(r.finishedAt)}` : ''}`}</li>
                  ))}
                  {alerts.length > 5 && <li>{`And ${alerts.length - 5} more.`}</li>}
                </ul>
              </Alert>
            </div>
          );
        })()}

        {all.length > 0 && (
          <>
            <div className="span-3">
              <Metric help="Runs with chunks still going. They run on Cribl, so they keep going when you close the app. Several runs can go at once." label="Running now" value={fmtNum(counts.active)} hint={counts.active ? `${fmtNum(chunksLeft)} chunks left · ${serverSide} server-side` : 'Nothing running'} />
            </div>
            <div className="span-3">
              <Metric help="Runs with failed chunks or a failed step. Open one and choose Retry unfinished or Retry failed now." label="Needs attention" value={fmtNum(counts.attention)} hint={counts.attention ? 'Failed chunks or steps, including running runs' : 'All clear'}
                action={counts.attention ? <Button size="sm" variant="tertiary" onClick={() => setFilter('attention')}>Show</Button> : undefined} />
            </div>
            <div className="span-3">
              <Metric help="Lake cache runs whose cache is filled and verified. Nothing is delivered until you choose Deliver on the run (Send to Stream on older runs)." label="Ready to send" value={fmtNum(counts.ready)} hint={counts.ready ? 'Lake cache runs waiting for you' : 'Nothing waiting'}
                action={counts.ready ? <Button size="sm" variant="tertiary" onClick={() => setFilter('ready')}>Show</Button> : undefined} />
            </div>
            <div className="span-3"><Metric help="Events delivered or written by all runs, as counted from Cribl Search job results." label="Events moved" value={fmtNum(moved)} hint={`Across ${fmtNum(all.length)} runs`} /></div>
            <RunTotals runs={all} />
          </>
        )}

        {all.length === 0 && !loading ? (
          <div className="span-12 stack-lg">
            <EmptyState size="lg" illustration="EmptySuitcase" title="Move more data than one search allows"
              description="Pick what you want to do. The app splits the time range into chunks, runs them in parallel, retries failures, and keeps going after you close the browser." />
            <div className="goal-grid">
              {TEMPLATES.filter((t) => !t.migrate).map((t) => (
                <Card key={t.id}>
                  <Card.Header>
                    <div className="row-tight"><span className="goal-icon" aria-hidden="true">{ICONS[t.id]}</span><Card.Title>{t.title}</Card.Title></div>
                    <Card.Description>{`${t.description} Uses ${DELIVERY_GUIDE[t.delivery].label}.`}</Card.Description>
                  </Card.Header>
                  <Card.Content>
                    <Button variant="secondary" onClick={() => start(t.id)}>Start</Button>
                  </Card.Content>
                </Card>
              ))}
              <Card>
                <Card.Header>
                  <div className="row-tight"><span className="goal-icon" aria-hidden="true"><Upload /></span><Card.Title>Migrate from another tool</Card.Title></div>
                  <Card.Description>Copy data out of Splunk, Exabeam, Grafana, Elastic, Datadog, Databricks, Cortex XSIAM or any API, chunk by chunk. The app sets up the connection for you. Uses Export to a dataset.</Card.Description>
                </Card.Header>
                <Card.Content>
                  <Button variant="secondary" onClick={migrate}>Start</Button>
                </Card.Content>
              </Card>
            </div>
          </div>
        ) : (
          <>
            <div className="span-12 row">
              <WithHelp label="Start from a goal" help="Each goal opens New run with the delivery already chosen. You still pick the query and time range."><Text variant="body-sm-semibold" color="subtle">Start</Text></WithHelp>
              {TEMPLATES.filter((t) => !t.migrate).map((t) => (
                <Button key={t.id} size="sm" variant="secondary" onClick={() => start(t.id)}>{t.title}</Button>
              ))}
            </div>
            <div className="span-12 row">
              <WithHelp label="Migrate from another tool" help="Copy data out of Splunk, Exabeam, Grafana, Elastic, Datadog, Databricks, Cortex XSIAM or any API. New run asks which tool next; the app sets up the Cribl connection for it, and you confirm first."><Button size="sm" variant="secondary" leadingIcon={Upload} onClick={migrate}>Migrate from another tool</Button></WithHelp>
            </div>
            <div className="span-12 stack-sm">
              <FilterToolbar
                selectedKeys={selected}
                renderBulkEditText={() => {
                  const sel = selectedRuns();
                  const busy = sel.filter(isActive).length;
                  return <Text>{`${fmtNum(sel.length)} of ${fmtNum(rows.length)} runs selected${busy ? ` · ${busy} still running and can't be deleted` : ''}`}</Text>;
                }}
                renderBulkEditActions={() => (
                  <div className="row-tight">
                    <Button size="sm" appearance="danger" leadingIcon={Trash} disabled={!selectedRuns().some((r) => !isActive(r))}
                      onClick={() => setDeleting(selectedRuns().filter((r) => !isActive(r)))}>
                      Delete runs
                    </Button>
                    <Button size="sm" variant="tertiary" onClick={() => setSelected(new Set())}>Cancel</Button>
                  </div>
                )}
                filterInputProps={{ label: 'Filter runs', placeholder: 'Filter runs', value: text, onChange: setText }}
                renderActions={() => (
                  <div className="row-tight">
                    {FILTERS.filter((f) => f.id === 'all' || counts[f.id] > 0).map((f) => (
                      <BooleanPillter key={f.id} label={`${f.label} (${fmtNum(counts[f.id])})`} checked={filter === f.id} onPress={() => setFilter(f.id)} />
                    ))}
                  </div>
                )}
              />
              {loading && !data ? (
                <Spinner title="Loading" />
              ) : (
                <Table
                  aria-label="Runs"
                  columns={columns}
                  visibleColumns={['name', 'status', 'progress', 'engine', 'delivery', 'range', 'events', 'created']}
                  items={rows}
                  selectionMode="multiple"
                  selectedKeys={selected}
                  onSelectionChange={setSelected}
                  density="compact"
                  renderActionColumn={(r) => (
                    <div className="row-tight nowrap">
                      <Button size="sm" variant="tertiary" leadingIcon={Copy} onClick={() => void runAgain(r.id)}>Run again</Button>
                      {r.status === 'running' && <Button size="sm" variant="tertiary" onClick={() => void stop(r.id, r.name)}>Stop</Button>}
                      {canResend(r.id) && <Button size="sm" variant="tertiary" leadingIcon={BellOutlined} aria-label={`Send the alert for ${r.name} again`} onClick={() => void resend(r.id, r.name)}>Send alert</Button>}
                      {isActive(r) ? (
                        <IconButton size="sm" variant="tertiary" icon={Trash} aria-label={`Stop ${r.name} before deleting it`} disabled />
                      ) : (
                        <IconButton size="sm" variant="tertiary" appearance="danger" icon={Trash} aria-label={`Delete ${r.name}`} onClick={() => setDeleting(all.filter((x) => x.id === r.id))} />
                      )}
                    </div>
                  )}
                />
              )}
              {!loading && !rows.length && <Text color="subtle">No runs match these filters.</Text>}
            </div>
          </>
        )}
      </div>
    </>
  );
}

/** Search job IDs a run created (latest attempt of each chunk, plus Lake verify/send jobs). */
function runJobIds(run: { chunks: { jobId?: string; lastJobId?: string }[]; cache?: { verifyJobId?: string; sendJobId?: string } }): string[] {
  return [...new Set([...run.chunks.flatMap((c) => [c.jobId, c.lastJobId]), run.cache?.verifyJobId, run.cache?.sendJobId].filter((x): x is string => !!x))];
}

function DeleteRunsModal({ runs, onClose, onDone }: { runs: RunSummary[]; onClose: () => void; onDone: () => void }) {
  const [alsoJobs, setAlsoJobs] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string>();
  const names = runs.slice(0, 8).map((r) => `"${r.name}"`).join(', ') + (runs.length > 8 ? ` and ${runs.length - 8} more` : '');

  async function go() {
    setBusy(true);
    let deleted = 0;
    let jobs = 0;
    const failures: string[] = [];
    for (const [i, r] of runs.entries()) {
      setProgress(`Deleting ${i + 1} of ${runs.length}…`);
      try {
        const full = await store.getRun(r.id);
        // Re-check: a run may have been retried since the list was loaded.
        if (full && (full.status === 'running' || full.status === 'waiting_to_send')) {
          failures.push(`"${r.name}" is running again`);
          continue;
        }
        if (alsoJobs && full) {
          for (const id of runJobIds(full)) {
            try {
              await api.deleteJob(id);
              jobs++;
            } catch {
              /* search history may already have expired it */
            }
          }
        }
        await store.deleteRun(r.id);
        deleted++;
      } catch (e) {
        failures.push(`"${r.name}": ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    setBusy(false);
    if (deleted) Toast.success(`Deleted ${deleted} ${deleted === 1 ? 'run' : 'runs'}${alsoJobs ? ` and ${jobs} search ${jobs === 1 ? 'job' : 'jobs'}` : ''}.`);
    if (failures.length) Toast.error(`Not deleted: ${failures.join('; ')}`);
    onDone();
  }

  return (
    <Modal
      isOpen
      size="md"
      title={runs.length === 1 ? 'Delete this run?' : `Delete ${runs.length} runs?`}
      onClose={onClose}
      onIsOpenChange={(o) => !o && !busy && onClose()}
      footer={
        <Modal.FooterActions>
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button appearance="danger" onClick={() => void go()} pending={busy}>{runs.length === 1 ? 'Delete run' : `Delete ${runs.length} runs`}</Button>
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        <Text>{`${names} will be removed from the app: their chunks, activity and results summary. Data they already wrote to Lake, Lakehouse or Stream is not touched, and Lake cache datasets stay listed under Cache datasets.`}</Text>
        <Checkbox checked={alsoJobs} onChange={(e) => setAlsoJobs(e.target.checked)}>
          Also delete their search jobs from Cribl Search history (the last attempt of each chunk)
        </Checkbox>
        {progress && <Text variant="body-sm-normal" color="subtle">{progress}</Text>}
      </div>
    </Modal>
  );
}
