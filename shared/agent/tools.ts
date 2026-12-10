// Everything the app can do, as tools an AI can call: Billy inside the app (src/components/
// AssistantDrawer.tsx) and outside AI clients through the agent endpoint (backend/agent.ts) with
// the skill in skills/search-splitter/SKILL.md.
//
// Rules:
// - Read-only tools change nothing (plan_run runs small count searches, nothing else).
// - Every tool that changes something returns `needs_confirmation` with plain lines saying exactly
//   what will happen, and does it only when called again with `confirm: true`.
// - Nothing here deletes (runs, datasets, caches, schedules) or changes Usage Groups; those stay in
//   the app's own screens with their type-to-confirm dialogs.
// - Runs are started and commanded through shared/commands.ts, the same path as the UI.
//
// The catalog is published in MCP tool shape (name, description, inputSchema, annotations).

import { loadText } from '../searchLoad.js';
import { arrivalApplies, arrivalDelayText, arrivalWaitSeconds, stagedLakeOutputs } from '../arrival.js';
import { partitionAdvice } from '../partitions.js';
import { checkCriblHttp, CRIBL_HTTP_ID, describeStreamChanges, pickableOutputs, plannedSetups, planStreamChanges, readPreflight, routedTargets, routingSummary } from '../streamRouting.js';
import { describeDestination, runDestinations } from '../deliver.js';
import { alertEvents, NOTIFY_TYPES, pickableTargets } from '../notify.js';
import { describeTargetForm, TARGET_TYPE_INFO, targetBody, validateTargetForm, type TargetForm } from '../notifyTargets.js';
import type { CriblApi } from '../api.js';
import { countChunks, isUnstarted, leafChunks, chunkLabel } from '../chunking.js';
import { issueCommand, saveNewPartRuns, saveNewRun } from '../commands.js';
import { approvalReasons, costPreview, fmtHours, fmtTB, streamCopies } from '../cost.js';
import { configFromTemplate, defaultRange, templateFromConfig, type RunTemplate } from '../templates.js';
import { checkQuery, countQuery, HTTP_DATASET_TYPE, httpTimeAdvice, sizeQuery } from '../query.js';
import { chunkQueries, runReport } from '../report.js';
import { findOverlaps, newRunId, splitIntoParts, validateConfig } from '../runs.js';
import { describeSchedule, newScheduleId, validateSchedule, windowFor, type RepeatUnit, type Schedule } from '../schedules.js';
import { scanConfig } from '../secrets.js';
import { chunkVerdicts, refreshableChunks, runVerdict, validateRun } from '../validate.js';
import { approachAdvice, type Advice } from '../advice.js';
import { activeLoad, DEFAULT_STAGGER_MINUTES, MAX_STAGGER_MINUTES, searchCapacity, startAdvice, type RunStart, type StartAdvice, type StartMode } from '../stagger.js';
import { failureGroups, runStats } from '../stats.js';
import { deliveryTarget, needsEngine, type RunStore } from '../store.js';
import {
  DEFAULT_WRITE_FACTOR,
  FULL_COUNT_MAX_SECONDS,
  estimateFromSamples,
  observedRate,
  sampleWindows,
  sizeForEvents,
  suggestChunking,
  type Estimate,
  type Sample,
} from '../suggest.js';
import { retrySafe, rowLimitApplies } from '../limits.js';
import { datasetKind } from '../datasetKinds.js';
import { httpDatasetCheck, httpDatasets } from './httpCheck.js';
import { engineSizingGuide, recommendEngineSize } from '../engineSizing.js';
import { ENGINE_ID } from '../query.js';
import { SPLUNK_ONESHOT_LIMIT, splunkRunQuery } from '../splunk.js';
import { connectedConfig, splunkDatasetId } from '../splunkSetup.js';
import { VENDORS, datasetIdFor, providerId, resolve as resolveVendor, vendorProblems, vendorRunParts } from '../vendors.js';
import { ENGINE_SIZES, ENGINE_SIZE_INFO, type EngineSize } from '../types.js';
import type { CommandType, EngineKind, Run, RunConfig, Settings } from '../types.js';
import { configFromSpec, parseChunk, parseTime, SPEC_DELIVERIES, type RunSpec } from './spec.js';
import { OPS_TOOLS } from './opsTools.js';
import { confirmFirst, deps, fail, isOutcome, iso, loadRun, nowMs, num, ok, str } from './kit.js';

export interface ToolContext {
  api: CriblApi;
  store: RunStore;
  now?: () => number;
  user?: string;
  /** Where the tool runs. The backend has a small per-minute call budget, so it samples less. */
  where: 'browser' | 'backend';
  wake?: (engine: EngineKind) => void;
  /**
   * Plans from plan_run in this chat (the browser keeps one map per conversation). With it, plan_run
   * returns a planId and start_run, create_schedule and update_schedule take it instead of the
   * whole spec, so Billy's tool list doesn't repeat the spec schema four times.
   */
  plans?: Map<string, RunSpec>;
  /** The app's id as the platform gives it (window.CRIBL_APP_ID), to tell this app's search jobs apart. */
  appId?: string;
}

export type ToolOutcome =
  | { status: 'ok'; result: unknown; message?: string }
  | { status: 'error'; error: string; details?: unknown }
  | { status: 'needs_confirmation'; summary: string[]; proposal?: unknown; hint: string };

type Json = Record<string, unknown>;

export interface AgentTool {
  name: string;
  title: string;
  description: string;
  readOnly: boolean;
  inputSchema: Json;
  run(ctx: ToolContext, args: Json, opts: { confirm: boolean }): Promise<ToolOutcome>;
}


function destination(c: RunConfig): string {
  switch (c.delivery) {
    case 'search':
      return 'results stay in Cribl Search';
    case 'direct':
      return `send to Stream ${c.send?.url ? `at ${c.send.url}` : `Worker Group ${c.send?.group ?? 'default'}`}`;
    case 'lake':
      return c.lake?.destinations?.length
        ? `stage in Lake dataset ${c.lake.datasetId}, verify, then deliver to ${c.lake.destinations.map(describeDestination).join(', ')}`
        : `stage in Lake dataset ${c.lake?.datasetId}, verify, then send once to Stream ${c.send?.url ?? `Worker Group ${c.send?.group ?? 'default'}`}`;
    case 'export':
      return `export to ${c.export?.kind === 'search' ? 'Lakehouse (Search)' : 'Lake'} dataset ${c.export?.datasetId}${c.export?.create ? ' (created if it does not exist)' : ''}`;
  }
}

