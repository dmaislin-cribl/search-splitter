// Shared domain types. Imported by the UI (src/), the backend endpoints (backend/) and the tests,
// so the browser and the server-side engine always agree on the shape of a run.

import type { AlertConfirm } from './alertConfirm.js';
import type { SplunkChunk, SplunkConfig } from './splunk.js';
import type { VendorConfig } from './vendors.js';
import type { RestoreState } from './ddaa.js';

/** Where a run's engine executes. */
export type EngineKind = 'backend' | 'browser';

/** How events leave Cribl Search. */
/**
 * search: results stay in Search history. direct: each chunk sends to Stream. lake: each chunk is
 * staged in a temporary Lake dataset, then sent once. export: each chunk writes to a Lake or Search
 * dataset that you keep.
 */
export type DeliveryMode = 'search' | 'direct' | 'lake' | 'export';

export type TimeZoneMode = 'local' | 'utc';

export type ChunkOrder = 'oldest' | 'newest';

export type ChunkStatus =
  | 'pending' // waiting to be launched (possibly after a backoff)
  | 'launching' // intent recorded, job not yet confirmed
  | 'running' // job created, polling
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'split'; // replaced by two smaller chunks after hitting the row limit

export type RunStatus =
  | 'running'
  | 'paused' // no new chunks start; running chunks finish; Resume carries on
  | 'waiting_to_send' // Lake cache filled and verified; nothing sent until the user confirms
  | 'completed'
  | 'completed_with_errors'
  | 'failed'
  | 'canceled';

export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface Chunk {
  id: string;
  /** Epoch seconds, inclusive. */
  earliest: number;
  /** Epoch seconds, exclusive. */
  latest: number;
  status: ChunkStatus;
  /** Attempts in the current round; Retry resets it so the chunk gets its full retries again. */
  attempts: number;
  /** Launches over the chunk's whole life, never reset. Used for Lake attempt tags (so no tag is
   * ever reused) and to tell whether a chunk ran more than once. */
  tries?: number;
  /** Epoch ms. The chunk is not launched again before this time (retry / throttle backoff). */
  notBefore?: number;
  jobId?: string;
  /** Job of the last attempt that failed or was handed off, kept so it can still be opened. */
  lastJobId?: string;
  jobStatus?: string;
  /** Cribl Search is provisioning compute for the running job (v2 'Provisioning instances...' / 'Getting instances ready...'). */
  provisioning?: 'cold' | 'warm';
  /** Ms the current attempt spent waiting for provisioning; not counted against the chunk timeout (up to 5 minutes). */
  provisionedMs?: number;
  provisionCheckedAt?: number;
  /** Lake mode: tag written into sc_try for the attempt that produced this chunk's cached events. */
  cacheTag?: string;
  eventCount?: number;
  sentCount?: number;
  /** Lake cache: what the chunk's export reported writing. The cache count must reach it before
   * verify accepts the totals (Lake data becomes searchable gradually). */
  writtenCount?: number;
  droppedCount?: number;
  maybeTruncated?: boolean;
  /** maybeTruncated because it reached the source's limit per request (config.sourceLimit), not Cribl's row limit. */
  sourceCapped?: boolean;
  /** Migrate from Splunk, paged: the chunk's Splunk job and the pages read so far. */
  splunk?: SplunkChunk;
  /** The count came from results the job kept, which stop at the row limit, so the real number is at
   * least this (export to lake with tee=true). The events themselves were all written. */
  countIsMinimum?: boolean;
  /** Verify counts: what the query matches in this chunk's window, from a count search. */
  check?: ChunkCheck;
  /** Late recount: the count of the window some minutes after the run finished. */
  late?: ChunkCheck;
  /** Chunk id this one was split from, when auto-split created it. */
  splitFrom?: string;
  /** History runs (RunConfig.source): the Search history job whose stored results this chunk delivers. */
  sourceJobId?: string;
  error?: string;
  startedAt?: number;
  completedAt?: number;
  launchedAt?: number;
  /** Progress of the running attempt, from the job's metrics (events and bytes read, events sent).
   * Stall detection cancels an attempt whose counters stop moving (RunConfig.stallMinutes). */
  progress?: ChunkProgress;
  /** Times this chunk was canceled for making no progress, over its whole life. */
  stalls?: number;
  /** What the finished search read, from its job metrics (totalMetrics bytesIn / eventsIn). */
  bytesRead?: number;
  eventsScanned?: number;
  /** Times the user re-ran this finished chunk from Validation. */
  reruns?: number;
}

export interface ChunkProgress {
  /** Epoch ms of the last metrics read. */
  at: number;
  /** Sum of the job's progress counters; any change counts as progress. */
  value: number;
  /** Events the job has sent or written so far (0 = nothing delivered yet). */
  out: number;
  /** Epoch ms the value last changed (or the attempt started running). */
  changedAt: number;
}

