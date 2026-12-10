// A run described the way a person (or an AI) would say it, turned into the RunConfig New run would
// build. Defaults match New run's for a new run (src/pages/NewRunPage.tsx), so a run started by an
// agent behaves like one started from the form with the same choices.

import { progressCadence } from '../notify.js';
import { LATE_RECOUNT_MAX_MINUTES } from '../countCheck.js';
import { LAKE_ARRIVAL_MAX_SECONDS, LAKE_ARRIVAL_MIN_SECONDS, stagedLakeOutputs } from '../arrival.js';
import { DEFAULT_LAUNCH_GAP_SECONDS, DEFAULT_STALL_MINUTES } from '../flow.js';
import { chunkLabel, type ChunkUnit } from '../chunking.js';
import { CUSTOM_URL_GROUP, lakeOutputId } from '../query.js';
import { cacheDatasetId } from '../runs.js';
import { DEFAULT_TAG_FIELD } from '../tags.js';
import { splunkRunQuery, type SplunkConfig } from '../splunk.js';
import type { VendorConfig } from '../vendors.js';
import { ENGINE_SIZES, type CacheDestination, type EngineSize, type EventTimeUnit, type ExtraField, type LakeFormat, type LakeSearchVersion, type RunConfig, type Settings, type StreamRouting, type TimeZoneMode } from '../types.js';

export type SpecDelivery = 'search' | 'direct' | 'lake' | 'export-lake' | 'export-search';
export const SPEC_DELIVERIES: SpecDelivery[] = ['search', 'direct', 'lake', 'export-lake', 'export-search'];

export interface SpecDestination {
  kind: 'stream' | 'lake' | 'search';
  /** stream: Worker Group id, or url of a Cribl HTTP Source. */
  group?: string;
  url?: string;
  /** lake / search: dataset id, and createDataset to create it if missing (retentionDays; lake:
   * lakeVersion; search: an existing `engine`, or a new one with `newEngineSize`). */
  dataset?: string;
  createDataset?: boolean;
  retentionDays?: number;
  lakeVersion?: LakeSearchVersion;
  engine?: string;
  newEngineSize?: EngineSize;
  /** Add sc_run and sc_try at the destination (default on). */
  tag?: boolean;
  /** stream: route to these Stream Destinations through one passthru Route the run adds. */
  routeTo?: string[];
  /** stream: what happens to that Route when the run ends (default remove). */
  routeCleanup?: 'remove' | 'disable' | 'keep';
  /** stream: turn the group's Cribl HTTP Source on at setup if it is off. */
  enableSource?: boolean;
  /** routeTo: use one reusable Route for every run to these Destinations (kept between runs). */
  routeReuse?: boolean;
  /** Route to Cribl Lake datasets through Lake Destinations the app creates (search_splitter_lake_<dataset>). */
  routeToLake?: SpecLakeRoute[];
  /** Ignored since 1.3.7: the engine never commits or deploys on its own. Accepted so older specs still load. */
  routeDeploy?: 'auto' | 'manual';
  /** Ignored since 1.3.7. */
  deployOthers?: boolean;
  /** routeTo: the Pipeline the Route sends through (default passthru: events unchanged). */
  routePipeline?: string;
  /** stream: leave Stream to the user, but mark the events with sc_route so a Route can match them. */
  manualRouting?: boolean;
}

/** Routing for a stream send from the spec fields (undefined: Stream's Routes decide, unmarked). */
/** A Lake dataset to route to through a Cribl Lake Destination the app creates. */
export interface SpecLakeRoute {
  dataset: string;
  /** Create the dataset if it doesn't exist (retentionDays, default 30). */
  createDataset?: boolean;
  retentionDays?: number;
  lakeVersion?: 'v1' | 'v2';
}

