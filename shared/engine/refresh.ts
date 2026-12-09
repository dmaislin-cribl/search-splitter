// Refresh counts from Cribl (Validation): reads again the figures a chunk's search job holds when the
// run didn't record them (older builds, or metrics Cribl hadn't published yet when the chunk ended).
// Read-only: it never reruns a search and never sends anything.

import { leafChunks } from '../chunking.js';
import { keptResultsCapCount, rowLimitApplies, sourceCapped } from '../limits.js';
import type { Run } from '../types.js';
import { refreshableChunks } from '../validate.js';
import type { EngineDeps } from './core.js';

/** At most this many chunks are read per refresh (each is one or two calls). */
export const REFRESH_MAX_CHUNKS = 200;

export async function refreshCounts(run: Run, deps: EngineDeps): Promise<{ updated: number; missing: number }> {
  const ids = new Set(refreshableChunks(run).slice(0, REFRESH_MAX_CHUNKS));
  const d = run.config.delivery;
  let updated = 0;
  let missing = 0;
  for (const c of leafChunks(run.chunks)) {
    if (!ids.has(c.id) || !c.jobId) continue;
    if (deps.canSpend && !deps.canSpend(1)) break;
    try {
      if (d === 'direct') {
        const m = await deps.api.sendMetrics(c.jobId);
        if (m?.sent === undefined) { missing++; continue; }
        c.sentCount = m.sent;
        c.droppedCount = m.dropped;
        c.eventCount ??= m.sent;
      } else if (d === 'export') {
        if (run.config.export?.tee) {
          const n = await deps.api.resultCount(c.jobId);
          if (n === undefined) { missing++; continue; }
          c.eventCount = n;
          c.sentCount = n;
        } else {
          const m = await deps.api.exportStats(c.jobId);
          if (m?.sent === undefined) { missing++; continue; }
          c.sentCount = m.sent;
          c.droppedCount = m.dropped;
          c.eventCount = m.sent;
        }
      } else {
        const n = await deps.api.resultCount(c.jobId);
        if (n === undefined) { missing++; continue; }
        c.eventCount = n;
      }
    } catch {
      missing++;
      continue;
    }
    const atLimit = run.config.rowLimit > 0 && c.eventCount !== undefined && c.eventCount >= run.config.rowLimit;
    const bySource = sourceCapped(run.config, c.eventCount);
    c.maybeTruncated = (atLimit && rowLimitApplies(run.config)) || bySource;
    if (bySource) c.sourceCapped = true; else delete c.sourceCapped;
    if (atLimit && keptResultsCapCount(run.config)) c.countIsMinimum = true;
    updated++;
  }
  return { updated, missing };
}