export interface FlowState {
  /** Parallel searches at a time right now. */
  limit: number;
  /** Epoch ms the current limit started being measured. */
  since: number;
  /** Events delivered by finished chunks when the measurement started. */
  movedAtStart: number;
  /** Events per minute measured at each limit (the latest measurement). */
  rates: Record<string, number>;
  /** Epoch ms: hold the limit until then before probing higher again. */
  holdUntil?: number;
}

export interface ChunkCheck {
  jobId?: string;
  /** Events the query matches in the window. */
  source?: number;
  tries?: number;
  error?: string;
}

/** Counts each completed chunk's window again some minutes after the run finished (RunConfig.lateRecountMinutes). */
export interface LateCheck {
  state: StepStatus;
  /** Epoch ms: when the recount starts. */
  dueAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** Chunks counted again. */
  checked?: number;
  /** Chunks whose window now holds more events than when the run counted it. */
  grew?: Array<{ id: string; earliest: number; latest: number; before: number; after: number }>;
  /** Events the windows gained in all. */
  lateEvents?: number;
}

/** One Lake dataset a routed target writes to through a Cribl Lake Destination. */
export interface ArrivalTarget {
  /** The routed target (routedTargets key: 'send', or the cache destination id). */
  key: string;
  group: string;
  /** The Cribl Lake Destination's id. */
  outputId: string;
  /** The Lake dataset it writes to; looked up from the Destination when the app didn't create it. */
  dataset?: string;
  /** The sc_route value the run's events carry. */
  marker: string;
  /** A reusable Route's marker, shared with other runs: the count can include their events. */
  shared?: boolean;
  /** Events the run sent to this target (send metrics). */
  expected?: number;
  /** Events counted in the dataset; `stable` once two counts a minute apart agree. */
  found?: number;
  stable?: boolean;
  jobId?: string;
  tries?: number;
  error?: string;
}

export interface ArrivalCheck {
  state: StepStatus;
  /** Epoch ms: when counting starts (last send + the wait). */
  dueAt: number;
  /** The wait applied, seconds (after any longer Max file open time on a Destination). */
  waitSeconds: number;
  /** Epoch ms of the last send the wait counts from. */
  sentAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** Next count, while waiting for the totals to settle. */
  nextAt?: number;
  /** Stop waiting for the totals to settle after this (epoch ms). */
  giveUpAt?: number;
  targets: ArrivalTarget[];
  note?: string;
}

export interface CountCheck {
  state: StepStatus;
  /** The status the run takes once the check is done. */
  then: RunStatus;
  startedAt: number;
  finishedAt?: number;
  checked?: number;
  matched?: number;
  /** Chunks whose delivered count differs from the source. */
  mismatched?: string[];
  /** Events in the source but not delivered, and delivered but not in the source (summed per chunk). */
  missing?: number;
  extra?: number;
  /** Chunks whose delivered count is unknown or only a minimum. */
  unknown?: number;
}

export interface SendTarget {
  /** Worker Group id, `default`, or `__url__` for a custom HTTP Source URL. */
  group: string;
  url?: string;
  tee: boolean;
  /** How Stream handles the events once its Cribl HTTP Source receives them. Missing on older runs
   * = manual (Stream's existing Routes decide). shared/streamRouting.ts */
  routing?: StreamRouting;
}

/** Route mode: the app adds one passthru Route for the run (to one Destination, or through an
 * Output Router to several) and removes or disables it when the run ends. Manual: Stream's own
 * Routes decide; the events still carry the sc_route marker so a Route can match them. */
export interface StreamRouting {
  mode: 'manual' | 'route';
  /** Route mode: Destination ids in the Worker Group, 1 to MAX_ROUTED_OUTPUTS. */
  outputs: string[];
  /** What happens to the Route (and Output Router) when the run ends. */
  cleanup: 'remove' | 'disable' | 'keep';
  /** Turn the group's Cribl HTTP Source on at setup if it is off. */
  enableSource?: boolean;
  /** Route mode: use one standing Route per Worker Group and Destination set, shared by every run
   * that sends there. The first run adds it (you commit and deploy); later runs find it and start
   * without another deploy. `cleanup` does not apply; see `reuseCleanup`. */
  reuse?: boolean;
  /** Reusable Route: what happens to it when this run ends. Missing = keep (for later runs). Disable
   * or remove skip it while another active run still uses the Route. */
  reuseCleanup?: 'keep' | 'disable' | 'remove';
  /** Ignored since 1.3.7: the engine never commits or deploys on its own; every routed run waits for a person to
   * commit and deploy in Stream. Kept so older saved runs, schedules and templates still load. */
  deploy?: 'auto' | 'manual';
  /** Ignored since 1.3.7 (see `deploy`). */
  deployOthers?: boolean;
  /** Route mode: Cribl Lake Destinations the app creates (id search_splitter_lake_<dataset>) and
   * routes to, each for a Lake dataset it creates first if asked. Their ids are also in `outputs`. */
  lakeOutputs?: LakeOutputPlan[];
  /** Route mode: existing Destinations among `outputs` that are Cribl Lake (type cribl_lake), noted
   * when they were picked, so the app can explain Lake's staging delay. */
  lakeDestinations?: string[];
  /** Route mode: the Pipeline the Route sends events through (default passthru, unchanged). */
  pipeline?: string;
}

