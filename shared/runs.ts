import { linkRuns, type StartMode } from './stagger.js';
import { asHistoryRun, historyChunks, validateHistory } from './historySource.js';
import { validateNotify } from './notify.js';
import { validateDestinations } from './deliver.js';
import { TARGET_SEP } from './store.js';
import { countChunks, planChunks } from './chunking.js';
import { checkQuery, validateEventTime, validateExportTarget, validateExtraField, validateSendTarget } from './query.js';
import { resolveTags, validateTags } from './tags.js';
import { jobTool, splunkProblems } from './splunk.js';
import { restoreProblems } from './ddaa.js';
import { vendorProblems } from './vendors.js';
import { plannedSetups } from './streamRouting.js';
import { CACHE_DATASET_PREFIX, type EngineKind, type Run, type RunConfig, type RunSummary, type Settings } from './types.js';

/** Sortable, URL- and dataset-id-safe run id: base36 time + random suffix. */
export function newRunId(now = Date.now()): string {
  return `${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function cacheDatasetId(runId: string): string {
  return `${CACHE_DATASET_PREFIX}${runId}`;
}

/** Run id encoded in a cache dataset name, if it is one of ours. */
export function runIdFromDataset(datasetId: string): string | undefined {
  return datasetId.startsWith(CACHE_DATASET_PREFIX) ? datasetId.slice(CACHE_DATASET_PREFIX.length) || undefined : undefined;
}

/** New run's wizard steps, by index: Data, Time and chunks, How it runs, Delivery and checks, Notify and review. */
export type SetupStep = 0 | 1 | 2 | 3 | 4;
export const SETUP_STEPS = ['Data', 'Time and chunks', 'How it runs', 'Delivery and checks', 'Notify and review'] as const;

export interface SetupIssue {
  step: SetupStep;
  message: string;
}

/** Every problem that should block Start. Warnings are returned separately by `checkQuery`. */
export function validateConfig(config: RunConfig, settings: Settings): string[] {
  return validateSetup(config, settings).map((i) => i.message);
}

/** validateConfig, with the New run step each problem is fixed on. */
export function validateSetup(config: RunConfig, settings: Settings): SetupIssue[] {
  const out: SetupIssue[] = [];
  let step: SetupStep = 0;
  const errors = { push: (...m: string[]) => void out.push(...m.map((message) => ({ step, message }))) };
  if (!config.name.trim()) errors.push('Give the run a name.');
  // Migrate from Splunk builds the query; until its datasets are chosen, splunkProblems says what's missing.
  if (config.vendor) errors.push(...vendorProblems(config.vendor).filter((m) => !(config.splunk && /XQL|connect/.test(m))));
  if (!(config.splunk && !config.query.trim()) && !(config.vendor && !config.vendor.provider)) for (const i of checkQuery(config.query, config.delivery)) if (i.level === 'error') errors.push(i.message);
  errors.push(...validateHistory(config));
  if (config.splunk) {
    errors.push(...splunkProblems(config.splunk, { verifyCounts: config.verifyCounts }));
    errors.push(...restoreProblems(config.splunk, config, Date.now()));
    if (config.splunk.mode === 'paged' && config.lateRecountMinutes) errors.push(config.splunk.api === 'xsiam' ? 'Migrate from Cortex XSIAM: Recount for late data doesn\'t work with XQL runs (each chunk is checked against its own query\'s count).' : `Migrate from ${jobTool(config.splunk)}: Recount for late data works with oneshot runs only (a job + pages run counts with each chunk's Splunk job).`);
  }
  step = 1;
  if (!(config.latest > config.earliest)) errors.push('The end time must be after the start time.');
  if (!(config.chunkSeconds > 0)) errors.push('The chunk size must be greater than zero.');
  const n = countChunks(config.earliest, config.latest, config.chunkSeconds);
  if (n > settings.maxChunks) {
    errors.push(`This would create ${n.toLocaleString()} chunks. The limit is ${settings.maxChunks.toLocaleString()}. Use a larger chunk size or a shorter time range.`);
  }
  step = 2;
  if (!(config.concurrency >= 1 && config.concurrency <= settings.maxConcurrency)) {
    errors.push(`Run between 1 and ${settings.maxConcurrency} parallel searches at a time.`);
  }
  for (const f of config.extraFields) {
    const e = validateExtraField(f);
    if (e) errors.push(e);
  }
  step = 3;
  if (config.eventTime) {
    const e = validateEventTime(config.eventTime);
    if (e) errors.push(`Event time: ${e}`);
  }
  if (config.tags?.templates.length) {
    const e = validateTags(config.tags);
    if (e) errors.push(e);
    if (config.extraFields.some((f) => f.name === config.tags!.field)) errors.push(`"${config.tags.field}" is both an extra field and the tags field. Use one or the other.`);
  }
  step = 4;
  if (config.alert?.send) {
    const e = validateSendTarget({ ...config.alert.send, tee: false });
    if (e) errors.push(`Alert: ${e}`);
  }
  for (const e of validateNotify(config.alert?.notify)) errors.push(`Alert: ${e}`);
  step = 2;
  if (config.maxResults !== undefined && !(Number.isInteger(config.maxResults) && config.maxResults >= 1 && config.maxResults <= 10_000_000)) {
    errors.push('The results limit must be a whole number from 1 to 10,000,000.');
  }
  step = 3;
  if (config.delivery === 'export') {
    if (!config.export) errors.push('Choose the dataset to export to.');
    else {
      const e = validateExportTarget(config.export);
      if (e) errors.push(e);
      if (config.export.datasetId.startsWith(CACHE_DATASET_PREFIX)) errors.push('That is a temporary cache dataset. Choose a dataset you keep.');
    }
  }
  if (config.delivery === 'lake' && config.lake?.destinations) {
    errors.push(...validateDestinations(config.lake.destinations));
  } else if (config.delivery === 'direct' || config.delivery === 'lake') {
    if (!config.send) errors.push('Choose where to send the events.');
    else {
      const e = validateSendTarget(config.send);
      if (e) errors.push(e);
    }
  }
  if (config.delivery === 'lake') {
    if (!config.lake) errors.push('Lake cache settings are missing.');
    else if (!config.lake.exportClause.includes('{dataset}')) errors.push('The export operator in Settings must contain {dataset}.');
  }
  return out;
}

