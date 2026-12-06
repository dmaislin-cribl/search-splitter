import { Alert, Breadcrumb, Breadcrumbs, Button, EmptyState, IconButton, Link, Modal, PageHeader, Pill, Table, Text, Toast, defineColumns, Spinner } from '@capra/core';
import { Reload, Trash } from '@capra/icons';
import { useMemo, useState } from 'react';
import type { LakeDataset } from '../../shared/api';
import { runIdFromDataset } from '../../shared/runs';
import { needsEngine } from '../../shared/store';
import { CACHE_DATASET_PREFIX, type RunSummary } from '../../shared/types';
import { deleteDatasets, sendCommand } from '../lib/actions';
import { api, store } from '../lib/clients';
import { fmtStamp } from '../lib/format';
import { useAppState, usePolled } from '../lib/hooks';
import HelpTip from '../components/HelpTip';
import TableFilterBar from '../components/TableFilterBar';
import { useTableView } from '../lib/tableView';

type Status = 'in_use' | 'waiting' | 'kept' | 'orphaned' | 'deleting';
const STATUS: Record<Status, ['info' | 'warning' | 'default' | 'danger', string]> = {
  in_use: ['info', 'In use'],
  waiting: ['warning', 'Waiting to send'],
  kept: ['default', 'Kept'],
  orphaned: ['danger', 'Orphaned'],
  deleting: ['default', 'Deleting'],
};

type Row = {
  id: string;
  status: Status;
  run: string;
  runId: string;
  retention: string;
  detail: string;
};

const columns = defineColumns<Row>([
  { id: 'id', label: 'Dataset', allowsHiding: false, allowsSorting: true },
  { id: 'status', label: 'Status', allowsSorting: true, render: (v) => <Pill variant="muted" appearance={STATUS[v as Status][0]}>{STATUS[v as Status][1]}</Pill> },
  { id: 'run', label: 'Run', allowsSorting: true, render: (v, r) => (r.runId && v !== '—' ? <Link href={`/runs/${r.runId}`}>{String(v)}</Link> : String(v)) },
  { id: 'retention', label: 'Retention', allowsSorting: true },
  { id: 'detail', label: 'Detail', allowsSorting: true },
]);

function statusOf(ds: LakeDataset, run?: RunSummary): Status {
  if (ds.deletionStartedAt) return 'deleting';
  if (!run) return 'orphaned';
  if (run.status === 'running') return 'in_use';
  if (run.status === 'waiting_to_send') return 'waiting';
  return 'kept';
}

export default function DatasetsPage() {
  const { settings } = useAppState();
  const [busy, setBusy] = useState(false);
  const { data, error, loading, refresh } = usePolled(
    async () => {
      const [datasets, runs] = await Promise.all([api.listDatasets(settings.lakeId), store.summaries()]);
      return { datasets: datasets.filter((d) => d.id.startsWith(CACHE_DATASET_PREFIX)), runs };
    },
    15_000,
    [settings.lakeId],
  );

  const rows: Row[] = useMemo(() => {
    if (!data) return [];
    const byId = new Map(data.runs.map((r) => [r.id, r]));
    return data.datasets.map((d) => {
      const runId = runIdFromDataset(d.id) ?? '';
      const run = byId.get(runId);
      const status = statusOf(d, run);
      return {
        id: d.id,
        status,
        run: run?.name ?? '—',
        runId: run ? runId : '',
        retention: d.retentionDays ? `${d.retentionDays} days` : '—',
        detail:
          status === 'deleting'
            ? `Deletion started ${fmtStamp(d.deletionStartedAt)}. Cribl can take 24 hours or more to finish.`
            : status === 'orphaned'
              ? 'No run in this app owns it (the run was deleted).'
              : status === 'in_use'
                ? 'The run is still writing to it.'
                : '',
      };
    });
  }, [data]);

  const deletable = (r: Row) => r.status !== 'in_use' && r.status !== 'deleting';

  async function remove(targets: Row[]) {
    setBusy(true);
    try {
      let ok = 0;
      const failures: string[] = [];
      for (const r of targets) {
        const run = r.runId ? await store.getRun(r.runId) : undefined;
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
    Modal.danger({
      title: targets.length === 1 ? 'Delete this cache dataset?' : `Delete ${targets.length} cache datasets?`,
      content: `${targets.map((t) => t.id).join(', ')} and the events in ${targets.length === 1 ? 'it' : 'them'} will be deleted from Lake "${settings.lakeId}". This can't be undone.${targets.some((t) => t.status === 'waiting') ? ' At least one run has not sent its cache yet.' : ''}`,
      confirmButtonText: 'Delete',
      onConfirm: () => remove(targets),
    });

  const orphans = rows.filter((r) => r.status === 'orphaned');
  const [status, setStatus] = useState('all');
  const statusRows = useMemo(() => (status === 'all' ? rows : rows.filter((r) => r.status === status)), [rows, status]);
  const view = useTableView(statusRows, {
    text: (r) => `${r.id} ${STATUS[r.status][1]} ${r.run} ${r.retention} ${r.detail}`,
    sortValue: (r, c) => (c === 'status' ? STATUS[r.status][1] : c === 'retention' ? (parseInt(r.retention, 10) || undefined) : r[c as keyof Row]),
    initialSort: { column: 'id', direction: 'descending' },
  });
  const pills = [{ id: 'all', label: 'All', count: rows.length }, ...(Object.keys(STATUS) as Status[]).map((k) => ({ id: k, label: STATUS[k][1], count: rows.filter((r) => r.status === k).length }))];

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb>Cache datasets</Breadcrumb></Breadcrumbs>}
        actions={
          <div className="row">
            <HelpTip placement="bottom" label="Cache datasets" text="Temporary Lake datasets made by Lake cache runs. Orphaned ones no longer belong to a run. Deleting one removes its events." />
            <IconButton icon={Reload} aria-label="Refresh" variant="tertiary" onClick={() => void refresh()} />
            {orphans.length > 0 && (
              <Button appearance="danger" leadingIcon={Trash} pending={busy} onClick={() => confirm(orphans)}>
                {`Delete ${orphans.length} orphaned`}
              </Button>
            )}
          </div>
        }
      />
      <div className="content">
        {error && <div className="span-12"><Alert appearance="danger" title="Could not list Lake datasets">{`${error} The Lake cache is only available on Cribl.Cloud.`}</Alert></div>}
        <div className="span-12">
          <Text variant="body-sm-normal" color="subtle">
            {`Only datasets named ${CACHE_DATASET_PREFIX}… in Lake "${settings.lakeId}" are shown, and only those can be deleted from here.`}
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
                visibleColumns={['id', 'status', 'run', 'retention', 'detail']}
                density="compact"
                renderActionColumn={(r) =>
                  deletable(r) ? <IconButton icon={Trash} aria-label={`Delete ${r.id}`} variant="tertiary" size="sm" onClick={() => confirm([r])} /> : <span />
                }
              />
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