/** A Cribl Lake Destination the app creates in Stream for one Lake dataset (lake `default`). */
export interface LakeOutputPlan {
  datasetId: string;
  /** Create the Lake dataset first if it doesn't exist. */
  create?: { retentionDays: number; searchVersion?: LakeSearchVersion } & LakeLayout;
}

/** How a new Lake dataset stores its events. Cribl Lake always partitions by _time down to the hour;
 * these add a format and up to three Lake Partitions (Cribl's `acceleratedFields`). */
export interface LakeLayout {
  /** Parquet searches faster; JSON is Cribl's default. Missing = Cribl's default. */
  format?: LakeFormat;
  /** Low-cardinality fields, broad first, at most 3. Missing or empty = none. */
  partitions?: string[];
}
export type LakeFormat = 'json' | 'parquet';

/** What the engine set up in Stream for one routed send target, and its cleanup. */
export interface StreamSetup {
  /** 'send' for a direct run, else the CacheDestination id. */
  key: string;
  group: string;
  /** Value of the sc_route field the run's events carry. */
  marker: string;
  routeId: string;
  /** Set when there is more than one Destination. */
  routerId?: string;
  /** A reusable Route (StreamRouting.reuse): kept after the run, shared with other runs. */
  shared?: boolean;
  /** The Pipeline the Route uses; absent means passthru. */
  pipeline?: string;
  /** Reusable Route: it was already in place, so this run committed and deployed nothing. */
  reused?: boolean;
  /** On hold, waiting for someone to commit and deploy (in Stream, or Commit and deploy on the run page): 'commit'
   * (commit the files and deploy the group) or 'deploy' (committed; the group isn't running it yet). */
  awaiting?: 'commit' | 'deploy';
  /** The version the group ran when the app wrote its changes; a deploy is seen as a change from it. */
  baseVersion?: string;
  /** Other people's committed, undeployed files in the group, found before deploying. */
  othersUndeployed?: string[];
  /** Cleanup changed Stream; the user commits and deploys to finish it. */
  cleanupUncommitted?: boolean;
  /** The version the group ran when cleanup changed it; the cleanup is live once the group runs another. */
  cleanupBaseVersion?: string;
  /** The app checks for the cleanup's commit and deploy until then (ms); Check again restarts it. */
  cleanupWatchUntil?: number;
  /** Next check for the cleanup's commit and deploy (ms). */
  cleanupCheckAt?: number;
  /** When the app saw the cleanup live in Stream (ms). */
  cleanupLiveAt?: number;
  /** The config files the user needs to commit in Stream, for the hold or the cleanup. */
  commitFiles?: string[];
  /** Of those files, the ones that already held someone else's uncommitted edits when the app wrote
   * them: Commit and deploy on the run page refuses them (committing would publish those edits). */
  othersInFiles?: string[];
  /** Cribl Lake Destinations to create (copied from the routing). Kept after the run. */
  lakeOutputs?: LakeOutputPlan[];
  /** Lake Destinations and datasets this setup created. */
  createdOutputs?: string[];
  /** Cribl Lake Destinations from createdOutputs that cleanup removed. */
  removedOutputs?: string[];
  createdDatasets?: string[];
  outputs: string[];
  state: 'pending' | 'ready' | 'failed';
  /** While the run sends: next check that the Route, its Destinations and the Source are still in Stream (ms). */
  watchAt?: number;
  /** What the last check found gone or changed in Stream; the run paused until it is set up again. */
  broken?: string;
  /** Commit that added the Route, and the one that cleaned it up. */
  commit?: string;
  cleanupCommit?: string;
  /** Set once the deploy was requested; ready once the group reports that version. */
  deployedAt?: number;
  /** Setup turned the Cribl HTTP Source on. */
  enabledSource?: boolean;
  /** The Route (or Output Router) may exist in Stream: set just before the first write, cleared once
   * cleanup removed it. Cleanup skips setups that never wrote anything. */
  written?: boolean;
  cleanup: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  error?: string;
  /** Clean up now chose this instead of the run's setting. */
  cleanupMode?: 'remove' | 'disable';
  /** Transient-error retry state, as for the create steps. */
  errorSince?: number;
  retries?: number;
  retryAt?: number;
}

