import { confirmText } from '../../shared/alertConfirm';
import { waitProgress } from '../../shared/progress';
import { waitingToStart } from '../../shared/stagger';
import {
  Alert,
  BooleanPillter,
  Breadcrumb,
  Breadcrumbs,
  Button,
  Card,
  EMPTY_CELL_PLACEHOLDER,
  FilterToolbar,
  IconButton,
  Menu,
  Modal,
  PageHeader,
  Spinner,
  TabNav,
  Table,
  Text,
  Toast,
  defineColumns,
} from '@capra/core';
import { Copy, Download, Ellipsis, Pause, Play, Reload, Stream } from '@capra/icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { leafChunks } from '../../shared/chunking';
import { deliveryProgress, describeDestination, destinationCleanQuery, runDestinations } from '../../shared/deliver';
import { needsEngine } from '../../shared/store';
import type { Chunk, ChunkStatus, CommandType, Run } from '../../shared/types';
import { failureGroups, runStats, type Segment } from '../../shared/stats';
import RunTimeline from '../components/RunTimeline';
import RunQuery from '../components/RunQuery';
import LiveFlow from '../components/flow/LiveFlow';
import LateDataCard from '../components/LateDataCard';
import { canDrive, NEWER_RUN_TEXT } from '../../shared/migrate';
import StreamRoutingCard from '../components/StreamRoutingCard';
import RestoreCard from '../components/RestoreCard';
import RunProgressDialog from '../components/RunProgressDialog';
import { routedTargets as routedTargetsOf } from '../../shared/streamRouting';
import { runAgainState } from '../lib/templates';
import { JobLink } from '../components/JobViewer';
import RunResultsTab from '../components/RunResultsTab';
import ExportResultsModal from '../components/ExportResultsModal';
import { runExportCandidates, type ExportCandidate } from '../../shared/resultsExport';
import ValidationTab from '../components/ValidationTab';
import { ChunkStatusPill, EnginePill, RunStatusPill, StepPill } from '../components/common';
import { deleteRun, forceStop, moveRun, runJobIds, sendCommand } from '../lib/actions';
import { TERMINAL as TERMINAL_RUN } from '../../shared/engine/chunks';
import { browserEngine } from '../lib/browserEngine';
import { fmtAgo, fmtDuration, fmtNum, fmtStamp, fmtTime, tzLabel } from '../lib/format';
import { useAppState, useRun } from '../lib/hooks';
import { store } from '../lib/clients';
import HelpTip, { HelpHeading } from '../components/HelpTip';
import ResizeModal from '../components/ResizeModal';
import ParallelModal from '../components/ParallelModal';
import { loadText } from '../../shared/searchLoad';
import SaveTemplateModal from '../components/SaveTemplateModal';
import ChunkQueriesDrawer from '../components/ChunkQueriesDrawer';
import DiagnoseModal, { DiagnosisView } from '../components/DiagnoseModal';
import RunOverview, { type NextAction, type OverviewTarget } from '../components/RunOverview';
import { slowestChunk, type Diagnosis } from '../../shared/flow';
import { runReport } from '../../shared/report';
import { confirmWarning, confirmDanger } from '../lib/confirm';

/** The engine should save a heartbeat at least once a minute; warn well after that. */
const STALE_MS = 4 * 60_000;

type ChunkRow = {
  id: string;
  window: string;
  status: ChunkStatus;
  throttled: boolean;
  provisioning: boolean;
  attempts: number;
  events: string;
  sent: string;
  duration: string;
  detail: string;
  jobId: string;
  truncated: boolean;
  minimum: boolean;
  /** Verify counts: the source count, and whether it matches what was delivered. */
  source: string;
  sourceMismatch: boolean;
};

type DestRow = {
  id: string;
  destination: string;
  batches: string;
  events: string;
  dropped: string;
  state: 'pending' | 'running' | 'completed' | 'failed';
  detail: string;
};

const destColumns = defineColumns<DestRow>([
  { id: 'destination', label: 'Destination', allowsHiding: false },
  { id: 'state', label: 'Status', render: (v) => <StepPill status={v as DestRow['state']} /> },
  { id: 'batches', label: 'Batches delivered' },
  { id: 'events', label: 'Events' },
  { id: 'dropped', label: 'Dropped' },
  { id: 'detail', label: 'Detail', render: (v) => (v ? <Text variant="body-sm-normal">{String(v)}</Text> : EMPTY_CELL_PLACEHOLDER) },
]);

function destRows(run: Run): DestRow[] {
  const dests = run.config.lake?.destinations ?? [];
  return deliveryProgress(dests, run.cache?.deliveries).map((p) => ({
    id: p.dest.id,
    destination: describeDestination(p.dest),
    batches: p.total ? `${fmtNum(p.completed)} of ${fmtNum(p.total)}` : 'Not started',
    events: p.total ? fmtNum(p.events) : EMPTY_CELL_PLACEHOLDER,
    dropped: p.total ? fmtNum(p.dropped) : EMPTY_CELL_PLACEHOLDER,
    state: !p.total ? 'pending' : p.failed ? 'failed' : p.running || p.completed < p.total ? (run.cache?.send === 'running' ? 'running' : 'pending') : 'completed',
    detail: [
      p.dest.export?.create
        ? `Created by the run if missing (${p.dest.export.create.retentionDays} days${p.dest.kind === 'search' ? `, engine ${p.dest.export.create.engineId}${p.dest.export.create.newEngine ? ', new' : ''}` : ''})`
        : '',
      run.cache?.destEngines?.[p.dest.id]?.status && run.cache.destEngines[p.dest.id].status !== 'ready' && !run.cache.destReady?.includes(p.dest.id)
        ? `Engine ${run.cache.destEngines[p.dest.id].status}; delivery waits until it is Ready`
        : '',
      p.errors[0] ?? '',
      p.partial ? `${p.partial} earlier ${p.partial === 1 ? 'attempt' : 'attempts'} failed part-way${p.dest.export?.tag ? `; read the run's events without them: ${destinationCleanQuery(p.dest, run.id, p.partialTags) ?? ''}` : '; Stream may have received some events twice'}` : '',
    ].filter(Boolean).join(' · '),
  }));
}

