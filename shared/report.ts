// A run report (Markdown) and the exact query each chunk runs, for review and sharing.

import { leafChunks } from './chunking.js';
import { chunkQuery } from './query.js';
import { runStats } from './stats.js';
import type { Chunk, Run, RunConfig } from './types.js';

export interface ChunkQuery {
  id: string;
  earliest: number;
  latest: number;
  query: string;
}

/** Attempt tags are made when a chunk launches; the preview shows where they go. */
export const TAG_PLACEHOLDER = '<attempt tag>';

/** The query every chunk sends (with its time range), in launch order, at most `limit`. */
export function chunkQueries(config: RunConfig, runId: string, chunks: Pick<Chunk, 'id' | 'earliest' | 'latest' | 'cacheTag' | 'sourceJobId'>[], limit = 500): ChunkQuery[] {
  const needsTag = config.delivery === 'lake' || (config.delivery === 'export' && !!config.export?.tag);
  return chunks.slice(0, limit).map((c) => ({
    id: c.id,
    earliest: c.earliest,
    latest: c.latest,
    query: chunkQuery(config, runId, needsTag ? (c.cacheTag ?? TAG_PLACEHOLDER) : undefined, c),
  }));
}

const iso = (sec: number) => new Date(sec * 1000).toISOString().replace('.000Z', 'Z');
const isoMs = (ms?: number) => (ms ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') : '—');
const dur = (ms?: number) => {
  if (ms === undefined) return '—';
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
};
const cell = (v: unknown) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Markdown report of a run: settings, outcome, counts, problems and every chunk. */
export function runReport(run: Run, now = Date.now()): string {
  const c = run.config;
  const st = runStats(run, now);
  const leaves = leafChunks(run.chunks);
  const problems = leaves.filter((x) => x.status !== 'completed' || x.maybeTruncated || x.droppedCount);
  const lines: string[] = [
    `# Run report: ${c.name}`,
    '',
    `Generated ${isoMs(now)} by Search Splitter.`,
    '',
    '## Summary',
    '',
    `| | |`,
    `|---|---|`,
    `| Run ID | ${run.id} |`,
    `| Status | ${run.status.replaceAll('_', ' ')} |`,
    `| Created | ${isoMs(run.createdAt)}${run.createdBy ? ` by ${cell(run.createdBy)}` : ''} |`,
    `| Started / finished | ${isoMs(run.startedAt)} / ${isoMs(run.finishedAt)} |`,
    `| Duration | ${dur(st.elapsedMs)} |`,
    `| Time range (UTC) | ${iso(c.earliest)} → ${iso(c.latest)} |`,
    `| Delivery | ${c.delivery}${c.export ? ` (${c.export.kind} dataset ${c.export.datasetId})` : ''}${c.send ? ` (${c.send.url ? 'custom URL' : `group ${c.send.group}`})` : ''} |`,
    `| Chunks | ${st.total} of ${c.chunkLabel}, ${c.concurrency} at a time |`,
    `| Completed / failed / canceled | ${st.completed} / ${st.failed} / ${st.canceled} |`,
    `| Retried chunks | ${st.retried} |`,
    `| Events | ${st.events?.toLocaleString() ?? '—'} |`,
    ...(c.maxResults ? [`| Results limit | ${c.maxResults.toLocaleString()} |`] : []),
    ...(run.cache?.superseded ? [`| Events from retried attempts | ${run.cache.superseded.toLocaleString()} |`] : []),
    ...(run.approval ? [`| Approved | ${isoMs(run.approval.at)}${run.approval.by ? ` by ${cell(run.approval.by)}` : ''}: ${cell(run.approval.reasons.join(' '))} |`] : []),
    '',
    '## Query',
    '',
    '```kql',
    c.query,
    '```',
    '',
  ];
  if (problems.length) {
    lines.push('## Needs attention', '');
    for (const p of problems.slice(0, 200)) {
      const why = [p.status !== 'completed' ? p.status : '', p.maybeTruncated ? 'may be truncated' : '', p.droppedCount ? `${p.droppedCount} dropped` : '', p.error ?? ''].filter(Boolean).join('; ');
      lines.push(`- ${p.id} (${iso(p.earliest)} → ${iso(p.latest)}): ${cell(why)}`);
    }
    lines.push('');
  }
  lines.push('## Chunks', '', '| Chunk | From (UTC) | To (UTC) | Status | Attempts | Events | Took | Job |', '|---|---|---|---|---|---|---|---|');
  for (const x of leaves) {
    const took = x.startedAt && x.completedAt ? x.completedAt - x.startedAt : undefined;
    lines.push(`| ${x.id} | ${iso(x.earliest)} | ${iso(x.latest)} | ${x.status} | ${x.attempts} | ${(x.sentCount ?? x.eventCount)?.toLocaleString() ?? '—'} | ${dur(took)} | ${x.jobId ?? x.lastJobId ?? ''} |`);
  }
  lines.push('', '## Activity', '');
  for (const l of run.log.slice(-100)) lines.push(`- ${isoMs(l.at)} ${l.level.toUpperCase()}${l.chunkId ? ` [${l.chunkId}]` : ''}: ${cell(l.message)}`);
  return `${lines.join('\n')}\n`;
}