export interface LakeCacheConfig {
  lakeId: string;
  datasetId: string;
  retentionDays: number;
  exportClause: string;
  /** Each chunk's export keeps its events in its search job (tee=true). Missing on older runs = off. */
  tee?: boolean;
  /** Search version of the cache dataset the app creates. Missing on older runs = Cribl's default (v1). */
  searchVersion?: LakeSearchVersion;
  deleteAfterSend: boolean;
  /** Send automatically after the cache is verified, instead of waiting for confirmation. */
  autoSend: boolean;
  /** Where the verified cache is delivered: one or more Stream groups or URLs, Lake datasets and
   * Lakehouse (Search) datasets, each in batches of chunks (shared/deliver.ts). Missing on older
   * runs = one send to `RunConfig.send`. */
  destinations?: CacheDestination[];
}

export type CacheDestKind = 'stream' | 'lake' | 'search';

/** One place a Lake cache run delivers to. */
export interface CacheDestination {
  /** d1, d2, ... unique within the run. */
  id: string;
  kind: CacheDestKind;
  /** stream: the Worker Group or custom URL (tee is ignored: delivery batches keep only statistics). */
  send?: SendTarget;
  /** lake and search: the dataset. `create` makes a Lake dataset (or a Search dataset on an existing
   * lakehouse engine) first if it is missing. `tag` adds sc_run and sc_try for exact counts. */
  export?: ExportTarget;
}

/** One search that delivers a batch of cached chunks to one destination. */
export interface DeliveryBatch {
  /** CacheDestination.id */
  dest: string;
  /** Batch number, from 1, the same for every destination. */
  n: number;
  /** Cache tags (Chunk.cacheTag) of the chunks in the batch. */
  tags: string[];
  /** Epoch seconds covering the batch's chunks. */
  earliest: number;
  latest: number;
  status: StepStatus;
  /** Launches, never reset; part of the destination tag so no tag is reused. */
  tries: number;
  jobId?: string;
  jobStatus?: string;
  /** sc_try written at a tagged Lake or Search destination by the current attempt. */
  tryTag?: string;
  /** Tags of earlier attempts that failed part-way and may have written some events. */
  oldTags?: string[];
  /** What the batch's search reported: sent to Stream, or written to the dataset. */
  events?: number;
  dropped?: number;
  error?: string;
  startedAt?: number;
  completedAt?: number;
}

export type ExportKind = 'lake' | 'search';
/** How Cribl Search reads a Lake dataset: v2 (the newer engine) or v1. Set when the dataset is created. */
export type LakeSearchVersion = 'v1' | 'v2';

export interface ExportTarget {
  /** `export to lake <id>` or `export to search <id>`. */
  kind: ExportKind;
  datasetId: string;
  /** Lake that holds the dataset (Lake exports only). */
  lakeId?: string;
  /** Create the dataset first if it doesn't exist. */
  create?: ExportCreate;
  /** Add sc_run and sc_try to every event, so the app can count each chunk exactly and find
   * events left by retried attempts. */
  tag: boolean;
  /** Keep each chunk's events in its search job (`tee=true`) instead of export statistics.
   * Missing on older runs = off. */
  tee?: boolean;
}

/** Lakehouse engine sizes customers can pick in the UI (larger ones go through Cribl Sales). */
export const ENGINE_SIZES = ['3xsmall', '2xsmall', 'xsmall', 'small', 'medium', 'large', 'xlarge', '2xlarge'] as const;
export type EngineSize = (typeof ENGINE_SIZES)[number];
export const ENGINE_SIZE_INFO: Record<EngineSize, { label: string; perDay: string }> = {
  '3xsmall': { label: 'Nano', perDay: '75 GB' },
  '2xsmall': { label: 'Micro', perDay: '150 GB' },
  xsmall: { label: 'X-Small', perDay: '300 GB' },
  small: { label: 'Small', perDay: '600 GB' },
  medium: { label: 'Medium', perDay: '1,200 GB' },
  large: { label: 'Large', perDay: '2,400 GB' },
  xlarge: { label: 'X-Large', perDay: '4,800 GB' },
  '2xlarge': { label: '2X-Large', perDay: '9,600 GB' },
};

