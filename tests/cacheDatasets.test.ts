import { describe, expect, it } from 'vitest';
import { cacheDatasetRow, cacheRunId, isCacheDataset, timeFromRunId } from '../shared/cacheDatasets.ts';
import { cacheDatasetId, createRun, newRunId } from '../shared/runs.ts';
import type { Run, RunStatus } from '../shared/types.ts';
import { config } from './helpers.ts';

const T = Date.UTC(2026, 11, 1, 12, 0, 0);
const lake = { lakeId: 'default', datasetId: '', retentionDays: 7, exportClause: 'export to lake {dataset}', deleteAfterSend: true, autoSend: false };

function lakeRun(status: RunStatus, over: Partial<Run> = {}, deleteAfterSend = true): Run {
  const id = newRunId(T);
  const r = createRun(config({ name: 'Cache me', delivery: 'lake', lake: { ...lake, datasetId: cacheDatasetId(id), deleteAfterSend }, send: { group: 'default', tee: false } }), 'backend', id, T);
  r.status = status;
  return Object.assign(r, over);
}
const ds = (r: Run, extra = {}) => ({ id: r.config.lake!.datasetId, retentionDays: 7, ...extra });

describe('Cache datasets page', () => {
  it('finds this app\'s caches and the older Search Chunker app\'s', () => {
    expect(isCacheDataset('SearchChunker2_Cache_abc')).toBe(true);
    expect(isCacheDataset('SearchChunker_RunCache_mi4x2k1qab')).toBe(true);
    expect(isCacheDataset('palo_alto_traffic')).toBe(false);
    expect(cacheRunId('SearchChunker_RunCache_mi4x2k1qab')).toBe('mi4x2k1qab');
  });

  it('dates a cache from its run id and works out when retention removes it', () => {
    expect(timeFromRunId(newRunId(T))).toBe(T);
    expect(timeFromRunId('nope')).toBeUndefined();
    const r = lakeRun('completed', { cache: { create: 'completed', verify: 'completed', send: 'completed', cleanup: 'pending' } }, false);
    const row = cacheDatasetRow(ds(r), r, false);
    expect(row).toMatchObject({ createdAt: T, expiresAt: T + 7 * 86_400_000, retentionDays: 7 });
  });

  it('an older app\'s cache is orphaned and deletable, dated from its name', () => {
    const id = `SearchChunker_RunCache_${newRunId(T)}`;
    const row = cacheDatasetRow({ id, retentionDays: 7 }, undefined, false);
    expect(row).toMatchObject({ status: 'orphaned', legacy: true, canDelete: true, createdAt: T });
    expect(row.detail).toMatch(/older Search Chunker app/);
  });

  it('a run stopped or failed before sending: Run stopped, not Kept', () => {
    for (const s of ['canceled', 'failed', 'completed_with_errors'] as RunStatus[]) {
      const r = lakeRun(s, { cache: { create: 'completed', verify: 'pending', send: 'pending', cleanup: 'pending' } });
      expect(cacheDatasetRow(ds(r), r, false)).toMatchObject({ status: 'stopped', canDelete: true });
    }
  });

  it('sent but set to be deleted and still there: Orphaned, with the delete error', () => {
    const r = lakeRun('completed', { cache: { create: 'completed', verify: 'completed', send: 'completed', cleanup: 'failed', error: 'HTTP 403 not allowed' } });
    const row = cacheDatasetRow(ds(r), r, false);
    expect(row.status).toBe('orphaned');
    expect(row.detail).toMatch(/sent its data but its cache was not deleted: HTTP 403 not allowed/);
    const kept = lakeRun('completed', { cache: { create: 'completed', verify: 'completed', send: 'completed', cleanup: 'skipped' } }, false);
    expect(cacheDatasetRow(ds(kept), kept, false).status).toBe('kept');
  });

  it('in use, waiting to send, and deleting', () => {
    const run = lakeRun('running');
    expect(cacheDatasetRow(ds(run), run, true)).toMatchObject({ status: 'in_use', canDelete: false });
    const wait = lakeRun('waiting_to_send', { cache: { create: 'completed', verify: 'completed', send: 'pending', cleanup: 'pending' } });
    expect(cacheDatasetRow(ds(wait), wait, false)).toMatchObject({ status: 'waiting', canDelete: true });
    const gone = lakeRun('completed', { cache: { create: 'completed', verify: 'completed', send: 'completed', cleanup: 'completed' } });
    expect(cacheDatasetRow(ds(gone), gone, false)).toMatchObject({ status: 'deleting', canDelete: false });
    expect(cacheDatasetRow(ds(wait, { deletionStartedAt: T }), wait, false).status).toBe('deleting');
    expect(cacheDatasetRow({ id: 'SearchChunker2_Cache_zzzz' }, undefined, false).status).toBe('orphaned');
  });
});