export function routingFromSpec(r: { routeTo?: string[]; routeToLake?: SpecLakeRoute[]; routeCleanup?: 'remove' | 'disable' | 'keep'; enableSource?: boolean; manualRouting?: boolean; routeReuse?: boolean; routeDeploy?: 'auto' | 'manual'; deployOthers?: boolean; routePipeline?: string }): StreamRouting | undefined {
  const lake = (r.routeToLake ?? []).filter((l) => l && typeof l.dataset === 'string' && l.dataset.trim());
  if (r.routeTo?.length || lake.length) {
    const lakeOutputs = lake.map((l) => ({
      datasetId: l.dataset.trim(),
      ...(l.createDataset ? { create: { retentionDays: l.retentionDays ?? 30, ...(l.lakeVersion ? { searchVersion: l.lakeVersion } : {}) } } : {}),
    }));
    const out: StreamRouting = { mode: 'route', outputs: [...(r.routeTo ?? []).map(String), ...lakeOutputs.map((l) => lakeOutputId(l.datasetId))], cleanup: r.routeCleanup ?? 'remove', enableSource: r.enableSource || undefined };
    if (lakeOutputs.length) out.lakeOutputs = lakeOutputs;
    // Reusable unless asked otherwise (1.3.10): later runs start without another commit and deploy.
    out.reuse = r.routeReuse !== false;
    if (r.routePipeline?.trim() && r.routePipeline.trim() !== 'passthru') out.pipeline = r.routePipeline.trim();
    return out;
  }
  if (r.manualRouting) return { mode: 'manual', outputs: [], cleanup: 'remove' };
  return undefined;
}

/** Spec destinations to run destinations (d1, d2, ...). */
export function destinationsFromSpec(list: SpecDestination[], lakeId: string): CacheDestination[] {
  return list.map((d, i): CacheDestination => {
    const id = `d${i + 1}`;
    if (d.kind === 'stream') {
      const routing = routingFromSpec(d);
      return { id, kind: 'stream', send: d.url ? { group: CUSTOM_URL_GROUP, url: d.url.trim(), tee: false, routing } : { group: d.group ?? 'default', tee: false, routing } };
    }
    return {
      id,
      kind: d.kind,
      export: {
        kind: d.kind,
        datasetId: (d.dataset ?? '').trim(),
        lakeId: d.kind === 'lake' ? lakeId : undefined,
        tag: d.tag ?? true,
        create: !d.createDataset
          ? undefined
          : d.kind === 'lake'
            ? { retentionDays: d.retentionDays ?? 30, searchVersion: d.lakeVersion ?? 'v2' }
            : { retentionDays: d.retentionDays ?? 30, engineId: (d.engine ?? '').trim(), newEngine: d.newEngineSize ? { tierSize: d.newEngineSize } : undefined },
      },
    };
  });
}