export interface ExportCreate extends LakeLayout {
  retentionDays: number;
  /** Lake exports: Search version of the new dataset. Missing on older runs = Cribl's default (v1). */
  searchVersion?: LakeSearchVersion;
  /** Search exports: the lakehouse engine that hosts the new dataset. */
  engineId?: string;
  /** Search exports: create `engineId` first, at this size, and wait until it is Ready. */
  newEngine?: { tierSize: EngineSize };
  /** Add `_YYYYmmddHH` (UTC, the hour the run is created) to the new dataset's name. The run's
   * `datasetId` is the stamped name; `baseId` keeps the name as typed, so Run again and schedules
   * stamp it afresh instead of adding a second suffix. */
  suffix?: boolean;
  baseId?: string;
}

export interface ExtraField {
  name: string;
  value: string;
}

/** Set each event's _time from one of its own fields before it is written (shared/query.ts
 * eventTimeStage). For sources partitioned coarser than an hour, whose events can carry the
 * partition's time: written as they are, a day would land in one hour of the destination. */
export interface EventTime {
  field: string;
  /** Epoch unit of the field. auto picks s, ms, us or ns from each value's size. */
  unit: EventTimeUnit;
}
export type EventTimeUnit = 'auto' | 's' | 'ms' | 'us' | 'ns';

/** One search picked from Search history for a history run. */
export interface HistoryJob {
  jobId: string;
  /** The search's own window, epoch seconds: a label (\$vt_results ignores time). */
  earliest: number;
  latest: number;
  /** Where it came from, for the run page: "chunk c3 of fw replay", or the job's query. */
  label?: string;
  /** Events the search kept, when known. */
  events?: number;
}

/** A run that delivers the stored results of searches already in history (shared/historySource.ts). */
export interface HistorySource {
  kind: 'history';
  jobs: HistoryJob[];
  /** The run they came from, when picked from one. */
  from?: { runId: string; runName?: string };
}

export interface RunConfig {
  /** Missing = search the data (query over earliest..latest). history = deliver searches already in Search history. */
  source?: HistorySource;
  name: string;
  query: string;
  /** Epoch seconds. */
  earliest: number;
  /** Epoch seconds. */
  latest: number;
  chunkSeconds: number;
  chunkLabel: string;
  order: ChunkOrder;
  concurrency: number;
  delivery: DeliveryMode;
  send?: SendTarget;
  lake?: LakeCacheConfig;
  export?: ExportTarget;
  rowLimit: number;
  /** Most events the data source returns per request, for APIs that cap a call and can't page (a
   * Generic HTTP API such as Exabeam's Search API, 3,000 by default). A chunk that returns this many
   * was probably cut off by the API, whatever the delivery (shared/limits.ts `sourceCapped`). */
  sourceLimit?: number;
  /** Migrate from Splunk (shared/splunk.ts): the SPL and the Generic HTTP datasets that read Splunk.
   * oneshot runs use `query` as built from it; paged runs read each chunk's Splunk job a page at a time. */
  splunk?: SplunkConfig;
  /** Migrate from another tool (shared/vendors.ts): the tool, the kind of data and its query. `query`
   * (and sourceLimit, or splunk for XSIAM XQL) are built from it; kept to show and re-open the run. */
  vendor?: VendorConfig;
  autoSplit: boolean;
  /** Smallest chunk auto-split may create, in seconds. */
  minChunkSeconds: number;
  retries: number;
  jobTimeoutMinutes: number;
  timeZone: TimeZoneMode;
  extraFields: ExtraField[];
  /** Tags written to every event as an array field (`| extend <field>=pack_array(...)`). */
  tags?: EventTags;
  /** Rewrite _time from this field first (Re-partition by hour). Missing = keep _time. */
  eventTime?: EventTime;
  /** Results limit for every chunk's search (`set max_results_per_search=N;`), 1 to 10,000,000.
   * Raising it above the usage group's limit needs the Search Admin permission. */
  maxResults?: number;
  /** Chunks were sized for about this many events each (New run, or Change chunk size). Adaptive
   * sizing then also halves unstarted chunks expected to hold well over it. */
  targetEvents?: number;
  /** Split chunks that have not started yet when finished chunks show they are too big, and split a
   * Search-only chunk that times out. Missing on older runs = off. */
  adaptive?: boolean;
  /** Cancel a running chunk whose search makes no progress for this many minutes, then retry it
   * where that is safe (split in half if it stalls again). 0 or missing = off. */
  stallMinutes?: number;
  /** Tune how many chunks run at once to what Cribl Search actually delivers: start lower, add one
   * at a time while events per minute rise, and step back when they stop. Never above concurrency.
   * Missing on older runs = off. */
  tuneConcurrency?: boolean;
  /** Start chunks at least this many seconds apart, so their searches (and their delivery through
   * the coordinator) don't all begin together. 0 or missing = no gap. */
  launchGapSeconds?: number;
  /** Alert when the run finishes. */
  alert?: RunAlert;
  /** After the run's own counts settle, count what the query matches in each chunk's window and
   * compare it with what the chunk delivered (shared/countCheck.ts). One extra count search per chunk. */
  verifyCounts?: boolean;
  /** Minutes after the run finishes to count each chunk's window again and report chunks that
   * gained events (data that arrived late). 0 or missing = off. Reports only; nothing is resent. */
  lateRecountMinutes?: number;
  /** Lake arrival check (shared/arrival.ts), for runs that route to a Cribl Lake Destination through
   * Stream: after the last send, wait for Stream to close its staged files, then count the run's
   * events (by sc_route) in each Lake dataset and compare with what was sent. Missing = on. */
  lakeArrivalCheck?: boolean;
  /** Seconds to wait after the last send before counting in Lake. At least LAKE_ARRIVAL_MIN_SECONDS
   * (300, Stream's default Max file open time); longer when a Destination keeps files open longer. */
  lakeArrivalWaitSeconds?: number;
  /** Post a short Cribl System Message (the notification bell) at each stage: started, on hold in
   * Stream, ready to deliver, delivering, finished or failed (shared/stageMessages.ts). */
  stageMessages?: boolean;
}

