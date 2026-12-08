import { Alert, Breadcrumb, Breadcrumbs, Card, EmptyState, IconButton, Link, PageHeader, Pill, Spinner, TabNav, Table, Text, Toast, defineColumns } from '@capra/core';
import { Reload, Trash } from '@capra/icons';
import { useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { type AppDataset, type GroupInventory, type StreamItem, appDatasets, classifyGroup, deleteStreamItem, filesForDelete, lakeDestinationFor, runIndex, streamItemLabel } from '../../shared/appInventory';
import { ALERTS_DATASET, CRIBL_HTTP_ID } from '../../shared/ids';
import { checkCriblHttp } from '../../shared/streamRouting';
import type { Run, RunSummary } from '../../shared/types';
import AlertSearchesCard from '../components/AlertSearchesCard';
import HelpTip from '../components/HelpTip';
import StreamSteps from '../components/StreamSteps';
import { api, store } from '../lib/clients';
import { streamGroupUrl } from '../lib/criblLinks';
import { usePolled } from '../lib/hooks';
import CacheDatasetsTab from './cleanup/CacheDatasetsTab';
import { confirmDanger } from '../lib/confirm';

/** Most runs read in full per refresh (newest first), to find what they created. */
const MAX_RUN_READS = 60;
const ACTIVE = new Set<RunSummary['status']>(['running', 'paused', 'waiting_to_send']);
const isActive = (r: Pick<Run, 'status'>) => ACTIVE.has(r.status);

const TABS = [
  { key: 'stream', name: 'Stream items' },
  { key: 'lake', name: 'Lake datasets' },
  { key: 'cache', name: 'Cache datasets' },
  { key: 'alerts', name: 'Alert searches' },
  { key: 'other', name: 'Other' },
] as const;
type TabKey = (typeof TABS)[number]['key'];

const STATUS: Record<StreamItem['status'], ['info' | 'warning' | 'default', string]> = {
  in_use: ['info', 'In use'],
  left_over: ['warning', 'Left over'],
  reusable: ['default', 'Reusable Route'],
};

type ItemRow = {
  /** Row key: group, kind and id. */
  id: string;
  name: string;
  group: string;
  kind: string;
  status: StreamItem['status'];
  run: string;
  runId: string;
  detail: string;
  item: StreamItem;
};

const itemColumns = defineColumns<ItemRow>([
  { id: 'name', label: 'Item', allowsHiding: false, allowsSorting: true },
  { id: 'kind', label: 'Kind', allowsSorting: true },
  { id: 'group', label: 'Worker Group', allowsSorting: true },
  { id: 'status', label: 'Status', allowsSorting: true, render: (v) => <Pill variant="muted" appearance={STATUS[v as StreamItem['status']][0]}>{STATUS[v as StreamItem['status']][1]}</Pill> },
  { id: 'run', label: 'Added by', allowsSorting: true, render: (v, r) => (r.runId ? <Link href={`/runs/${encodeURIComponent(r.runId)}`}>{String(v)}</Link> : String(v)) },
  { id: 'detail', label: 'Detail', render: (v) => <Text variant="body-sm-normal">{String(v)}</Text> },
]);

type DatasetRow = {
  id: string;
  why: string;
  run: string;
  runId: string;
  state: string;
  link: string;
};

const datasetColumns = defineColumns<DatasetRow>([
  { id: 'id', label: 'Dataset', allowsHiding: false, allowsSorting: true },
  { id: 'why', label: 'Created for', allowsSorting: true },
  { id: 'run', label: 'Run', allowsSorting: true, render: (v, r) => (r.runId ? <Link href={`/runs/${encodeURIComponent(r.runId)}`}>{String(v)}</Link> : String(v)) },
  { id: 'state', label: 'Status', render: (v) => <Text variant="body-sm-normal">{String(v)}</Text> },
  { id: 'link', label: 'Delete', render: (v, r) => (v ? <Link href={`/explore/${encodeURIComponent(r.id)}`}>Open in Datasets to delete</Link> : <Text variant="body-sm-normal" color="subtle">—</Text>) },
]);

const WHY: Record<AppDataset['why'], string> = {
  lake_destination: 'A Cribl Lake Destination (Stream replay)',
  export: 'Export from a run',
  alerts: 'Run alerts (search_splitter_alert_* searches read it)',
};

interface Inventory {
  groups: GroupInventory[];
  runs: Run[];
  summaries: RunSummary[];
  datasets: AppDataset[];
  lakeIds: Set<string>;
  sources: Array<{ group: string; on: boolean; byApp: string[] }>;
}

async function loadInventory(): Promise<Inventory> {
  const [summaries, groupList] = await Promise.all([store.summaries(), api.workerGroups().catch(() => [])]);
  const runs = (await Promise.all(summaries.slice(0, MAX_RUN_READS).map((s) => store.getRun(s.id).catch(() => undefined)))).filter((r): r is Run => !!r);
  const { infos, creators } = runIndex(runs, isActive);
  // Runs not read in full still count for who owns a Route.
  for (const s of summaries) if (!infos.some((i) => i.id === s.id)) infos.push({ id: s.id, name: s.name, active: ACTIVE.has(s.status) });
  const groups = await Promise.all(groupList.map(async (g): Promise<GroupInventory> => {
    try {
      const [table, outputs, status] = await Promise.all([api.routesTable(g.id), api.streamOutputs(g.id), api.versionStatus(g.id).catch(() => undefined)]);
      return classifyGroup(g.id, table, outputs, status, infos, creators);
    } catch (e) {
      return { group: g.id, items: [], pendingFiles: [], error: e instanceof Error ? e.message : String(e) };
    }
  }));
  const datasets = appDatasets(runs, isActive);
  const lakeIds = new Set((await api.listDatasets('default').catch(() => [])).map((d) => d.id));
  const enabledBy = new Map<string, string[]>();
  for (const r of runs) for (const s of r.streamSetup ?? []) if (s.enabledSource) enabledBy.set(s.group, [...(enabledBy.get(s.group) ?? []), r.config.name]);
  const sources = await Promise.all([...enabledBy].map(async ([group, byApp]) => {
    const input = await api.streamInput(group, CRIBL_HTTP_ID).catch(() => undefined);
    return { group, on: checkCriblHttp(input).state === 'ok', byApp };
  }));
  return { groups, runs, summaries, datasets, lakeIds, sources };
}

/**
 * Cleanup: what the app left behind, in one place. Stream items (Routes, Output Routers, Cribl
 * Lake Destinations) can be deleted here after a confirm, then committed and deployed by you in
 * Stream. Lake datasets are only listed, with a link to delete them on the Datasets page.
 */
export default function CleanupPage() {
  const { tab: raw } = useParams();
  const tab: TabKey = (TABS.find((t) => t.key === raw)?.key ?? 'stream') as TabKey;
  const needsInventory = tab === 'stream' || tab === 'lake' || tab === 'other';
  const { data, error, loading, refresh } = usePolled(() => (needsInventory ? loadInventory() : Promise.resolve(undefined)), 60_000, [needsInventory]);
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState<Map<string, string[]>>(new Map());

  const rows: ItemRow[] = useMemo(() => (data?.groups ?? []).flatMap((g) => g.items.map((i) => ({
    id: `${i.group}/${i.kind}/${i.id}`,
    name: i.id,
    group: i.group,
    kind: i.kind === 'route' ? `Route${i.disabled ? ' (disabled)' : ''}` : i.kind === 'router' ? 'Output Router' : 'Cribl Lake Destination',
    status: i.status,
    run: i.runName ?? (i.status === 'reusable' ? 'Reusable (shared by runs)' : '—'),
    runId: i.runId ?? '',
    detail: i.blocked ?? (i.status === 'reusable' ? 'Later runs to the same Destinations use it. Delete it when no run needs it.' : i.kind === 'lake' ? `Writes to Lake dataset ${i.dataset ?? '?'}. Nothing sends to it.` : 'Nothing needs it.'),
    item: i,
  }))), [data]);

  const datasetRows: DatasetRow[] = useMemo(() => (data?.datasets ?? []).map((d) => {
    const exists = d.kind === 'search' || data!.lakeIds.has(d.id);
    const writer = lakeDestinationFor(d.id, data!.groups);
    return {
      id: d.id,
      why: WHY[d.why],
      run: d.runName ?? '—',
      runId: d.runId ?? '',
      state: !exists ? 'Already deleted' : d.inUse ? 'A running run writes to it' : writer ? `${streamItemLabel(writer)} (Worker Group ${writer.group}) still writes to it. Delete that first, on Stream items.` : d.id === ALERTS_DATASET ? 'Used by every run alert. Delete it only if you no longer use alerts.' : 'Not used by the app',
      link: exists ? 'yes' : '',
    };
  }), [data]);

  const activeIds = (data?.summaries ?? []).filter((s) => ACTIVE.has(s.status)).map((s) => s.id);

  const confirmDelete = (i: StreamItem) =>
    confirmDanger({
      title: `Delete ${streamItemLabel(i)}?`,
      content: `In Worker Group ${i.group}, the app deletes ${streamItemLabel(i)} from Stream's working config. Nothing else changes.${i.status === 'reusable' ? ' Later runs to the same Destinations will add it again.' : ''}${i.kind === 'lake' ? ` The Lake dataset ${i.dataset ?? ''} and its events stay.` : ''} Afterwards, commit and deploy ${i.group} in Stream to make it live.`,
      confirmButtonText: 'Delete',
      onConfirm: async () => {
        setBusy(true);
        try {
          const holder = `ui:${Date.now()}`;
          await deleteStreamItem(api, i, activeIds, async (name, ttl) => ((await store.acquireLease(name, holder, ttl)) ? () => store.releaseLease(name, holder) : undefined));
          setChanged((m) => new Map(m).set(i.group, [...new Set([...(m.get(i.group) ?? []), ...filesForDelete(i)])]));
          Toast.success(`Deleted ${streamItemLabel(i)}. Commit and deploy ${i.group} in Stream to make it live.`);
          await refresh();
        } catch (e) {
          Toast.error(`Could not delete: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          setBusy(false);
        }
      },
    });

  const pendingGroups = (data?.groups ?? []).filter((g) => g.pendingFiles.length || changed.has(g.group));

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb>Cleanup</Breadcrumb></Breadcrumbs>}
        actions={
          <div className="row">
            <HelpTip placement="bottom" label="Cleanup" text="Everything the app may leave behind: its Stream Routes, Output Routers and Cribl Lake Destinations, the Lake datasets it created, cache datasets and alert searches. Nothing in Stream is committed or deployed from this page (commit and deploy in Stream afterwards), and the app never deletes a Lake dataset by itself." />
            {needsInventory && <IconButton icon={Reload} aria-label="Refresh" variant="tertiary" onClick={() => void refresh()} />}
          </div>
        }
        navigation={<TabNav aria-label="Cleanup sections" activeKey={tab} items={TABS.map((t) => ({ key: t.key, name: t.name, href: `/cleanup/${t.key}` }))} />}
      />
      <div className="content">
        {error && <div className="span-12"><Alert appearance="danger" title="Could not read what the app left behind">{error}</Alert></div>}
        {needsInventory && loading && !data && <div className="span-12"><Spinner title="Reading Stream and Lake" /></div>}

        {tab === 'stream' && data && (
          <>
            <div className="span-12">
              <Text variant="body-sm-normal" color="subtle">
                {'Routes, Output Routers and Cribl Lake Destinations named search_splitter_* in every Worker Group. Runs remove their own when they end; what is left here is from kept or disabled Routes, failed cleanups, reusable Routes or older versions. Deleting changes Stream’s working config only: commit and deploy the group afterwards.'}
              </Text>
            </div>
            {pendingGroups.map((g) => (
              <div key={g.group} className="span-12">
                <Alert appearance="warning" title={`Your turn in Stream: commit and deploy ${g.group}`}>
                  <div className="stack-sm">
                    <Text variant="body-sm-normal">{`Worker Group ${g.group} has uncommitted changes to the files the app edits${changed.has(g.group) ? ', including what you just deleted' : ''}. They aren't live until you commit and deploy them.`}</Text>
                    <StreamSteps group={g.group} variant="cleanup" files={[...new Set([...g.pendingFiles, ...(changed.get(g.group) ?? [])])]} />
                  </div>
                </Alert>
              </div>
            ))}
            {data.groups.filter((g) => g.error).map((g) => (
              <div key={g.group} className="span-12"><Alert appearance="danger" layout="inline" title={`Could not read Worker Group ${g.group}`}>{g.error}</Alert></div>
            ))}
            <div className="span-12">
              {rows.length === 0 ? (
                <EmptyState illustration="EmptyFolder" title="Nothing left in Stream" description="No Worker Group has a search_splitter_* Route, Output Router or Cribl Lake Destination." />
              ) : (
                <Table
                  aria-label="Stream items"
                  columns={itemColumns}
                  items={rows}
                  visibleColumns={['name', 'kind', 'group', 'status', 'run', 'detail']}
                  density="compact"
                  renderActionColumn={(r) => {
                    const i = r.item;
                    return i.blocked ? <span /> : <IconButton icon={Trash} aria-label={`Delete ${i.id}`} variant="tertiary" size="sm" disabled={busy} onClick={() => confirmDelete(i)} />;
                  }}
                />
              )}
            </div>
            <div className="span-12">
              <Text variant="body-sm-normal" color="subtle">
                {'Open a group in Stream: '}
                {(data.groups.map((g) => g.group)).map((g, n) => <span key={g}>{n ? ', ' : ''}<Link href={streamGroupUrl(g)} isExternal>{g}</Link></span>)}
              </Text>
            </div>
          </>
        )}

        {tab === 'lake' && data && (
          <>
            <div className="span-12">
              <Text variant="body-sm-normal" color="subtle">
                {'Lake and Search datasets the app created: the Lake datasets behind Cribl Lake Destinations (they hold the replayed events), datasets runs exported to, and the alerts dataset. The app never deletes them. Open one in Datasets and choose Delete dataset (you type its name to confirm). Cribl refuses while a Stream Destination still writes to it.'}
              </Text>
            </div>
            <div className="span-12">
              <Table aria-label="Lake datasets the app created" columns={datasetColumns} items={datasetRows} visibleColumns={['id', 'why', 'run', 'state', 'link']} density="compact" />
            </div>
            {data.runs.length >= MAX_RUN_READS && (
              <div className="span-12"><Text variant="body-sm-normal" color="subtle">{`Only the newest ${MAX_RUN_READS} runs are read; older runs' datasets are on the Datasets page.`}</Text></div>
            )}
          </>
        )}

        {tab === 'cache' && <CacheDatasetsTab />}

        {tab === 'alerts' && <div className="span-12"><AlertSearchesCard /></div>}

        {tab === 'other' && data && (
          <div className="span-12">
            <Card>
              <Card.Header><Text variant="body-md-semibold">Cribl HTTP Sources the app turned on</Text></Card.Header>
              <Card.Content>
                {data.sources.length === 0 ? (
                  <Text variant="body-sm-normal" color="subtle">None: no run read here turned on a Source.</Text>
                ) : (
                  <ul className="stream-steps">
                    {data.sources.map((s) => (
                      <li key={s.group}>
                        <Text variant="body-sm-normal">
                          {`Worker Group ${s.group}: ${CRIBL_HTTP_ID} is ${s.on ? 'on' : 'off now'} (turned on for ${s.byApp.join(', ')}). The app leaves it as it is, because other senders may use it. `}
                          <Link href={streamGroupUrl(s.group)} isExternal>Open the group in Stream</Link>
                        </Text>
                      </li>
                    ))}
                  </ul>
                )}
              </Card.Content>
            </Card>
          </div>
        )}
      </div>
    </>
  );
}
