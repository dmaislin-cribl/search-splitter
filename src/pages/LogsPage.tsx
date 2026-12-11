import {
  Alert,
  BooleanPillter,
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
  Table,
  Text,
  ToggleButtonGroup,
  defineColumns,
} from '@capra/core';
import JobsLogsTabs from '../components/JobsLogsTabs';
import { Reload } from '@capra/icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { appLogsQuery, INTERNAL_LOGS_DATASET, LOG_AREA_LABEL, LOG_AREAS, mergeLogRows, parseLogRow, runLogRows, type AppLogRow, type LogArea } from '../../shared/appLogs';
import type { Run } from '../../shared/types';
import HelpTip from '../components/HelpTip';
import { JobLink } from '../components/JobViewer';
import TableFilterBar from '../components/TableFilterBar';
import { api, store } from '../lib/clients';
import { fmtStamp } from '../lib/format';
import { useTableView } from '../lib/tableView';

const RANGES = [
  { key: '3600', text: 'Last hour' },
  { key: '14400', text: '4 hours' },
  { key: '86400', text: '24 hours' },
  { key: '604800', text: '7 days' },
];
/** Runs whose engine log is read for the Logs page (the most recently updated ones). */
const MAX_RUNS = 40;

// A type literal (not an interface) so Capra's Table accepts it as a record.
type Row = {
  id: string;
  at: number;
  time: string;
  area: LogArea;
  level: AppLogRow['level'];
  message: string;
  where: string;
  jobId?: string;
  runId?: string;
  runName?: string;
  detail?: string;
  note?: string;
};

const LEVEL: Record<AppLogRow['level'], { text: string; appearance: 'default' | 'warning' | 'danger' }> = {
  info: { text: 'Info', appearance: 'default' },
  warn: { text: 'Warning', appearance: 'warning' },
  error: { text: 'Error', appearance: 'danger' },
};
const AREA: Record<LogArea, 'info' | 'highlight' | 'success' | 'default'> = { run: 'info', search: 'default', notification: 'highlight', backend: 'success' };

/**
 * Logs: everything about this app's work in one place, and nothing else. Cribl's internal logs
 * (cribl_internal_logs) filtered to this app (its searches, its alert notifications, its
 * server-side engine) plus each run's own engine log. Filter by time, run, area and errors.
 */