const chunkColumns = defineColumns<ChunkRow>([
  { id: 'id', label: 'Chunk', allowsHiding: false },
  { id: 'window', label: 'Window' },
  { id: 'status', label: 'Status', render: (v, r) => <ChunkStatusPill status={v as ChunkStatus} throttled={r.throttled} provisioning={r.provisioning} /> },
  { id: 'attempts', label: 'Attempts' },
  { id: 'events', label: 'Events', render: (v, r) => (r.truncated ? <span className="warning-text">{String(v)} (limit)</span> : r.minimum ? `≥ ${String(v)}` : String(v)) },
  { id: 'sent', label: 'Sent / dropped' },
  { id: 'source', label: 'Source', render: (v, r) => (r.sourceMismatch ? <span className="warning-text">{`${String(v)} (differs)`}</span> : String(v)) },
  { id: 'duration', label: 'Duration' },
  { id: 'jobId', label: 'Search job', render: (v) => (v ? <JobLink jobId={String(v)} /> : EMPTY_CELL_PLACEHOLDER) },
  { id: 'detail', label: 'Detail', render: (v) => (v ? <Text variant="body-sm-normal">{String(v)}</Text> : EMPTY_CELL_PLACEHOLDER) },
]);

export default function RunDetailPage() {
  const { id = '' } = useParams();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { backend, settings } = useAppState();
  const { data: run, error, loading, refresh, setData } = useRun(id);
  const [busy, setBusy] = useState<string>();
  /** When Stop was asked on this page: if the run is still going a minute later, Force stop is offered. */
  const [stopAskedAt, setStopAskedAt] = useState<number>();
  const [segment, setSegment] = useState<Segment>();
  const [resizeOpen, setResizeOpen] = useState(false);
  const [parallelOpen, setParallelOpen] = useState(false);
  const [queriesOpen, setQueriesOpen] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  // Captured when the dialog opens, so the run's refreshes don't reset the picked searches.
  const [exportCandidates, setExportCandidates] = useState<ExportCandidate[]>();
  const openExport = () => run && setExportCandidates(runExportCandidates(run));
  const [diagnosis, setDiagnosis] = useState<Diagnosis>();
  useEffect(() => {
    let live = true;
    store.diagnosis(id).then((d) => live && setDiagnosis(d)).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [id]);

  // Page title shows live progress, so a background tab tells you how far along the run is.
  const pct = run ? Math.round(runStats(run, Date.now()).fraction * 100) : 0;
  useEffect(() => {
    if (!run) return;
    document.title = `${run.status === 'running' ? `${pct}% · ` : ''}${run.config.name} · Search Splitter`;
    return () => {
      document.title = 'Search Splitter';
    };
  }, [run, pct]);

  // Deliver automatically off: when the cache is complete, ask right away (once per page load) instead
  // of leaving a run that just waits.
  const [readyPrompt, setReadyPrompt] = useState(false);
  const prompted = useRef(new Set<string>());
  useEffect(() => {
    if (!run || run.status !== 'waiting_to_send' || run.cache?.sendRequested || run.config.lake?.autoSend || prompted.current.has(run.id)) return;
    prompted.current.add(run.id);
    setReadyPrompt(true);
  }, [run]);

  // Say so when the run finishes while you're watching.
  const lastStatus = useRef(run?.status);
  useEffect(() => {
    const prev = lastStatus.current;
    lastStatus.current = run?.status;
    if (!run || !prev || prev === run.status) return;
    if (run.status === 'completed') Toast.success(`"${run.config.name}" completed.`);
    else if (run.status === 'completed_with_errors') Toast.warning(`"${run.config.name}" finished and needs attention.`);
    else if (run.status === 'waiting_to_send') Toast.info(`"${run.config.name}" is ready to send.`);
    else if (run.status === 'failed') Toast.error(`"${run.config.name}" failed.`);
  }, [run]);

  const tab = pathname.endsWith('/validation') ? 'validation' : pathname.endsWith('/activity') ? 'activity' : pathname.endsWith('/results') ? 'results' : 'chunks';

  if (loading && !run) return <div className="content"><div className="span-12"><Spinner title="Loading run" /></div></div>;
  if (!run) {
    return (
      <>
        <PageHeader breadcrumbs={<Breadcrumbs><Breadcrumb href="/">Runs</Breadcrumb><Breadcrumb>Not found</Breadcrumb></Breadcrumbs>} />
        <div className="content"><div className="span-12"><Alert appearance="danger" title="Run not found">{error ?? 'This run was deleted or never existed.'}</Alert></div></div>
      </>
    );
  }

  const act = async (label: string, fn: () => Promise<Run | undefined | void>, done?: string) => {
    setBusy(label);
    try {
      const next = await fn();
      if (next) setData(next);
      if (done) Toast.success(done);
      await refresh();
    } catch (e) {
      Toast.error(`${label} failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(undefined);
    }
  };
  const command = (type: CommandType, label: string, done: string) => act(label, () => sendCommand(run, type), done);
  const confirmResend = () => {
    const targets = run.config.alert?.notify ?? [];
    confirmWarning({
      title: 'Send the alert again?',
      content: `The app sends this run's finish alert, with its results as they are now (outcome, chunks, events and delivery), to ${targets.map((t) => (t.to ? `${t.id} (${t.to})` : t.id)).join(', ')}. Cribl sends it about 1 to 3 minutes later, and Activity says when Cribl sent it.`,
      confirmButtonText: 'Send alert',
      onConfirm: () => command('resendAlert', 'Resend', 'Alert queued. Cribl sends it in 1 to 3 minutes.'),
    });
  };
  const downloadReport = () => {
    const blob = new Blob([runReport(run)], { type: 'text/markdown' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${run.config.name.replace(/[^\w.-]+/g, '_').slice(0, 80) || run.id}-report.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };

  const leaves = leafChunks(run.chunks);
  const stats = runStats(run, Date.now());
  const done = stats.completed;
  /** One click deeper from a Run status tile: a tab, or a card further down the page. */
  const openTarget = (t: OverviewTarget) => {
    const scroll = (id: string) => setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
    if (t === 'stream' || t === 'flow') return scroll(`run-${t}`);
    if (t === 'cache') { if (tab !== 'chunks') navigate(`/runs/${run.id}`); return scroll('run-cache'); }
    navigate(`/runs/${run.id}${t === 'chunks' ? '' : `/${t}`}`);
    scroll('run-detail');
  };
  const failed = stats.failed;
  const unfinished = leaves.filter((c) => c.status !== 'completed').length;
  const active = needsEngine(run);
  // Stop asked here over a minute ago and the run still runs, or a stopped run still waits on cancels Cribl refused.
  const stuckStop = (active && !TERMINAL_RUN.has(run.status) && stopAskedAt !== undefined && Date.now() - stopAskedAt > 60_000)
    || (TERMINAL_RUN.has(run.status) && !!run.pendingCancels?.length && !!run.finishedAt && Date.now() - run.finishedAt > 60_000);
  const events = stats.events;
  const failures = failed ? failureGroups(run) : [];
  /** The Stream card goes above the tabs while you have to commit and deploy, below them otherwise. */
  const streamNeedsYou = !!run.streamSetup?.some((x) => (x.state === 'pending' && x.awaiting) || x.cleanupUncommitted || x.state === 'failed');
  const stale = active && Date.now() - (run.heartbeat?.at ?? run.updatedAt) > STALE_MS;
  const canSend = !!run.cache && (run.status === 'waiting_to_send' || (run.status === 'completed_with_errors' && run.cache.send === 'failed')) && !run.cache.sendRequested;
  const paused = run.status === 'paused';
  const brokenRoute = run.streamSetup?.find((x) => x.broken)?.broken;
  const inFlight = run.chunks.filter((c) => c.status === 'running' || c.status === 'launching').length;
  const canRetry = !active && !paused && (unfinished > 0 || run.cache?.verify === 'failed');
  const waitingFor = run.after && run.status === 'running' && !run.chunks.some((c) => c.attempts > 0) ? run.after : undefined;
  const cacheLeft = !!run.cache && run.cache.create === 'completed' && run.cache.cleanup !== 'completed';

  const confirmStop = () =>
    confirmWarning({
      title: 'Stop this run?',
      content: `Running searches are canceled and waiting chunks are skipped. ${run.config.delivery === 'direct' ? 'Chunks that already sent events are not undone. ' : run.config.delivery === 'export' ? 'Events already written to the dataset stay there. ' : ''}You can retry the unfinished chunks later.`,
      confirmButtonText: 'Stop run',
      onConfirm: () => { setStopAskedAt(Date.now()); return command('stop', 'Stop', 'Stop requested.'); },
    });

  const confirmForceStop = () =>
    confirmDanger({
      title: TERMINAL_RUN.has(run.status) ? 'Stop waiting for these searches?' : 'Force stop this run?',
      content: TERMINAL_RUN.has(run.status)
        ? `The run has finished (${run.status}), but Cribl hasn't canceled ${run.pendingCancels?.length ?? 0} of its searches. The app cancels them from here, as the app itself when your browser isn't allowed, and stops waiting. The run's result doesn't change.`
        : `Use this only when Stop didn't work. The app cancels each search the run has running from here (${runJobIds(run).length} now), as the app itself when your browser isn't allowed, then marks the run stopped without waiting for the engine. Finished chunks are kept; Retry unfinished can carry on later.`,
      confirmButtonText: 'Force stop',
      onConfirm: () => act('Force stop', async () => {
        const out = await forceStop(run);
        if (out.notStopped.length) Toast.error(`Stopped the run, but Cribl still reports ${out.notStopped.join(', ')} running. Cancel ${out.notStopped.length === 1 ? 'it' : 'them'} in Jobs and logs or in Cribl Search.`);
        return out.run;
      }, TERMINAL_RUN.has(run.status) ? 'No longer waiting for those searches.' : 'Run force stopped.'),
    });

  const confirmPause = () =>
    Modal.confirm({
      title: 'Pause this run?',
      content: `No new chunks start. ${inFlight ? `The ${inFlight} running ${inFlight === 1 ? 'chunk finishes' : 'chunks finish'} normally, so nothing is cut off or written twice. ` : ''}Finished chunks are kept. Choose Resume to carry on from where it stopped.`,
      confirmButtonText: 'Pause',
      onConfirm: () => command('pause', 'Pause', 'Pausing: no new chunks will start.'),
    });

  const confirmRetry = () =>
    Modal.confirm({
      title: `Retry ${unfinished || ''} unfinished ${unfinished === 1 ? 'chunk' : 'chunks'}?`.replace('  ', ' '),
      content:
        run.config.delivery === 'direct'
          ? 'Chunks that failed part-way may have sent some events already, so retrying can deliver those events twice.'
          : 'Completed chunks are kept. In Lake mode only the newest attempt of each chunk is counted and sent.',
      confirmButtonText: 'Retry',
      onConfirm: () => command('retry', 'Retry', 'Retrying unfinished chunks.'),
    });

  // While the run is going, only chunks that already failed are retried; running chunks are left alone.
  const confirmRetryFailed = () =>
    Modal.confirm({
      title: `Retry ${failed} failed ${failed === 1 ? 'chunk' : 'chunks'} now?`,
      content: `They go back in the queue behind the waiting chunks. Running chunks are not touched. ${
        run.config.delivery === 'direct' || run.config.delivery === 'export'
          ? 'A chunk that failed part-way may have written some events already, so retrying can write those events twice.'
          : 'In Lake mode only the newest attempt of each chunk is counted and sent.'
      }`,
      confirmButtonText: 'Retry failed',
      onConfirm: () => command('retryFailed', 'Retry failed', 'Retrying failed chunks.'),
    });

  const multi = !!run.config.lake?.destinations?.length;
  const failedBatches = run.cache?.deliveries?.filter((b) => b.status === 'failed').length ?? 0;
  const sendLabel = multi ? (failedBatches ? `Deliver ${failedBatches} failed ${failedBatches === 1 ? 'batch' : 'batches'} again` : 'Deliver') : 'Send to Stream';
  /** What Deliver (or Send to Stream) will do, for its confirmation and the cache-ready pop-up. */
  const sendLines = (): string[] => {
    if (multi) {
      const dests = runDestinations(run.config);
      const lines = failedBatches
        ? [
            `Reruns only the ${fmtNum(failedBatches)} failed ${failedBatches === 1 ? 'batch' : 'batches'}; batches that finished are not delivered again.`,
            'A failed batch may already have delivered some of its events. Lake and Lakehouse destinations with tags can tell those apart (see the Destinations table); Stream destinations may receive them twice.',
          ]
        : [
            `The cache dataset "${run.config.lake?.datasetId}" holds ${fmtNum(run.cache?.verifyCount)} events from ${leaves.length} chunks.`,
            `It is delivered to ${dests.map(describeDestination).join(', ')}, in batches of chunks, ${run.config.concurrency} ${run.config.concurrency === 1 ? 'search' : 'searches'} at a time.`,
          ];
      lines.push(run.config.lake?.deleteAfterSend ? 'The cache is deleted once every destination has its data.' : 'The cache is kept until you delete it.');
      return lines;
    }
    const lines = [
      `The cache dataset "${run.config.lake?.datasetId}" holds ${fmtNum(run.cache?.verifyCount)} events from ${leaves.length} chunks.`,
      'One search will read it and send everything to Stream.',
      run.config.lake?.deleteAfterSend ? 'The dataset is deleted after the send succeeds.' : 'The dataset is kept until you delete it.',
    ];
    if (run.cache?.send === 'failed') lines.push('An earlier send failed part-way, so some events may already be at the destination and could arrive twice. Check the destination first.');
    return lines;
  };
  const startSend = () => command('send', 'Send', multi ? 'Delivery started.' : 'Send started.');
  const confirmSend = () => Modal.confirm({ title: `${sendLabel}?`, content: sendLines().join(' '), confirmButtonText: sendLabel, onConfirm: startSend });

  // The Run status card's top line: what is happening and what, if anything, you need to do.
  const destText = run.cache ? runDestinations(run.config).map(describeDestination).join(', ') : '';
  const held = (run.streamSetup ?? []).filter((x) => x.awaiting && x.state === 'pending');
  const cleanupGroups = [...new Set((run.streamSetup ?? []).filter((x) => x.cleanupUncommitted).map((x) => x.group))];
  const wait = waitProgress(run, Date.now());
  const next: NextAction = (() => {
    if (canSend && run.status === 'waiting_to_send') return {
      appearance: 'warning',
      text: `The cache is complete and checked: ${fmtNum(run.cache?.verifyCount)} events from ${fmtNum(leaves.length)} chunks. Nothing goes to ${destText || 'the destinations'} until you choose ${sendLabel}.`,
      action: { label: sendLabel, onClick: confirmSend, pending: busy === 'Send' },
    };
    if (canSend) return { appearance: 'danger', text: `Delivery failed part-way. Fix the cause, then choose ${sendLabel}.`, action: { label: sendLabel, onClick: confirmSend, pending: busy === 'Send' } };
    if (run.status === 'waiting_to_send' && run.cache?.sendRequested) return { appearance: 'info', text: `Delivering the cache to ${destText}.` };
    if (held.length && run.status === 'running') return { appearance: 'warning', text: `On hold: commit and deploy Worker Group ${[...new Set(held.map((x) => x.group))].join(', ')} in Stream. The run starts sending by itself once it is deployed.`, action: { label: 'Show the steps', onClick: () => openTarget('stream') } };
    if (paused) return { appearance: 'warning', text: `Paused. ${fmtNum(unfinished)} ${unfinished === 1 ? 'chunk is' : 'chunks are'} waiting.`, action: { label: 'Resume', onClick: () => void command('resume', 'Resume', 'Resuming. The next chunks start within a minute.'), pending: busy === 'Resume' } };
    if (run.status === 'running') return {
      appearance: failed ? 'warning' : 'info',
      text: run.countCheck && run.countCheck.state !== 'completed' && run.countCheck.state !== 'failed'
        ? `Every chunk is in. Counting the source to compare with what was delivered${wait ? `: ${wait.text}` : ''}. This is slow but normal; nothing for you to do.`
        : run.cache && !run.config.export && run.cache.verify === 'running'
          ? `Every chunk is in the cache. Counting it until the totals settle${wait ? `: ${wait.text}` : ''}. Nothing for you to do.`
          : `Running: ${fmtNum(done)} of ${fmtNum(leaves.length)} chunks done${failed ? `, ${fmtNum(failed)} failed (retried automatically)` : ''}${stats.etaMs !== undefined ? `, ≈ ${fmtDuration(stats.etaMs)} left` : ''}.${leaves.some((c) => c.provisioning) ? ' Cribl Search is provisioning compute for some searches (Provisioning instances...): the first search on a dataset after a quiet spell waits a minute or two for it.' : ''} Nothing for you to do.${run.config.delivery === 'lake' ? (run.config.lake?.autoSend ? ' When the cache is complete it is delivered automatically.' : ` When the cache is complete, this line asks you to choose ${sendLabel}.`) : ''}`,
    };
    if (canRetry) return { appearance: 'danger', text: `${run.status === 'failed' ? 'Failed' : 'Finished with errors'}: ${fmtNum(unfinished)} ${unfinished === 1 ? 'chunk' : 'chunks'} not done.`, action: { label: 'Retry unfinished', onClick: confirmRetry, pending: busy === 'Retry' } };
    if (cleanupGroups.length) return { appearance: 'warning', text: `Finished. To make the Stream cleanup live, commit and deploy Worker Group ${cleanupGroups.join(', ')}.`, action: { label: 'Show the steps', onClick: () => openTarget('stream') } };
    if (run.status === 'completed') return { appearance: 'success', text: `Finished: ${fmtNum(events)} events${destText ? ` delivered to ${destText}` : ''} in ${fmtDuration(stats.elapsedMs)}.${wait ? ` ${wait.text}.` : ''}` };
    if (run.status === 'canceled') return { appearance: 'default', text: 'Stopped. Finished chunks are kept; Run again or Retry unfinished carries on.' };
    return { appearance: 'default', text: run.status.replaceAll('_', ' ') };
  })();

  const confirmDeleteCache = () =>
    confirmDanger({
      title: 'Delete the cache dataset?',
      content: `Lake dataset "${run.config.lake?.datasetId}" and the events in it are deleted. This can't be undone. Cribl can take 24 hours or more to finish removing it.`,
      confirmButtonText: 'Delete dataset',
      onConfirm: () => command('deleteCache', 'Delete cache', 'Cache dataset deleted.'),
    });

  const confirmDeleteRun = () =>
    confirmDanger({
      title: 'Delete this run?',
      content: `"${run.config.name}" is removed from the app. Nothing in Cribl Search, Lake or your destinations is deleted.${cacheLeft ? ' Its cache dataset is kept; delete it from Cache datasets.' : ''}`,
      confirmButtonText: 'Delete run',
      onConfirm: () => act('Delete run', () => deleteRun(run)).then(() => navigate('/')),
    });

  // Runs execute on Cribl. Older runs still on the browser engine can be moved there; nothing moves the other way.
  const confirmMove = () =>
    confirmWarning({
      title: 'Run this on Cribl instead?',
      content: 'The server-side engine takes over. You can close the browser and the run keeps going. Its searches use the app’s permissions.',
      confirmButtonText: 'Move run',
      onConfirm: () => act('Move run', () => moveRun(run, 'backend'), 'Run moved.'),
    });

  const tabs = [
    { key: 'chunks', name: `Chunks (${leaves.length})`, href: `/runs/${run.id}` },
    { key: 'results', name: 'Results', href: `/runs/${run.id}/results` },
    { key: 'validation', name: 'Validation', href: `/runs/${run.id}/validation` },
    { key: 'activity', name: 'Activity', href: `/runs/${run.id}/activity` },
  ];

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb href="/">Runs</Breadcrumb><Breadcrumb>{run.config.name}</Breadcrumb></Breadcrumbs>}
        actions={
          <div className="row">
            <HelpTip placement="bottom" label="this run" text="Stop cancels running searches. Retry unfinished runs failed or stopped chunks again and keeps finished ones. Run again copies the settings to a new run. The run keeps going on Cribl when you close the app." />
            <RunStatusPill status={run.status} />
            <EnginePill engine={run.engine} />
            {canSend && <Button variant="primary" leadingIcon={Stream} onClick={confirmSend} pending={busy === 'Send'}>{sendLabel}</Button>}
            {run.status === 'running' && <Button variant="secondary" leadingIcon={Pause} onClick={confirmPause} pending={busy === 'Pause'}>Pause</Button>}
            {(run.status === 'running' || paused) && <Button variant="secondary" onClick={() => setParallelOpen(true)}>{`Parallel searches: ${run.config.concurrency}`}</Button>}
            {paused && <Button variant="secondary" onClick={() => setResizeOpen(true)}>Change chunk size</Button>}
            {paused && <Button variant="primary" leadingIcon={Play} onClick={() => command('resume', 'Resume', 'Resuming. The next chunks start within a minute.')} pending={busy === 'Resume'}>Resume</Button>}
            {(run.status === 'running' || paused) && <Button appearance="danger" onClick={confirmStop} pending={busy === 'Stop'}>Stop run</Button>}
            {canRetry && <Button leadingIcon={Reload} onClick={confirmRetry} pending={busy === 'Retry'}>Retry unfinished</Button>}
            {run.config.delivery === 'search' && run.chunks.some((c) => c.jobId) && <Button variant="secondary" leadingIcon={Download} onClick={openExport}>Export results</Button>}
            {!active && !paused && <Button variant={canRetry || canSend ? 'secondary' : 'primary'} leadingIcon={Copy} onClick={() => navigate('/runs/new', { state: runAgainState(run) })}>Run again</Button>}
            <Menu trigger={<IconButton icon={Ellipsis} aria-label="More actions" variant="tertiary" />}>
              <Menu.Item label="Download report (Markdown)" onPress={downloadReport} />
              <Menu.Item label="Show the query each chunk runs" onPress={() => setQueriesOpen(true)} />
              {run.config.delivery !== 'search' && run.chunks.some((c) => c.jobId) && <Menu.Item label="Export results from Search history" onPress={openExport} />}
              {slowestChunk(run) && <Menu.Item label="Diagnose slowness" onPress={() => setDiagOpen(true)} />}
              {(run.status === 'running' || paused) && <Menu.Item label="Change parallel searches at a time" onPress={() => setParallelOpen(true)} />}
              {(active || !!run.pendingCancels?.length) && <Menu.Item label="Force stop (when Stop doesn't work)" onPress={confirmForceStop} />}
              {active && <Menu.Item label="Copy settings to a new run" onPress={() => navigate('/runs/new', { state: runAgainState(run) })} />}
              {TERMINAL_RUN.has(run.status) && !!run.config.alert?.notify?.length && <Menu.Item label="Send the alert again" onPress={confirmResend} />}
              <Menu.Item label="Save as template" onPress={() => setTemplateOpen(true)} />
              <Menu.Item label="Logs: searches, errors and alerts" onPress={() => navigate(`/logs?run=${encodeURIComponent(run.id)}`)} />
              {run.engine === 'browser' && backend?.available && (active ? true : run.status !== 'completed') && (
                <Menu.Item label="Run on Cribl (server-side)" onPress={confirmMove} />
              )}
              {cacheLeft && !active && <Menu.Item label="Delete cache dataset" variant="danger" onPress={confirmDeleteCache} />}
              <Menu.Item label="Delete run" variant="danger" disabled={active} onPress={confirmDeleteRun} />
            </Menu>
          </div>
        }
        navigation={<TabNav aria-label="Run sections" activeKey={tab} items={tabs} />}
      />
      <SaveTemplateModal isOpen={templateOpen} config={run.config} onClose={() => setTemplateOpen(false)} />
      {exportCandidates && <ExportResultsModal title={`Export results: ${run.config.name}`} fileBase={`${run.config.name}_${run.id}`} candidates={exportCandidates} timeZone={run.config.timeZone} fromRun={{ runId: run.id, runName: run.config.name }} onClose={() => setExportCandidates(undefined)} />}
      <ResizeModal
        run={run}
        isOpen={resizeOpen}
        onClose={() => setResizeOpen(false)}
        maxChunks={settings.maxChunks}
        maxConcurrency={settings.maxConcurrency}
        onApply={(c) => act('Change chunk size', () => sendCommand(run, 'resize', c), c.chunkSeconds ? 'Chunk size changed for the chunks that had not started.' : 'Changed.')}
      />
      <ParallelModal
        run={run}
        isOpen={parallelOpen}
        onClose={() => setParallelOpen(false)}
        maxConcurrency={settings.maxConcurrency}
        onApply={(n) => act('Change parallel searches', () => sendCommand(run, 'resize', { concurrency: n }), `Set to ${n} at a time. Running searches carry on; the change applies to the next ones to start, within a minute.`)}
      />
      <DiagnoseModal run={run} isOpen={diagOpen} onClose={() => setDiagOpen(false)} onDone={setDiagnosis} />
      <ChunkQueriesDrawer isOpen={queriesOpen} onClose={() => setQueriesOpen(false)} config={run.config} runId={run.id} chunks={leaves} tz={run.config.timeZone} />
      <Modal
        isOpen={readyPrompt && canSend && run.status === 'waiting_to_send'}
        title={`The cache is complete: ${multi ? 'deliver it' : 'send it to Stream'} now?`}
        onIsOpenChange={(o) => !o && setReadyPrompt(false)}
        onClose={() => setReadyPrompt(false)}
        footer={
          <Modal.FooterActions>
            <Button variant="secondary" onClick={() => setReadyPrompt(false)}>Not yet</Button>
            <Button variant="primary" leadingIcon={Stream} pending={busy === 'Send'} onClick={() => { setReadyPrompt(false); void startSend(); }}>{sendLabel}</Button>
          </Modal.FooterActions>
        }
      >
        <div className="stack-sm">
          <Alert appearance="info" layout="inline" title="Waiting for you">
            {`Deliver automatically was off for "${run.config.name}", so nothing has been ${multi ? 'delivered' : 'sent'}. Every chunk is in the cache and the totals were checked.`}
          </Alert>
          {sendLines().map((l) => <Text key={l} variant="body-sm-normal">{l}</Text>)}
          <Text variant="body-sm-normal" color="subtle">{`Not yet keeps the run waiting. Choose ${sendLabel} at the top of the run whenever you are ready.`}</Text>
        </div>
      </Modal>
      <div className="content">
        {!canDrive(run) && (
          <div className="span-12">
            <Alert appearance="warning" title="Written by a newer version of the app">{NEWER_RUN_TEXT}</Alert>
          </div>
        )}
        {run.status === 'running' && waitingToStart(run, Date.now()) && (
          <div className="span-12">
            <Alert appearance="info" title={`Starts ${fmtTime(Math.floor(run.startAt! / 1000), run.config.timeZone).slice(0, 16)}`}>
              {`This run has a staggered or delayed start, so no search runs before then. Stop cancels it.`}
            </Alert>
          </div>
        )}
        {waitingFor && (
          <div className="span-12">
            <Alert appearance="info" title={`Part ${run.part?.n ?? ''} of ${run.part?.of ?? ''}: waiting for the previous part`.replace('Part  of : ', '')} action={{ label: 'Open previous part', onClick: () => navigate(`/runs/${waitingFor}`) }}>
              This run starts when the part before it finishes, so the parts run one after another.
            </Alert>
          </div>
        )}
        {run.alerted?.confirm && !run.alerted.error && (run.alerted.confirm.state === 'missing') && (
          <div className="span-12">
            <Alert appearance="warning" layout="inline" title="Cribl didn't send every alert notification">
              {confirmText(run.alerted.confirm)}
            </Alert>
          </div>
        )}
        {run.alerted && (run.alerted.sent || run.alerted.error) && (
          <div className="span-12">
            <Alert appearance={run.alerted.error ? 'warning' : 'info'} layout="inline">
              {run.alerted.error ? `The finish alert could not be sent: ${run.alerted.error}` : `Finish alert sent ${fmtAgo(run.alerted.at)}.`}
            </Alert>
          </div>
        )}
        {paused && (
          <div className="span-12">
            <Alert appearance="warning" title="Paused" action={{ label: 'Resume', onClick: () => command('resume', 'Resume', 'Resuming. The next chunks start within a minute.') }}>
              {inFlight
                ? `No new chunks start. ${inFlight} running ${inFlight === 1 ? 'chunk is' : 'chunks are'} finishing.`
                : `Paused${run.pausedAt ? ` since ${fmtStamp(run.pausedAt)}` : ''}. ${unfinished} ${unfinished === 1 ? 'chunk is' : 'chunks are'} waiting. Resume carries on where it stopped.`}
              {brokenRoute && ` Paused because ${brokenRoute}. Resume checks Stream and sets the Route up again, then waits for you to commit and deploy.`}
            </Alert>
          </div>
        )}
        {run.load?.noticedAt && (run.status === 'running' || paused) && (
          <div className="span-12">
            <Alert appearance="warning" title={`${run.load.queued} ${run.load.queued === 1 ? 'search is' : 'searches are'} waiting in the Cribl Search queue`} action={{ label: 'Change parallel searches', onClick: () => setParallelOpen(true) }}>
              {`${loadText(run.load, run.config.concurrency)}${run.status === 'running' ? ' Pause is at the top of the page.' : ''} Seen since ${fmtStamp(run.load.since)}${run.load.checkedAt ? `; Search history last read ${fmtStamp(run.load.checkedAt)}` : ''}.`}
            </Alert>
          </div>
        )}
        {stale && (
          <div className="span-12">
            <Alert
              appearance="warning"
              title="The engine hasn't checked in recently"
              action={run.engine === 'browser' && backend?.available ? { label: 'Run on Cribl', onClick: confirmMove } : undefined}
            >
              {run.engine === 'backend'
                ? `Last activity ${fmtAgo(run.heartbeat?.at ?? run.updatedAt)}. The server-side engine normally advances runs every minute. Check that backend functions are enabled and the app's schedule is running; the run picks up where it left off when the engine is back.`
                : `Last activity ${fmtAgo(run.heartbeat?.at ?? run.updatedAt)}. ${browserEngine.driving.has(run.id) ? 'This tab is driving it now.' : 'This tab will pick it up within a few seconds.'}`}
            </Alert>
          </div>
        )}
        {run.engine === 'browser' && active && !stale && (
          <div className="span-12">
            <Alert appearance="info" layout="inline">
              This run started before runs moved to Cribl, so it still executes in the browser and only advances while a tab has the app open. Choose Run on Cribl in the menu to move it.
            </Alert>
          </div>
        )}
        {run.handedOff && run.engine === 'browser' && active && (
          <div className="span-12">
            <Alert appearance="warning" title="Moved to the browser for your permissions">
              {`The server-side engine acts only with the app's own grants, and Cribl refused a call: ${run.handedOff.reason} This older run continues in the browser while a tab has the app open. The app no longer moves runs to the browser; an admin approves the app's policies instead (they include the Search export and send permissions), then choose Run on Cribl.`}
            </Alert>
          </div>
        )}
        {run.cache?.error && <div className="span-12"><Alert appearance="danger" title="Lake cache">{run.cache.error}</Alert></div>}

        {diagnosis && (
          <div className="span-12">
            <DiagnosisView
              d={diagnosis}
              onTryStream={run.config.delivery === 'export' || run.config.delivery === 'lake'
                ? () => navigate('/runs/new', { state: { from: { ...runAgainState(run).from, delivery: 'direct', send: { group: settings.sendGroup, tee: false }, export: undefined, lake: undefined } } })
                : undefined}
            />
          </div>
        )}

        {failures.length > 0 && (
          <div className="span-12">
            <Alert
              appearance="danger"
              title={`${fmtNum(failed)} ${failed === 1 ? 'chunk' : 'chunks'} failed`}
              action={canRetry ? { label: 'Retry unfinished', onClick: confirmRetry } : active ? { label: 'Retry failed now', onClick: confirmRetryFailed } : undefined}
            >
              <ul className="tight-list">
                {failures.slice(0, 4).map((g) => (
                  <li key={g.reason}>{`${g.reason} (${g.chunks.length === 1 ? g.chunks[0] : `${fmtNum(g.chunks.length)} chunks`})`}</li>
                ))}
                {failures.length > 4 && <li>{`And ${failures.length - 4} other causes. See the Chunks table.`}</li>}
              </ul>
            </Alert>
          </div>
        )}

        <div className="span-12">
          {stuckStop && (
            <Alert appearance="warning" title="This run hasn't stopped">
              <div className="stack-sm">
                <Text variant="body-sm-normal">{run.pendingCancels?.length && TERMINAL_RUN.has(run.status)
                  ? `The run is stopped, but Cribl Search hasn't canceled ${run.pendingCancels.length === 1 ? 'one of its searches' : `${run.pendingCancels.length} of its searches`} yet (${run.pendingCancels.join(', ')}). The engine keeps trying for 15 minutes. Force stop cancels ${run.pendingCancels.length === 1 ? 'it' : 'them'} from here now.`
                  : 'Stop was asked over a minute ago and the run is still going: the engine may not be applying it. Force stop cancels each of its searches from here and marks the run stopped.'}</Text>
                <div className="row-tight"><Button appearance="danger" onClick={confirmForceStop} pending={busy === 'Force stop'}>Force stop</Button></div>
              </div>
            </Alert>
          )}
          <RunOverview run={run} next={next} onOpen={openTarget} />
        </div>
        <RunProgressDialog run={run} />
        {run.config.splunk?.restore && (
          <div className="span-12" id="run-restore">
            <RestoreCard run={run} busy={busy} onCommand={(type, label, done) => void command(type, label, done)} />
          </div>
        )}
        {streamNeedsYou && (run.streamSetup?.length || routedTargetsOf(run.config).length) ? (
          <div className="span-12" id="run-stream">
            <StreamRoutingCard run={run} busy={busy === 'Clean up the Stream Route'} onCleanup={(mode) => act('Clean up the Stream Route', () => sendCommand(run, 'cleanupStream', mode ? { cleanupMode: mode } : {}), 'Cleanup requested. The engine does it within a minute.')} onCheckCleanup={() => act('Check the Stream cleanup', () => sendCommand(run, 'checkCleanup'), 'The app checks Stream within a minute.')} />
          </div>
        ) : null}
        <div className="span-12 panel" id="run-detail">
          <RunTimeline run={run} selected={segment} onSelect={(sg) => { setSegment(sg); if (sg && tab !== 'chunks') navigate(`/runs/${run.id}`); }} />
        </div>

        {tab === 'chunks' && <ChunksTab run={run} segment={segment} onClearSegment={() => setSegment(undefined)} />}
        {tab === 'validation' && <ValidationTab run={run} />}
        {tab === 'activity' && <ActivityTab run={run} />}
        {tab === 'results' && <RunResultsTab run={run} />}

        {/* Below the tabs: what doesn't need you now, then the diagram (the tiles above sum it up). */}
        {run.lateCheck && <div className="span-12"><LateDataCard run={run} /></div>}
        {!streamNeedsYou && (run.streamSetup?.length || routedTargetsOf(run.config).length) ? (
          <div className="span-12" id="run-stream">
            <StreamRoutingCard run={run} busy={busy === 'Clean up the Stream Route'} onCleanup={(mode) => act('Clean up the Stream Route', () => sendCommand(run, 'cleanupStream', mode ? { cleanupMode: mode } : {}), 'Cleanup requested. The engine does it within a minute.')} onCheckCleanup={() => act('Check the Stream cleanup', () => sendCommand(run, 'checkCleanup'), 'The app checks Stream within a minute.')} />
          </div>
        ) : null}
        <div className="span-12" id="run-flow">
          <LiveFlow run={run} onOpen={(step) => navigate(`/runs/${run.id}${step === 'check' ? '/validation' : step === 'notify' || step === 'data' || step === 'plan' ? '/activity' : step === 'deliver' && run.config.delivery === 'search' ? '/results' : ''}`)} />
        </div>
      </div>
    </>
  );
}

function rowsFor(run: Run): ChunkRow[] {
  const tz = run.config.timeZone;
  return [...leafChunks(run.chunks)]
    .sort((a, b) => a.earliest - b.earliest)
    .map((c: Chunk) => ({
      id: c.id,
      window: `${fmtTime(c.earliest, tz)} → ${fmtTime(c.latest, tz)}`,
      status: c.status,
      throttled: c.jobStatus === 'throttled',
      provisioning: !!c.provisioning,
      attempts: Math.max(c.tries ?? 0, c.attempts), // every launch, including before a Retry
      events: fmtNum(c.eventCount),
      sent: c.sentCount === undefined && c.droppedCount === undefined ? EMPTY_CELL_PLACEHOLDER : `${fmtNum(c.sentCount)} / ${fmtNum(c.droppedCount ?? 0)}`,
      duration: c.startedAt ? fmtDuration((c.completedAt ?? Date.now()) - c.startedAt) : EMPTY_CELL_PLACEHOLDER,
      detail: c.error ?? (c.splitFrom ? `Split from ${c.splitFrom}` : ''),
      jobId: c.jobId ?? c.lastJobId ?? '',
      truncated: !!c.maybeTruncated,
      minimum: !!c.countIsMinimum,
      source: c.check?.source !== undefined ? fmtNum(c.check.source) : c.check?.jobId ? 'Counting…' : c.check?.error ? 'Count failed' : EMPTY_CELL_PLACEHOLDER,
      sourceMismatch: !!run.countCheck?.mismatched?.includes(c.id),
    }));
}

type ChunkFilter = 'all' | 'active' | 'failed' | 'waiting' | 'done' | 'limit' | 'retried' | 'mismatch';

const FILTERS: { id: ChunkFilter; label: string; test: (r: ChunkRow) => boolean }[] = [
  { id: 'all', label: 'All chunks', test: () => true },
  { id: 'active', label: 'Running', test: (r) => r.status === 'running' || r.status === 'launching' },
  { id: 'failed', label: 'Failed', test: (r) => r.status === 'failed' || r.status === 'canceled' },
  { id: 'waiting', label: 'Waiting', test: (r) => r.status === 'pending' },
  { id: 'done', label: 'Done', test: (r) => r.status === 'completed' },
  { id: 'limit', label: 'Hit the row limit', test: (r) => r.truncated },
  { id: 'retried', label: 'Retried', test: (r) => r.attempts > 1 },
  { id: 'mismatch', label: 'Differs from source', test: (r) => r.sourceMismatch },
];

function ChunksTab({ run, segment, onClearSegment }: { run: Run; segment?: Segment; onClearSegment: () => void }) {
  const inFlight = run.chunks.filter((c) => c.status === 'running' || c.status === 'launching').length;
  const all = useMemo(() => rowsFor(run), [run]);
  const [filter, setFilter] = useState<ChunkFilter>('all');
  const [text, setText] = useState('');
  const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f.id, all.filter(f.test).length])) as Record<ChunkFilter, number>, [all]);
  const rows = useMemo(() => {
    const t = text.trim().toLowerCase();
    const inSeg = segment ? new Set(segment.ids) : undefined;
    const test = FILTERS.find((f) => f.id === filter)!.test;
    return all.filter((r) => test(r) && (!inSeg || inSeg.has(r.id)) && (!t || `${r.id} ${r.window} ${r.detail} ${r.jobId}`.toLowerCase().includes(t)));
  }, [all, filter, text, segment]);
  const c = run.cache;
  // Every chunk done and nothing flagged: the table folds to one line (Show chunks opens it).
  const allDone = all.length > 0 && counts.done === all.length && !counts.limit && !counts.mismatch;
  const [showChunks, setShowChunks] = useState(false);
  const folded = allDone && !showChunks && !segment && !text.trim() && filter === 'all';
  return (
    <>
      {c && (
        <div className="span-12" id="run-cache">
          <Card>
            <Card.Header>
              <Card.Title>{run.config.export ? `Export to ${run.config.export.kind === 'lake' ? 'Lake' : 'Search'} dataset` : 'Lake cache'}</Card.Title>
              <Card.Description>
                {run.config.export
                  ? `${run.config.export.datasetId}${run.config.export.kind === 'lake' ? ` · Lake ${run.config.export.lakeId ?? 'default'}` : ` · Lakehouse${run.config.export.create?.engineId ? ` engine ${run.config.export.create.engineId}` : ''}`}`
                  : `${run.config.lake?.datasetId} · Lake ${run.config.lake?.lakeId}`}
              </Card.Description>
            </Card.Header>
            <Card.Content>
              <div className="stack-md">
                <div className="row">
                  <Text variant="body-sm-semibold">Create</Text><StepPill status={c.create} />
                  <Text variant="body-sm-semibold">Count</Text><StepPill status={c.verify} />
                  {!run.config.export && (
                    <>
                      <Text variant="body-sm-semibold">{run.config.lake?.destinations?.length ? 'Deliver' : 'Send'}</Text><StepPill status={c.send} />
                      <Text variant="body-sm-semibold">Delete</Text><StepPill status={c.cleanup} />
                    </>
                  )}
                </div>
                {run.config.export?.create?.engineId && c.create === 'pending' && c.engineStatus && c.engineStatus !== 'ready' && (
                  <Alert appearance="info" layout="inline">
                    {`Waiting for lakehouse engine ${run.config.export.create.engineId} to be Ready (now ${c.engineStatus}). Chunks start once the engine and the dataset exist. The run gives up after an hour.`}
                  </Alert>
                )}
                {c.verify === 'running' && (
                  <Text variant="body-sm-normal" color="subtle">
                    Counting {run.config.export ? 'the dataset' : 'the cache'} until two counts 30 seconds apart match ({fmtNum(c.verifyCount)} so far). New Lake data takes a little while to become searchable.
                  </Text>
                )}
                {c.note && <Text variant="body-sm-normal">{c.note}</Text>}
                {run.status === 'waiting_to_send' && !c.sendRequested && (
                  <Alert appearance="info" layout="inline">{run.config.lake?.destinations?.length ? 'Nothing has been delivered. Choose Deliver when you\'re ready.' : 'Nothing has been sent. Choose Send to Stream when you\'re ready.'}</Alert>
                )}
                {!!run.config.lake?.destinations?.length && (
                  <div className="stack-sm">
                    <HelpHeading help="Each destination is fed from the cache in batches of chunks. Counts come from each batch's search statistics: events sent to Stream, or written to the dataset.">Destinations</HelpHeading>
                    <Table aria-label="Destinations" columns={destColumns} items={destRows(run)} density="compact" visibleColumns={['destination', 'state', 'batches', 'events', 'dropped', 'detail']} />
                  </div>
                )}
              </div>
            </Card.Content>
          </Card>
        </div>
      )}
      {folded ? (
        <div className="span-12 panel row-between">
          <Text variant="body-sm-semibold">{`${fmtNum(counts.done)} of ${fmtNum(all.length)} ${all.length === 1 ? 'chunk' : 'chunks'} done${counts.retried ? `, ${fmtNum(counts.retried)} retried` : ''}`}</Text>
          <Button size="sm" variant="secondary" onClick={() => setShowChunks(true)}>Show chunks</Button>
        </div>
      ) : (
      <div className="span-12 stack-sm">
        {allDone && <div className="row-end"><Button size="sm" variant="tertiary" onClick={() => { setShowChunks(false); setFilter('all'); setText(''); onClearSegment(); }}>Hide chunks</Button></div>}
        <FilterToolbar
          selectedKeys={new Set()}
          filterInputProps={{ label: 'Filter chunks', placeholder: 'Filter chunks', value: text, onChange: setText }}
          renderActions={() => (
            <div className="row-tight">
              {FILTERS.filter((f) => f.id === 'all' || counts[f.id] > 0).map((f) => (
                <BooleanPillter key={f.id} label={`${f.label} (${fmtNum(counts[f.id])})`} checked={filter === f.id} onPress={() => setFilter(f.id)} />
              ))}
              {segment && <BooleanPillter label={`Time segment (${segment.chunks})`} checked onPress={onClearSegment} />}
            </div>
          )}
        />
        <Table aria-label="Chunks" columns={chunkColumns} items={rows} density="compact"
          visibleColumns={['id', 'window', 'status', 'attempts', 'events', 'sent', ...(run.config.verifyCounts ? ['source' as const] : []), 'duration', 'jobId', 'detail']} />
        {!rows.length && <Text color="subtle">No chunks match these filters.</Text>}
      </div>
      )}
      <div className="span-12 panel stack-sm">
        <HelpHeading help="The query as the run sent it to each chunk, with the delivery stage the app added.">Query</HelpHeading>
        <RunQuery config={run.config} />
        <Text variant="body-sm-normal" color="subtle">
          {run.config.chunkLabel} chunks · {run.flow ? `${Math.min(run.flow.limit, run.throttle?.limit ?? Infinity)} of up to ${run.config.concurrency} at a time (tuned to throughput)` : run.throttle ? `${run.throttle.limit} of ${run.config.concurrency} at a time (Cribl is throttling)` : `${run.config.concurrency} at a time`}{inFlight > run.config.concurrency ? ` (${inFlight} running now; no new search starts until fewer than ${run.config.concurrency} are)` : ''} · {run.config.order === 'newest' ? 'newest first' : 'oldest first'} · {tzLabel(run.config.timeZone)} · row limit {fmtNum(run.config.rowLimit)}
          {run.config.autoSplit ? ' · auto-split on' : ''} · {run.config.retries} retries · created by {run.createdBy ?? 'unknown'}
        </Text>
      </div>
    </>
  );
}

function ActivityTab({ run }: { run: Run }) {
  const lines = [...run.log].reverse();
  return (
    <div className="span-12 panel stack-sm">
      <div className="row-between">
        <HelpHeading help="The run's log: launches, retries, splits, commands and errors.">Activity</HelpHeading>
        <Text variant="body-sm-normal" color="subtle">Newest first · last {run.log.length} entries</Text>
      </div>
      {lines.map((l, i) => (
        <div key={i} className="log-line">
          <Text variant="body-sm-normal" color="subtle">{fmtStamp(l.at)}:{String(new Date(l.at).getSeconds()).padStart(2, '0')}</Text>
          <Text variant="body-sm-semibold" color={l.level === 'error' ? 'attention' : l.level === 'warn' ? 'warning' : 'subtle'}>{l.level}</Text>
          <Text variant="body-sm-normal">{l.chunkId ? `[${l.chunkId}] ` : ''}{l.message}</Text>
        </div>
      ))}
      {!lines.length && <Text color="subtle">No activity yet.</Text>}
      <div><Button size="sm" leadingIcon={Play} variant="tertiary" onClick={() => browserEngine.wake()}>Refresh</Button></div>
    </div>
  );
}