function configSummary(c: RunConfig) {
  return {
    name: c.name,
    query: c.query,
    earliest: iso(c.earliest),
    latest: iso(c.latest),
    delivery: c.delivery,
    destination: destination(c),
    chunk: c.chunkLabel,
    chunks: countChunks(c.earliest, c.latest, c.chunkSeconds),
    concurrency: c.concurrency,
    tee: c.send?.tee ?? c.export?.tee ?? c.lake?.tee,
    adaptive: !!c.adaptive,
    stallMinutes: c.stallMinutes ?? 0,
    tuneConcurrency: !!c.tuneConcurrency,
    alertEvents: alertEvents(c.alert),
    ...(alertEvents(c.alert).includes('progress') ? { progressEveryJobs: c.alert?.progressEveryJobs, progressEveryMinutes: c.alert?.progressEveryMinutes } : {}),
    alertTargets: c.alert?.notify?.map((t) => t.id),
    verifyCounts: !!c.verifyCounts,
    lateRecountMinutes: c.lateRecountMinutes ?? 0,
    ...(stagedLakeOutputs(c).length ? { checkLakeArrival: arrivalApplies(c), lakeArrivalWaitSeconds: arrivalWaitSeconds(c), lakeArrivalNote: arrivalApplies(c) ? arrivalDelayText(c) : 'Lake arrival check off: nothing confirms the events reached Lake.' } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Planning (shared by plan_run and start_run)

const SPEC_SCHEMA: Json = {
  type: 'object',
  description: 'The run. Give query (or splunk) and earliest; everything else has the same default as New run.',
  required: ['earliest'],
  properties: {
    name: { type: 'string' },
    query: { type: 'string', description: 'KQL, e.g. dataset="cribl_logs" | where level=="error". No time range, export or send: the app adds those.' },
    earliest: { type: 'string', description: 'ISO time (2026-11-01T00:00:00Z), epoch seconds, or relative: -30d, -12h, -90m, -2w.' },
    latest: { type: 'string', description: 'Same formats; default now.' },
    delivery: { type: 'string', enum: SPEC_DELIVERIES, description: 'search (results stay in Search), direct (send each chunk to Stream), lake (stage in Lake, verify, then deliver to one or more destinations), export-lake, export-search (write to a dataset you keep).' },
    chunk: { type: 'string', description: '15m, 1h, 1d, 1w. Leave out to use the recommended size.' },
    targetEvents: { type: 'number', description: 'Size chunks for about this many events each instead.' },
    concurrency: { type: 'number', description: 'Parallel searches at a time.' },
    order: { type: 'string', enum: ['oldest', 'newest'] },
    tee: { type: 'boolean', description: 'Keep results in Search history too (direct, lake, exports). Default true.' },
    sendGroup: { type: 'string', description: 'direct/lake: Worker Group id (list_worker_groups).' },
    sendUrl: { type: 'string', description: 'direct/lake: URL of a Cribl HTTP Source instead, e.g. https://10.0.0.5:10200. Not Splunk HEC. Needs the Search Admin role.' },
    routeTo: { type: 'array', items: { type: 'string' }, maxItems: 10, description: 'Route the events to these Stream Destinations (ids from list_stream_destinations): the run adds ONE passthru Route at the top of the group\'s Routing table that matches only its events (sc_route), to the Destination or, with several, through one Output Router. The engine never commits or deploys on its own: the run holds until the user commits and deploys the group (Review, commit and deploy on the run page, which shows the diff and commits only the app\'s files, or in Stream), then starts by itself. When the run ends the app takes out what it added, and that needs another commit and deploy. Leave out to let Stream\'s own Routes decide.' },
    routeCleanup: { type: 'string', enum: ['remove', 'disable', 'keep'], description: 'routeTo: what happens to the Route when the run ends. Default remove.' },
    enableSource: { type: 'boolean', description: 'routeTo: turn the group\'s Cribl HTTP Source in_cribl_http on if it is off (only with the user\'s agreement).' },
    routeReuse: { type: 'boolean', description: 'routeTo: true (the default) uses one reusable Route per Worker Group, Destination set and Pipeline, kept between runs, so later runs start without another commit and deploy (routeCleanup does not apply). false: a Route just for this run, removed after it (two commits and deploys).' },
    routeToLake: { type: 'array', maxItems: 5, items: { type: 'object', required: ['dataset'], properties: { dataset: { type: 'string' }, createDataset: { type: 'boolean' }, retentionDays: { type: 'number' }, lakeVersion: { type: 'string', enum: ['v1', 'v2'] } } }, description: 'Route the events into Cribl Lake datasets through Stream: the run creates a Cribl Lake Destination search_splitter_lake_<dataset> for each (and the dataset first if createDataset), and routes to it alongside any routeTo. Lakehouse: route to an existing cribl_search_engine Destination with routeTo.' },
    routePipeline: { type: 'string', description: 'routeTo: Pipeline id in the Worker Group (pipelines from list_stream_destinations) the Route sends through. Default passthru (events unchanged). Part of a reusable Route\'s identity.' },
    manualRouting: { type: 'boolean', description: 'The user sets up Stream; the events still carry sc_route so a Route can match them.' },
    destinations: {
      type: 'array',
      maxItems: 5,
      description: 'lake only: deliver the verified cache to several places at once (Stream, Lake datasets, Lakehouse datasets), reading the source only once. Replaces sendGroup/sendUrl. Each is fed in batches of chunks.',
      items: {
        type: 'object',
        required: ['kind'],
        properties: {
          kind: { type: 'string', enum: ['stream', 'lake', 'search'] },
          group: { type: 'string', description: 'stream: Worker Group id.' },
          url: { type: 'string', description: 'stream: URL of a Cribl HTTP Source instead.' },
          routeTo: { type: 'array', items: { type: 'string' }, maxItems: 10, description: 'Route the events to these Stream Destinations (ids from list_stream_destinations): the run adds ONE passthru Route at the top of the group\'s Routing table that matches only its events (sc_route), to the Destination or, with several, through one Output Router. The engine never commits or deploys on its own: the run holds until the user commits and deploys the group (Review, commit and deploy on the run page, which shows the diff and commits only the app\'s files, or in Stream), then starts by itself. When the run ends the app takes out what it added, and that needs another commit and deploy. Leave out to let Stream\'s own Routes decide.' },
          routeCleanup: { type: 'string', enum: ['remove', 'disable', 'keep'], description: 'routeTo: what happens to the Route when the run ends. Default remove.' },
          enableSource: { type: 'boolean', description: 'routeTo: turn the group\'s Cribl HTTP Source in_cribl_http on if it is off (only with the user\'s agreement).' },
          routeReuse: { type: 'boolean', description: 'routeTo: true (the default) uses one reusable Route per Worker Group, Destination set and Pipeline, kept between runs, so later runs start without another commit and deploy (routeCleanup does not apply). false: a Route just for this run, removed after it (two commits and deploys).' },
          routeToLake: { type: 'array', maxItems: 5, items: { type: 'object', required: ['dataset'], properties: { dataset: { type: 'string' }, createDataset: { type: 'boolean' }, retentionDays: { type: 'number' }, lakeVersion: { type: 'string', enum: ['v1', 'v2'] } } }, description: 'Route the events into Cribl Lake datasets through Stream: the run creates a Cribl Lake Destination search_splitter_lake_<dataset> for each (and the dataset first if createDataset), and routes to it alongside any routeTo. Lakehouse: route to an existing cribl_search_engine Destination with routeTo.' },
          routePipeline: { type: 'string', description: 'routeTo: Pipeline id in the Worker Group (pipelines from list_stream_destinations) the Route sends through. Default passthru (events unchanged). Part of a reusable Route\'s identity.' },
          manualRouting: { type: 'boolean', description: 'The user sets up Stream; the events still carry sc_route so a Route can match them.' },
          dataset: { type: 'string', description: 'lake/search: dataset id.' },
          createDataset: { type: 'boolean', description: 'Create the dataset if missing. search: also give engine (an existing lakehouse engine id, list_lakehouse_engines) or a new engine id with newEngineSize; a new engine is requested when the run starts and provisions while the chunks run.' },
          engine: { type: 'string', description: 'search + createDataset: lakehouse engine id.' },
          newEngineSize: { type: 'string', enum: [...ENGINE_SIZES], description: 'search + createDataset: create `engine` at this size. Billed until deleted.' },
          retentionDays: { type: 'number' },
          lakeVersion: { type: 'string', enum: ['v1', 'v2'] },
          tag: { type: 'boolean', description: 'Add sc_run and sc_try at the destination (default true).' },
        },
      },
    },
    dataset: { type: 'string', description: 'export-lake/export-search: dataset id.' },
    createDataset: { type: 'boolean' },
    retentionDays: { type: 'number' },
    engine: { type: 'string', description: 'export-search + createDataset: lakehouse engine id.' },
    newEngineSize: { type: 'string', description: 'Create that engine at this size (3xsmall … 2xlarge).' },
    lakeVersion: { type: 'string', enum: ['v1', 'v2'] },
    datasetSuffix: { type: 'boolean', description: 'Add _YYYYmmddHH to a new dataset name. Default true.' },
    lakeFormat: { type: 'string', enum: ['parquet', 'json'], description: 'export-lake + createDataset: storage format of the new Lake dataset. Parquet searches faster and is the default, as in New run.' },
    eventTimeField: { type: 'string', description: 'Set each event\'s _time from this epoch field before it is written, so a day-partitioned source (list_datasets says repartition) lands under each event\'s own hour. Amazon Security Lake: time.' },
    eventTimeUnit: { type: 'string', enum: ['auto', 's', 'ms', 'us', 'ns'], description: 'Unit of eventTimeField. Default auto. Amazon Security Lake: ms.' },
    deleteCacheAfterSend: { type: 'boolean' },
    autoSend: { type: 'boolean', description: 'lake: send without waiting for send_cache.' },
    rowLimit: { type: 'number' },
    maxResults: { type: 'number', description: 'set max_results_per_search for each chunk.' },
    splunk: {
      type: 'object',
      description: 'Migrate from Splunk (search head through Generic HTTP API datasets). Give this instead of query: the app builds the query. mode oneshot = one dataset, at most 50,000 events per chunk; paged = job dataset (returns sid), optional status dataset (isDone, resultCount), results dataset (sid, offset, count). Archived DDSS/SmartStore buckets on S3 are an ordinary dataset: use query instead.',
      properties: {
        mode: { type: 'string', enum: ['oneshot', 'paged'] },
        spl: { type: 'string', description: 'SPL without earliest=/latest=, e.g. index=fw sourcetype=pan:traffic.' },
        dataset: { type: 'string', description: 'Leave out to use the app\'s own Splunk connection (made in New run with Connect to Splunk). Otherwise oneshot: the user\'s Splunk dataset; paged: the dataset that creates the job.' },
        statusDataset: { type: 'string' },
        resultsDataset: { type: 'string' },
        pageSize: { type: 'number', description: 'paged: events per page, up to 50000. Default 10000.' },
      },
      required: ['mode', 'spl'],
    },
    vendor: {
      type: 'object',
      description: `Migrate from another tool through the app's own connection (New run's Migrate from … goal, Connect). Give this instead of query: the app builds the query, the per-call limit and, for Cortex XSIAM XQL, the job settings. Tools (vendor id: backend ids: stream ids): ${VENDORS.filter((v) => v.id !== 'custom').map((v) => `${v.id}: ${v.backends.map((b) => `${b.id} [${b.streams.map((x) => x.id).join(', ')}]`).join('; ')}`).join(' | ')}.`,
      properties: {
        vendor: { type: 'string' },
        backend: { type: 'string', description: 'Only for tools with several (grafana: loki, prometheus, tempo). Default the first.' },
        stream: { type: 'string', description: 'What to copy (logs, spans, metrics…). Default the first.' },
        query: { type: 'string', description: 'In the tool\'s own language, without a time range: Exabeam filter, LogQL, PromQL, TraceQL, Lucene, Datadog search, a Databricks table or SELECT, XQL, NRQL, Log Analytics KQL…' },
        params: { type: 'object', description: 'The stream\'s other arguments: esIndex, esTimeField (elastic, opensearch), promStep (grafana prometheus), dbWarehouse, dbTimeColumn (databricks), nrAccount (newrelic), laWorkspace (sentinel), lsRepo (logscale).' },
      },
      required: ['vendor', 'query'],
    },
    sourceLimit: { type: 'number', description: 'Generic HTTP API sources only: most events the API returns per call when it cannot page (Exabeam Search API: 3000). Chunks are sized under it; a chunk returning that many is marked cut off.' },
    retries: { type: 'number' },
    timeoutMinutes: { type: 'number' },
    adaptive: { type: 'boolean', description: 'Split unstarted chunks that look too big. Default true.' },
    stallMinutes: { type: 'number', description: 'Cancel and retry a running chunk whose search makes no progress for this many minutes (split it if it stalls twice). 0 = off. Default 15.' },
    tuneConcurrency: { type: 'boolean', description: 'Start at about half of concurrency and add one chunk at a time while events per minute rise; step back when they stop (coordinator saturated). Default true.' },
    launchGapSeconds: { type: 'number', description: 'Start chunks at least this many seconds apart. Default 10.' },
    extraFields: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, value: { type: 'string' } } } },
    tags: { type: 'array', items: { type: 'string' }, description: 'Tags written to ss_tags; tokens {YYmmddHH} {YYYYmmdd} {run}.' },
    alert: { type: 'string', enum: ['off', 'failure', 'always'], description: 'Older form of alertEvents.' },
    stageMessages: { type: 'boolean', description: 'Post a short Cribl System Message (the bell) at each stage: started, on hold in Stream, ready to deliver, delivering, finished or failed. Default true.' },
    alertEvents: { type: 'array', items: { type: 'string', enum: ['failure', 'success', 'cache_ready', 'progress'] }, description: 'What to alert on, any combination: failure (fails or finishes with errors), success (finishes with no errors; lake: delivered to the destinations; a run routed to a Lake Destination sends it after the Lake arrival check, saying whether the events landed), cache_ready (lake only: the cache is complete and checked, before delivery), progress (while it runs: a digest of the jobs finished since the last one, every progressEveryJobs jobs or progressEveryMinutes minutes, at least 5 minutes apart; each digest is one saved search). Empty = no alert.' },
    progressEveryJobs: { type: 'integer', minimum: 1, maximum: 10000, description: 'progress alerts: a digest once this many more jobs have finished. Default 25.' },
    progressEveryMinutes: { type: 'integer', minimum: 5, maximum: 1440, description: 'progress alerts: or once this many minutes have passed with at least one more job finished. Default 30.' },
    verifyCounts: { type: 'boolean', description: 'After the run, count what the query matches in each chunk and compare with what was delivered (exact per chunk for Lake and tagged exports). One extra count search per chunk. Lake runs check before Send.' },
    checkLakeArrival: { type: 'boolean', description: 'Only for runs routed to a Cribl Lake Destination through Stream. Default true: after the last send, wait for Stream to close its staged files (lakeArrivalWaitSeconds), then count the run\'s events in each Lake dataset and compare with what was sent. Adds at least 5 minutes before the run is fully verified; tell the user.' },
    lakeArrivalWaitSeconds: { type: 'integer', minimum: 300, maximum: 3600, description: 'Seconds to wait after the last send before counting in Lake. At least 300 (Stream\'s default Max file open time for a Lake Destination, the default); the app waits longer by itself if the Destination keeps files open longer.' },
    lateRecountMinutes: { type: 'integer', minimum: 0, maximum: 10080, description: 'Minutes after the run finishes to count each chunk again and report chunks that gained events (late data). Reports only; nothing is resent. 0 = off.' },
    alertTargets: {
      type: 'array',
      description: 'Cribl notification targets to alert (Webhook, Slack, PagerDuty, SNS, Email), from list_notification_targets. Email targets need to (comma-separated recipients). Cribl sends it about 1 to 3 minutes after the run finishes, from a one-time saved search the app creates for each alert. Omit for in-app only.',
      items: { type: 'object', properties: { id: { type: 'string' }, type: { type: 'string' }, to: { type: 'string' } }, required: ['id'] },
    },
    timeZone: { type: 'string', enum: ['local', 'utc'] },
  },
};

const PLAN_PROPS: Json = {
  spec: SPEC_SCHEMA,
  events: { type: 'number', description: 'Events over the whole range if you already counted them (skips the app\'s own count).' },
  bytes: { type: 'number', description: 'Bytes of _raw over the range, if known.' },
  estimate: { type: 'boolean', description: 'Count or sample events to size chunks (default true). Runs small count searches.' },
};

const PLAN_ID_PROP: Json = { type: 'string', description: 'plan_run\'s planId (from startRunArgs), instead of spec. Only in the app\'s own chat.' };

/** args with planId swapped for the spec plan_run kept. */
function withPlan(ctx: ToolContext, args: Json): Json | ToolOutcome {
  if (args.planId === undefined) return args;
  const id = String(args.planId);
  const spec = ctx.plans?.get(id);
  if (!spec) return fail(ctx.plans ? `No plan ${id} in this chat. Call plan_run again.` : 'planId only works in the app\'s own chat; pass spec.');
  const rest = { ...args };
  delete rest.planId;
  return { ...rest, spec: rest.spec ?? spec };
}

interface Plan {
  spec: RunSpec;
  advice?: StartAdvice;
  config?: RunConfig;
  errors: string[];
  warnings: string[];
  estimate?: Estimate;
  estimateNote?: string;
  recommendation?: string;
  chunks: number;
  parts?: RunConfig[];
  cost: ReturnType<typeof costPreview>;
  approval: string[];
  secrets: { where: string; kind: string; sample: string }[];
  overlaps: ReturnType<typeof findOverlaps>;
  /** Recommended approach (shared/advice.ts); the user decides. */
  approach: Advice[];
}