export interface RunSpec {
  name?: string;
  query: string;
  /** ISO date-time, epoch seconds, `now`, or relative such as `-30d`, `-12h`, `-90m`, `-2w`. */
  earliest: string | number;
  latest?: string | number;
  delivery?: SpecDelivery;
  /** Chunk size such as `15m`, `1h`, `1d`. Leave out to use the recommended size. */
  chunk?: string;
  /** Size chunks for about this many events each (needs an estimate). */
  targetEvents?: number;
  concurrency?: number;
  order?: 'oldest' | 'newest';
  /** Keep results in Search history (tee=true) for direct, lake and exports. */
  tee?: boolean;
  /** direct and lake: a Worker Group id, or a URL of a Cribl HTTP Source. */
  sendGroup?: string;
  sendUrl?: string;
  /** direct: route to these Stream Destinations through one passthru Route the run adds (see SpecDestination). */
  routeTo?: string[];
  routeCleanup?: 'remove' | 'disable' | 'keep';
  enableSource?: boolean;
  /** routeTo: use one reusable Route for every run to these Destinations (kept between runs). */
  routeReuse?: boolean;
  /** Route to Cribl Lake datasets through Lake Destinations the app creates (search_splitter_lake_<dataset>). */
  routeToLake?: SpecLakeRoute[];
  /** Ignored since 1.3.7: the engine never commits or deploys on its own. Accepted so older specs still load. */
  routeDeploy?: 'auto' | 'manual';
  /** Ignored since 1.3.7. */
  deployOthers?: boolean;
  /** routeTo: the Pipeline the Route sends through (default passthru: events unchanged). */
  routePipeline?: string;
  manualRouting?: boolean;
  /** export-lake / export-search. */
  dataset?: string;
  createDataset?: boolean;
  retentionDays?: number;
  /** export-search with createDataset: an existing lakehouse engine id, or a new one with newEngineSize. */
  engine?: string;
  newEngineSize?: EngineSize;
  lakeVersion?: LakeSearchVersion;
  /** Add _YYYYmmddHH to a new dataset's name (default on). */
  datasetSuffix?: boolean;
  /** export-lake with createDataset: Parquet (default, as in New run) or JSON. */
  lakeFormat?: LakeFormat;
  /** Set each event's _time from this field before it is written (Re-partition by hour). */
  eventTimeField?: string;
  eventTimeUnit?: EventTimeUnit;
  /** lake: delete the cache after a successful send (default on), send without asking (default off). */
  deleteCacheAfterSend?: boolean;
  autoSend?: boolean;
  /** lake: deliver the verified cache to several places at once, instead of sendGroup/sendUrl. */
  destinations?: SpecDestination[];
  rowLimit?: number;
  maxResults?: number;
  /** Generic HTTP API sources: the API's most events per request (RunConfig.sourceLimit). */
  sourceLimit?: number;
  /** Migrate from Splunk (search head): SPL and the Generic HTTP datasets that call Splunk. The query is built from it. */
  splunk?: SplunkConfig;
  /** Migrate from another tool (shared/vendors.ts), resolved by plan_run into query, sourceLimit (and splunk for XSIAM XQL). */
  vendor?: VendorConfig;
  retries?: number;
  timeoutMinutes?: number;
  adaptive?: boolean;
  /** Restart a chunk with no progress after this many minutes (0 = off). Default 15. */
  stallMinutes?: number;
  /** Tune parallel searches at a time to throughput. Default true. */
  tuneConcurrency?: boolean;
  /** Seconds between chunk starts. Default 10. */
  launchGapSeconds?: number;
  extraFields?: ExtraField[];
  tags?: string[];
  /** Older form: 'failure' = alertEvents ['failure'], 'always' = ['failure', 'success']. */
  alert?: 'off' | 'failure' | 'always';
  /** What to alert on, any combination: failure, success (lake: delivered), cache_ready (lake only), progress (digests while it runs). Wins over alert. */
  alertEvents?: Array<'failure' | 'success' | 'cache_ready' | 'progress'>;
  /** progress: a digest every this many finished jobs (default 25)... */
  progressEveryJobs?: number;
  /** ...or every this many minutes with at least one finished (default 30). */
  progressEveryMinutes?: number;
  /** A short System Message at each stage (started, on hold, ready to deliver, delivering, finished). Default true. */
  stageMessages?: boolean;
  /** Cribl notification targets for the alert (ids from list_notification_targets); email targets need `to`. */
  alertTargets?: Array<{ id: string; type?: string; to?: string }>;
  /** Older callers: alert to Stream. Still accepted, no longer advertised. */
  alertGroup?: string;
  alertUrl?: string;
  timeZone?: TimeZoneMode;
  /** Count the source for each chunk afterwards and compare with what was delivered. */
  verifyCounts?: boolean;
  /** Minutes after the run to count each chunk again and report data that arrived late (0 = off). */
  lateRecountMinutes?: number;
  /** Routed to a Cribl Lake Destination: count the run's events in Lake after Stream's staging (default true). */
  checkLakeArrival?: boolean;
  /** Seconds to wait after the last send before counting in Lake (at least 300, the default). */
  lakeArrivalWaitSeconds?: number;
}

const REL = /^-(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/i;
const REL_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800 };

