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
import { Reload, Trash } from '@capra/icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { isTerminalJobStatus, type SearchJobInfo } from '../../shared/api';
import { writesData } from '../../shared/jobs';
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
  running: boolean;
  writes: boolean;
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
]);

function toRow(j: SearchJobInfo, tracked?: TrackedJob): Row {
  const running = !isTerminalJobStatus(j.status);
  const start = j.started ?? j.created ?? tracked?.at;
  return {
    id: j.id,
    status: j.status,
    query: j.query || tracked?.query || '—',
    source: tracked?.source ?? (/\bsc_run\b|sc_try/.test(j.query) ? 'A run' : '—'),
    owner: j.status === 'expired' ? '—' : j.appOwned ? 'This app (server-side)' : j.displayUser ?? j.user ?? '—',
    started: fmtStamp(start),
    duration: running ? 'Running…' : fmtDuration(j.completed && start ? j.completed - start : undefined),
    running,
    writes: writesData(j.query || tracked?.query || ''),
    startedAt: start,
    durationMs: running ? undefined : j.completed && start ? j.completed - start : undefined,
  };
}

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

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const tracked = await store.trackedJobs().catch(() => [] as TrackedJob[]);
      const byId = new Map(tracked.map((t) => [t.id, t]));
      if (scope === 'app') {
        const slice = tracked.slice((page - 1) * PAGE, page * PAGE);
        const found = slice.length ? (await api.listJobs({ ids: slice.map((t) => t.id), limit: PAGE })).items : [];
        const info = new Map(found.map((j) => [j.id, j]));
        // Jobs Cribl no longer has (expired from history) are shown as such and can be removed.
        setRows(slice.map((t) => toRow(info.get(t.id) ?? { id: t.id, query: t.query, status: 'expired', appOwned: false, raw: {} }, t)));
        setTotal(tracked.length);
      } else {
        const res = await api.listJobs({ limit: PAGE, offset: (page - 1) * PAGE });
        setRows(res.items.map((j) => toRow(j, byId.get(j.id))));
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

  const [statusPill, setStatusPill] = useState('all');
  const statusRows = useMemo(() => (statusPill === 'all' ? rows ?? [] : (rows ?? []).filter((r) => (statusPill === 'running' ? r.running : r.status === statusPill))), [rows, statusPill]);
  const view = useTableView(statusRows, {
    text: (r) => `${r.id} ${r.status} ${r.query} ${r.source} ${r.owner} ${r.started}`,
    sortValue: (r, c) => (c === 'started' ? r.startedAt : c === 'duration' ? r.durationMs : r[c as keyof Row]),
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

  const cancel = (r: Row) =>
    confirmWarning({
      title: `Cancel search job ${r.id}?`,
      content: r.writes ? 'The search stops. Events it already wrote stay where they are.' : 'The search stops. Results found so far stay available.',
      confirmButtonText: 'Cancel job',
      cancelButtonText: 'Keep running',
      onConfirm: async () => {
        await api.cancelJob(r.id);
        Toast.info(`Cancel requested for ${r.id}.`);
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
          if (r.running) await api.cancelJob(r.id);
          if (r.status !== 'expired') await api.deleteJob(r.id);
          await store.untrackJob(r.id).catch(() => undefined);
          Toast.success(`Deleted job ${r.id}.`);
        } catch (e) {
          Toast.error(`Could not delete ${r.id}: ${e instanceof Error ? e.message : String(e)}`);
        }
        await load();
      },
    });

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb>Search jobs</Breadcrumb></Breadcrumbs>}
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
              description={scope === 'app' ? 'Searches from a run\'s Results tab, a dataset\'s Search tab or the job viewer appear here.' : 'Cribl Search has no jobs you can see.'} />
          ) : rows ? (
            <>
            <TableFilterBar label="Filter search jobs" value={view.filter} onChange={view.setFilter} shown={view.items.length} total={rows.length} pills={pills} pill={statusPill} onPill={setStatusPill} />
            {(total ?? 0) > PAGE && <Text variant="body-sm-normal" color="subtle">Filtering and sorting apply to the jobs on this page.</Text>}
            {view.items.length === 0 ? (
              <EmptyState illustration="EmptyFolder" title="No jobs match" description="Change the filter or choose All." />
            ) : (
            <Table
              aria-label="Search jobs"
              columns={columns}
              items={view.items}
              sortDescriptor={view.sortDescriptor}
              onSortChange={view.onSortChange}
              visibleColumns={['id', 'status', 'query', 'source', 'owner', 'started', 'duration']}
              density="compact"
              renderActionColumn={(r) => (
                <div className="row-tight">
                  {r.status !== 'expired' && <Button size="sm" variant="tertiary" onClick={() => openJob(r.id, { onDeleted: () => void load() })}>Open</Button>}
                  {r.running && <Button size="sm" variant="tertiary" appearance="danger" onClick={() => cancel(r)}>Cancel</Button>}
                  <IconButton icon={Trash} size="sm" variant="tertiary" aria-label={`Delete search job ${r.id}`} onClick={() => remove(r)} />
                </div>
              )}
            />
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
    </>
  );
}
