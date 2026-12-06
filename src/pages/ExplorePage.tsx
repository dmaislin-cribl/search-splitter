import { Alert, Breadcrumb, Breadcrumbs, Button, EmptyState, IconButton, Link, PageHeader, Pill, Table, Text, defineColumns, Spinner } from '@capra/core';
import { Lakehouse, Reload, Trash } from '@capra/icons';
import { useDatasetDelete } from '../components/DeleteDatasetModal';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { SearchDataset } from '../../shared/api';
import { kqlString } from '../../shared/query';
import { CACHE_DATASET_PREFIX } from '../../shared/types';
import { api } from '../lib/clients';
import { usePolled } from '../lib/hooks';
import type { NewRunState } from './NewRunPage';
import TableFilterBar from '../components/TableFilterBar';
import { useTableView } from '../lib/tableView';
import HelpTip from '../components/HelpTip';
import CreateEngineModal from '../components/CreateEngineModal';

type Row = {
  id: string;
  kind: string;
  type: string;
  intelligence: 'on' | 'off' | 'unknown';
  description: string;
  migratable: boolean;
};

export function kindOf(d: SearchDataset): string {
  if (d.lakehouse) return 'Lakehouse';
  if (/cribl_lake/i.test(d.type ?? '')) return 'Cribl Lake';
  if (/s3/i.test(d.type ?? '')) return 'Amazon S3';
  return 'Federated';
}

/** Navigation state that opens New run as a migration of `datasetId` into a Lakehouse dataset. */
export function migrateState(datasetId: string): NewRunState {
  return {
    name: `Migrate ${datasetId} to Lakehouse`,
    query: `dataset=${kqlString(datasetId)}`,
    exportTo: { kind: 'search', datasetId: '' },
  };
}

const INTEL: Record<Row['intelligence'], ['success' | 'default', string]> = {
  on: ['success', 'On'],
  off: ['default', 'Off'],
  unknown: ['default', 'Unknown'],
};

const columns = defineColumns<Row>([
  { id: 'id', label: 'Dataset', allowsHiding: false, allowsSorting: true, render: (v) => <Link href={`/explore/${encodeURIComponent(String(v))}`}>{String(v)}</Link> },
  { id: 'kind', label: 'Kind', allowsSorting: true },
  { id: 'type', label: 'Type', allowsSorting: true },
  { id: 'intelligence', label: 'Dataset Intelligence', allowsSorting: true, render: (v) => <Pill variant="muted" appearance={INTEL[v as Row['intelligence']][0]}>{INTEL[v as Row['intelligence']][1]}</Pill> },
  { id: 'description', label: 'Description', allowsSorting: true },
]);

const KINDS = ['Lakehouse', 'Cribl Lake', 'Amazon S3', 'Federated'];

export default function ExplorePage() {
  const navigate = useNavigate();
  const { data, error, loading, refresh } = usePolled(() => api.searchDatasets(), 60_000);
  const del = useDatasetDelete(() => void refresh());

  const rows: Row[] = useMemo(
    () =>
      (data ?? [])
        .filter((d) => !d.id.startsWith(CACHE_DATASET_PREFIX))
        .map((d) => ({
          id: d.id,
          kind: kindOf(d),
          type: d.type ?? '—',
          intelligence: d.intelligenceEnabled === undefined ? 'unknown' : d.intelligenceEnabled ? 'on' : 'off',
          description: d.description || '—',
          migratable: d.migratable,
        })),
    [data],
  );
  const [kind, setKind] = useState('all');
  const [engineOpen, setEngineOpen] = useState(false);
  const kindRows = useMemo(() => (kind === 'all' ? rows : rows.filter((r) => r.kind === kind)), [rows, kind]);
  const view = useTableView(kindRows, {
    text: (r) => `${r.id} ${r.kind} ${r.type} ${r.description} intelligence ${r.intelligence}`,
    initialSort: { column: 'id', direction: 'ascending' },
  });
  const pills = [{ id: 'all', label: 'All', count: rows.length }, ...KINDS.map((k) => ({ id: k, label: k, count: rows.filter((r) => r.kind === k).length }))];

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb>Datasets</Breadcrumb></Breadcrumbs>}
        actions={<div className="row-tight"><HelpTip placement="bottom" label="Datasets" text="Every Search dataset you can read. Open one to see its fields, summarize or search it, or set up Dataset Intelligence. Lake and S3 datasets can be migrated to Lakehouse." /><Button size="sm" variant="secondary" leadingIcon={Lakehouse} onClick={() => setEngineOpen(true)}>New engine</Button><IconButton icon={Reload} aria-label="Refresh" variant="tertiary" onClick={() => void refresh()} /></div>}
      />
      <CreateEngineModal isOpen={engineOpen} onClose={() => setEngineOpen(false)} />
      {del.modal}
      <div className="content">
        {error && <div className="span-12"><Alert appearance="danger" title="Could not list Search datasets">{error}</Alert></div>}
        <div className="span-12">
          <Text variant="body-sm-normal" color="subtle">
            Open a dataset to see its fields, build a summary, or turn on Dataset Intelligence. Lake and S3 datasets can be migrated into a Lakehouse dataset. Lakehouse and Cribl Lake datasets you created can be deleted; the app asks you to type the name first.
          </Text>
        </div>
        <div className="span-12">
          {!loading && !error && rows.length === 0 ? (
            <EmptyState illustration="EmptyFolder" title="No datasets" description="You don't have read access to any Search datasets." />
          ) : loading && !data ? (
            <Spinner title="Loading" />
          ) : (
            <div className="stack-sm">
              <TableFilterBar label="Filter datasets" value={view.filter} onChange={view.setFilter} shown={view.items.length} total={rows.length} pills={pills} pill={kind} onPill={setKind} />
              {view.items.length === 0 ? (
                <EmptyState illustration="EmptyFolder" title="No datasets match" description="Change the filter or choose All." />
              ) : (
              <Table
                aria-label="Search datasets"
                columns={columns}
                items={view.items}
                sortDescriptor={view.sortDescriptor}
                onSortChange={view.onSortChange}
                visibleColumns={['id', 'kind', 'type', 'intelligence', 'description']}
                density="compact"
                renderActionColumn={(r) => {
                  const ds = data?.find((d) => d.id === r.id);
                  const can = ds ? del.check(ds) : undefined;
                  return (
                    <div className="row-tight">
                      {r.migratable && (
                        <Button size="sm" variant="tertiary" leadingIcon={Lakehouse} onClick={() => navigate('/runs/new', { state: migrateState(r.id) })}>
                          Migrate to Lakehouse
                        </Button>
                      )}
                      {ds && can?.ok && (
                        <IconButton icon={Trash} size="sm" variant="tertiary" aria-label={`Delete dataset ${r.id}`} onClick={() => del.ask(ds)} />
                      )}
                    </div>
                  );
                }}
              />
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
