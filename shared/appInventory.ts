// The Cleanup page's inventory: what the app left in Stream (its Routes, Output Routers and Cribl
// Lake Destinations, all search_splitter_*) and the Lake datasets it created, with who owns each
// and whether anything still uses it. Pure, except deleteStreamItem, which changes one item.
import type { CriblApi } from './api.js';
import { GROUP_LOCK_MS, changeRoutingTable, outputUsed } from './engine/stream.js';
import { ALERTS_DATASET, APP_PREFIX, LAKE_OUTPUT_PREFIX, assertAppId, lakeOutputId } from './ids.js';
import { type GitStatus, type RoutesTable, configFiles, hasRoute, pendingConflicts, withoutRoute } from './streamRouting.js';
import type { Run } from './types.js';

export type StreamItemKind = 'route' | 'router' | 'lake';
/** in_use: an active run needs it, or something else sends to it. left_over: nothing needs it. */
export type StreamItemStatus = 'in_use' | 'left_over' | 'reusable';

export interface StreamItem {
  group: string;
  kind: StreamItemKind;
  id: string;
  /** The run that added it, when the app can tell. */
  runId?: string;
  runName?: string;
  /** A disabled Route (cleanup mode Disable). */
  disabled?: boolean;
  /** What still sends to it (Routes, Output Routers). */
  usedBy: string[];
  status: StreamItemStatus;
  /** Why it can't be deleted from the app, if it can't. */
  blocked?: string;
  /** Lake Destinations: the Lake dataset it writes to. */
  dataset?: string;
}

export interface GroupInventory {
  group: string;
  items: StreamItem[];
  /** The group's routes or outputs file has uncommitted changes: commit and deploy to make them live. */
  pendingFiles: string[];
  error?: string;
}

export interface RunInfo {
  id: string;
  name: string;
  /** The run still sends (or will): its items are in use. */
  active: boolean;
}

/** The run id in a Route or Output Router id (search_splitter_<runId>_<key>), given the runs known. */
export function ownerRun(id: string, runs: RunInfo[]): RunInfo | undefined {
  const rest = id.slice(APP_PREFIX.length);
  return runs.filter((r) => rest.startsWith(`${r.id}_`)).sort((a, b) => b.id.length - a.id.length)[0];
}

const kindLabel: Record<StreamItemKind, string> = { route: 'Route', router: 'Output Router', lake: 'Cribl Lake Destination' };
export const streamItemLabel = (i: Pick<StreamItem, 'kind' | 'id'>) => `${kindLabel[i.kind]} ${i.id}`;

/** One group's app-made items, classified. `creators` maps Lake Destination ids to the runs that added them. */
export function classifyGroup(group: string, table: RoutesTable, outputs: Array<Record<string, unknown>>, status: GitStatus | undefined, runs: RunInfo[], creators: Map<string, RunInfo>): GroupInventory {
  const items: StreamItem[] = [];
  const sendersTo = (id: string) => [
    ...table.routes.filter((r) => r.output === id && r.disabled !== true).map((r) => `Route ${String(r.id)}`),
    ...outputs.filter((o) => o.id !== id && JSON.stringify(o.rules ?? o.conf ?? '').includes(`"${id}"`)).map((o) => `Output Router ${String(o.id)}`),
  ];
  for (const r of table.routes) {
    const id = String(r.id ?? '');
    if (!id.startsWith(APP_PREFIX)) continue;
    const shared = id.startsWith(`${APP_PREFIX}shared_`);
    const owner = shared ? undefined : ownerRun(id, runs);
    items.push({
      group, kind: 'route', id, runId: owner?.id, runName: owner?.name, disabled: r.disabled === true, usedBy: [],
      status: shared ? 'reusable' : owner?.active ? 'in_use' : 'left_over',
      ...(owner?.active ? { blocked: `Run ${owner.name} is still using it.` } : {}),
    });
  }
  for (const o of outputs) {
    const id = String(o.id ?? '');
    if (!id.startsWith(APP_PREFIX)) continue;
    const lake = id.startsWith(LAKE_OUTPUT_PREFIX);
    const shared = id.startsWith(`${APP_PREFIX}shared_`);
    const owner = lake ? creators.get(id) : shared ? undefined : ownerRun(id, runs);
    const usedBy = sendersTo(id);
    const active = !lake && owner?.active;
    items.push({
      group, kind: lake ? 'lake' : 'router', id, runId: owner?.id, runName: owner?.name, usedBy,
      status: shared ? 'reusable' : active || usedBy.length ? 'in_use' : 'left_over',
      ...(active ? { blocked: `Run ${owner!.name} is still using it.` } : usedBy.length ? { blocked: `${usedBy.join(', ')} still ${usedBy.length === 1 ? 'sends' : 'send'} to it.` } : {}),
      ...(lake ? { dataset: datasetOfLakeOutput(o) } : {}),
    });
  }
  const pendingFiles = pendingConflicts(status, configFiles(group, { router: true }));
  return { group, items, pendingFiles };
}