/** What a run alerts on. failure: it failed or finished with errors. success: it finished with no
 * errors (for a Lake cache run, the cache was delivered). cache_ready: Lake cache runs only, every
 * chunk is in the cache and the totals were checked, before anything is delivered. progress: while
 * the run goes, a digest of the jobs finished since the last one, every `progressEveryJobs` jobs or
 * `progressEveryMinutes` minutes, whichever comes first (1.3.21). */
export type AlertEvent = 'failure' | 'success' | 'cache_ready' | 'progress';

export interface RunAlert {
  /** What to alert on, any combination (shared/notify.ts alertEvents). Missing on runs before 1.3.12. */
  events?: AlertEvent[];
  /** Before 1.3.12: only on failure, or on every finish. Read only when `events` is missing. */
  on?: 'failure' | 'always';
  /** progress: send a digest once this many more jobs have finished (default PROGRESS_EVERY_JOBS). */
  progressEveryJobs?: number;
  /** progress: or once this many minutes have passed with at least one job finished (default PROGRESS_EVERY_MINUTES). */
  progressEveryMinutes?: number;
  /** Cribl notification targets (Webhook, Slack, PagerDuty, SNS, Email) to notify, through one
   * scheduled saved search per target (shared/notify.ts). Missing or empty = in-app only. */
  notify?: NotifyTarget[];
  /** Older runs only: one alert event sent to Stream (`print ... | send`). New run no longer offers it. */
  send?: { group: string; url?: string };
}

/** One Cribl notification target a run's alert goes to. Email (smtp) targets need recipients. */
export interface NotifyTarget {
  id: string;
  type?: string;
  /** Email only: comma-separated recipients. */
  to?: string;
}

/** Recorded when a run needed approval before it could start (shared/cost.ts). */
export interface RunApproval {
  by?: string;
  at: number;
  reasons: string[];
}

export interface EventTags {
  /** Field that holds the tags, e.g. `ss_tags`. */
  field: string;
  /** Tags as typed, with tokens such as `{YYmmddHH}`; resolved into `values` when the run is created. */
  templates: string[];
  /** Resolved tags the chunks write. */
  values: string[];
}

export interface CacheState {
  create: StepStatus;
  /** Create step retrying after 429/5xx/network errors: since when, how often, and when next. */
  createErrorSince?: number;
  createRetries?: number;
  createRetryAt?: number;
  /** Lakehouse exports that create an engine: when the app asked for it, and its last status. */
  engineRequestedAt?: number;
  engineStatus?: string;
  verify: StepStatus;
  send: StepStatus;
  cleanup: StepStatus;
  /** Last two verify totals and when they were read, to detect the count settling. */
  verifyCount?: number;
  verifyStableAt?: number;
  verifyStartedAt?: number;
  verifyNextAt?: number;
  verifyJobId?: string;
  sendJobId?: string;
  sendJobStatus?: string;
  sendEvents?: number;
  sendDropped?: number;
  /** Export runs: events in the dataset from attempts that were later retried or replaced. */
  superseded?: number;
  /** Tags of those attempts (at most 200), for the query that excludes them. */
  supersededTags?: string[];
  /** Send was requested by the user (or autoSend) and should run on the next step. */
  sendRequested?: boolean;
  /** Runs with destinations: every delivery search, batch by batch and destination by destination. */
  deliveries?: DeliveryBatch[];
  /** Destinations whose dataset was created (or found) before their first batch. */
  destReady?: string[];
  /** Lakehouse destinations that create their dataset: the engine the run asked for (at the start, so
   * it can provision while the chunks run) and its last status. */
  destEngines?: Record<string, { requestedAt?: number; waitSince?: number; status?: string; error?: string }>;
  error?: string;
  note?: string;
}

