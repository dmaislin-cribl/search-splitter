// Example searches against the dataset a run wrote to, built from what the run knows: the
// destination, the fields it kept (| project), its chunk size, and its sc_run/sc_try tags.

import { fieldRef, projectedFields, type FieldProfile } from './schema.js';
import { exportCleanQuery, kqlString } from './query.js';
import type { Run } from './types.js';

export interface ExampleSearch {
  title: string;
  description: string;
  query: string;
}

export interface ExampleInput {
  datasetId: string;
  /** Restrict to this run's events (export runs tagged with sc_run). */
  runId?: string;
  /** Fields known to be in the dataset (kept by | project, or seen in a sample). */
  fields?: string[];
  /** From a sample: which of `fields` are dimensions and measures. */
  profile?: FieldProfile[];
  /** Run chunk size, for the bin in "events over time". */
  chunkSeconds?: number;
  /** Superseded attempt tags (retried chunks) and the final ones. */
  supersededTags?: string[];
  finalTags?: string[];
}

const HIDDEN = new Set(['_time', '_raw', 'sc_run', 'sc_try', 'dataset', 'datatype', 'source', 'host', 'cribl_breaker', '_raw_size']);

/** A KQL timespan for `bin` near a chunk size: 1m, 5m, 1h, 1d. */
export function binSpan(seconds?: number): string {
  if (!seconds || seconds >= 7 * 86_400) return '1d';
  if (seconds >= 86_400) return '1h';
  if (seconds >= 3_600) return '5m';
  return '1m';
}

export function exampleSearches(input: ExampleInput): ExampleSearch[] {
  const base = `dataset=${kqlString(input.datasetId)}${input.runId ? ` | where sc_run == ${kqlString(input.runId)}` : ''}`;
  const fields = [...new Set(input.fields ?? [])];
  const profile = new Map((input.profile ?? []).map((f) => [f.name, f]));
  const visible = fields.filter((f) => !HIDDEN.has(f));
  const dims = visible.filter((f) => profile.get(f)?.role === 'dimension' || (!profile.has(f) && !/(bytes|count|size|duration|ms|latency|_sec|total)$/i.test(f)));
  const measures = visible.filter((f) => profile.get(f)?.role === 'measure' || (!profile.has(f) && /(bytes|count|size|duration|ms|latency|total)$/i.test(f)));
  const span = binSpan(input.chunkSeconds);
  const out: ExampleSearch[] = [];

  out.push({
    title: 'Latest events',
    description: input.runId ? 'The newest events this run wrote.' : 'The newest events in the dataset.',
    query: `${base} | sort by _time desc | limit 100`,
  });
  out.push({
    title: 'Events over time',
    description: `Event count per ${span}, to spot gaps.`,
    query: `${base} | summarize events=count() by bin(_time, ${span}) | sort by _time asc`,
  });
  if (visible.length) {
    const check = visible.slice(0, 6);
    out.push({
      title: 'Check the kept fields',
      description: 'How many events carry each field. A field near zero was probably renamed or dropped.',
      query: `${base} | summarize events=count(), ${check.map((f, i) => `f${i + 1}=countif(isnotnull(${fieldRef(f)}))`).join(', ')}`,
    });
    out.push({
      title: 'Only the kept fields',
      description: 'The events, showing just the fields the export kept.',
      query: `${base} | project ${['_time', ...visible.slice(0, 10)].map(fieldRef).join(', ')} | limit 100`,
    });
  }
  for (const d of dims.slice(0, 2)) {
    out.push({
      title: `Top ${d}`,
      description: `The 20 most common values of ${d}.`,
      query: `${base} | summarize events=count() by ${fieldRef(d)} | sort by events desc | limit 20`,
    });
  }
  if (measures[0]) {
    const m = fieldRef(measures[0]);
    out.push({
      title: `${measures[0]} over time`,
      description: `Sum and average of ${measures[0]} per ${span}.`,
      query: `${base} | summarize total=sum(${m}), average=avg(${m}) by bin(_time, ${span}) | sort by _time asc`,
    });
  }
  if (input.runId) {
    out.push({
      title: 'Events per chunk attempt',
      description: 'One row per chunk attempt (sc_try). Compare with the Chunks table.',
      query: `${base} | summarize events=count() by sc_try | sort by sc_try asc`,
    });
    if (input.supersededTags?.length) {
      out.push({
        title: 'Without retried attempts',
        description: 'Excludes events left by attempts that were retried, so nothing is counted twice.',
        query: exportCleanQuery(input.datasetId, input.runId, input.supersededTags, input.finalTags ?? []),
      });
    }
  }
  return out;
}

/** Where a run's events can be searched, if anywhere. */
export function runDestination(run: Run): { datasetId: string; label: string; tagged: boolean } | undefined {
  if (run.config.delivery === 'export' && run.config.export) {
    return { datasetId: run.config.export.datasetId, label: `${run.config.export.kind === 'lake' ? 'Lake' : 'Lakehouse'} dataset ${run.config.export.datasetId}`, tagged: run.config.export.tag };
  }
  if (run.config.delivery === 'lake' && run.config.lake && run.cache?.cleanup !== 'completed') {
    return { datasetId: run.config.lake.datasetId, label: `Lake cache ${run.config.lake.datasetId}`, tagged: false };
  }
  return undefined;
}

/** Examples for a run's destination, using the fields its query keeps. */
export function runExamples(run: Run, profile?: FieldProfile[]): ExampleSearch[] {
  const dest = runDestination(run);
  if (!dest) return [];
  const kept = projectedFields(run.config.query);
  return exampleSearches({
    datasetId: dest.datasetId,
    runId: dest.tagged ? run.id : undefined,
    fields: kept ?? profile?.map((f) => f.name),
    profile,
    chunkSeconds: run.config.chunkSeconds,
    supersededTags: run.cache?.supersededTags,
    finalTags: run.chunks.filter((c) => c.status === 'completed' && c.cacheTag).map((c) => c.cacheTag!),
  });
}