async function measure(ctx: ToolContext, query: string, earliest: number, latest: number): Promise<Sample> {
  const t0 = Date.now();
  const poll = ctx.where === 'backend' ? 3000 : 1000;
  let rows: Record<string, unknown>[];
  try {
    rows = (await ctx.api.runAndWait(sizeQuery(query), earliest, latest, 1, 90_000, poll)).rows;
  } catch {
    // Queries without _raw can't sum its length; count only.
    rows = (await ctx.api.runAndWait(countQuery(query), earliest, latest, 1, 90_000, poll)).rows;
  }
  const events = Number(rows[0]?.events ?? 0);
  const bytes = Number(rows[0]?.bytes);
  return { seconds: latest - earliest, events: Number.isFinite(events) ? events : 0, bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : undefined, searchSeconds: (Date.now() - t0) / 1000 };
}

async function estimateRange(ctx: ToolContext, query: string, earliest: number, latest: number): Promise<{ est?: Estimate; note?: string }> {
  const range = latest - earliest;
  const sampled = range > FULL_COUNT_MAX_SECONDS;
  const windows = sampled ? sampleWindows(earliest, latest, ctx.where === 'backend' ? 2 : 6) : [{ earliest, latest }];
  const samples: Sample[] = [];
  const errors: string[] = [];
  for (const w of windows) {
    try {
      samples.push(await measure(ctx, query, w.earliest, w.latest));
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  const est = samples.length ? estimateFromSamples(samples, range) : undefined;
  if (!est) return { note: `Could not count events (${errors[0] ?? 'no result'}); sized from the time range only.` };
  return { est, note: sampled ? `Estimated from ${samples.length} sample windows${errors.length ? `; ${errors.length} failed` : ''}.` : 'Counted over the whole range.' };
}

async function planRun(ctx: ToolContext, args: Json): Promise<Plan | ToolOutcome> {
  let spec = args.spec as RunSpec | undefined;
  if (spec && typeof spec === 'object' && spec.splunk) {
    // Migrate from Splunk: the query comes from the SPL; oneshot calls stop at 50,000 events.
    let s = spec.splunk;
    if (s.mode !== 'oneshot' && s.mode !== 'paged') return fail('spec.splunk.mode must be oneshot or paged.');
    // No datasets named: the app's own Splunk connection (New run's Connect to Splunk).
    if (!s.dataset) {
      const ids = new Set((await ctx.api.searchDatasets().catch(() => [])).map((d) => d.id));
      if (!ids.has(splunkDatasetId('oneshot'))) return fail('No Splunk connection yet: ask the user to open New run, choose Migrate from Splunk and use Connect to Splunk (search head and a token), or give spec.splunk.dataset for their own Generic HTTP dataset.');
      s = { ...connectedConfig(s.mode, s.spl, s.pageSize), ...s, dataset: splunkDatasetId(s.mode === 'oneshot' ? 'oneshot' : 'job') };
      spec = { ...spec, splunk: s };
    }
    spec = { ...spec, query: splunkRunQuery(s), sourceLimit: s.mode === 'oneshot' ? spec.sourceLimit || SPLUNK_ONESHOT_LIMIT : undefined };
  }
  if (spec && typeof spec === 'object' && spec.vendor) {
    // Migrate from another tool: the app's own connection (New run's Connect) builds everything.
    const r = resolveVendor(spec.vendor);
    if (!r.vendor || !r.backend || !r.stream) return fail(`Unknown tool or stream: ${JSON.stringify(spec.vendor)}. Tools: ${VENDORS.map((v) => v.id).join(', ')}.`);
    const pid = providerId(r.vendor, r.backend);
    const ids = new Set((await ctx.api.searchDatasets().catch(() => [])).map((d) => d.id));
    if (!ids.has(datasetIdFor(pid, r.stream.id))) return fail(`No ${r.vendor.name} connection yet: ask the user to open New run, choose Migrate from ${r.vendor.generic ? 'another tool (any API)' : r.vendor.name} and press Connect (address and sign-in). The app then creates ${pid}.`);
    const v = { ...spec.vendor, backend: r.backend.id, stream: r.stream.id, provider: pid };
    const problems = vendorProblems(v);
    if (problems.length) return fail(problems.join(' '));
    const parts = vendorRunParts(v);
    spec = { ...spec, vendor: v, query: parts.query, ...(parts.splunk ? { splunk: parts.splunk } : {}), sourceLimit: parts.sourceLimit };
  }
  if (!spec || typeof spec !== 'object' || typeof spec.query !== 'string') return fail('Give spec with at least query and earliest.');
  // Generic HTTP API sources: Cribl doesn't fill the API's time arguments, so add the provider's
  // missing ones as {{earliest}}/{{latest}} before anything measures (each chunk then asks for its own window).
  const http = spec.splunk || spec.vendor ? [] : await httpDatasets(ctx, spec.query);
  let timeArgsAdded: string | undefined;
  for (const d of http) {
    const a = await httpDatasetCheck(ctx, d, spec.query);
    if (!a?.fix) continue;
    spec = { ...spec, query: a.fix };
    const added = a.params.filter((x) => x.time && !x.reserved && a.missing.includes(x.name)).map((x) => `${x.name}='{{${x.time === 'end' ? 'latest' : 'earliest'}}}'`);
    timeArgsAdded = `${timeArgsAdded ? `${timeArgsAdded} ` : ''}${added.join(' ')}`;
  }
  const settings = await ctx.store.settings();
  const nowSec = Math.floor(nowMs(ctx) / 1000);
  const earliest = parseTime(spec.earliest, nowSec);
  const latest = parseTime(spec.latest ?? 'now', nowSec);
  const delivery = spec.delivery ?? 'search';

  let est: Estimate | undefined;
  let estimateNote: string | undefined;
  const queryErrors = checkQuery(spec.query, delivery === 'export-lake' || delivery === 'export-search' ? 'export' : delivery === 'direct' || delivery === 'lake' ? delivery : 'search').filter((i) => i.level === 'error');
  if (earliest !== undefined && latest !== undefined && latest > earliest && !queryErrors.length) {
    const range = latest - earliest;
    if (typeof args.events === 'number' && args.events >= 0) {
      est = { rate: args.events / range, events: args.events, bytes: typeof args.bytes === 'number' ? args.bytes : undefined, peak: 1, coverage: 1 };
      estimateNote = 'Using the event count you gave.';
    } else if (spec.vendor) {
      estimateNote = `Not estimated: each sample would call ${spec.vendor.vendor}'s API. Give events (from the tool's own count) to size chunks under its per-call limit; chunks that reach it are split.`;
    } else if (spec.splunk) {
      estimateNote = spec.splunk.mode === 'oneshot'
        ? 'Not estimated (a oneshot call stops at 50,000 events). Chunks that return 50,000 are marked cut off. Give events (from Splunk: | tstats count where index=…) to size chunks under the limit.'
        : 'Not estimated: give events (from Splunk: | tstats count where index=…) to size chunks; each chunk is checked against Splunk\'s own count.';
    } else if (args.estimate !== false && (!spec.chunk || ctx.where === 'browser')) {
      ({ est, note: estimateNote } = await estimateRange(ctx, spec.query, earliest, latest));
    }
  }

  const writes = delivery !== 'search';
  const exportKind = delivery === 'export-lake' ? 'lake' : delivery === 'export-search' ? 'search' : undefined;
  // Generic HTTP API sources: no time estimate from the window (a call's time follows what it returns),
  // and chunks sized under the API's limit per request when the spec gives one.
  const sourceLimit = (http.length || spec.splunk || spec.vendor) && spec.sourceLimit && spec.sourceLimit > 0 ? spec.sourceLimit : undefined;
  let recommendation: string | undefined;
  let size = parseChunk(spec.chunk);
  if (!size && earliest !== undefined && latest !== undefined && latest > earliest) {
    if (spec.targetEvents && est) {
      const fit = sizeForEvents(spec.targetEvents, est.rate, latest - earliest, est.peak);
      if (fit) {
        size = fit;
        recommendation = `${fit.chunks} chunks of ${chunkLabel(fit.amount, fit.unit)}, about ${num(fit.perChunk)} events each.`;
      }
    }
    if (!size) {
      const rec = suggestChunking({
        earliest,
        latest,
        rowLimit: spec.rowLimit ?? settings.defaultRowLimit,
        maxChunks: settings.maxChunks,
        maxConcurrency: settings.maxConcurrency,
        estimatedEvents: est?.events,
        rowBound: rowLimitApplies({ delivery: exportKind ? 'export' : delivery === 'direct' || delivery === 'lake' ? delivery : 'search', export: exportKind ? { kind: exportKind, datasetId: '', tag: false, tee: spec.tee ?? true } : undefined }),
        peakFactor: est?.peak,
        searchCost: http.length ? undefined : est?.cost,
        writeFactor: writes ? DEFAULT_WRITE_FACTOR : 1,
        timeoutSeconds: (spec.timeoutMinutes ?? settings.jobTimeoutMinutes) * 60,
        ...(sourceLimit ? { sourceLimit } : {}),
      });
      if (rec) {
        size = rec;
        recommendation = rec.reason;
      }
    }
  }

  const runId = newRunId(nowMs(ctx));
  const built = configFromSpec({ ...spec, sourceLimit }, settings, { runId, nowSec, size });
  const plan = await assessPlan(ctx, settings, {
    spec: { ...spec, chunk: spec.chunk ?? (size ? compactChunk(size.seconds) : undefined) },
    config: built.config,
    errors: built.errors,
    est,
    estimateNote,
    recommendation,
    range: { earliest: earliest ?? 0, latest: latest ?? 0 },
  });
  if (http.length) {
    // The provider's own arguments when Cribl lets us read it; the generic advice otherwise.
    const q = spec.query;
    if (timeArgsAdded) plan.warnings.push(`Added the API's time arguments to the query (${timeArgsAdded}), so each chunk asks for its own window. Tell the user, and use this query: ${q}`);
    const checks = await Promise.all(http.map((d) => httpDatasetCheck(ctx, d, q)));
    const a = checks.find(Boolean) ?? httpTimeAdvice(q, http);
    if (a?.fix) plan.warnings.push(`${a.message} Use this query instead (ask the user first): ${a.fix}`);
    else if (a) plan.warnings.push(a.message);
    plan.warnings.push(sourceLimit
      ? `Chunks are sized so the busiest stays at half of the API's ${num(sourceLimit)} events per request; a chunk that returns ${num(sourceLimit)} is marked as cut off by the API${built.config && retrySafe({ config: built.config }) ? ' and split' : ''}.`
      : `${http.map((d) => d.id).join(', ')} ${http.length > 1 ? 'are Generic HTTP API datasets' : 'is a Generic HTTP API dataset'}. If the API returns at most N events per call and can't page (Exabeam's Search API: 3,000), give spec.sourceLimit so chunks stay under it; otherwise the API silently cuts chunks off. Search time isn't estimated for HTTP APIs.`);
  }
  if (spec.vendor) {
    const r = resolveVendor(spec.vendor);
    plan.warnings.push(`Migrate from ${r.vendor?.name}: ${r.stream?.note ?? ''} The query was built from the user's ${r.stream?.query?.label ?? 'settings'}; it was not run against ${r.vendor?.name} yet, so suggest Test query in New run (or a short run) first.`);
  } else if (spec.splunk) {
    plan.warnings.push(spec.splunk.mode === 'oneshot'
      ? `Migrate from Splunk, oneshot: each chunk is one call to ${spec.splunk.dataset}, at most ${num(SPLUNK_ONESHOT_LIMIT)} events; Verify counts asks Splunk to count each window.`
      : `Migrate from Splunk, job and pages: each chunk starts a Splunk search job on ${spec.splunk.dataset}, waits for it${spec.splunk.statusDataset ? ` (${spec.splunk.statusDataset})` : ''}, then reads ${spec.splunk.resultsDataset} a page at a time. Keep parallel searches at a time within the Splunk role's search quota (srchJobsQuota).`);
  }
  return plan;
}

/** The checks and estimates every plan gets once its config is built (from a spec or a template). */
async function assessPlan(
  ctx: ToolContext,
  settings: Settings,
  p: { spec: RunSpec; config?: RunConfig; errors: string[]; est?: Estimate; estimateNote?: string; recommendation?: string; range: { earliest: number; latest: number } },
): Promise<Plan> {
  const { config, est, estimateNote, recommendation } = p;
  const errors = [...p.errors];
  const writes = !!config && config.delivery !== 'search';
  const warnings: string[] = [];
  let chunks = 0;
  let parts: RunConfig[] | undefined;
  let secrets: Plan['secrets'] = [];
  let overlaps: Plan['overlaps'] = [];
  let advice: StartAdvice | undefined;
  let approach: Advice[] = [];
  if (config) {
    errors.push(...validateConfig(config, settings));
    for (const i of checkQuery(config.query, config.delivery)) if (i.level !== 'error') warnings.push(i.message);
    chunks = countChunks(config.earliest, config.latest, config.chunkSeconds);
    if (chunks > settings.maxChunks) parts = splitIntoParts(config, settings.maxChunks);
    secrets = scanConfig(config).map((f) => ({ where: f.where, kind: f.kind, sample: f.sample }));
    const summaries = await ctx.store.summaries();
    overlaps = findOverlaps(config, summaries, deliveryTarget(config));
    advice = startAdvice({
      runs: parts?.length ?? 1,
      concurrency: config.concurrency,
      active: activeLoad(summaries, nowMs(ctx)),
      limit: await searchCapacity(ctx.api, ctx.user),
      settingsMax: settings.maxConcurrency,
    });
    approach = approachAdvice({
      delivery: config.delivery, exportKind: config.export?.kind, query: config.query, events: est?.events, bytes: est?.bytes,
      rangeSeconds: config.latest - config.earliest, concurrency: config.concurrency, tuneConcurrency: !!config.tuneConcurrency,
      destinations: config.lake?.destinations?.length,
    });
  }
  const cost = costPreview(config ?? p.range, {
    events: est?.events,
    bytes: est?.bytes,
    searchCost: est?.cost,
    writeFactor: writes ? DEFAULT_WRITE_FACTOR : 1,
    chunks,
    streamCopies: config ? streamCopies(config) : 0,
    extraFields: config?.extraFields,
  });
  return { spec: p.spec, config, errors, warnings, estimate: est, estimateNote, recommendation, chunks, parts, cost, approval: approvalReasons(cost, settings), secrets, overlaps, advice, approach };
}

/** A plan for a run from a saved template (start_from_template): its settings over a new range. */
async function planTemplate(ctx: ToolContext, args: Json): Promise<Plan | ToolOutcome> {
  const id = str(args.templateId);
  const t = id ? await ctx.store.getTemplate(id) : undefined;
  if (!t) return fail(`No template ${id ?? ''}. Use list_templates.`);
  return planFromTemplate(ctx, t, args);
}

/** run_again: an earlier run's settings as a template, over the same range unless earliest/latest are given. */
async function planRunAgain(ctx: ToolContext, args: Json): Promise<Plan | ToolOutcome> {
  const run = await loadRun(ctx, args);
  if (isOutcome(run)) return run;
  const t = templateFromConfig(run.config, { name: run.config.name, now: nowMs(ctx) });
  return planFromTemplate(ctx, t, args, { earliest: run.config.earliest, latest: run.config.latest });
}

async function planFromTemplate(ctx: ToolContext, t: RunTemplate, args: Json, fixed?: { earliest: number; latest: number }): Promise<Plan | ToolOutcome> {
  const settings = await ctx.store.settings();
  const nowSec = Math.floor(nowMs(ctx) / 1000);
  const range = fixed ?? defaultRange(t, floorHour(nowSec));
  const earliest = args.earliest !== undefined ? parseTime(args.earliest as string, nowSec) : range.earliest;
  const latest = args.latest !== undefined ? parseTime(args.latest as string, nowSec) : range.latest;
  const errors: string[] = [];
  if (earliest === undefined) errors.push(`Can't read the start time "${String(args.earliest)}".`);
  if (latest === undefined) errors.push(`Can't read the end time "${String(args.latest)}".`);
  const config = errors.length ? undefined : configFromTemplate(t, { runId: newRunId(nowMs(ctx)), earliest: earliest!, latest: latest!, name: str(args.name) });
  let est: Estimate | undefined;
  let estimateNote: string | undefined;
  if (config && config.latest > config.earliest && args.estimate !== false && ctx.where === 'browser') ({ est, note: estimateNote } = await estimateRange(ctx, config.query, config.earliest, config.latest));
  return assessPlan(ctx, settings, {
    spec: { name: config?.name ?? t.name, query: t.config.query, earliest: earliest ?? 0, latest: latest ?? 0, chunk: compactChunk(t.config.chunkSeconds) },
    config,
    errors,
    est,
    estimateNote,
    range: { earliest: earliest ?? 0, latest: latest ?? 0 },
  });
}

const floorHour = (sec: number) => sec - (sec % 3600);

/** Starts a planned run (start_run, start_from_template) after the same checks and confirmation. */
async function startPlanned(ctx: ToolContext, args: Json, confirm: boolean | undefined, p: Plan, again: Json): Promise<ToolOutcome> {
  const blocking = args.splitParts ? p.errors.filter((e) => !/chunks\. The limit is/.test(e)) : p.errors;
  if (blocking.length || !p.config) return fail('The run cannot start yet.', { errors: blocking.length ? blocking : ['Could not build the run.'] });
  if (p.parts && !args.splitParts) return fail(`This needs ${p.chunks.toLocaleString()} chunks, more than one run allows. Use a larger chunk, a shorter range, or splitParts: true to start ${p.parts.length} runs back to back.`);
  if (p.overlaps.length && !args.acknowledgeOverlap)
    return fail('Earlier runs already delivered this time range to the same destination. Tell the user; pass acknowledgeOverlap: true only if they want it delivered again.', { overlaps: planResult(p).overlaps });
  if (p.secrets.length && !args.acknowledgeSecrets)
    return fail('The run settings may contain secrets or personal data (extra fields, tags or URLs). Tell the user; pass acknowledgeSecrets: true only if they confirm it is fine.', { possibleSecrets: p.secrets });
  const c = p.config;
  const mode = (str(args.startMode) ?? 'sequential') as StartMode;
  if (!['sequential', 'staggered', 'parallel'].includes(mode)) return fail('startMode is sequential, staggered or parallel.');
  const stagger = typeof args.staggerMinutes === 'number' ? Math.min(MAX_STAGGER_MINUTES, Math.max(1, Math.round(args.staggerMinutes))) : DEFAULT_STAGGER_MINUTES;
  const nowSec = Math.floor(nowMs(ctx) / 1000);
  const atSec = args.startAt !== undefined ? parseTime(args.startAt as string, nowSec) : undefined;
  if (args.startAt !== undefined && atSec === undefined) return fail(`Can't read startAt "${String(args.startAt)}".`);
  const afterId = str(args.startAfterRunId);
  if (afterId && !(await ctx.store.getRun(afterId))) return fail(`No run ${afterId}.`);
  const start: RunStart | undefined =
    atSec !== undefined || typeof args.startDelayMinutes === 'number' || afterId
      ? { at: atSec !== undefined ? atSec * 1000 : undefined, delayMinutes: typeof args.startDelayMinutes === 'number' ? Math.max(0, args.startDelayMinutes) : undefined, afterRunId: afterId }
      : undefined;
  const how = { sequential: 'back to back', staggered: `staggered ${stagger} minutes apart`, parallel: 'all at once' }[mode];
  const when = start
    ? [start.at ? `at ${iso(Math.floor(start.at / 1000))}` : start.delayMinutes ? `in ${start.delayMinutes} minutes` : '', start.afterRunId ? `after run ${start.afterRunId} finishes` : ''].filter(Boolean).join(', ')
    : '';
  const lines = [
    p.parts ? `Start ${p.parts.length} runs ${how} named "${c.name}" (parts 1 to ${p.parts.length}).` : `Start the run "${c.name}"${when ? ` ${when}` : ''}.`,
    `Query: ${c.query}`,
    `Range: ${iso(c.earliest)} to ${iso(c.latest)}, ${p.chunks.toLocaleString()} chunks of ${c.chunkLabel}, ${c.concurrency} at a time.`,
    `Delivery: ${destination(c)}.`,
    ...(costLine(p) ? [`Expected: ${costLine(p)}.`] : []),
    ...(p.approval.length ? [`Needs approval: ${p.approval.join(' ')}`] : []),
    ...(p.overlaps.length ? [`Delivers again a range ${p.overlaps.length} earlier run(s) already delivered.`] : []),
    ...routingSummary(plannedSetups('<run>', c), (x) => routedTargets(c).find((t) => t.key === x.key)?.send.routing),
    ...(p.advice && p.advice.peak > p.advice.capacity && (!p.parts || mode === 'parallel') && !start ? [`Note: ${p.advice.lines[p.advice.lines.length - 1]}`] : []),
  ];
  if (p.approval.length && !args.approve) return fail('This run needs approval. Tell the user why (needsApproval), and call again with approve: true only if they approve the cost.', { needsApproval: p.approval });
  if (!confirm) return confirmFirst(lines, again);
  const extras = {
    estimate: { totalSeconds: p.cost.totalSeconds, events: p.cost.events, bytes: p.cost.bytes, searchSeconds: p.cost.searchSeconds, searches: p.cost.chunks, streamBytes: p.cost.streamBytes },
    approval: p.approval.length ? { by: ctx.user, at: nowMs(ctx), reasons: p.approval } : undefined,
    start,
    partsMode: mode,
    staggerMinutes: stagger,
  };
  if (p.parts) {
    const runs = await saveNewPartRuns(deps(ctx), p.parts, 'backend', extras);
    return ok({ runIds: runs.map((r) => r.id), startMode: mode }, `${runs.length} runs created, ${how}; the first starts within a minute.`);
  }
  const run = await saveNewRun(deps(ctx), c, 'backend', newRunId(nowMs(ctx)), extras);
  return ok({ runId: run.id, name: c.name }, 'Started on Cribl. It keeps going with no browser open; use get_run to follow it.');
}

function compactChunk(sec: number): string {
  if (sec % 86_400 === 0) return `${sec / 86_400}d`;
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  return `${Math.round(sec / 60)}m`;
}

function costLine(p: Plan): string | undefined {
  const bits = [
    p.cost.events !== undefined ? `about ${num(p.cost.events)} events` : undefined,
    p.cost.bytes !== undefined ? `${fmtTB(p.cost.bytes)} read` : undefined,
    p.cost.chunks ? `${num(p.cost.chunks)} ${p.cost.chunks === 1 ? 'search' : 'searches'}` : undefined,
    p.cost.searchSeconds !== undefined ? `${fmtHours(p.cost.searchSeconds)} of search time in total` : undefined,
    p.cost.streamBytes !== undefined ? `about ${fmtTB(p.cost.streamBytes)} sent to Stream (estimate)` : undefined,
  ].filter(Boolean);
  return bits.length ? bits.join(', ') : undefined;
}

function planResult(p: Plan) {
  return {
    run: p.config ? configSummary(p.config) : undefined,
    errors: p.errors,
    warnings: p.warnings,
    estimate: p.estimate ? { events: Math.round(p.estimate.events), bytes: p.estimate.bytes, busiestVsAverage: Number(p.estimate.peak.toFixed(2)), note: p.estimateNote } : { note: p.estimateNote ?? 'No estimate.' },
    recommendation: p.recommendation,
    expected: costLine(p),
    needsApproval: p.approval,
    splitInto: p.parts ? `${p.parts.length} runs (the limit is ${p.parts[0] ? countChunks(p.parts[0].earliest, p.parts[0].latest, p.parts[0].chunkSeconds) : 0} chunks per run); pass splitParts: true to start_run, with startMode` : undefined,
    startAdvice: p.advice ? { recommendedStartMode: p.advice.mode, staggerMinutes: p.advice.staggerMinutes, searchesAtOnce: p.advice.peak, capacity: p.advice.capacity, capacityFrom: p.advice.capacityFrom, why: p.advice.lines } : undefined,
    recommendedApproach: p.approach.length
      ? {
          rule: 'Tell the user each recommendation with its why, what gets better and what they give up. Change the spec only if they agree (for use-send: delivery "direct" with a send group; drop-sort: the query given; tune-on: tuneConcurrency true), then plan again. If they keep their choice, go ahead as they asked.',
          items: p.approach.map((a) => ({ id: a.id, title: a.title, why: a.why, better: a.gains, tradeoffs: a.costs, change: a.action ? { kind: a.action.kind, label: a.action.label, query: a.action.query } : undefined })),
        }
      : undefined,
    streamChanges: p.config
      ? planStreamChanges(plannedSetups('<run>', p.config), (x) => routedTargets(p.config!).find((t) => t.key === x.key)?.send.routing).map((c) => ({ ...c, summary: describeStreamChanges(c) }))
      : undefined,
    possibleSecrets: p.secrets,
    overlaps: p.overlaps.map((o) => ({ runId: o.id, name: o.name, status: o.status, from: iso(o.earliest), to: iso(o.latest), sameQuery: o.sameQuery })),
    engineSizing: p.config?.delivery === 'export' && p.config.export?.kind === 'search' ? recommendEngineSize({ runBytes: p.cost.bytes, runSeconds: p.cost.totalSeconds, rangeSeconds: p.config.latest - p.config.earliest }) : undefined,
    startRunArgs: { spec: p.spec, events: p.estimate ? Math.round(p.estimate.events) : undefined, bytes: p.estimate?.bytes },
  };
}

// ---------------------------------------------------------------------------------------------
// Run commands

interface CommandToolDef {
  name: string;
  title: string;
  type: CommandType;
  description: string;
  allowed: (run: Run) => string | undefined;
  line: (run: Run) => string;
}

const COMMAND_TOOLS: CommandToolDef[] = [
  {
    name: 'pause_run',
    title: 'Pause a run',
    type: 'pause',
    description: 'Pause a running run: no new chunks start, running chunks finish. resume_run carries on; resize_run can change the chunk size while paused.',
    allowed: (r) => (r.status === 'running' ? undefined : `The run is ${r.status}; only running runs can be paused.`),
    line: (r) => `Pause "${r.config.name}". Running chunks finish; no new chunks start until you resume.`,
  },
  {
    name: 'resume_run',
    title: 'Resume a paused run',
    type: 'resume',
    description: 'Resume a paused run where it left off.',
    allowed: (r) => (r.status === 'paused' ? undefined : `The run is ${r.status}, not paused.`),
    line: (r) => `Resume "${r.config.name}" where it left off.`,
  },
  {
    name: 'stop_run',
    title: 'Stop a run',
    type: 'stop',
    description: 'Stop a run: cancels running chunk searches and starts no more. Finished chunks keep what they delivered. Cannot be undone, but retry_run can start the unfinished chunks again.',
    allowed: (r) => (r.status === 'running' || r.status === 'paused' || r.status === 'waiting_to_send' ? undefined : `The run is already ${r.status}.`),
    line: (r) => `Stop "${r.config.name}": cancel its running searches and start no more chunks. Finished chunks are kept.`,
  },
  {
    name: 'retry_failed_chunks',
    title: 'Retry failed chunks',
    type: 'retryFailed',
    description: 'Retry only the chunks that failed. Safe while the run is going.',
    allowed: (r) => (leafChunks(r.chunks).some((c) => c.status === 'failed') ? undefined : 'No chunks have failed.'),
    line: (r) => `Retry the ${leafChunks(r.chunks).filter((c) => c.status === 'failed').length} failed chunks of "${r.config.name}".`,
  },
  {
    name: 'retry_run',
    title: 'Retry a stopped or failed run',
    type: 'retry',
    description: 'For a finished, failed or stopped run: start every unfinished chunk (failed, canceled, never started) again.',
    allowed: (r) => (needsEngine(r) ? 'The run is still going; use retry_failed_chunks instead.' : leafChunks(r.chunks).some((c) => c.status !== 'completed') || (r.cache && r.cache.verify !== 'completed' && r.cache.verify !== 'skipped') ? undefined : 'Every chunk already completed.'),
    line: (r) => `Start the unfinished chunks of "${r.config.name}" again (${leafChunks(r.chunks).filter((c) => c.status !== 'completed').length} chunks).${r.config.delivery === 'direct' || r.config.delivery === 'export' ? ' Chunks that failed part way may deliver some events twice.' : ''}`,
  },
  {
    name: 'send_cache',
    title: 'Send or deliver a verified Lake cache',
    type: 'send',
    description: 'Lake-cache runs: send the verified cache to Stream once, or deliver it to every destination of a run with several. Only when the run is waiting_to_send, or after a delivery failed (then only the failed batches run again).',
    allowed: (r) => (r.config.delivery !== 'lake' ? 'Only Lake-cache runs have a cache to send.' : r.status !== 'waiting_to_send' && !(r.cache?.send === 'failed' && r.cache.verify === 'completed') ? `The run is ${r.status}; the cache must be complete and verified first.` : r.cache?.send === 'running' || (r.cache?.sendRequested && r.cache.send !== 'failed') ? 'A send is already under way.' : undefined),
    line: (r) => {
      const failed = r.cache?.deliveries?.filter((b) => b.status === 'failed').length ?? 0;
      if (r.config.lake?.destinations?.length) {
        return failed
          ? `Deliver the ${failed} failed ${failed === 1 ? 'batch' : 'batches'} of "${r.config.name}" again. Batches that finished are not repeated; a failed batch may have delivered part of its events.`
          : `Deliver the cache of "${r.config.name}" (${num(r.cache?.verifyCount) ?? 'verified'} events) to ${runDestinations(r.config).map(describeDestination).join(', ')}.`;
      }
      return `Send the cache of "${r.config.name}" (${num(r.cache?.verifyCount) ?? 'verified'} events) to Stream ${r.config.send?.url ?? `Worker Group ${r.config.send?.group ?? 'default'}`} once.`;
    },
  },
];

function commandTool(d: CommandToolDef): AgentTool {
  return {
    name: d.name,
    title: d.title,
    description: d.description,
    readOnly: false,
    inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } },
    async run(ctx, args, { confirm }) {
      const run = await loadRun(ctx, args);
      if (isOutcome(run)) return run;
      const why = d.allowed(run);
      if (why) return fail(why);
      if (!confirm) return confirmFirst([d.line(run)], { runId: run.id });
      const next = await issueCommand(deps(ctx), run, d.type);
      return ok({ runId: run.id, applied: next ? 'now' : 'queued', status: next?.status }, next ? `Done. "${run.config.name}" is now ${next.status}.` : `Sent to the engine; it applies on its next pass (within a minute).`);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Settings an AI may change (everything except the export operator and engine choice)

const SETTINGS_RANGES: Partial<Record<keyof Settings, [number, number]>> = {
  defaultConcurrency: [1, 20],
  maxConcurrency: [1, 20],
  retries: [0, 10],
  jobTimeoutMinutes: [1, 1440],
  defaultRowLimit: [0, 10_000_000],
  maxChunks: [1, 5000],
  keepRuns: [1, 10_000],
  cacheRetentionDays: [1, 365],
  backendPollSeconds: [5, 50],
  approvalBytes: [0, 1e17],
  approvalSearchHours: [0, 100_000],
};
const SETTINGS_TEXT: (keyof Settings)[] = ['lakeId', 'sendGroup', 'defaultTimeZone'];

// ---------------------------------------------------------------------------------------------
// Schedules

const SCHEDULE_PROPS: Json = {
  name: { type: 'string' },
  spec: { ...SPEC_SCHEMA, description: 'The run to start. For repeat schedules the time range is replaced each time; give earliest as e.g. -1d and a chunk size.' },
  mode: { type: 'string', enum: ['once', 'repeat'] },
  startAt: { type: 'string', description: 'When it (first) starts: ISO time or relative (+ not supported; use ISO). Default: the next whole hour.' },
  everyAmount: { type: 'number', description: 'repeat: every N units.' },
  everyUnit: { type: 'string', enum: ['hours', 'days', 'weeks'] },
  lagMinutes: { type: 'number', description: 'repeat: start this long after each period ends, for late data. Default 15.' },
  jitterMinutes: { type: 'number', description: 'Spread each start by a stable 0 to N minutes so schedules due at the same time don\'t all launch together. The time range is unchanged. 0 = off.' },
  continueFromLastGood: { type: 'boolean', description: 'repeat: when a run ends without completing every chunk, start the next run where its completed chunks stop (at most 7 periods back), so a missed period is searched again. Chunks after the gap are searched again too, so their events can arrive twice.' },
};

function nextHour(nowSec: number): number {
  return Math.ceil((nowSec + 60) / 3600) * 3600;
}

function scheduleView(s: Schedule) {
  return {
    id: s.id,
    name: s.name,
    enabled: s.enabled,
    how: describeSchedule(s),
    next: s.nextAt ? iso(s.nextAt) : undefined,
    last: s.lastAt ? iso(s.lastAt) : undefined,
    lastRunId: s.lastRunId,
    lastError: s.lastError,
    query: s.config.query,
    delivery: s.config.delivery,
    destination: destination(s.config),
    chunk: s.config.chunkLabel,
  };
}

async function buildSchedule(ctx: ToolContext, args: Json, existing?: Schedule): Promise<Schedule | ToolOutcome> {
  const settings = await ctx.store.settings();
  const nowSec = Math.floor(nowMs(ctx) / 1000);
  const mode = (str(args.mode) ?? existing?.mode ?? 'once') as Schedule['mode'];
  let config = existing?.config;
  if (args.spec) {
    const spec = args.spec as RunSpec;
    if (!spec.chunk) return fail('Give spec.chunk (for example 1h) for a schedule.');
    const built = configFromSpec({ ...spec, earliest: spec.earliest ?? '-1d' }, settings, { runId: newRunId(nowMs(ctx)), nowSec });
    if (!built.config) return fail(built.errors.join(' '));
    config = built.config;
  }
  if (!config) return fail('Give spec, the run to start.');
  const startAt = args.startAt !== undefined ? parseTime(args.startAt as string, nowSec) : existing?.nextAt ?? existing?.startAt ?? nextHour(nowSec);
  if (startAt === undefined) return fail(`Can't read startAt "${String(args.startAt)}".`);
  const every =
    mode === 'repeat'
      ? { amount: typeof args.everyAmount === 'number' ? Math.round(args.everyAmount) : existing?.every?.amount ?? 1, unit: (str(args.everyUnit) ?? existing?.every?.unit ?? 'days') as RepeatUnit }
      : undefined;
  const lagSeconds = mode === 'repeat' ? (typeof args.lagMinutes === 'number' ? Math.max(0, args.lagMinutes) * 60 : existing?.lagSeconds ?? 900) : undefined;
  const now = nowMs(ctx);
  const name = (str(args.name) ?? existing?.name ?? config.name).trim();
  const jitterMinutes = typeof args.jitterMinutes === 'number' ? (args.jitterMinutes > 0 ? Math.round(args.jitterMinutes) : undefined) : existing?.jitterMinutes;
  const continueFromLastGood = mode === 'repeat' ? (typeof args.continueFromLastGood === 'boolean' ? args.continueFromLastGood || undefined : existing?.continueFromLastGood) : undefined;
  const draft: Schedule = existing
    ? { ...existing, name, mode, config, every, lagSeconds, jitterMinutes, continueFromLastGood, startAt: existing.lastAt ? existing.startAt : startAt, nextAt: startAt, enabled: existing.enabled || !!existing.lastError, lastError: undefined, updatedAt: now }
    : { id: newScheduleId(now), name, enabled: true, mode, config, startAt, nextAt: startAt, every, lagSeconds, jitterMinutes, continueFromLastGood, runIds: [], createdAt: now, createdBy: ctx.user, updatedAt: now };
  const problems = validateSchedule(draft, settings, nowSec);
  if (problems.length) return fail(problems.join(' '));
  return draft;
}

function scheduleLines(s: Schedule, verb: string): string[] {
  const first = windowFor(s, s.nextAt ?? s.startAt);
  return [
    `${verb} schedule "${s.name}": ${describeSchedule(s)}.`,
    `Next start ${iso(s.nextAt ?? s.startAt)}, covering ${iso(first.earliest)} to ${iso(first.latest)}.`,
    `Each run: ${s.config.query} → ${destination(s.config)}, chunks of ${s.config.chunkLabel}, ${s.config.concurrency} at a time.`,
  ];
}

// ---------------------------------------------------------------------------------------------
// The catalog

export const AGENT_TOOLS: AgentTool[] = [
  {
    name: 'describe_app',
    title: 'What Search Splitter does',
    description: 'How the app works, the delivery modes, the rules for queries, and what the AI can and cannot do. Call this first.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      const s = await ctx.store.settings();
      return ok({
        app: 'Search Splitter runs one Cribl Search KQL query over a long time range as many back-to-back chunks (one search per chunk, a few at a time, with retries), on Cribl\'s side, so it keeps going with no browser open.',
        deliveries: {
          search: 'Results stay in Cribl Search; nothing is sent. Summaries and investigations.',
          direct: 'Each chunk sends to a Stream Worker Group (or a Cribl HTTP Source URL) as it finishes. Backfills and replays. A chunk retried after a partial failure can send some events twice.',
          lake: 'Each chunk is staged in a temporary Cribl Lake dataset and the totals are checked; then the cache is delivered (send_cache, or autoSend) to sendGroup/sendUrl, or to up to five `destinations` at once (Stream, Lake datasets, Lakehouse datasets, new or existing), in batches, reading the source only once. No duplicates unless a delivery batch fails part-way. Cribl.Cloud only.',
          'export-lake': 'Each chunk writes to a Cribl Lake dataset you keep. Every event is written regardless of the results limit.',
          'export-search': 'Each chunk writes to a Lakehouse (Search) dataset. Migrating Lake or S3 data into Lakehouse.',
        },
        queryRules: [
          'No time range in the query; each chunk supplies its own.',
          'No export or send; the app adds them.',
          'Several datasets: (dataset="a" or dataset="b").',
          'Each chunk summarizes separately: counts and sums add up across chunks, averages and distinct counts do not.',
          'To cap events per chunk, add | limit N to the query.',
        ],
        workflow:
          ctx.where === 'browser'
            ? 'plan_run first (errors, estimate, recommended chunk size, approval needs, overlaps), show the plan, then start_run with plan_run\'s startRunArgs (its planId). Every change is shown to the user as an approval card and runs only if they approve; the tool result says what happened.'
            : 'plan_run first (errors, estimate, recommended chunk size, approval needs, overlaps), show the plan, then start_run with plan_run\'s startRunArgs. Every change returns needs_confirmation first; repeat the call with confirm: true only after the user agrees.',
        limits: { maxChunksPerRun: s.maxChunks, maxConcurrency: s.maxConcurrency, approvalAboveTB: s.approvalBytes / 1e12 || 'off', approvalAboveSearchHours: s.approvalSearchHours || 'off' },
        startingManyRuns: 'Several runs at once (split parts, or a batch the user asks for) can overload Cribl Search. plan_run\'s startAdvice compares the searches they would run at once with the Usage Group\'s concurrent-search limit and recommends a startMode: sequential (back to back, cascade), staggered (starts staggerMinutes apart) or parallel (all at once, when it fits). For a batch of separate runs use startAfterRunId to cascade or startDelayMinutes to stagger. For schedules due at the same time, set jitterMinutes. The engine also slows down on its own when Cribl throttles, tunes parallel searches at a time to throughput (tuneConcurrency, default on), starts chunks launchGapSeconds apart, and restarts chunks whose search makes no progress for stallMinutes. Exports always go through the Search coordinator; for the fastest bulk move suggest Direct to Stream (send runs on the executors) unless the query sorts, summarizes, joins or limits first.',
        notAvailableToAI: 'Deleting runs, datasets, caches or schedules, changing Usage Group results limits, and moving runs between engines. Point the user to Runs, Datasets, Schedules or New run → Results limit in the app.',
        tools: AGENT_TOOLS.map((t) => `${t.name}${t.readOnly ? '' : ' (asks to confirm)'}: ${t.title}`),
      });
    },
  },
  {
    name: 'list_runs',
    title: 'List runs',
    description: 'Runs, newest first, with status and progress.',
    readOnly: true,
    inputSchema: { type: 'object', properties: { status: { type: 'string', description: 'Only runs with this status (running, paused, waiting_to_send, completed, completed_with_errors, failed, canceled).' }, limit: { type: 'number', description: 'Default 25.' } } },
    async run(ctx, args) {
      const all = (await ctx.store.summaries()).sort((a, b) => b.updatedAt - a.updatedAt);
      const want = str(args.status);
      const rows = all.filter((s) => !want || s.status === want).slice(0, typeof args.limit === 'number' ? args.limit : 25);
      return ok(rows.map((s) => ({ runId: s.id, name: s.name, status: s.status, delivery: s.delivery, target: s.target, from: iso(s.earliest), to: iso(s.latest), chunks: `${s.done}/${s.total} done${s.failed ? `, ${s.failed} failed` : ''}`, events: s.events, part: s.part ? `${s.part.n} of ${s.part.of}` : undefined, updated: new Date(s.updatedAt).toISOString() })));
    },
  },
  {
    name: 'get_run',
    title: 'Run details and progress',
    description: 'One run: status, progress, estimated time left, failures grouped by cause, the latest log lines. report: true adds the full Markdown run report.',
    readOnly: true,
    inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' }, report: { type: 'boolean' } } },
    async run(ctx, args) {
      const run = await loadRun(ctx, args);
      if (isOutcome(run)) return run;
      const now = nowMs(ctx);
      const st = runStats(run, now);
      const mins = (ms?: number) => (ms === undefined ? undefined : `${Math.round(ms / 60_000)} min`);
      return ok({
        runId: run.id,
        status: run.status,
        settings: configSummary(run.config),
        progress: { done: st.completed, running: st.running, pending: st.pending, failed: st.failed, canceled: st.canceled, total: st.total, percent: Math.round(st.fraction * 100), events: st.events },
        time: { elapsed: mins(st.elapsedMs), left: mins(st.etaMs), total: mins(st.totalMs) },
        cache: run.cache ? { verify: run.cache.verify, send: run.cache.send, events: run.cache.verifyCount, error: run.cache.error } : undefined,
        failures: failureGroups(run).map((g) => ({ reason: g.reason, chunks: g.chunks.length })),
        validation: validateRun(run).map((c) => ({ check: c.label, state: c.optional ? 'off' : c.state, detail: c.detail })),
        verdict: (() => {
          const v = runVerdict(run);
          const review = chunkVerdicts(run).filter((c) => c.verdict === 'review').slice(0, 20).map((c) => ({ chunk: c.id, reasons: c.reasons }));
          const refresh = refreshableChunks(run).length;
          return { result: v.verdict, title: v.title, chunksVerified: `${v.verified} of ${v.total}`, chunksNeedingReview: review.length ? review : undefined, chunksWithoutCounts: refresh || undefined };
        })(),
        lakeArrival: run.arrivalCheck ? { state: run.arrivalCheck.state, countsAt: new Date(run.arrivalCheck.dueAt).toISOString(), waitSeconds: run.arrivalCheck.waitSeconds, datasets: run.arrivalCheck.targets.map((t) => ({ dataset: t.dataset, destination: t.outputId, sent: t.expected, found: t.found, error: t.error })) } : undefined,
        countCheck: run.countCheck ? { state: run.countCheck.state, mismatchedChunks: run.countCheck.mismatched, missing: run.countCheck.missing, extra: run.countCheck.extra } : undefined,
        startsAt: run.startAt && run.startAt > now ? new Date(run.startAt).toISOString() : undefined,
        throttled: run.throttle ? `Launching at most ${run.throttle.limit} at a time after Cribl throttled searches.` : undefined,
        searchQueue: run.load?.noticedAt ? loadText(run.load, run.config.concurrency) : undefined,
        throughputTuning: run.flow ? `Running ${run.flow.limit} of up to ${run.config.concurrency} parallel searches at a time${run.flow.holdUntil ? ' (held after more chunks stopped helping)' : ''}. Events per minute measured: ${Object.entries(run.flow.rates).map(([l, r]) => `${l} at a time ${Math.round(r)}`).join(', ') || 'none yet'}.` : undefined,
        stalledChunks: run.chunks.filter((c) => c.stalls).length || undefined,
        log: run.log.slice(-10).map((l) => `${new Date(l.at).toISOString()} ${l.level}: ${l.message}`),
        report: args.report ? runReport(run, now) : undefined,
      });
    },
  },
  {
    name: 'chunk_queries',
    title: 'The exact query each chunk runs',
    description: 'The KQL and time window of each chunk of a run, to rerun one by hand.',
    readOnly: true,
    inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' }, limit: { type: 'number', description: 'Default 20.' } } },
    async run(ctx, args) {
      const run = await loadRun(ctx, args);
      if (isOutcome(run)) return run;
      const qs = chunkQueries(run.config, run.id, leafChunks(run.chunks), typeof args.limit === 'number' ? args.limit : 20);
      return ok(qs.map((q) => ({ chunk: q.id, earliest: iso(q.earliest), latest: iso(q.latest), query: q.query })));
    },
  },
  {
    name: 'list_datasets',
    title: 'List Search datasets',
    description: 'Cribl Search datasets with their kind (Lakehouse, Cribl Lake, Amazon S3, Generic HTTP API, Snowflake…), provider, which are Lakehouse (export-search targets) and which are Lake/S3 (can be migrated to Lakehouse).',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      const ds = await ctx.api.searchDatasets();
      return ok(ds.map((d) => { const p = partitionAdvice(d); return { id: d.id, kind: datasetKind(d), type: d.type, provider: d.provider, ...(d.type === HTTP_DATASET_TYPE ? { http: 'Generic HTTP API: call check_http_dataset with the query before answering or planning (its provider may take no time range, so every chunk would return the same events). Pass the time range as arguments ({{earliest}}/{{latest}} or earliestTime()), and set spec.sourceLimit if the API caps events per call.' } : {}), lakehouse: d.lakehouse, migratable: d.migratable, description: d.description, partitions: p.summary, ...(p.coarse ? { repartition: `Coarser than an hour: suggest the Re-partition by hour goal (Export to Lake with eventTime ${p.eventTime ? `${p.eventTime.field}/${p.eventTime.unit}` : '<event time field>'}, Parquet) and 1-day chunks.` } : {}) }; }));
    },
  },
  {
    name: 'check_http_dataset',
    title: 'Check a Generic HTTP API dataset',
    description: 'For a Generic HTTP API dataset: the arguments its provider endpoint takes (which are time start/end), and whether a query passes them. Without its time arguments every chunk fetches the same events. Returns a fixed query when it can.',
    readOnly: true,
    inputSchema: { type: 'object', required: ['datasetId'], properties: { datasetId: { type: 'string' }, query: { type: 'string', description: 'The query to check; default dataset="<id>".' } } },
    async run(ctx, args) {
      const id = str(args.datasetId);
      if (!id) return fail('Give datasetId.');
      const d = (await ctx.api.searchDatasets()).find((x) => x.id === id);
      if (!d) return fail(`No dataset ${id}.`);
      if (d.type !== HTTP_DATASET_TYPE) return ok({ datasetId: id, kind: datasetKind(d), http: false, note: 'Not a Generic HTTP API dataset: the chunk time range applies by itself.' });
      const query = str(args.query) ?? `dataset=${JSON.stringify(id)}`;
      const a = await httpDatasetCheck(ctx, d, query);
      if (!a) return ok({ datasetId: id, provider: d.provider, http: true, note: 'Could not read the provider; pass its time arguments with {{earliest}}/{{latest}} or earliestTime()/latestTime().' });
      return ok({ datasetId: id, provider: d.provider, params: a.params, missing: a.missing, level: a.level, advice: a.message, ...(a.fix ? { fixedQuery: a.fix } : {}), ...(a.splunk ? { splunk: 'This provider calls Splunk\'s search API. To migrate Splunk data, plan with spec.splunk instead of a query (mode oneshot for one call per chunk, at most 50,000 events; paged for a search job read a page at a time), with the SPL and the dataset ids.' } : {}) });
    },
  },
  {
    name: 'list_worker_groups',
    title: 'List Stream Worker Groups',
    description: 'Worker Groups a run can send to (direct and lake deliveries).',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      return ok(await ctx.api.workerGroups());
    },
  },
  {
    name: 'list_stream_destinations',
    title: 'Check a Worker Group for routing',
    description: 'For one Worker Group: whether its Cribl HTTP Source (in_cribl_http, where send delivers) is on and sends to Routes, the Destinations a run can route to with routeTo, its Pipelines (for routePipeline), and a pre-flight of its config: uncommitted files, and committed but undeployed changes that a deploy would make live too.',
    readOnly: true,
    inputSchema: { type: 'object', required: ['group'], properties: { group: { type: 'string', description: 'Worker Group id (list_worker_groups).' } } },
    async run(ctx, args) {
      const group = str(args.group) ?? 'default';
      const [input, outputs, pipelines, preflight] = await Promise.all([
        ctx.api.streamInput(group, CRIBL_HTTP_ID),
        ctx.api.streamOutputs(group),
        ctx.api.streamPipelines(group).catch(() => undefined),
        readPreflight(ctx.api, group).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) })),
      ]);
      return ok({
        group,
        criblHttpSource: checkCriblHttp(input),
        destinations: pickableOutputs(outputs),
        pipelines,
        // uncommitted: files with someone's uncommitted edits (the user's commit of the run's files would include them).
        // undeployed: committed changes the user's deploy would make live too.
        preflight,
      });
    },
  },
  {
    name: 'list_notification_targets',
    title: 'List Cribl notification targets',
    description: 'Notification targets a run alert can go to (Webhook, Slack, PagerDuty, Amazon SNS, Email): pass them as spec.alertTargets. Email targets also need to.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      return ok(pickableTargets(await ctx.api.notificationTargets()).map((t) => ({ ...t, typeLabel: NOTIFY_TYPES[t.type] })));
    },
  },
  {
    name: 'list_lakehouse_engines',
    title: 'List Lakehouse engines',
    description: 'Lakehouse engines a new export-search dataset can be created on.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      return ok(await ctx.api.listEngines());
    },
  },
  {
    name: 'list_schedules',
    title: 'List schedules',
    description: 'Scheduled runs: when they start next and what they run.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      return ok((await ctx.store.schedules()).map(scheduleView));
    },
  },
  {
    name: 'get_settings',
    title: 'App settings',
    description: 'Defaults and limits new runs use.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      return ok(await ctx.store.settings());
    },
  },
  {
    name: 'plan_run',
    title: 'Plan a run (no changes)',
    description: 'Check a run before starting it: problems, warnings, an event estimate (counts or samples the range with small searches), the recommended chunk size, expected cost, whether it needs approval, possible secrets and earlier runs that delivered the same range. Returns startRunArgs for start_run.',
    readOnly: true,
    inputSchema: { type: 'object', required: ['spec'], properties: PLAN_PROPS },
    async run(ctx, args) {
      const p = await planRun(ctx, args);
      if (isOutcome(p)) return p;
      const plan = planResult(p);
      let result: Json = plan;
      if (ctx.plans) {
        const planId = `plan_${ctx.plans.size + 1}`;
        ctx.plans.set(planId, p.spec);
        result = { ...plan, startRunArgs: { planId, events: plan.startRunArgs.events, bytes: plan.startRunArgs.bytes } };
      }
      return ok(result, p.errors.length ? 'The run has problems to fix before it can start.' : 'Ready to start with start_run.');
    },
  },
  {
    name: 'start_run',
    title: 'Start a run',
    description: 'Start a run on Cribl. Pass plan_run\'s startRunArgs. Asks to confirm first. Needs approve: true when the plan said it needs approval, acknowledgeOverlap: true when earlier runs delivered the same range, acknowledgeSecrets: true for possible secrets, and splitParts: true when it needs more chunks than one run allows.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        ...PLAN_PROPS,
        planId: PLAN_ID_PROP,
        splitParts: { type: 'boolean' },
        startMode: { type: 'string', enum: ['sequential', 'staggered', 'parallel'], description: 'Split parts only: back to back (default), staggered starts, or all at once. plan_run\'s startAdvice recommends one.' },
        staggerMinutes: { type: 'number', description: `startMode staggered: minutes between starts (default ${DEFAULT_STAGGER_MINUTES}).` },
        startDelayMinutes: { type: 'number', description: 'Start this run this many minutes from now.' },
        startAt: { type: 'string', description: 'Start this run at this time (ISO or epoch seconds).' },
        startAfterRunId: { type: 'string', description: 'Start once this other run has finished (cascade).' },
        approve: { type: 'boolean', description: 'The user approved the cost.' },
        acknowledgeOverlap: { type: 'boolean' },
        acknowledgeSecrets: { type: 'boolean' },
      },
    },
    async run(ctx, given, { confirm }) {
      const args = withPlan(ctx, given);
      if (isOutcome(args)) return args;
      const p = await planRun(ctx, args);
      if (isOutcome(p)) return p;
      return startPlanned(ctx, args, confirm, p, { startRunArgs: given.planId ? given : { ...args, spec: p.spec } });
    },
  },
  {
    name: 'list_templates',
    title: 'List saved run templates',
    description: 'Run templates saved in the app (New run or Run detail, Save as template): each a run\'s settings under a name, with the length of its saved time range. Start one with start_from_template.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      const list = await ctx.store.templates();
      return ok(list.map((t) => ({ id: t.id, name: t.name, description: t.description, rangeHours: Math.round((t.rangeSeconds / 3600) * 10) / 10, settings: configSummary(t.config), updatedAt: new Date(t.updatedAt).toISOString() })));
    },
  },
  {
    name: 'start_from_template',
    title: 'Start a run from a template',
    description: 'Start a run with a saved template\'s settings (list_templates). The range defaults to the template\'s saved length ending at the last whole hour; give earliest/latest (ISO, epoch seconds or -30d) for another. Same checks as start_run: approve, acknowledgeOverlap and acknowledgeSecrets when asked; splitParts when it needs more chunks than one run allows.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      required: ['templateId'],
      properties: {
        templateId: { type: 'string' },
        earliest: { type: 'string' },
        latest: { type: 'string' },
        name: { type: 'string', description: 'Run name (default: the template\'s name).' },
        splitParts: { type: 'boolean' },
        startMode: { type: 'string', enum: ['sequential', 'staggered', 'parallel'] },
        staggerMinutes: { type: 'number' },
        startDelayMinutes: { type: 'number' },
        startAt: { type: 'string' },
        startAfterRunId: { type: 'string' },
        approve: { type: 'boolean' },
        acknowledgeOverlap: { type: 'boolean' },
        acknowledgeSecrets: { type: 'boolean' },
      },
    },
    async run(ctx, args, { confirm }) {
      const p = await planTemplate(ctx, args);
      if (isOutcome(p)) return p;
      const { confirm: _c, ...again } = args;
      return startPlanned(ctx, args, confirm, p, { startFromTemplateArgs: again });
    },
  },
  {
    name: 'engine_sizing_guide',
    title: 'Lakehouse engine sizing guide',
    description: 'The Lakehouse engine sizes (raw data a day each takes in) and a recommended size. Give ongoingGbPerDay (new data a day), and/or runBytes with runSeconds or rangeSeconds for a backfill or migration (plan_run gives these).',
    readOnly: true,
    inputSchema: { type: 'object', properties: { ongoingGbPerDay: { type: 'number' }, runBytes: { type: 'number' }, runSeconds: { type: 'number' }, rangeSeconds: { type: 'number' } } },
    async run(_ctx, args) {
      const n = (k: string) => (typeof args[k] === 'number' ? (args[k] as number) : undefined);
      return ok({
        sizes: engineSizingGuide(),
        recommendation: recommendEngineSize({ ongoingGbPerDay: n('ongoingGbPerDay'), runBytes: n('runBytes'), runSeconds: n('runSeconds'), rangeSeconds: n('rangeSeconds') }),
        notes: [
          'Size is the raw data the engine takes in a day; a backfill or migration counts as ingest while it runs, on top of ongoing data.',
          '25% headroom is kept for bursts and for searching while data arrives.',
          'Engines are billed by size, plus storage, until deleted. They can be resized later in Cribl Search.',
        ],
      });
    },
  },
  {
    name: 'create_engine',
    title: 'Create a Lakehouse engine',
    description: `Create a Lakehouse engine of a chosen size (${ENGINE_SIZES.join(', ')}). Billed by size until deleted in Cribl Search; provisioning takes a few minutes. Use engine_sizing_guide to pick the size. To create one only for a migration run, start_run with spec.createDataset, spec.engine and spec.newEngineSize instead.`,
    readOnly: false,
    inputSchema: { type: 'object', required: ['engineId', 'size'], properties: { engineId: { type: 'string', description: 'Starts with a letter; letters, digits, underscores. Not main.' }, size: { type: 'string', enum: [...ENGINE_SIZES] }, description: { type: 'string' } } },
    async run(ctx, args, { confirm }) {
      const id = (str(args.engineId) ?? '').trim();
      const size = str(args.size) as EngineSize | undefined;
      if (!ENGINE_ID.test(id) || id === 'main') return fail('The engine ID must start with a letter and use only letters, digits and underscores; main is reserved.');
      if (!size || !(ENGINE_SIZES as readonly string[]).includes(size)) return fail(`Size must be one of ${ENGINE_SIZES.join(', ')}.`);
      const existing = await ctx.api.getEngine(id).catch(() => undefined);
      if (existing) return fail(`An engine named ${id} already exists (${existing.tierSize ?? 'size unknown'}, ${existing.status ?? 'status unknown'}).`);
      const info = ENGINE_SIZE_INFO[size];
      if (!confirm) return confirmFirst([`Create the Lakehouse engine "${id}" at ${info.label} (up to ${info.perDay} of raw data a day).`, 'It is billed by size, plus storage, until you delete it in Cribl Search. Provisioning takes a few minutes. The app never deletes or resizes engines.']);
      const created = await ctx.api.createEngine(id, size, str(args.description) ?? `Created by Search Splitter${ctx.user ? ` for ${ctx.user}` : ''}`);
      if (!created) return fail(`An engine named ${id} already exists.`);
      return ok({ engineId: id, size }, `Engine ${id} is provisioning. list_lakehouse_engines shows when it is ready.`);
    },
  },
  {
    name: 'create_notification_target',
    title: 'Create a Cribl notification target',
    description: 'Create a Slack, Webhook, PagerDuty, Amazon SNS or Email (smtp) notification target in Cribl, for run alerts (spec.alertTargets) and Cribl Search alerts. Targets are shared across the org; the app never edits or deletes them. Fields by type: slack {url}; webhook {url, method, format json_array|ndjson, authType none|basic|token, username, password, token}; pager_duty {routingKey, severity}; sns {region, destinationType topic|phoneNumber, topicArn, topicType standard|fifo, messageGroupId, phoneNumber, awsAuthenticationMethod auto|manual, awsApiKey, awsSecretKey}; smtp {host, port, from, encryptionOption, smtpUsername, smtpPassword}. Webhook URLs, keys and passwords are secrets: ask the user for them, never invent or repeat them.',
    readOnly: false,
    inputSchema: { type: 'object', required: ['id', 'type'], properties: { id: { type: 'string' }, type: { type: 'string', enum: ['slack', 'webhook', 'pager_duty', 'sns', 'smtp'] } }, additionalProperties: true },
    async run(ctx, args, { confirm }) {
      const form = { ...args, id: str(args.id) ?? '', type: str(args.type) } as TargetForm;
      if (!TARGET_TYPE_INFO[form.type]) return fail('type must be slack, webhook, pager_duty, sns or smtp.');
      if (typeof args.port === 'string') form.port = Number(args.port);
      const existing = await ctx.api.notificationTargets().catch(() => []);
      const problems = validateTargetForm(form, existing.map((t) => t.id));
      if (problems.length) return fail(problems.join(' '));
      if (!confirm) return confirmFirst(describeTargetForm(form));
      await ctx.api.createNotificationTarget(targetBody(form));
      return ok({ id: form.id.trim(), type: form.type }, `Created ${TARGET_TYPE_INFO[form.type].label} target ${form.id.trim()}. Use it as spec.alertTargets: [{ id: "${form.id.trim()}"${form.type === 'smtp' ? ', type: "smtp", to: "<recipients>"' : ''} }].`);
    },
  },
  ...COMMAND_TOOLS.map(commandTool),
  {
    name: 'resize_run',
    title: 'Change chunk size or parallel searches at a time',
    description: 'Re-plan the chunks that have not started (the run must be paused to change the size), and/or change how many run at a time (any time). Finished and running chunks are unchanged. Give chunk (e.g. 30m) or targetEvents (sized from what finished chunks returned), and/or concurrency.',
    readOnly: false,
    inputSchema: { type: 'object', required: ['runId'], properties: { runId: { type: 'string' }, chunk: { type: 'string' }, targetEvents: { type: 'number' }, concurrency: { type: 'number' } } },
    async run(ctx, args, { confirm }) {
      const run = await loadRun(ctx, args);
      if (isOutcome(run)) return run;
      const settings = await ctx.store.settings();
      const leaves = leafChunks(run.chunks);
      const unstarted = leaves.filter(isUnstarted);
      const extra: { chunkSeconds?: number; chunkLabel?: string; concurrency?: number; targetEvents?: number } = {};
      const lines: string[] = [];
      if (args.chunk || args.targetEvents) {
        if (run.status !== 'paused') return fail('Pause the run first (pause_run) to change the chunk size. Parallel searches at a time can change any time.');
        if (!unstarted.length) return fail('No chunks are left to re-plan.');
        let size = parseChunk(str(args.chunk));
        if (!size && typeof args.targetEvents === 'number') {
          const seen = observedRate(leaves);
          if (!seen) return fail('No chunks have finished with a count yet, so sizing by events is not possible. Give chunk instead.');
          const left = unstarted.reduce((a, c) => a + (c.latest - c.earliest), 0);
          const fit = sizeForEvents(args.targetEvents, seen.rate, Math.max(60, left), seen.busiest);
          if (fit) size = fit;
          extra.targetEvents = args.targetEvents;
        }
        if (!size) return fail(`Can't read the chunk size "${String(args.chunk)}". Use 15m, 1h, 1d.`);
        extra.chunkSeconds = size.seconds;
        extra.chunkLabel = chunkLabel(size.amount, size.unit);
        const left = unstarted.reduce((a, c) => a + (c.latest - c.earliest), 0);
        lines.push(`Re-plan the ${unstarted.length} chunks that have not started as about ${Math.ceil(left / size.seconds)} chunks of ${extra.chunkLabel}.`);
      }
      if (typeof args.concurrency === 'number') {
        const n = Math.round(args.concurrency);
        if (!(n >= 1 && n <= settings.maxConcurrency)) return fail(`Parallel searches at a time must be 1 to ${settings.maxConcurrency}.`);
        extra.concurrency = n;
        lines.push(`Run ${n} parallel searches at a time (now ${run.config.concurrency}).`);
      }
      if (!lines.length) return fail('Give chunk, targetEvents or concurrency.');
      lines.unshift(`Change "${run.config.name}":`);
      if (!confirm) return confirmFirst(lines, { runId: run.id, ...extra });
      const next = await issueCommand(deps(ctx), run, 'resize', extra);
      return ok({ runId: run.id, applied: next ? 'now' : 'queued' }, next ? 'Changed.' : 'Sent to the engine; it applies on its next pass.');
    },
  },
  {
    name: 'create_schedule',
    title: 'Schedule a run',
    description: 'Start a run once at a set time, or repeatedly (every N hours/days/weeks over the period that just ended, back to back, with a delay for late data). Asks to confirm first.',
    readOnly: false,
    inputSchema: { type: 'object', properties: { ...SCHEDULE_PROPS, planId: PLAN_ID_PROP } },
    async run(ctx, given, { confirm }) {
      const args = withPlan(ctx, given);
      if (isOutcome(args)) return args;
      const s = await buildSchedule(ctx, args);
      if (isOutcome(s)) return s;
      if (!confirm) return confirmFirst(scheduleLines(s, 'Create'));
      await ctx.store.saveSchedule(s);
      return ok({ scheduleId: s.id, next: s.nextAt ? iso(s.nextAt) : undefined }, `Schedule "${s.name}" saved.`);
    },
  },
  {
    name: 'update_schedule',
    title: 'Change a schedule',
    description: 'Change a schedule in place: name, the run (spec), when, how often. Give only what changes. Asks to confirm first.',
    readOnly: false,
    inputSchema: { type: 'object', required: ['scheduleId'], properties: { scheduleId: { type: 'string' }, ...SCHEDULE_PROPS, planId: PLAN_ID_PROP } },
    async run(ctx, given, { confirm }) {
      const args = withPlan(ctx, given);
      if (isOutcome(args)) return args;
      const existing = (await ctx.store.schedules()).find((x) => x.id === args.scheduleId);
      if (!existing) return fail(`No schedule with id ${String(args.scheduleId)}. Use list_schedules.`);
      const s = await buildSchedule(ctx, args, existing);
      if (isOutcome(s)) return s;
      if (!confirm) return confirmFirst(scheduleLines(s, 'Update'));
      await ctx.store.saveSchedule(s, existing);
      return ok({ scheduleId: s.id, next: s.nextAt ? iso(s.nextAt) : undefined }, `Schedule "${s.name}" updated.`);
    },
  },
  {
    name: 'set_schedule_enabled',
    title: 'Turn a schedule on or off',
    description: 'Turn a schedule on or off. Turning it on again resumes from its next start.',
    readOnly: false,
    inputSchema: { type: 'object', required: ['scheduleId', 'enabled'], properties: { scheduleId: { type: 'string' }, enabled: { type: 'boolean' } } },
    async run(ctx, args, { confirm }) {
      const existing = (await ctx.store.schedules()).find((x) => x.id === args.scheduleId);
      if (!existing) return fail(`No schedule with id ${String(args.scheduleId)}. Use list_schedules.`);
      const enabled = !!args.enabled;
      if (existing.enabled === enabled) return ok(scheduleView(existing), `Already ${enabled ? 'on' : 'off'}.`);
      const nowSec = Math.floor(nowMs(ctx) / 1000);
      const nextAt = enabled ? (existing.nextAt && existing.nextAt > nowSec - 60 ? existing.nextAt : existing.mode === 'once' ? undefined : nextHour(nowSec)) : existing.nextAt;
      if (enabled && nextAt === undefined) return fail('That one-time schedule already ran or its time passed. Use update_schedule with a new startAt.');
      const s: Schedule = { ...existing, enabled, nextAt, lastError: enabled ? undefined : existing.lastError, updatedAt: nowMs(ctx) };
      if (!confirm) return confirmFirst([`Turn schedule "${s.name}" ${enabled ? `on; next start ${iso(nextAt!)}` : 'off; nothing more starts until it is turned on'}.`]);
      await ctx.store.saveSchedule(s, existing);
      return ok(scheduleView(s), `Schedule "${s.name}" is ${enabled ? 'on' : 'off'}.`);
    },
  },
  {
    name: 'update_settings',
    title: 'Change app settings',
    description: `Change defaults and limits. Allowed: ${[...Object.keys(SETTINGS_RANGES), ...SETTINGS_TEXT].join(', ')}. approvalBytes is in bytes (1e12 = 1 TB). Asks to confirm first.`,
    readOnly: false,
    inputSchema: { type: 'object', required: ['changes'], properties: { changes: { type: 'object', description: 'Only the settings that change, e.g. {"defaultConcurrency": 4}.' } } },
    async run(ctx, args, { confirm }) {
      const changes = (args.changes ?? {}) as Record<string, unknown>;
      const current = await ctx.store.settings();
      const next: Settings = { ...current };
      const lines: string[] = [];
      const ignored: string[] = [];
      for (const [k, v] of Object.entries(changes)) {
        const key = k as keyof Settings;
        const range = SETTINGS_RANGES[key];
        if (range) {
          const n = Number(v);
          if (!Number.isFinite(n) || n < range[0] || n > range[1]) return fail(`${k} must be a number from ${range[0]} to ${range[1]}.`);
          (next as unknown as Record<string, unknown>)[k] = n;
        } else if (SETTINGS_TEXT.includes(key)) {
          if (typeof v !== 'string' || !v.trim()) return fail(`${k} must be text.`);
          if (key === 'defaultTimeZone' && v !== 'local' && v !== 'utc') return fail('defaultTimeZone must be local or utc.');
          (next as unknown as Record<string, unknown>)[k] = v.trim();
        } else {
          ignored.push(k);
          continue;
        }
        lines.push(`${k}: ${String(current[key])} → ${String(next[key])}`);
      }
      if (!lines.length) return fail(`Nothing to change.${ignored.length ? ` Not changeable here: ${ignored.join(', ')}.` : ''}`);
      next.defaultConcurrency = Math.min(next.defaultConcurrency, next.maxConcurrency);
      if (!confirm) return confirmFirst(['Change settings:', ...lines, ...(ignored.length ? [`Ignored (not changeable by the AI): ${ignored.join(', ')}`] : [])]);
      await ctx.store.saveSettings(next);
      return ok({ changed: lines, ignored }, 'Settings saved.');
    },
  },
  {
    name: 'run_again',
    title: 'Run again',
    description: 'Start a new run with an earlier run\'s settings (query, delivery, destinations, chunk size, alerts), over the same range unless earliest/latest are given, and optionally a new name. Same checks as start_run; delivering the same range again needs acknowledgeOverlap.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        earliest: { type: 'string' },
        latest: { type: 'string' },
        name: { type: 'string' },
        splitParts: { type: 'boolean' },
        approve: { type: 'boolean' },
        acknowledgeOverlap: { type: 'boolean' },
        acknowledgeSecrets: { type: 'boolean' },
      },
    },
    async run(ctx, args, { confirm }) {
      const p = await planRunAgain(ctx, args);
      if (isOutcome(p)) return p;
      const { confirm: _c, ...again } = args;
      return startPlanned(ctx, args, confirm, p, { runAgainArgs: again });
    },
  },
  ...OPS_TOOLS,
];