export interface LogEntry {
  at: number;
  level: 'info' | 'warn' | 'error';
  message: string;
  chunkId?: string;
}

/** The run's searches waiting in the Cribl Search queue, and what else Search history showed running. */
export interface SearchLoad {
  /** Epoch ms the queue was first seen. */
  since: number;
  /** The run's searches queued at the last pass. */
  queued: number;
  /** Epoch ms the run logged it (after QUEUE_NOTICE_MS). */
  noticedAt?: number;
  /** Epoch ms of the last Search history read, and what it found not finished. */
  checkedAt?: number;
  outside?: number;
  outsideQueued?: number;
  /** Searches of this app's other runs. */
  app?: number;
  /** Who ran the outside searches (up to 5). */
  users?: string[];
}

export interface Run {
  id: string;
  /** Schema version of this document (shared/migrate.ts RUN_SCHEMA_VERSION). */
  v: number;
  config: RunConfig;
  engine: EngineKind;
  status: RunStatus;
  /** When the run was paused (status 'paused'). */
  pausedAt?: number;
  chunks: Chunk[];
  cache?: CacheState;
  createdAt: number;
  createdBy?: string;
  startedAt?: number;
  finishedAt?: number;
  /** Epoch ms the run last became active (created, retried, send requested). Older stop commands are ignored. */
  activatedAt?: number;
  /** IDs of the last commands applied, so a command read twice acts once. */
  appliedCommands?: string[];
  updatedAt: number;
  /** Refresh counts from Cribl (Validation): when it last ran and what it found. */
  countsRefresh?: { at: number; updated: number; missing: number };
  /** Who last advanced the run, for the UI's "engine heartbeat". */
  heartbeat?: { by: EngineKind; at: number };
  /** Start only after this run has finished (runs split back to back). */
  after?: string;
  /** Part n of m when the run is one of several split back to back. */
  part?: { n: number; of: number };
  approval?: RunApproval;
  /** What New run estimated when the run was created, for the run page before chunk timings exist. */
  estimate?: { totalSeconds?: number; events?: number; bytes?: number; searchSeconds?: number; searches?: number; streamBytes?: number };
  /** Launch limit lowered after Cribl throttled new searches; raised again as launches succeed. */
  throttle?: { limit: number; at: number };
  /** Set while some of the run's searches wait in the Cribl Search queue (shared/searchLoad.ts). */
  load?: SearchLoad;
  /** Throughput tuning (RunConfig.tuneConcurrency): the current limit and what each limit delivered. */
  flow?: FlowState;
  /** Epoch ms of the last chunk launch (RunConfig.launchGapSeconds). */
  lastLaunchAt?: number;
  /** Epoch ms. A staggered or delayed start: no chunk launches before this. */
  startAt?: number;
  /** Verify counts against the source (RunConfig.verifyCounts). */
  countCheck?: CountCheck;
  /** Late recount (RunConfig.lateRecountMinutes). */
  lateCheck?: LateCheck;
  /** Lake arrival check (RunConfig.lakeArrivalCheck). */
  arrivalCheck?: ArrivalCheck;
  /** Jobs the engine asked Cribl to cancel without success yet; retried on later steps. */
  pendingCancels?: string[];
  /** When each pending cancel first failed (epoch ms); given up after CANCEL_GIVE_UP_MS. */
  pendingCancelSince?: Record<string, number>;
  /** Restore from DDAA first (RunConfig.splunk.restore): the wait before any chunk (shared/engine/restore.ts). */
  restore?: RestoreState;
  /** When the finish alert was handled, and how. */
  alerted?: { at: number; sent?: boolean; error?: string; notified?: string[]; confirm?: AlertConfirm };
  /** Send the alert again was asked for (Runs page or run page); the engine sends it and clears this. */
  alertResend?: { at: number; by?: string };
  /** How many times the alert was sent again. */
  alertResends?: number;
  /** The alert targets checked when the run started: the ones Cribl no longer has. */
  targetCheck?: { at: number; missing: string[]; error?: string };
  /** Lake cache runs alerting on cache_ready: the alert sent when the cache was complete and checked. */
  cacheAlerted?: { at: number; error?: string; notified?: string[] };
  /** progress alerts: the last digest (when, how many jobs were done then, how many digests so far). */
  progressAlerted?: { at: number; done: number; count: number; error?: string; notified?: string[] };
  /** Stages whose System Message was posted (RunConfig.stageMessages). */
  stageMessages?: string[];
  /** Set when the server-side engine hit a permission error and moved the run to the browser. */
  handedOff?: { at: number; reason: string };
  /** Stream Routes the run set up (SendTarget.routing mode 'route'), and their cleanup. */
  streamSetup?: StreamSetup[];
  log: LogEntry[];
}

