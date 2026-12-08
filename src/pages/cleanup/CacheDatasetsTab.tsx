import { Alert, Button, EmptyState, IconButton, Link, Pill, Table, Text, Toast, defineColumns, Spinner } from '@capra/core';
import { Reload, Trash } from '@capra/icons';
import { useMemo, useState } from 'react';
import { cacheDatasetRow, isCacheDataset, LEGACY_CACHE_PREFIXES, type CacheDatasetRow, type CacheStatus } from '../../../shared/cacheDatasets';
import { needsEngine } from '../../../shared/store';
import { CACHE_DATASET_PREFIX, type Run } from '../../../shared/types';
import { deleteDatasets, sendCommand } from '../../lib/actions';
import { api, store } from '../../lib/clients';
import { fmtStamp } from '../../lib/format';
import { useAppState, usePolled } from '../../lib/hooks';
import HelpTip from '../../components/HelpTip';
import TableFilterBar from '../../components/TableFilterBar';
import { useTableView } from '../../lib/tableView';
import { confirmDanger } from '../../lib/confirm';

const STATUS: Record<CacheStatus, ['info' | 'warning' | 'default' | 'danger', string]> = {
  in_use: ['info', 'In use'],
  waiting: ['warning', 'Waiting to send'],
  stopped: ['warning', 'Run stopped'],
  kept: ['default', 'Kept'],
  orphaned: ['danger', 'Orphaned'],
  deleting: ['default', 'Deleting'],
};

// A type literal (not an interface) so Capra's Table accepts it as a record.
type Row = {
  id: string;
  status: CacheStatus;
  run: string;
  runId: string;
  created: string;
  expires: string;
  retention: string;
  detail: string;
  canDelete: boolean;
  createdAt?: number;
  expiresAt?: number;
};

const columns = defineColumns<Row>([
  { id: 'id', label: 'Dataset', allowsHiding: false, allowsSorting: true },
  { id: 'status', label: 'Status', allowsSorting: true, render: (v) => <Pill variant="muted" appearance={STATUS[v as CacheStatus][0]}>{STATUS[v as CacheStatus][1]}</Pill> },
  { id: 'run', label: 'Run', allowsSorting: true, render: (v, r) => (r.runId ? <Link href={`/runs/${r.runId}`}>{String(v)}</Link> : String(v)) },
  { id: 'created', label: 'Created', allowsSorting: true },
  { id: 'expires', label: 'Retention ends', allowsSorting: true },
  { id: 'retention', label: 'Retention', allowsSorting: true },
  { id: 'detail', label: 'Detail', allowsSorting: true, render: (v) => <Text variant="body-sm-normal">{String(v)}</Text> },
]);

/** Most datasets ever read in full per refresh (the rest are judged from their summary alone). */
const MAX_RUN_READS = 60;

function toRow(r: CacheDatasetRow): Row {
  return {
    id: r.id,
    status: r.status,
    run: r.runName ?? (r.legacy ? 'Search Chunker (older app)' : '—'),
    runId: r.runId ?? '',
    created: r.createdAt ? fmtStamp(r.createdAt) : '—',
    expires: r.expiresAt ? fmtStamp(r.expiresAt) : '—',
    retention: r.retentionDays ? `${r.retentionDays} days` : '—',
    detail: r.detail,
    canDelete: r.canDelete,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
  };
}

