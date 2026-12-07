// Cache datasets page: what each temporary Lake cache dataset is for and whether it can go. Pure, for tests.

import type { LakeDataset } from './api.js';
import { CACHE_DATASET_PREFIX } from './ids.js';
import type { Run } from './types.js';

/** Cache datasets made by the older Search Chunker app (1.0.x). No run here owns them. */
export const LEGACY_CACHE_PREFIXES = ['SearchChunker_RunCache_'] as const;

export type CacheStatus = 'in_use' | 'waiting' | 'stopped' | 'kept' | 'orphaned' | 'deleting';

export interface CacheDatasetRow {
  id: string;
  status: CacheStatus;
  /** The run that owns it, when it is one of this app's. */
  runId?: string;
  runName?: string;
  /** Made by the older Search Chunker app. */
  legacy: boolean;
  /** Epoch ms, from the run id (base36 time) or the run. */
  createdAt?: number;
  /** Epoch ms: when Lake retention removes it if nobody deletes it first. */
  expiresAt?: number;
  retentionDays?: number;
  detail: string;
  canDelete: boolean;
}

const DAY_MS = 86_400_000;

export function isCacheDataset(id: string): boolean {
  return id.startsWith(CACHE_DATASET_PREFIX) || LEGACY_CACHE_PREFIXES.some((p) => id.startsWith(p));
}

export function isLegacyCacheDataset(id: string): boolean {
  return LEGACY_CACHE_PREFIXES.some((p) => id.startsWith(p));
}

/** The run id in a cache dataset name (this app's or the older app's). */
export function cacheRunId(id: string): string | undefined {
  const p = [CACHE_DATASET_PREFIX, ...LEGACY_CACHE_PREFIXES].find((x) => id.startsWith(x));
  return p ? id.slice(p.length) || undefined : undefined;
}

/** When a run id was made: run ids start with the time in base36 (8 characters until 2059). */
export function timeFromRunId(runId: string | undefined): number | undefined {
  const head = runId?.match(/^[0-9a-z]{8}/)?.[0];
  if (!head) return undefined;
  const t = parseInt(head, 36);
  return t > Date.UTC(2020, 0, 1) && t < Date.UTC(2100, 0, 1) ? t : undefined;
}

/**
 * One row of the Cache datasets page. `run` is the full run that owns the dataset (undefined when
 * none does); `active` says an engine is still working on it.
 */
export function cacheDatasetRow(ds: LakeDataset, run: Run | undefined, active: boolean): CacheDatasetRow {
  const legacy = isLegacyCacheDataset(ds.id);
  const runId = cacheRunId(ds.id);
  const createdAt = (legacy ? undefined : run?.createdAt) ?? timeFromRunId(runId);
  const retentionDays = ds.retentionDays ?? run?.config.lake?.retentionDays;
  const base = {
    id: ds.id,
    runId: run ? run.id : undefined,
    runName: run?.config.name,
    legacy,
    createdAt,
    expiresAt: createdAt && retentionDays ? createdAt + retentionDays * DAY_MS : undefined,
    retentionDays,
  };
  const c = run?.cache;
  if (ds.deletionStartedAt || c?.cleanup === 'completed') {
    return {
      ...base, status: 'deleting', canDelete: false,
      detail: ds.deletionStartedAt
        ? `Deletion started ${new Date(ds.deletionStartedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC. Cribl can take 24 hours or more to remove it completely.`
        : 'This app asked Lake to delete it. Cribl can take 24 hours or more to remove it completely.',
    };
  }
  if (legacy) {
    return { ...base, status: 'orphaned', canDelete: true, detail: 'Made by the older Search Chunker app. No run in this app owns it, so nothing deletes it before its retention ends.' };
  }
  if (!run) {
    return { ...base, status: 'orphaned', canDelete: true, detail: "No run in this app owns it (the run was deleted), so nothing deletes it before its retention ends." };
  }
  const saved = run.chunks.filter((x) => x.status === 'completed').length;
  if (active || run.status === 'running' || run.status === 'paused') {
    return { ...base, status: 'in_use', canDelete: false, detail: `${run.status === 'paused' ? 'Run paused' : 'Run in progress'}: ${saved.toLocaleString('en-US')} of ${run.chunks.length.toLocaleString('en-US')} chunks saved.` };
  }
  if (run.status === 'waiting_to_send') {
    return { ...base, status: 'waiting', canDelete: true, detail: 'Every chunk is saved. Waiting for you to send it. Deleting it means the run can no longer be sent.' };
  }
  if (c?.send === 'completed') {
    if (run.config.lake?.deleteAfterSend) {
      return { ...base, status: 'orphaned', canDelete: true, detail: `The run sent its data but its cache was not deleted${c.error ? `: ${c.error}` : c.cleanup === 'failed' ? ' (the delete failed)' : ''}.` };
    }
    return { ...base, status: 'kept', canDelete: true, detail: 'The run sent its data and was set to keep the cache.' };
  }
  if (run.status === 'canceled' || run.status === 'failed' || run.status === 'completed_with_errors') {
    return {
      ...base, status: 'stopped', canDelete: true,
      detail: `The run ${run.status === 'canceled' ? 'was stopped' : run.status === 'failed' ? 'failed' : 'ended with errors'} before sending, after saving ${saved.toLocaleString('en-US')} of ${run.chunks.length.toLocaleString('en-US')} chunks. Open the run to retry it, or delete the cache if you don't need it.`,
    };
  }
  return { ...base, status: 'kept', canDelete: true, detail: 'Kept until you delete it.' };
}