/** Lightweight row kept in the runs index so the list page loads without reading every run. */
export interface RunSummary {
  id: string;
  /** Totals for the Runs page (shared/runStats.ts); missing on summaries saved before 1.3.19. */
  stats?: import('./runStats.js').RunStats;
  name: string;
  status: RunStatus;
  engine: EngineKind;
  delivery: DeliveryMode;
  earliest: number;
  latest: number;
  timeZone: TimeZoneMode;
  chunkLabel: string;
  total: number;
  done: number;
  failed: number;
  events?: number;
  createdAt: number;
  updatedAt: number;
  datasetId?: string;
  /** shared/store.ts deliveryTarget. */
  target?: string;
  /** The query, first 2,000 characters (duplicate checks). */
  query?: string;
  /** Restore from DDAA first: the indexes, when it was asked for and where the wait is (overlap checks, Runs page). */
  restore?: { indexes: string[]; requestedAt: number; state?: 'waiting' | 'ready' | 'failed' };
  finishedAt?: number;
  /** What the run alerts on (empty or missing = no alert). */
  alertOn?: AlertEvent[];
  /** The run's alert targets (ids), for Send the alert again. */
  alertTargets?: string[];
  after?: string;
  part?: { n: number; of: number };
  /** Searches at a time (the throttled limit when Cribl is throttling). */
  concurrency?: number;
  /** Searches running right now (chunks running or launching); missing before 1.3.21. */
  running?: number;
  startAt?: number;
  /** On hold until someone commits and deploys in Stream: the Worker Groups and what each needs. */
  streamHold?: Array<{ group: string; awaiting: 'commit' | 'deploy' }>;
  /** Finished, but its Stream cleanup isn't live: the Worker Groups to commit and deploy. */
  streamCleanup?: string[];
}

/** `retryFailed` only resets chunks that already failed, so it is safe while a run is going. */
export type CommandType = 'stop' | 'retry' | 'retryFailed' | 'rerunChunks' | 'send' | 'deleteCache' | 'pause' | 'resume' | 'resize' | 'cleanupStream' | 'checkCleanup' | 'refreshCounts' | 'restoreReady' | 'restoreFailed' | 'clearRestore' | 'resendAlert';

export interface Command {
  id: string;
  runId: string;
  type: CommandType;
  at: number;
  by?: string;
  /** resize: new size for chunks that have not started (paused runs only), and/or parallel searches at a time. */
  chunkSeconds?: number;
  chunkLabel?: string;
  concurrency?: number;
  /** resize: the size was chosen as about this many events per chunk. */
  targetEvents?: number;
  /** cleanupStream: remove or disable the run's Routes now, overriding the run's choice (Keep). */
  cleanupMode?: 'remove' | 'disable';
  /** rerunChunks: the chunks to run again (finished or failed leaf chunks). */
  chunkIds?: string[];
  /** resendAlert: send to these targets (and keep them as the run's targets). Missing = the run's own. */
  notify?: NotifyTarget[];
}

export interface Settings {
  engine: 'auto' | 'backend' | 'browser';
  defaultConcurrency: number;
  maxConcurrency: number;
  retries: number;
  /** Seconds between status checks in the browser engine. */
  pollIntervalSeconds: number;
  /** Seconds between engine passes inside one backend tick (keeps API calls under the per-app budget). */
  backendPollSeconds: number;
  jobTimeoutMinutes: number;
  defaultRowLimit: number;
  defaultTimeZone: TimeZoneMode;
  lakeId: string;
  cacheRetentionDays: number;
  exportClause: string;
  sendGroup: string;
  maxChunks: number;
  keepRuns: number;
  /** Ask for approval before starting a run estimated to read more than this many bytes. 0 = never. */
  approvalBytes: number;
  /** ... or to search for longer than this many hours in total. 0 = never. */
  approvalSearchHours: number;
}

export const DEFAULT_SETTINGS: Settings = {
  engine: 'auto',
  defaultConcurrency: 2,
  maxConcurrency: 8,
  retries: 2,
  pollIntervalSeconds: 3,
  backendPollSeconds: 10,
  jobTimeoutMinutes: 60,
  defaultRowLimit: 50_000,
  defaultTimeZone: 'local',
  lakeId: 'default',
  cacheRetentionDays: 7,
  exportClause: 'export to lake {dataset}',
  sendGroup: 'default',
  maxChunks: 1000,
  keepRuns: 100,
  approvalBytes: 1e12,
  approvalSearchHours: 24,
};

export { CACHE_DATASET_PREFIX } from './ids.js';
