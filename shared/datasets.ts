// Which datasets the app lets the user delete, and how. Pure, so the rules are tested.

import type { LakeDataset, SearchDataset } from './api.js';
import { CACHE_DATASET_PREFIX } from './types.js';

export type DeleteVia = 'search' | 'lake';

export type Deletability =
  | { ok: true; via: DeleteVia; what: string }
  | { ok: false; reason: string };

/** Built-in Lake datasets (default_logs, cribl_metrics, …) that Cribl manages. */
const BUILT_IN_LAKE = /^(default_|cribl_)/i;

/**
 * Lakehouse datasets are deleted through Search (data and configuration). Cribl Lake datasets are
 * deleted through Lake. Everything else is a federated definition over storage the app doesn't own,
 * so it is left to Cribl Search.
 */
export function deletability(
  ds: SearchDataset,
  ctx: { lakeDatasetIds?: ReadonlySet<string>; inUseBy?: string },
): Deletability {
  if (ctx.inUseBy) return { ok: false, reason: `Run "${ctx.inUseBy}" is still writing to it. Stop the run first.` };
  if (ds.id.startsWith(CACHE_DATASET_PREFIX)) return { ok: false, reason: 'A cache dataset. Delete it from Cache datasets.' };
  if (ds.lakehouse) {
    if (ds.id === 'main') return { ok: false, reason: 'main is the Lakehouse fallback dataset. Cribl does not allow deleting it.' };
    if (ds.provider === 'metrics' || /^metrics(_|$)/.test(ds.id)) return { ok: false, reason: 'Cribl manages the metrics dataset of each engine.' };
    return { ok: true, via: 'search', what: `Lakehouse dataset${ds.engine ? ` on engine ${ds.engine}` : ''}` };
  }
  if (/cribl_lake/i.test(ds.type ?? '') || /cribl_lake/i.test(ds.provider ?? '')) {
    if (BUILT_IN_LAKE.test(ds.id)) return { ok: false, reason: 'A built-in Cribl Lake dataset.' };
    if (ctx.lakeDatasetIds && !ctx.lakeDatasetIds.has(ds.id)) return { ok: false, reason: 'Not found in the Lake set in Settings.' };
    return { ok: true, via: 'lake', what: 'Cribl Lake dataset' };
  }
  return { ok: false, reason: 'A federated dataset over storage the app does not manage. Remove it in Cribl Search.' };
}

/**
 * Why a new Lake dataset may not be called `id`, given the Lake's datasets (deleted ones included),
 * or undefined when the name is free. An exact match that is live is not a conflict: the run writes
 * into it. Refused: a name still being deleted (in any case), and a live name that differs only in
 * case, which Cribl accepts but leaves the two hard to tell apart and the new one hard to delete.
 */
export function lakeNameConflict(id: string, existing: readonly LakeDataset[]): string | undefined {
  const lower = id.toLowerCase();
  for (const d of existing) {
    if (d.id.toLowerCase() !== lower) continue;
    if (d.deletionStartedAt) {
      return `Lake dataset ${d.id} is still being deleted, so a new dataset called ${id} could clash with it. Wait for the deletion to finish, or choose another name.`;
    }
    if (d.id !== id) return `Lake dataset ${d.id} already exists and differs from ${id} only in letter case. Choose another name, or write into ${d.id}.`;
  }
  return undefined;
}