/** The Lake dataset a Cribl Lake Destination writes to. */
function datasetOfLakeOutput(o: Record<string, unknown>): string | undefined {
  const d = o.destPath ?? o.dest ?? (o as { lakeDataset?: unknown }).lakeDataset;
  return typeof d === 'string' ? d : undefined;
}

/** The runs as RunInfo, and which run created each Lake Destination. */
export function runIndex(runs: Run[], isActive: (r: Run) => boolean): { infos: RunInfo[]; creators: Map<string, RunInfo> } {
  const infos = runs.map((r) => ({ id: r.id, name: r.config.name, active: isActive(r) }));
  const creators = new Map<string, RunInfo>();
  runs.forEach((r, i) => {
    for (const s of r.streamSetup ?? []) for (const id of s.createdOutputs ?? []) if (!creators.has(id)) creators.set(id, infos[i]);
  });
  return { infos, creators };
}

export interface AppDataset {
  id: string;
  /** Why the app made it. */
  why: 'lake_destination' | 'export' | 'alerts';
  kind: 'lake' | 'search';
  runId?: string;
  runName?: string;
  /** An active run still writes to it. */
  inUse?: boolean;
}

/** The datasets the app created (Lake datasets behind Lake Destinations, export targets, the alerts dataset). */
export function appDatasets(runs: Run[], isActive: (r: Run) => boolean): AppDataset[] {
  const out = new Map<string, AppDataset>();
  for (const r of runs) {
    const active = isActive(r);
    for (const s of r.streamSetup ?? []) {
      for (const id of s.createdDatasets ?? []) {
        const prev = out.get(id);
        if (!prev) out.set(id, { id, why: 'lake_destination', kind: 'lake', runId: r.id, runName: r.config.name, inUse: active });
        else if (active) prev.inUse = true;
      }
    }
    const ex = r.config.export;
    if (ex?.create) {
      const prev = out.get(ex.datasetId);
      if (!prev) out.set(ex.datasetId, { id: ex.datasetId, why: 'export', kind: ex.kind === 'search' ? 'search' : 'lake', runId: r.id, runName: r.config.name, inUse: active });
      else if (active) prev.inUse = true;
    }
  }
  out.set(ALERTS_DATASET, { id: ALERTS_DATASET, why: 'alerts', kind: 'lake' });
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** The Lake Destination (in any group) still writing to a dataset the app made, if any. */
export function lakeDestinationFor(dataset: string, groups: GroupInventory[]): StreamItem | undefined {
  const id = lakeOutputId(dataset);
  return groups.flatMap((g) => g.items).find((i) => i.kind === 'lake' && (i.id === id || i.dataset === dataset));
}

/**
 * Deletes one left-over item from a group's working config, re-checking first that nothing uses it.
 * Nothing is committed or deployed here: the caller shows the steps. `lock` takes the group's lease.
 */
export async function deleteStreamItem(api: Pick<CriblApi, 'routesTable' | 'saveRoutesTable' | 'streamOutputs' | 'deleteStreamOutput'>, item: Pick<StreamItem, 'group' | 'kind' | 'id'>, activeRunIds: string[], lock?: (name: string, ttlMs: number) => Promise<(() => Promise<void>) | undefined>): Promise<void> {
  assertAppId(item.id, kindLabel[item.kind], 'delete');
  const owner = activeRunIds.find((r) => item.id.slice(APP_PREFIX.length).startsWith(`${r}_`));
  if (owner && item.kind !== 'lake') throw new Error(`Run ${owner} is still using ${streamItemLabel(item)}. Stop it first.`);
  const release = lock ? await lock(`stream/${item.group}`, GROUP_LOCK_MS) : undefined;
  if (lock && !release) throw new Error(`A Search Splitter run is changing Worker Group ${item.group} right now. Try again in a minute.`);
  try {
    if (item.kind === 'route') {
      const table = await api.routesTable(item.group);
      if (!hasRoute(table, item.id, false)) return;
      await changeRoutingTable({ api: api as CriblApi }, item.group, (t) => withoutRoute(t, item.id, 'remove'), (t) => !hasRoute(t, item.id, false));
      return;
    }
    const [table, outputs] = await Promise.all([api.routesTable(item.group), api.streamOutputs(item.group)]);
    if (outputUsed(item.id, table, outputs)) throw new Error(`Something in Worker Group ${item.group} still sends to ${streamItemLabel(item)}; remove that first.`);
    await api.deleteStreamOutput(item.group, item.id);
  } finally {
    await release?.();
  }
}

/** The config files a deletion changes, for the commit steps. */
export const filesForDelete = (item: Pick<StreamItem, 'group' | 'kind'>) => configFiles(item.group, { router: item.kind !== 'route' }).filter((f) => item.kind === 'route' || !f.endsWith('route.yml'));
