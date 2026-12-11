// Starting points for New run: goal templates and "Run again" from an existing run.

import { kqlString } from '../../shared/query';
import { defaultRange, type RunTemplate } from '../../shared/templates';
import { DEDICATED, GENERIC } from '../../shared/vendors';
import type { ExportKind, HistorySource, Run, RunConfig } from '../../shared/types';

export type TemplateId = 'backfill' | 'stage' | 'migrate' | 'splunk' | 'exabeam' | 'grafana' | 'elastic' | 'datadog' | 'databricks' | 'xsiam' | 'api' | 'repartition' | 'export-lake' | 'summarize' | 'search';

export interface Template {
  id: TemplateId;
  title: string;
  description: string;
  /** What the New run page pre-selects. */
  delivery: 'direct' | 'lake' | 'search' | 'export-lake' | 'export-search';
  query?: string;
  /** Migrate from another tool: the tool (shared/vendors.ts), or 'api' for any API. */
  vendor?: string;
  /** Shown under "Migrate from another tool" in New run. */
  migrate?: boolean;
}

export const TEMPLATES: Template[] = [
  { id: 'backfill', title: 'Backfill to Stream', description: 'Replay a long time range into a Stream Worker Group, a few searches at a time.', delivery: 'direct' },
  { id: 'stage', title: 'Collect, check, then deliver', description: 'Stage every chunk in Cribl Lake, verify the totals, then deliver once to one or more destinations. No duplicates.', delivery: 'lake' },
  { id: 'migrate', title: 'Migrate to Lakehouse', description: 'Copy a Cribl Lake or S3 dataset into a Lakehouse dataset, chunk by chunk.', delivery: 'export-search' },
  { id: 'splunk', migrate: true, title: 'Migrate from Splunk', description: 'Copy data out of Splunk, chunk by chunk: straight from Splunk Cloud or Splunk Enterprise through Splunk\'s search API (Splunk Cloud archives can be restored first), or from archived buckets on S3. Search head runs are checked against Splunk\'s own counts.', delivery: 'export-lake' },
  ...DEDICATED.map((v): Template => ({ id: v.id as TemplateId, migrate: true, vendor: v.id, title: `Migrate from ${v.name}`, description: v.description, delivery: 'export-lake' })),
  { id: 'api', migrate: true, vendor: 'api', title: 'Migrate from another tool (any API)', description: `Copy logs, metrics, traces, spans or events out of any tool with a JSON API: ${GENERIC.filter((v) => v.id !== 'custom').map((v) => v.name).join(', ')}, or a custom endpoint you describe.`, delivery: 'export-lake' },
  { id: 'repartition', title: 'Re-partition by hour', description: 'Rewrite a source partitioned by day (such as Amazon Security Lake) into a Lake dataset partitioned by hour, with each event filed under its own time, so later searches read only the hours they ask for.', delivery: 'export-lake' },
  { id: 'export-lake', title: 'Export to a Lake dataset', description: 'Write search results into a Cribl Lake dataset you keep.', delivery: 'export-lake' },
  { id: 'summarize', title: 'Summarize a long range', description: 'Run an aggregation over months of data without hitting result limits.', delivery: 'search', query: 'dataset="my_dataset" | summarize count() by bin(_time, 1h)' },
  { id: 'search', title: 'Search a long range', description: 'Run any query over a long range and keep the results in Search history.', delivery: 'search' },
];

/** Navigation state accepted by the New run page. */
export interface NewRunState {
  query?: string;
  name?: string;
  /** Pre-select an export target (Migrate to Lakehouse passes kind 'search'). */
  exportTo?: { kind: ExportKind; datasetId: string };
  /** Start from a goal template. */
  template?: TemplateId;
  /** Open with "Migrate from another tool" picked, so the next choice is the tool. */
  migrate?: boolean;
  /** Start from an existing run's settings ("Run again"). */
  from?: RunConfig;
  /** Editing this schedule's run settings: Schedule… updates it instead of making a new one. */
  scheduleId?: string;
  /** Send searches already in Search history to a destination (Export results > Send to a destination). */
  history?: HistorySource;
}

/** Re-partition by hour: New run on `datasetId`, exporting into a new Lake dataset `<id>_hourly`
 * with the partition time field suggested from the source and Parquet. */
export function repartitionState(datasetId: string): NewRunState {
  return {
    template: 'repartition',
    name: `Re-partition ${datasetId} by hour`,
    query: `dataset=${kqlString(datasetId)}`,
    exportTo: { kind: 'lake', datasetId: `${datasetId.replace(/[^A-Za-z0-9_-]/g, '_')}_hourly` },
  };
}

/** "Run again": the same settings under a new name. The Lake cache gets a new dataset per run. */
export function runAgainState(run: Run): NewRunState {
  const base = run.config.name.replace(/ \(again(?: \d+)?\)$/, '');
  return { from: { ...run.config, name: `${base} (again)` } };
}

/**
 * New run over the windows a late recount found data in: the same settings, from the first such
 * window's start to the last one's end (windows in between are searched again too, so the summary
 * says so). It delivers every event in those windows again, not only the late ones.
 */
export function lateDataState(run: Run): NewRunState | undefined {
  const grew = run.lateCheck?.grew;
  if (!grew?.length) return undefined;
  const base = run.config.name.replace(/ \(late data(?: \d+)?\)$/, '');
  return {
    from: {
      ...run.config,
      name: `${base} (late data)`,
      earliest: Math.min(...grew.map((g) => g.earliest)),
      latest: Math.max(...grew.map((g) => g.latest)),
      lateRecountMinutes: undefined,
    },
  };
}

/** Delivery choice for a saved config. */
export function choiceFor(config: RunConfig): Template['delivery'] {
  if (config.delivery === 'export') return config.export?.kind === 'search' ? 'export-search' : 'export-lake';
  return config.delivery;
}

/** New run from a saved template: its settings over the same length of time, ending at the last whole hour. */
export function templateRunState(t: RunTemplate, nowSec: number): NewRunState {
  const range = defaultRange(t, nowSec - (nowSec % 3600));
  return { from: { ...t.config, name: t.name, ...range } };
}