/** `_YYYYmmddHH` in UTC for a time in ms, e.g. `_2026120509`. */
export function datasetSuffix(atMs: number): string {
  return `_${new Date(atMs).toISOString().slice(0, 13).replace(/[-T]/g, '')}`;
}

/** The config with a new export dataset's name stamped with the hour, when the suffix is on. */
export function withDatasetSuffix(config: RunConfig, atMs: number): RunConfig {
  const ex = config.export;
  if (!ex?.create?.suffix) return config;
  const base = ex.create.baseId ?? ex.datasetId;
  return { ...config, export: { ...ex, datasetId: `${base}${datasetSuffix(atMs)}`, create: { ...ex.create, baseId: base } } };
}

export function createRun(config: RunConfig, engine: EngineKind, id: string, now: number, createdBy?: string): Run {
  config = withDatasetSuffix(config, now);
  if (config.tags) config = { ...config, tags: resolveTags(config.tags, now, id) };
  return {
    id,
    v: 2,
    config,
    engine,
    status: 'running',
    chunks: config.source?.kind === 'history' ? historyChunks(config.source) : planChunks(config.earliest, config.latest, config.chunkSeconds),
    cache:
      config.delivery === 'lake'
        ? { create: 'pending', verify: 'pending', send: 'pending', cleanup: 'pending' }
        : config.delivery === 'export'
          ? {
              create: config.export?.create ? 'pending' : 'skipped',
              verify: config.export?.tag ? 'pending' : 'skipped',
              send: 'skipped',
              cleanup: 'skipped',
            }
          : undefined,
    ...(() => {
      const streamSetup = plannedSetups(id, config);
      return streamSetup.length ? { streamSetup } : {};
    })(),
    createdAt: now,
    createdBy,
    updatedAt: now,
    log: [{ at: now, level: 'info', message: `Run created${createdBy ? ` by ${createdBy}` : ''}; engine: ${engine === 'backend' ? 'Cribl (server-side)' : 'this browser'}.` }],
  };
}