export function findTool(name: string): AgentTool | undefined {
  return AGENT_TOOLS.find((t) => t.name === name);
}

/** The catalog in MCP tool shape. */
export function toolCatalog() {
  return AGENT_TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.readOnly ? t.description : `${t.description} Changes something: returns needs_confirmation first; call again with confirm: true after the user agrees.`,
    inputSchema: t.readOnly ? t.inputSchema : { ...t.inputSchema, properties: { ...(t.inputSchema.properties as Json | undefined), confirm: { type: 'boolean', description: 'true only after the user agreed to the needs_confirmation summary.' } } },
    annotations: { readOnlyHint: t.readOnly, destructiveHint: false, idempotentHint: t.readOnly },
  }));
}

/** Runs one tool call; never throws. */
export async function callTool(ctx: ToolContext, name: string, args: unknown, confirm = false): Promise<ToolOutcome> {
  const tool = findTool(name);
  if (!tool) return fail(`Unknown tool ${name}. Tools: ${AGENT_TOOLS.map((t) => t.name).join(', ')}.`);
  const a = args && typeof args === 'object' && !Array.isArray(args) ? { ...(args as Json) } : {};
  const c = confirm || a.confirm === true;
  delete a.confirm;
  try {
    return await tool.run(ctx, a, { confirm: !tool.readOnly && c });
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}
