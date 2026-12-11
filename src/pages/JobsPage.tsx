import {
  Alert,
  Breadcrumb,
  Breadcrumbs,
  Button,
  EmptyState,
  IconButton,
  Link,
  PageHeader,
  Pagination,
  Pill,
  Spinner,
  Table,
  Text,
  Toast,
  ToggleButtonGroup,
  defineColumns,
} from '@capra/core';
import JobsLogsTabs from '../components/JobsLogsTabs';
import { Download, Reload, Trash } from '@capra/icons';
import type { Key } from '@capra/core';
import ExportResultsModal from '../components/ExportResultsModal';
import { epochSeconds, type ExportCandidate } from '../../shared/resultsExport';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, isTerminalJobStatus, type SearchJobInfo } from '../../shared/api';
import { removeJob, stopJob } from '../lib/jobControl';
import { APP_JOBS_SCAN, APP_JOBS_SCAN_PAGE, appIdsOf, appJobs, jobOwner, jobSource, writesData, type JobRunInfo } from '../../shared/jobs';
import { runsForJobs } from '../lib/jobRuns';

const APP_ID = appIdsOf(window.CRIBL_APP_ID);
import type { TrackedJob } from '../../shared/store';
import { JobLink, useOpenJob } from '../components/JobViewer';
import { api, store } from '../lib/clients';
import { searchHistoryUrl } from '../lib/criblLinks';
import { fmtDuration, fmtStamp } from '../lib/format';
import HelpTip from '../components/HelpTip';
import TableFilterBar from '../components/TableFilterBar';
import { useTableView } from '../lib/tableView';
import { confirmWarning, confirmDanger } from '../lib/confirm';

const PAGE = 50;
type Scope = 'app' | 'all';

type Row = {
  id: string;
  status: string;
  query: string;
  source: string;
  owner: string;
  started: string;
  duration: string;
  /** Events the job kept, from its results header ("—" until read). */
  events: string;
  eventsN?: number;
  running: boolean;
  writes: boolean;
  /** The job's own window in epoch seconds, when Cribl gave numbers. */
  earliest?: number;
  latest?: number;
  /** Raw values for sorting. */
  startedAt?: number;
  durationMs?: number;
};

const APPEARANCE: Record<string, 'success' | 'danger' | 'info' | 'warning' | 'default'> = {
  completed: 'success',
  failed: 'danger',
  canceled: 'warning',
  cancelled: 'warning',
  running: 'info',
  queued: 'info',
  new: 'info',
};

const columns = defineColumns<Row>([
  { id: 'id', label: 'Search job', allowsHiding: false, allowsSorting: true, render: (v) => <JobLink jobId={String(v)} /> },
  { id: 'status', label: 'Status', allowsSorting: true, render: (v) => <Pill appearance={APPEARANCE[String(v)] ?? 'default'}>{String(v)}</Pill> },
  { id: 'query', label: 'Query', allowsSorting: true, render: (v) => <span className="clip-2">{String(v)}</span> },
  { id: 'source', label: 'Started from', allowsSorting: true },
  { id: 'owner', label: 'Owner', allowsSorting: true },
  { id: 'started', label: 'Started', allowsSorting: true },
  { id: 'duration', label: 'Duration', allowsSorting: true },
  { id: 'events', label: 'Event count', allowsSorting: true },
]);

/** Counts of finished jobs, read once per job (a finished job's results don't change). */
type Counts = { stored?: number; matched?: number; limited?: boolean; error?: boolean };
const countCache = new Map<string, Counts>();

function eventsText(c: Counts | undefined, running: boolean): string {
  if (running) return 'Running…';
  if (!c) return '…';
  if (c.error || c.stored === undefined) return '—';
  const cut = c.limited || (c.matched !== undefined && c.matched > c.stored);
  return cut && c.matched !== undefined ? `${c.stored.toLocaleString()} of ${c.matched.toLocaleString()} (limit)` : c.stored.toLocaleString();
}

function toRow(j: SearchJobInfo, tracked?: TrackedJob, run?: JobRunInfo): Row {
  const running = !isTerminalJobStatus(j.status) && j.status !== 'expired';
  const start = j.started ?? j.created ?? tracked?.at;
  return {
    id: j.id,
    status: j.status,
    query: j.query || tracked?.query || '—',
    source: !tracked?.source && run ? `Run: ${run.runName}` : jobSource(j, APP_ID, tracked?.source),
    owner: jobOwner(j, run),
    started: fmtStamp(start),
    duration: running ? 'Running…' : fmtDuration(j.completed && start ? j.completed - start : undefined),
    events: j.status === 'expired' ? '—' : eventsText(countCache.get(j.id), running),
    eventsN: countCache.get(j.id)?.stored,
    running,
    writes: writesData(j.query || tracked?.query || ''),
    earliest: epochSeconds(j.earliest),
    latest: epochSeconds(j.latest),
    startedAt: start,
    durationMs: running ? undefined : j.completed && start ? j.completed - start : undefined,
  };
}