export default function LogsPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const runId = params.get('run') ?? undefined;
  const [range, setRange] = useState(params.get('range') ?? '86400');
  const [errorsOnly, setErrorsOnly] = useState(params.get('errors') === '1');
  const [rows, setRows] = useState<Row[]>();
  const [loading, setLoading] = useState(false);
  const [criblError, setCriblError] = useState<string>();
  const [runError, setRunError] = useState<string>();
  const [names, setNames] = useState<Map<string, string>>(new Map());

  const load = useCallback(async () => {
    setLoading(true);
    setCriblError(undefined);
    setRunError(undefined);
    const now = Date.now();
    const since = now - Number(range) * 1000;
    const filter = { runId, errorsOnly };
    const fromCribl = api
      .runAndWait(appLogsQuery({ ...filter, limit: 1000 }), Math.floor(since / 1000), Math.floor(now / 1000), 1000, 120_000)
      .then((r) => r.rows.map(parseLogRow).filter((x) => !errorsOnly || x.level !== 'info'))
      .catch((e: unknown) => {
        setCriblError(e instanceof Error ? e.message : String(e));
        return [] as AppLogRow[];
      });
    const fromRuns = (async () => {
      const all = await store.summaries();
      setNames(new Map(all.map((s) => [s.id, s.name])));
      const ids = all.filter((s) => (runId ? s.id === runId : s.updatedAt >= since)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_RUNS).map((s) => s.id);
      const runs = (await Promise.all(ids.map((id) => store.getRun(id).catch(() => undefined)))).filter((r): r is Run => !!r);
      return runLogRows(runs, { ...filter, since });
    })().catch((e: unknown) => {
      setRunError(e instanceof Error ? e.message : String(e));
      return [] as AppLogRow[];
    });
    const [a, b] = await Promise.all([fromCribl, fromRuns]);
    setRows(mergeLogRows(a, b).map((r, i) => ({ ...r, id: `${r.at}-${i}`, time: fmtStamp(r.at), where: r.jobId ?? r.runId ?? '' })));
    setLoading(false);
  }, [range, runId, errorsOnly]);

  useEffect(() => {
    void load();
  }, [load]);

  const setParam = (k: string, v?: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };

  const [area, setArea] = useState<string>('all');
  const areaRows = useMemo(() => (area === 'all' ? rows ?? [] : (rows ?? []).filter((r) => r.area === area)), [rows, area]);
  const view = useTableView(areaRows, {
    initialFilter: params.get('q') ?? undefined,
    text: (r) => `${r.time} ${LOG_AREA_LABEL[r.area]} ${r.level} ${r.message} ${r.jobId ?? ''} ${r.runId ?? ''} ${r.detail ?? ''}`,
    sortValue: (r, c) => (c === 'time' ? r.at : String(r[c as keyof Row] ?? '')),
  });
  const pills = [
    { id: 'all', label: 'All', count: rows?.length ?? 0 },
    ...LOG_AREAS.map((a) => ({ id: a, label: LOG_AREA_LABEL[a], count: (rows ?? []).filter((r) => r.area === a).length })),
  ];

  const showDetail = (r: Row) =>
    Modal.info({
      title: `${LOG_AREA_LABEL[r.area]} · ${r.time}`,
      content: (
        <div className="stack-sm">
          <Text>{r.message}</Text>
          {r.note && <Text variant="body-sm-normal" color="subtle">{r.note}</Text>}
          {r.detail && <pre className="mono log-detail">{r.detail}</pre>}
        </div>
      ),
    });

  const columns = defineColumns<Row>([
    { id: 'time', label: 'Time', allowsSorting: true },
    { id: 'area', label: 'Area', allowsSorting: true, render: (v) => <Pill variant="muted" appearance={AREA[v as LogArea]} inline>{LOG_AREA_LABEL[v as LogArea]}</Pill> },
    { id: 'level', label: 'Level', allowsSorting: true, render: (v) => <Pill variant="muted" appearance={LEVEL[v as AppLogRow['level']].appearance} inline>{LEVEL[v as AppLogRow['level']].text}</Pill> },
    { id: 'message', label: 'Message', allowsSorting: true, render: (v) => <span className="clip-2">{String(v)}</span> },
    {
      id: 'where', label: 'Run or job', allowsSorting: true,
      render: (_v, r) => (
        <div className="stack-xs">
          {r.runId && <Link href={`/runs/${r.runId}`}>{r.runName ?? names.get(r.runId) ?? r.runId}</Link>}
          {r.jobId && <JobLink jobId={r.jobId} />}
        </div>
      ),
    },
  ]);

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb>Jobs and logs</Breadcrumb><Breadcrumb>Logs</Breadcrumb></Breadcrumbs>}
        navigation={<JobsLogsTabs active="logs" />}
        actions={
          <div className="row-tight">
            <HelpTip placement="bottom" label="Logs" text={`Only this app's lines: its searches (run chunks, deliveries, count checks and alert searches) from Cribl Search's audit log, its alert notifications from Cribl's Notifications service, its server-side engine, and each run's own log. Cribl's lines come from the ${INTERNAL_LOGS_DATASET} dataset, so reading them needs access to it.`} />
            <IconButton icon={Reload} aria-label="Refresh" variant="tertiary" onClick={() => void load()} />
          </div>
        }
      />
      <div className="content">
        <div className="span-12 stack-sm">
          <Text variant="body-sm-normal" color="subtle">
            Searches, errors and notifications for this app only: every search a run started and how it ended, when Cribl sent each alert, the app&apos;s server-side engine, and each run&apos;s own log. Cribl Search adds its lines about a minute after they happen.
          </Text>
          <div className="row">
            <ToggleButtonGroup size="sm" aria-label="Time range" disallowEmptySelection selectedKeys={new Set([range])}
              onSelectionChange={(k) => { const v = String([...k][0] ?? range); setRange(v); setParam('range', v); }} items={RANGES} />
            <BooleanPillter label="Warnings and errors only" checked={errorsOnly} onPress={() => { setErrorsOnly(!errorsOnly); setParam('errors', errorsOnly ? undefined : '1'); }} />
            {runId && (
              <div className="row-tight">
                <Pill variant="muted" appearance="info" inline>{`Run ${names.get(runId) ?? runId}`}</Pill>
                <Button size="sm" variant="tertiary" onClick={() => setParam('run')}>All runs</Button>
                <Button size="sm" variant="tertiary" onClick={() => navigate(`/runs/${runId}`)}>Open the run</Button>
              </div>
            )}
          </div>
        </div>
        {criblError && (
          <div className="span-12">
            <Alert appearance="warning" title="Could not read Cribl's logs for this app">
              {`${criblError}. The Logs page reads the ${INTERNAL_LOGS_DATASET} dataset in Cribl Search as you, so it needs a role that can search it (Admin or a role with that dataset). Run logs below still show.`}
            </Alert>
          </div>
        )}
        {runError && <div className="span-12"><Alert appearance="danger" title="Could not read the run logs">{runError}</Alert></div>}
        <div className="span-12 stack-sm">
          {!rows ? (
            <Spinner title="Reading the logs" />
          ) : rows.length === 0 ? (
            <EmptyState illustration="EmptyFolder" title={loading ? 'Reading the logs…' : 'Nothing logged'}
              description={errorsOnly ? 'No warnings or errors in this time range. Turn off "Warnings and errors only" to see everything.' : 'Nothing from this app in this time range. Try a longer range.'} />
          ) : (
            <>
              <TableFilterBar label="Filter logs" value={view.filter} onChange={view.setFilter} shown={view.items.length} total={areaRows.length} pills={pills} pill={area} onPill={setArea} />
              {view.items.length === 0 ? (
                <EmptyState illustration="EmptyFolder" title="No lines match" description="Change the filter or choose All." />
              ) : (
                <Table
                  aria-label="App logs"
                  columns={columns}
                  items={view.items}
                  sortDescriptor={view.sortDescriptor}
                  onSortChange={view.onSortChange}
                  visibleColumns={['time', 'area', 'level', 'message', 'where']}
                  density="compact"
                  renderActionColumn={(r) => (
                    <div className="row-tight">{(r.detail || r.note) && <Button size="sm" variant="tertiary" onClick={() => showDetail(r)}>Details</Button>}</div>
                  )}
                />
              )}
              {rows.length >= 1000 && <Text variant="body-sm-normal" color="subtle">Showing the newest 1,000 lines. Pick a shorter range or a run to see older ones.</Text>}
            </>
          )}
        </div>
      </div>
    </>
  );
}
