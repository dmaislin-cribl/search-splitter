import { Alert, Breadcrumb, Breadcrumbs, Button, EmptyState, IconButton, Link, PageHeader, Pill, Table, Text, defineColumns, Spinner } from '@capra/core';
import { Lakehouse, PartitionOutlined, Reload, Trash } from '@capra/icons';
import { partitionAdvice, partitionLabel } from '../../shared/partitions';
import { datasetKind, kindCounts } from '../../shared/datasetKinds';
import { repartitionState } from '../lib/templates';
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
import { shownInPreview } from '../lib/preview';

type Row = {
  id: string;
  kind: string;
  type: string;
  provider: string;
  description: string;
  migratable: boolean;
  partitions: string;
  coarse: boolean;
};

/** Where a dataset lives or what it calls (shared/datasetKinds.ts). */
export const kindOf = (d: SearchDataset): string => datasetKind(d);

/** Navigation state that opens New run as a migration of `datasetId` into a Lakehouse dataset. */
export function migrateState(datasetId: string): NewRunState {
  return {
    name: `Migrate ${datasetId} to Lakehouse`,
    query: `dataset=${kqlString(datasetId)}`,
    exportTo: { kind: 'search', datasetId: '' },
  };
}

const columns = defineColumns<Row>([
  { id: 'id', label: 'Dataset', allowsHiding: false, allowsSorting: true, render: (v) => <Link href={`/explore/${encodeURIComponent(String(v))}`}>{String(v)}</Link> },
  { id: 'kind', label: 'Kind', allowsSorting: true, render: (v, r) => (r.provider ? <div className="stack-xs"><span>{String(v)}</span><Text variant="body-sm-normal" color="subtle">provider {r.provider}</Text></div> : String(v)) },
  { id: 'type', label: 'Type', allowsSorting: true },
  { id: 'partitions', label: 'Partitions', allowsSorting: true, render: (v, r) => (r.coarse ? <Pill appearance="warning">{String(v)}</Pill> : String(v)) },
  { id: 'description', label: 'Description', allowsSorting: true },
]);

export default function ExplorePage() {
  const navigate = useNavigate();
  const { data, error, loading, refresh } = usePolled(() => api.searchDatasets(), 60_000);
  const del = useDatasetDelete(() => void refresh());

  const rows: Row[] = useMemo(
    () =>
      (data ?? [])
        .filter((d) => !d.id.startsWith(CACHE_DATASET_PREFIX) && shownInPreview(d.id))
        .map((d) => ({
          id: d.id,
          kind: kindOf(d),
          provider: d.type === 'api_http' && d.provider ? d.provider : '',
          type: d.type ?? '—',
          description: d.description || '—',
          migratable: d.migratable,
          ...(() => { const a = partitionAdvice(d); return { partitions: partitionLabel(a) || '—', coarse: a.coarse }; })(),
        })),
    [data],
  );
  const [kind, setKind] = useState('all');
  const [engineOpen, setEngineOpen] = useState(false);
  const kindRows = useMemo(() => (kind === 'all' ? rows : rows.filter((r) => r.kind === kind)), [rows, kind]);
  const view = useTableView(kindRows, {
    text: (r) => `${r.id} ${r.kind} ${r.type} ${r.provider} ${r.description}`,
    initialSort: { column: 'id', direction: 'ascending' },
  });
  const pills = [{ id: 'all', label: 'All', count: rows.length }, ...kindCounts(data ?? []).map(({ kind: k }) => ({ id: k, label: k, count: rows.filter((r) => r.kind === k).length })).filter((p) => p.count > 0)];

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb>Datasets</Breadcrumb></Breadcrumbs>}
        actions={<div className="row-tight"><HelpTip placement="bottom" label="Datasets" text="Every Search dataset you can read. Open one to see its fields, summarize or search it, or set up Dataset Intelligence. Lake and S3 datasets can be migrated to Lakehouse. Sources partitioned by day can be re-partitioned by hour into a Lake dataset." /><Button size="sm" variant="secondary" leadingIcon={Lakehouse} onClick={() => setEngineOpen(true)}>New engine</Button><IconButton icon={Reload} aria-label="Refresh" variant="tertiary" onClick={() => void refresh()} /></div>}
      />
      <CreateEngineModal isOpen={engineOpen} onClose={() => setEngineOpen(false)} />
      {del.modal}
      <div className="content">
        {error && <div className="span-12"><Alert appearance="danger" title="Could not list Search datasets">{error}</Alert></div>}
        <div className="span-12">
          <Text variant="body-sm-normal" color="subtle">
            Open a dataset to see its fields, build a summary, or turn on Dataset Intelligence. Lake and S3 datasets can be migrated into a Lakehouse dataset, and sources partitioned only by day re-partitioned by hour. Lakehouse and Cribl Lake datasets you created can be deleted; the app asks you to type the name first.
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
                visibleColumns={['id', 'kind', 'type', 'partitions', 'description']}
                density="compact"
                renderActionColumn={(r) => {
                  const ds = data?.find((d) => d.id === r.id);
                  const can = ds ? del.check(ds) : undefined;
                  return (
                    // Two fixed slots on one line, so every row's buttons line up whichever ones it has.
                    <div className="table-actions">
                      <span className="table-actions-main">
                        {r.coarse ? (
                          <Button size="sm" variant="tertiary" leadingIcon={PartitionOutlined} onClick={() => navigate('/runs/new', { state: repartitionState(r.id) })}>
                            Re-partition by hour
                          </Button>
                        ) : r.migratable && (
                          <Button size="sm" variant="tertiary" leadingIcon={Lakehouse} onClick={() => navigate('/runs/new', { state: migrateState(r.id) })}>
                            Migrate to Lakehouse
                          </Button>
                        )}
                      </span>
                      <span className="table-actions-icon">
                        {ds && can?.ok && (
                          <IconButton icon={Trash} size="sm" variant="tertiary" aria-label={`Delete dataset ${r.id}`} onClick={() => del.ask(ds)} />
                        )}
                      </span>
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
