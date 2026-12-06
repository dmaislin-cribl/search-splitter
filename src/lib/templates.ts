// Starting points for New run: goal templates and "Run again" from an existing run.

import type { ExportKind, Run, RunConfig } from '../../shared/types';

export type TemplateId = 'backfill' | 'stage' | 'migrate' | 'export-lake' | 'summarize' | 'search';

export interface Template {
  id: TemplateId;
  title: string;
  description: string;
  /** What the New run page pre-selects. */
  delivery: 'direct' | 'lake' | 'search' | 'export-lake' | 'export-search';
  query?: string;
}

export const TEMPLATES: Template[] = [
  { id: 'backfill', title: 'Backfill to Stream', description: 'Replay a long time range into a Stream Worker Group, a few searches at a time.', delivery: 'direct' },
  { id: 'stage', title: 'Collect, check, then deliver', description: 'Stage every chunk in Cribl Lake, verify the totals, then deliver once to one or more destinations. No duplicates.', delivery: 'lake' },
  { id: 'migrate', title: 'Migrate to Lakehouse', description: 'Copy a Cribl Lake or S3 dataset into a Lakehouse dataset, chunk by chunk.', delivery: 'export-search' },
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
  /** Start from an existing run's settings ("Run again"). */
  from?: RunConfig;
  /** Editing this schedule's run settings: Schedule… updates it instead of making a new one. */
  scheduleId?: string;
}

/** "Run again": the same settings under a new name. The Lake cache gets a new dataset per run. */
export function runAgainState(run: Run): NewRunState {
  const base = run.config.name.replace(/ \(again(?: \d+)?\)$/, '');
  return { from: { ...run.config, name: `${base} (again)` } };
}

/** Delivery choice for a saved config. */
export function choiceFor(config: RunConfig): Template['delivery'] {
  if (config.delivery === 'export') return config.export?.kind === 'search' ? 'export-search' : 'export-lake';
  return config.delivery;
}