/**
 * History lists can report a job as running after it ended (Cribl caches job definitions for its list).
 * Read each running job's own status, so the page never shows a search running that isn't.
 */
async function confirmRunning(jobs: SearchJobInfo[]): Promise<SearchJobInfo[]> {
  const todo = jobs.filter((j) => !isTerminalJobStatus(j.status) && j.status !== 'expired').slice(0, CONFIRM_RUNNING_MAX);
  const real = new Map<string, string>();
  await Promise.all(todo.map(async (j) => {
    const st = await api.jobState(j.id).then((x) => x.status, (e) => (e instanceof ApiError && e.status === 404 ? 'expired' : undefined));
    if (st) real.set(j.id, st);
  }));
  return jobs.map((j) => (real.has(j.id) && real.get(j.id) !== j.status ? { ...j, status: real.get(j.id)! } : j));
}

/** Running rows whose status is read from the job itself on each load. */
const CONFIRM_RUNNING_MAX = 25;

/**
 * Search jobs page: every search the app started outside a run (they run as background jobs, so
 * they keep going after you leave), plus the caller's whole Cribl Search history. Open a job in the
 * viewer, cancel a running one, or delete one, each after a confirmation.
 */
export default function JobsPage() {
  const openJob = useOpenJob();
  const [scope, setScope] = useState<Scope>('app');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<Row[]>();
  const [total, setTotal] = useState<number>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<'all' | Set<Key>>(new Set());
  const [exporting, setExporting] = useState<ExportCandidate[]>();

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const tracked = await store.trackedJobs().catch(() => [] as TrackedJob[]);
      const byId = new Map(tracked.map((t) => [t.id, t]));
      if (scope === 'app') {
        // Every job Cribl tags with this app's id (run chunks and the searches the app runs as you),
        // from the newest APP_JOBS_SCAN jobs in history, plus the searches the app recorded itself.
        const scanned: SearchJobInfo[] = [];
        for (let offset = 0; offset < APP_JOBS_SCAN; offset += APP_JOBS_SCAN_PAGE) {
          const res = await api.listJobs({ limit: APP_JOBS_SCAN_PAGE, offset });
          scanned.push(...res.items);
          if (res.items.length < APP_JOBS_SCAN_PAGE) break;
        }
        const seen = new Set(scanned.map((j) => j.id));
        const older = tracked.filter((t) => !seen.has(t.id)).map((t) => t.id);
        const trackedFound: SearchJobInfo[] = [];
        for (let i = 0; i < older.length; i += 50) trackedFound.push(...(await api.listJobs({ ids: older.slice(i, i + 50), limit: 50 })).items);
        const all = appJobs(scanned, tracked, trackedFound, APP_ID);
        const shown = await confirmRunning(all.slice((page - 1) * PAGE, page * PAGE));
        const runs = await runsForJobs(shown.map((j) => j.id)).catch(() => new Map<string, JobRunInfo>());
        setRows(shown.map((j) => toRow(j, byId.get(j.id), runs.get(j.id))));
        setTotal(all.length);
      } else {
        const res = await api.listJobs({ limit: PAGE, offset: (page - 1) * PAGE });
        const runs = await runsForJobs(res.items.filter((j) => j.appId).map((j) => j.id)).catch(() => new Map<string, JobRunInfo>());
        setRows((await confirmRunning(res.items)).map((j) => toRow(j, byId.get(j.id), runs.get(j.id))));
        setTotal(res.total);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [scope, page]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => setSelected(new Set()), [scope, page]);

  // Event count: read each finished job's results header, a few at a time, then refresh the rows.
  const [countsTick, setCountsTick] = useState(0);
  useEffect(() => {
    const todo = (rows ?? []).filter((r) => !r.running && r.status !== 'expired' && !countCache.has(r.id)).map((r) => r.id);
    if (!todo.length) return;
    let live = true;
    (async () => {
      for (let i = 0; i < todo.length && live; i += 6) {
        await Promise.all(todo.slice(i, i + 6).map(async (id) => {
          const c = await api.resultCounts(id).catch(() => ({ error: true }) as Counts);
          countCache.set(id, c);
        }));
        if (live) setCountsTick((t) => t + 1);
      }
    })();
    return () => { live = false; };
  }, [rows]);
  const shownRows = useMemo(() => (rows ?? []).map((r) => (countCache.has(r.id) && r.events === '…' ? { ...r, events: eventsText(countCache.get(r.id), r.running), eventsN: countCache.get(r.id)?.stored } : r)), [rows, countsTick]); // eslint-disable-line react-hooks/exhaustive-deps -- counts live in a module cache; the tick says it changed

  const [statusPill, setStatusPill] = useState('all');
  const statusRows = useMemo(() => (statusPill === 'all' ? shownRows : shownRows.filter((r) => (statusPill === 'running' ? r.running : r.status === statusPill))), [shownRows, statusPill]);
  const view = useTableView(statusRows, {
    text: (r) => `${r.id} ${r.status} ${r.query} ${r.source} ${r.owner} ${r.started} ${r.events}`,
    sortValue: (r, c) => (c === 'started' ? r.startedAt : c === 'duration' ? r.durationMs : c === 'events' ? r.eventsN : r[c as keyof Row]),
  });
  const count = (f: (r: Row) => boolean) => (rows ?? []).filter(f).length;
  const pills = [
    { id: 'all', label: 'All', count: rows?.length ?? 0 },
    { id: 'running', label: 'Running', count: count((r) => r.running) },
    { id: 'completed', label: 'Completed', count: count((r) => r.status === 'completed') },
    { id: 'failed', label: 'Failed', count: count((r) => r.status === 'failed') },
    { id: 'canceled', label: 'Canceled', count: count((r) => r.status === 'canceled') },
    { id: 'expired', label: 'Expired', count: count((r) => r.status === 'expired') },
  ];

  // Refresh while something is running.
  const anyRunning = useMemo(() => rows?.some((r) => r.running), [rows]);
  useEffect(() => {
    if (!anyRunning) return;
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [anyRunning, load]);

  const pickedRows = shownRows.filter((r) => selected === 'all' ? view.items.includes(r) : selected.has(r.id));
  const exportPicked = () =>
    setExporting(pickedRows.map(toCandidate));
  const toCandidate = (r: Row): ExportCandidate => ({ jobId: r.id, earliest: r.earliest, latest: r.latest, events: r.eventsN, maybeCutOff: r.events.endsWith('(limit)') });

  const cancel = (r: Row) =>
    confirmWarning({
      title: `Cancel search job ${r.id}?`,
      content: r.writes ? 'The search stops. Events it already wrote stay where they are.' : 'The search stops. Results found so far stay available.',
      confirmButtonText: 'Cancel job',
      cancelButtonText: 'Keep running',
      onConfirm: async () => {
        const out = await stopJob(r.id);
        if (out.stopped) Toast.success(out.status === 'gone' ? `${r.id} is no longer in Cribl Search.` : `Stopped ${r.id} (Cribl reports it ${out.status}).`);
        else Toast.error(`Cribl still reports ${r.id} as ${out.status}${out.error ? `: ${out.error}` : ''}. Try Delete, which cancels it and removes it from history, or cancel it in Cribl Search.`);
        await load();
      },
    });

  const remove = (r: Row) =>
    confirmDanger({
      title: `Delete search job ${r.id}?`,
      content: `${r.running ? 'The job is canceled, then it' : 'The job'} and its stored results are removed from Cribl Search history.${r.writes ? ' Events it wrote to a dataset or Stream are not touched.' : ''} If a run started it, the run keeps its counts but can no longer open the job. This can't be undone.`,
      confirmButtonText: 'Delete job',
      onConfirm: async () => {
        try {
          if (r.status === 'expired') {
            await store.untrackJob(r.id).catch(() => undefined);
            Toast.success(`Removed ${r.id} from this list.`);
          } else {
            const out = await removeJob(r.id);
            if (out.error) Toast.error(`Cribl wouldn't delete ${r.id} (${out.error}). The app no longer lists it as its own search; ${out.stopped ? 'it has stopped' : `Cribl reports it ${out.status}`}.`);
            else Toast.success(`Deleted job ${r.id}.`);
          }
        } catch (e) {
          Toast.error(`Could not delete ${r.id}: ${e instanceof Error ? e.message : String(e)}`);
        }
        await load();
      },
    });

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb>Jobs and logs</Breadcrumb><Breadcrumb>Search jobs</Breadcrumb></Breadcrumbs>}
        navigation={<JobsLogsTabs active="jobs" />}
        actions={<div className="row-tight"><HelpTip placement="bottom" label="Search jobs" text="Searches you started in the app keep running as background jobs. Open one to see its results, or cancel or delete it. Run chunks are owned by the app and show under All History in Cribl Search." /><IconButton icon={Reload} aria-label="Refresh" variant="tertiary" onClick={() => void load()} /></div>}
      />
      <div className="content">
        <div className="span-12 stack-sm">
          <Text variant="body-sm-normal" color="subtle">
            Searches you start in the app run as background jobs in Cribl Search: they keep running if you leave the page or close the app. Open one to see its results, rerun it, or search its results with $vt_results.
          </Text>
          <ToggleButtonGroup
            aria-label="Which jobs"
            size="sm"
            disallowEmptySelection
            selectedKeys={new Set([scope])}
            onSelectionChange={(k) => {
              setScope(([...k][0] as Scope) ?? scope);
              setPage(1);
            }}
            items={[{ key: 'app', text: 'Started in this app' }, { key: 'all', text: 'All Search jobs I can see' }]}
          />
          <Text variant="body-sm-normal" color="subtle">
            {'Runs on the server-side engine search as the app, not as you. Cribl Search History lists those jobs under All History, not My History. '}
            <Link href={searchHistoryUrl()} isExternal>Open All History in Cribl Search</Link>
          </Text>
        </div>
        {error && <div className="span-12"><Alert appearance="danger" title="Could not list search jobs">{error}</Alert></div>}
        <div className="span-12 stack-sm">
          {!rows && loading ? (
            <Spinner title="Loading search jobs" />
          ) : rows && rows.length === 0 ? (
            <EmptyState illustration="EmptyFolder" title="No search jobs"
              description={scope === 'app' ? `No search this app started is among the newest ${APP_JOBS_SCAN} jobs in Cribl Search history: run chunks, estimates and searches from a run's Results tab, a dataset's Search tab or the job viewer appear here.` : 'Cribl Search has no jobs you can see.'} />
          ) : rows ? (
            <>
            <TableFilterBar label="Filter search jobs" value={view.filter} onChange={view.setFilter} shown={view.items.length} total={rows.length} pills={pills} pill={statusPill} onPill={setStatusPill} />
            {(total ?? 0) > PAGE && <Text variant="body-sm-normal" color="subtle">Filtering and sorting apply to the jobs on this page.</Text>}
            <div className="row-tight">
              <Button size="sm" variant={pickedRows.length ? 'primary' : 'secondary'} leadingIcon={Download} disabled={!pickedRows.length} onClick={exportPicked}>
                {pickedRows.length ? `Export results of ${pickedRows.length}` : 'Export results'}
              </Button>
              {pickedRows.length > 0 && <Button size="sm" variant="tertiary" onClick={() => setSelected(new Set())}>Clear selection</Button>}
              <Text variant="body-sm-normal" color="subtle">Tick searches to download their stored results as CSV: one file or one per search, plain or as a .zip or .tgz. Each row&apos;s download icon exports just that search, and a run&apos;s page exports all its chunks at once.</Text>
            </div>
            {view.items.length === 0 ? (
              <EmptyState illustration="EmptyFolder" title="No jobs match" description="Change the filter or choose All." />
            ) : (
            <div className="table-scroll">
            <Table
              aria-label="Search jobs"
              columns={columns}
              items={view.items}
              sortDescriptor={view.sortDescriptor}
              onSortChange={view.onSortChange}
              visibleColumns={['id', 'status', 'query', 'source', 'owner', 'started', 'duration', 'events']}
              density="compact"
              selectionMode="multiple"
              selectedKeys={selected}
              onSelectionChange={(k) => setSelected(k as 'all' | Set<Key>)}
              renderActionColumn={(r) => (
                <div className="row-nowrap">
                  {r.status !== 'expired' && <Button size="sm" variant="tertiary" onClick={() => openJob(r.id, { onDeleted: () => void load() })}>Open</Button>}
                  {r.status !== 'expired' && !r.running && <IconButton icon={Download} size="sm" variant="tertiary" aria-label={`Export results of ${r.id}`} onClick={() => setExporting([toCandidate(r)])} />}
                  {r.running && <Button size="sm" variant="tertiary" appearance="danger" aria-label={`Cancel search job ${r.id}`} onClick={() => cancel(r)}>Cancel</Button>}
                  <IconButton icon={Trash} size="sm" variant="tertiary" aria-label={`Delete search job ${r.id}`} onClick={() => remove(r)} />
                </div>
              )}
            />
            </div>
            )}
            </>
          ) : null}
          {(total ?? 0) > PAGE && (
            <div className="row-end">
              <Pagination aria-label="Job pages" total={total ?? 0} pageSize={PAGE} current={page} onChange={(p) => setPage(p)} disabled={loading} />
            </div>
          )}
          {scope === 'all' && total === undefined && rows && rows.length === PAGE && (
            <div className="row-end"><Button size="sm" variant="secondary" onClick={() => setPage((p) => p + 1)}>Older jobs</Button></div>
          )}
        </div>
      </div>
      {exporting && <ExportResultsModal title="Export search results" fileBase={exporting.length === 1 ? `search-job_${exporting[0]!.jobId}` : `search-results_${new Date().toISOString().slice(0, 16).replace(/[-:]/g, '')}`} candidates={exporting} onClose={() => setExporting(undefined)} />}
    </>
  );
}