/**
 * Splits a run that has too many chunks into back-to-back parts of at most `maxChunks` each, cut
 * on chunk boundaries so the parts together cover exactly the original range. Parts are named
 * "<name> (part n of m)".
 */
export function splitIntoParts(config: RunConfig, maxChunks: number): RunConfig[] {
  if (config.source?.kind === 'history') {
    const jobs = config.source.jobs;
    if (jobs.length <= maxChunks || maxChunks < 1) return [config];
    const parts = Math.ceil(jobs.length / maxChunks);
    return Array.from({ length: parts }, (_, i) => {
      const slice = jobs.slice(i * maxChunks, (i + 1) * maxChunks);
      return { ...asHistoryRun(config, slice, config.source!.from), name: `${config.name} (part ${i + 1} of ${parts})` };
    });
  }
  const total = countChunks(config.earliest, config.latest, config.chunkSeconds);
  if (total <= maxChunks || maxChunks < 1) return [config];
  const parts = Math.ceil(total / maxChunks);
  const per = Math.ceil(total / parts); // spread evenly
  const out: RunConfig[] = [];
  for (let i = 0; i < parts; i++) {
    const earliest = config.earliest + i * per * config.chunkSeconds;
    const latest = Math.min(config.latest, earliest + per * config.chunkSeconds);
    if (latest <= earliest) break;
    out.push({ ...config, earliest, latest, name: `${config.name} (part ${i + 1} of ${parts})` });
  }
  return out.map((c, i, all) => ({ ...c, name: `${config.name} (part ${i + 1} of ${all.length})` }));
}

/** Creates the parts as runs: back to back by default, or staggered / all at once (shared/stagger.ts). */
export function createPartRuns(configs: RunConfig[], engine: EngineKind, now: number, createdBy?: string, mode: StartMode = 'sequential', staggerMinutes?: number): Run[] {
  const runs: Run[] = [];
  configs.forEach((c, i) => {
    const id = newRunId(now + i);
    // Each part gets its own cache dataset: parts share no cleanup, so sending (and deleting) one
    // part's cache can't remove another part's events.
    if (configs.length > 1 && c.lake && runIdFromDataset(c.lake.datasetId)) c = { ...c, lake: { ...c.lake, datasetId: cacheDatasetId(id) } };
    const r = createRun(c, engine, id, now + i, createdBy);
    r.part = { n: i + 1, of: configs.length };
    runs.push(r);
  });
  return linkRuns(runs, mode, now, staggerMinutes);
}

export interface Overlap {
  id: string;
  name: string;
  status: RunSummary['status'];
  earliest: number;
  latest: number;
  /** Seconds of the new run's range the other run already covered. */
  seconds: number;
  sameQuery: boolean;
}

/** Targets are one key, or several joined by TARGET_SEP (runs with several destinations). */
function sharesTarget(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const mine = new Set(b.split(TARGET_SEP));
  return a.split(TARGET_SEP).some((k) => mine.has(k));
}

const normalizeQuery = (q: string) => q.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Earlier runs that already delivered (or are delivering) the same data to the same destination:
 * Direct to Stream and exports, with an overlapping time range. Failed and canceled runs count
 * too, since their finished chunks delivered events. Runs that only searched are ignored.
 */
export function findOverlaps(config: RunConfig, summaries: RunSummary[], target: string | undefined): Overlap[] {
  if (config.source) return []; // a history run's range is only a label
  if (!target || (config.delivery !== 'direct' && config.delivery !== 'export' && config.delivery !== 'lake')) return [];
  const q = normalizeQuery(config.query);
  return summaries
    .filter((s) => sharesTarget(s.target, target) && s.latest > config.earliest && s.earliest < config.latest && (s.done > 0 || s.status === 'running' || s.status === 'paused'))
    .map((s) => ({
      id: s.id,
      name: s.name,
      status: s.status,
      earliest: s.earliest,
      latest: s.latest,
      seconds: Math.min(s.latest, config.latest) - Math.max(s.earliest, config.earliest),
      sameQuery: s.query !== undefined && normalizeQuery(s.query) === q,
    }))
    .sort((a, b) => Number(b.sameQuery) - Number(a.sameQuery) || b.seconds - a.seconds);
}