/** Cleanup page, Cache datasets tab: the Lake cache datasets (this app's and the older app's). */
export default function CacheDatasetsTab() {
  const { settings } = useAppState();
  const [busy, setBusy] = useState(false);
  const { data, error, loading, refresh } = usePolled(
    async () => {
      const [datasets, summaries] = await Promise.all([api.listDatasets(settings.lakeId), store.summaries()]);
      const caches = datasets.filter((d) => isCacheDataset(d.id));
      const ids = new Set(summaries.map((s) => s.id));
      const owned = caches.map((d) => d.id.slice(CACHE_DATASET_PREFIX.length)).filter((id) => ids.has(id)).slice(0, MAX_RUN_READS);
      const runs = new Map<string, Run>();
      await Promise.all(owned.map(async (id) => {
        const r = await store.getRun(id).catch(() => undefined);
        if (r) runs.set(id, r);
      }));
      return { caches, runs };
    },
    15_000,
    [settings.lakeId],
  );

  const rows: Row[] = useMemo(() => {
    if (!data) return [];
    return data.caches.map((d) => {
      const run = d.id.startsWith(CACHE_DATASET_PREFIX) ? data.runs.get(d.id.slice(CACHE_DATASET_PREFIX.length)) : undefined;
      return toRow(cacheDatasetRow(d, run, !!run && needsEngine(run) && run.status !== 'waiting_to_send'));
    });
  }, [data]);

  const deletable = (r: Row) => r.canDelete;

  async function remove(targets: Row[]) {
    setBusy(true);
    try {
      let ok = 0;
      const failures: string[] = [];
      for (const r of targets) {
        const run = r.runId ? data?.runs.get(r.runId) ?? (await store.getRun(r.runId)) : undefined;
        if (run && !needsEngine(run)) {
          // Owned by an idle run: record the cleanup on the run as well.
          await sendCommand(run, 'deleteCache').then(() => ok++, (e) => failures.push(`${r.id}: ${e instanceof Error ? e.message : String(e)}`));
        } else {
          const res = await deleteDatasets(settings.lakeId, [r.id]);
          ok += res.deleted.length;
          failures.push(...res.failed.map((f) => `${f.id}: ${f.error}`));
        }
      }
      if (ok) Toast.success(`Deletion started for ${ok} ${ok === 1 ? 'dataset' : 'datasets'}.`);
      if (failures.length) Toast.error(`Could not delete: ${failures.join('; ')}`);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  const confirm = (targets: Row[]) =>
    confirmDanger({
      title: targets.length === 1 ? 'Delete this cache dataset?' : `Delete ${targets.length} cache datasets?`,
      content: `${targets.map((t) => t.id).join(', ')} and the events in ${targets.length === 1 ? 'it' : 'them'} will be deleted from Lake "${settings.lakeId}". This can't be undone.${targets.some((t) => t.status === 'waiting') ? ' At least one run has not sent its cache yet, and can no longer be sent once it is gone.' : ''}${targets.some((t) => t.status === 'stopped') ? ' The events a stopped run already saved go with it.' : ''}`,
      confirmButtonText: 'Delete',
      onConfirm: () => remove(targets),
    });

  const orphans = rows.filter((r) => r.status === 'orphaned');
  const [status, setStatus] = useState('all');
  const statusRows = useMemo(() => (status === 'all' ? rows : rows.filter((r) => r.status === status)), [rows, status]);
  const view = useTableView(statusRows, {
    text: (r) => `${r.id} ${STATUS[r.status][1]} ${r.run} ${r.retention} ${r.detail}`,
    sortValue: (r, c) => (c === 'status' ? STATUS[r.status][1] : c === 'retention' ? (parseInt(r.retention, 10) || undefined) : c === 'created' ? r.createdAt : c === 'expires' ? r.expiresAt : (r[c as keyof Row] as string)),
    initialSort: { column: 'id', direction: 'descending' },
  });
  const pills = [{ id: 'all', label: 'All', count: rows.length }, ...(Object.keys(STATUS) as CacheStatus[]).map((k) => ({ id: k, label: STATUS[k][1], count: rows.filter((r) => r.status === k).length }))];

  return (
    <>
      <div className="span-12 row-between">
        <Text variant="body-md-semibold">Cache datasets</Text>
        <div className="row">
          <HelpTip placement="bottom" label="Cache datasets" text="Temporary Lake datasets made by Lake cache runs, including ones left by the older Search Chunker app. Orphaned ones no longer belong to a run, or should have been deleted after sending. Run stopped means the run ended before sending. Deleting one removes its events." />
          <IconButton icon={Reload} aria-label="Refresh cache datasets" variant="tertiary" onClick={() => void refresh()} />
          {orphans.length > 0 && (
            <Button appearance="danger" leadingIcon={Trash} pending={busy} onClick={() => confirm(orphans)}>
              {`Delete ${orphans.length} orphaned`}
            </Button>
          )}
        </div>
      </div>
        {error && <div className="span-12"><Alert appearance="danger" title="Could not list Lake datasets">{`${error} The Lake cache is only available on Cribl.Cloud.`}</Alert></div>}
        <div className="span-12">
          <Text variant="body-sm-normal" color="subtle">
            {`Only datasets named ${CACHE_DATASET_PREFIX}… (this app) or ${LEGACY_CACHE_PREFIXES.join('…, ')}… (the older Search Chunker app) in Lake "${settings.lakeId}" are shown, and only those can be deleted from here. Retention ends is when Lake removes a dataset nobody deleted.`}
          </Text>
        </div>
        <div className="span-12">
          {!loading && !error && rows.length === 0 ? (
            <EmptyState illustration="EmptyFolder" title="No cache datasets" description="Lake cache runs create one here while they collect events." />
          ) : loading && !data ? (
            <Spinner title="Loading" />
          ) : (
            <div className="stack-sm">
              <TableFilterBar label="Filter cache datasets" value={view.filter} onChange={view.setFilter} shown={view.items.length} total={rows.length} pills={pills} pill={status} onPill={setStatus} />
              {view.items.length === 0 ? (
                <EmptyState illustration="EmptyFolder" title="No cache datasets match" description="Change the filter or choose All." />
              ) : (
              <Table
                aria-label="Cache datasets"
                columns={columns}
                items={view.items}
                sortDescriptor={view.sortDescriptor}
                onSortChange={view.onSortChange}
                visibleColumns={['id', 'status', 'run', 'created', 'expires', 'detail']}
                density="compact"
                renderActionColumn={(r) =>
                  deletable(r) ? <IconButton icon={Trash} aria-label={`Delete ${r.id}`} variant="tertiary" size="sm" onClick={() => confirm([r])} /> : <span />
                }
              />
              )}
            </div>
          )}
        </div>
    </>
  );
}