/** Epoch seconds for an ISO time, epoch seconds or ms, `now`, or `-30d`; undefined when unreadable. */
export function parseTime(v: string | number | undefined, nowSec: number): number | undefined {
  if (v === undefined || v === '') return undefined;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.floor(v > 1e12 ? v / 1000 : v) : undefined;
  const t = v.trim();
  if (/^now$/i.test(t)) return Math.floor(nowSec);
  const rel = REL.exec(t);
  if (rel) return Math.floor(nowSec - Number(rel[1]) * REL_SECONDS[rel[2].toLowerCase()]);
  if (/^\d+(\.\d+)?$/.test(t)) return parseTime(Number(t), nowSec);
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

/** `15m`, `1h`, `2d`, `1w` to a chunk size; undefined when unreadable. */
export function parseChunk(chunk: string | undefined): { amount: number; unit: ChunkUnit; seconds: number } | undefined {
  const m = /^(\d+)\s*(m|min|mins|minutes?|h|hours?|d|days?|w|weeks?)$/i.exec((chunk ?? '').trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!(n > 0)) return undefined;
  const u = m[2][0].toLowerCase();
  if (u === 'w') return { amount: n * 7, unit: 'days', seconds: n * 7 * 86_400 };
  const unit: ChunkUnit = u === 'm' ? 'minutes' : u === 'h' ? 'hours' : 'days';
  return { amount: n, unit, seconds: n * { minutes: 60, hours: 3600, days: 86_400 }[unit] };
}

export interface SpecResult {
  config?: RunConfig;
  errors: string[];
}

/**
 * Builds the RunConfig. `size` is the chunk size to use when the spec has none (the caller's
 * recommendation); without either the result has an error.
 */
export function configFromSpec(spec: RunSpec, settings: Settings, opts: { runId: string; nowSec: number; size?: { amount: number; unit: ChunkUnit; seconds: number } }): SpecResult {
  const errors: string[] = [];
  const earliest = parseTime(spec.earliest, opts.nowSec);
  const latest = parseTime(spec.latest ?? 'now', opts.nowSec);
  if (earliest === undefined) errors.push(`Can't read the start time "${spec.earliest}". Use an ISO time such as 2026-11-01T00:00:00Z, or -30d.`);
  if (latest === undefined) errors.push(`Can't read the end time "${spec.latest}".`);
  if (spec.lateRecountMinutes !== undefined && !(spec.lateRecountMinutes >= 0 && spec.lateRecountMinutes <= LATE_RECOUNT_MAX_MINUTES)) {
    errors.push(`lateRecountMinutes must be between 0 and ${LATE_RECOUNT_MAX_MINUTES} (7 days).`);
  }
  if (spec.lakeArrivalWaitSeconds !== undefined && !(spec.lakeArrivalWaitSeconds >= LAKE_ARRIVAL_MIN_SECONDS && spec.lakeArrivalWaitSeconds <= LAKE_ARRIVAL_MAX_SECONDS)) {
    errors.push(`lakeArrivalWaitSeconds must be between ${LAKE_ARRIVAL_MIN_SECONDS} and ${LAKE_ARRIVAL_MAX_SECONDS}: Stream writes a staged file to Lake only when it closes, ${LAKE_ARRIVAL_MIN_SECONDS} seconds after it opened by default.`);
  }
  const delivery: SpecDelivery = spec.delivery ?? 'search';
  if (!SPEC_DELIVERIES.includes(delivery)) errors.push(`Delivery must be one of ${SPEC_DELIVERIES.join(', ')}.`);
  const size = spec.chunk ? parseChunk(spec.chunk) : opts.size;
  if (spec.chunk && !size) errors.push(`Can't read the chunk size "${spec.chunk}". Use 15m, 1h, 1d or 1w.`);
  if (!size) errors.push('Give a chunk size such as 1h, or plan the run first to get a recommendation.');
  if (spec.newEngineSize && !(ENGINE_SIZES as readonly string[]).includes(spec.newEngineSize)) errors.push(`Engine size must be one of ${ENGINE_SIZES.join(', ')}.`);
  if (errors.length) return { errors };

  const sends = delivery === 'direct' || delivery === 'lake';
  const group = spec.sendUrl ? CUSTOM_URL_GROUP : spec.sendGroup ?? settings.sendGroup;
  const exportKind = delivery === 'export-lake' ? 'lake' : delivery === 'export-search' ? 'search' : undefined;
  const tee = spec.tee ?? true;
  const lakeVersion = spec.lakeVersion ?? 'v2';
  const retention = spec.retentionDays ?? 30;
  const suffix = spec.datasetSuffix ?? true;
  const alertEvs = (spec.alertEvents?.length
    ? (['failure', 'progress', 'cache_ready', 'success'] as const).filter((e) => spec.alertEvents!.includes(e) && (e !== 'cache_ready' || delivery === 'lake'))
    : spec.alert === 'always' ? (['failure', 'success'] as const) : spec.alert === 'failure' ? (['failure'] as const) : []) as Array<'failure' | 'success' | 'cache_ready' | 'progress'>;
  const cadence = alertEvs.includes('progress') ? progressCadence(spec) : undefined;
  const alert = alertEvs.length
    ? {
        events: alertEvs,
        ...(cadence ? { progressEveryJobs: cadence.jobs, progressEveryMinutes: cadence.minutes } : {}),
        ...(spec.alertTargets?.length ? { notify: spec.alertTargets.filter((t) => t?.id).map((t) => ({ id: String(t.id), ...(t.type ? { type: String(t.type) } : {}), ...(t.to ? { to: String(t.to) } : {}) })) } : {}),
        ...(spec.alertUrl ? { send: { group: CUSTOM_URL_GROUP, url: spec.alertUrl.trim() } } : spec.alertGroup ? { send: { group: spec.alertGroup } } : {}),
      }
    : undefined;

  const config: RunConfig = {
    name: spec.name?.trim() || `Run ${new Date(opts.nowSec * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    query: spec.splunk ? splunkRunQuery(spec.splunk) : spec.query ?? '',
    ...(spec.splunk ? { splunk: spec.splunk } : {}),
    ...(spec.vendor ? { vendor: spec.vendor } : {}),
    earliest: earliest!,
    latest: latest!,
    chunkSeconds: size!.seconds,
    chunkLabel: chunkLabel(size!.amount, size!.unit),
    order: spec.order ?? 'oldest',
    concurrency: spec.concurrency ?? settings.defaultConcurrency,
    delivery: sends ? delivery : exportKind ? 'export' : 'search',
    send: sends && !(delivery === 'lake' && spec.destinations?.length) ? { group, url: group === CUSTOM_URL_GROUP ? spec.sendUrl?.trim() : undefined, tee, routing: delivery === 'direct' ? routingFromSpec(spec) : undefined } : undefined,
    export: exportKind
      ? {
          kind: exportKind,
          datasetId: (spec.dataset ?? '').trim(),
          lakeId: exportKind === 'lake' ? settings.lakeId : undefined,
          create: spec.createDataset
            ? exportKind === 'lake'
              ? { retentionDays: retention, searchVersion: lakeVersion, suffix: suffix || undefined, format: spec.lakeFormat ?? 'parquet' }
              : { retentionDays: retention, engineId: (spec.engine ?? '').trim(), newEngine: spec.newEngineSize ? { tierSize: spec.newEngineSize } : undefined, suffix: suffix || undefined }
            : undefined,
          tag: true,
          tee,
        }
      : undefined,
    lake:
      delivery === 'lake'
        ? {
            lakeId: settings.lakeId,
            datasetId: cacheDatasetId(opts.runId),
            retentionDays: settings.cacheRetentionDays,
            exportClause: settings.exportClause,
            tee,
            searchVersion: lakeVersion,
            deleteAfterSend: spec.deleteCacheAfterSend ?? true,
            autoSend: spec.autoSend ?? false,
            ...(spec.destinations?.length ? { destinations: destinationsFromSpec(spec.destinations, settings.lakeId) } : {}),
          }
        : undefined,
    rowLimit: spec.rowLimit ?? spec.maxResults ?? settings.defaultRowLimit,
    autoSplit: delivery === 'search',
    minChunkSeconds: 60,
    retries: spec.retries ?? settings.retries,
    jobTimeoutMinutes: spec.timeoutMinutes ?? settings.jobTimeoutMinutes,
    timeZone: spec.timeZone ?? settings.defaultTimeZone,
    extraFields: (spec.extraFields ?? []).filter((f) => f?.name?.trim()),
    tags: spec.tags?.length ? { field: DEFAULT_TAG_FIELD, templates: spec.tags, values: [] } : undefined,
    eventTime: spec.eventTimeField?.trim() ? { field: spec.eventTimeField.trim(), unit: spec.eventTimeUnit ?? 'auto' } : undefined,
    maxResults: spec.maxResults,
    ...(spec.sourceLimit && spec.sourceLimit > 0 && spec.splunk?.mode !== 'paged' ? { sourceLimit: Math.round(spec.sourceLimit) } : {}),
    targetEvents: spec.chunk ? undefined : spec.targetEvents,
    adaptive: spec.adaptive ?? true,
    stallMinutes: (spec.stallMinutes ?? DEFAULT_STALL_MINUTES) || undefined,
    tuneConcurrency: (spec.tuneConcurrency ?? true) || undefined,
    launchGapSeconds: (spec.launchGapSeconds ?? DEFAULT_LAUNCH_GAP_SECONDS) || undefined,
    alert,
    stageMessages: spec.stageMessages ?? true,
    verifyCounts: spec.verifyCounts || undefined,
    lateRecountMinutes: spec.lateRecountMinutes || undefined,
  };
  if (stagedLakeOutputs(config).length) {
    if (spec.checkLakeArrival === false) config.lakeArrivalCheck = false;
    else if (spec.lakeArrivalWaitSeconds !== undefined && spec.lakeArrivalWaitSeconds !== LAKE_ARRIVAL_MIN_SECONDS) config.lakeArrivalWaitSeconds = Math.round(spec.lakeArrivalWaitSeconds);
  }
  return { config, errors: [] };
}
