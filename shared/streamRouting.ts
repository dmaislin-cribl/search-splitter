// Search → Stream: the run's `send` reaches the Worker Group's Cribl HTTP Source (in_cribl_http,
// port 10200). In route mode the app adds ONE passthru Route at the top of the group's Routing table
// that matches only this run's events (they carry sc_route), sending them to the chosen Destination,
// or to an Output Router that fans out to several. When the run ends, the engine removes or disables
// both. QuickConnect is not used: it is set per Source and bypasses every Route, so on the shared
// in_cribl_http it would redirect every sender's data, not just this run's.
//
// Pure helpers here (planning, checks, file lists); the API calls are in shared/api.ts and the steps
// in shared/engine.ts (setupStreamRouting, cleanupStreamRouting).

import { CUSTOM_URL_GROUP, lakeOutputId, MARKER_FIELD, MAX_ROUTED_OUTPUTS, markerFor, sharedRouteKey, targetMarker, validateSendTarget } from './query.js';
import type { CacheDestination, RunConfig, SendTarget, StreamRouting, StreamSetup } from './types.js';

import { assertAppId, CRIBL_HTTP_ID, LAKE_OUTPUT_PREFIX, ROUTE_PREFIX } from './ids.js';

export { CRIBL_HTTP_ID, LAKE_OUTPUT_PREFIX, ROUTE_PREFIX };
export const CRIBL_HTTP_INPUT = `cribl_http:${CRIBL_HTTP_ID}`;
export { lakeOutputId, MARKER_FIELD, markerFor, sharedRouteKey, targetMarker };

/**
 * A Cribl Lake Destination for one dataset, with the settings Cribl gives one made in its UI (as on
 * a real Cloud org): Lake storage `cribl_lake`, gzip, JSON. Fields left out take Cribl's defaults.
 */
export function buildLakeOutput(datasetId: string): RawConf {
  return {
    id: lakeOutputId(datasetId),
    type: 'cribl_lake',
    destPath: datasetId,
    storageLocationId: 'cribl_lake',
    dynamicDataset: false,
    compress: 'gzip',
    format: 'json',
    onBackpressure: 'block',
    systemFields: ['cribl_pipe'],
    streamtags: [],
    description: `Added by the Search Splitter app: writes to Cribl Lake dataset ${datasetId}. Kept between runs; remove it in Stream when no Route uses it.`,
  };
}

/** Whether a setup writes the Destinations file (Output Router or new Lake Destinations). */
export function touchesOutputs(s: Pick<StreamSetup, 'routerId' | 'lakeOutputs'>): boolean {
  return !!s.routerId || !!s.lakeOutputs?.length;
}

export const PASSTHRU = 'passthru';

/** A Cribl Lake Destination's default Max file open time: Stream stages events on its Workers and
 * writes a file to Lake only when it closes (Cribl's schema default maxFileOpenTimeSec: 300). */
export const LAKE_STAGING_SECONDS = 300;

/** The Cribl Lake Destinations a routing sends to: the ones the app creates and existing ones picked. */
export function lakeDestinationsOf(r: Pick<StreamRouting, 'outputs' | 'lakeOutputs' | 'lakeDestinations'>): string[] {
  const ids = [...(r.lakeOutputs ?? []).map((l) => lakeOutputId(l.datasetId)), ...(r.lakeDestinations ?? [])];
  return [...new Set(ids)].filter((id) => r.outputs.includes(id));
}

/** Why events sent through Stream show up in Lake minutes later. */
export function lakeStagingText(ids: string[]): string {
  const which = ids.length === 1 ? `the Cribl Lake Destination ${ids[0]}` : `the Cribl Lake Destinations ${ids.join(', ')}`;
  return `Events sent to ${which} are staged first: Stream collects them in files on its Worker Nodes and writes each file to Lake when it closes, after ${LAKE_STAGING_SECONDS} seconds by default (Max file open time on the Destination). So events can take about ${LAKE_STAGING_SECONDS / 60} minutes to show in the Lake dataset after a chunk sends them, and a little longer to be searchable. The Lake arrival check (on by default) waits at least that long after the last send before it counts the run's events in Lake, so the run's Validation verdict comes a few minutes after the run finishes.`;
}
export { MAX_ROUTED_OUTPUTS };
/** After deploying, wait this long for the group to report the new version before starting anyway. */
export const DEPLOY_WAIT_MS = 3 * 60_000;

export type RawConf = Record<string, unknown>;

export interface RoutesTable {
  id: string;
  routes: RawConf[];
  groups?: unknown;
  comments?: unknown;
  [k: string]: unknown;
}

export interface GitStatus {
  modified?: string[];
  created?: string[];
  deleted?: string[];
  not_added?: string[];
  renamed?: Array<string | { from?: string; to?: string }>;
  staged?: string[];
  conflicted?: string[];
}

export type SourceState = 'ok' | 'disabled' | 'missing' | 'notRoutes';

export interface SourceCheck {
  state: SourceState;
  port?: number;
  text: string;
}

/** Whether the group's Cribl HTTP Source can receive `send` and hand the events to Routes. */
export function checkCriblHttp(input: RawConf | undefined): SourceCheck {
  if (!input) return { state: 'missing', text: `This Worker Group has no Cribl HTTP Source named ${CRIBL_HTTP_ID}, so send has nowhere to deliver. Add one in Stream (Data > Sources > Cribl HTTP, port 10200).` };
  const port = typeof input.port === 'number' ? input.port : undefined;
  const at = port ? ` (port ${port})` : '';
  if (input.disabled === true) return { state: 'disabled', port, text: `The Cribl HTTP Source ${CRIBL_HTTP_ID}${at} is turned off, so events sent to this group are refused.` };
  if (input.sendToRoutes === false) return { state: 'notRoutes', port, text: `The Cribl HTTP Source ${CRIBL_HTTP_ID}${at} uses QuickConnect, so its events skip Routes and the app's Route would never see them. Switch it to Send to Routes, or choose "I'll set up Stream myself".` };
  return { state: 'ok', port, text: `Cribl HTTP Source ${CRIBL_HTTP_ID} is on${at} and sends to Routes.` };
}

/** Destinations a user can route to: not the `default` alias, not Output Routers, not our own. */
export function pickableOutputs(outputs: RawConf[]): Array<{ id: string; type: string; format?: ObjectFormat }> {
  return outputs
    .filter((o) => typeof o.id === 'string' && o.type !== 'default' && o.type !== 'router' && (!String(o.id).startsWith(ROUTE_PREFIX) || String(o.id).startsWith(LAKE_OUTPUT_PREFIX)))
    .map((o) => {
      const format = objectStoreFormat(o);
      return { id: String(o.id), type: String(o.type ?? ''), ...(format ? { format } : {}) };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Object-store Destinations a federated Search dataset can read (S3, Azure Blob, GCS and S3-compatible stores). */
export const OBJECT_STORE_TYPES: Record<string, string> = {
  s3: 'Amazon S3',
  azure_blob: 'Azure Blob Storage',
  google_cloud_storage: 'Google Cloud Storage',
  minio: 'MinIO',
  exabeam: 'Exabeam',
  cribl_s3: 'S3',
};

export type ObjectFormat = 'json' | 'raw' | 'parquet';

export const OBJECT_FORMAT_LABEL: Record<ObjectFormat, string> = { json: 'JSON', raw: 'Raw', parquet: 'Parquet' };

/** The data format an object-store Destination writes (Stream's default is JSON); undefined for other types. */
export function objectStoreFormat(o: RawConf): ObjectFormat | undefined {
  if (!OBJECT_STORE_TYPES[String(o.type ?? '')]) return undefined;
  const f = String(o.format ?? 'json').toLowerCase();
  return f === 'raw' || f === 'parquet' ? f : 'json';
}

/**
 * The app never edits your Destinations, so the format that lands in S3, Blob or GCS is the Destination's own. This says
 * what each picked one writes and, when it isn't what you want, where to change it in Stream.
 */
export function objectFormatText(group: string, outs: Array<{ id: string; type: string; format?: ObjectFormat }>, want?: ObjectFormat): string {
  const list = outs.map((o) => `${o.id} (${OBJECT_STORE_TYPES[o.type] ?? o.type}) writes ${OBJECT_FORMAT_LABEL[o.format ?? 'json']}`).join('; ');
  const off = want ? outs.filter((o) => (o.format ?? 'json') !== want) : [];
  const change = off.length
    ? ` To land ${OBJECT_FORMAT_LABEL[want!]}, change ${off.map((o) => o.id).join(', ')} in Stream (Worker Group ${group} > Data > Destinations > the Destination > General Settings > Data format), then commit and deploy. That changes it for everything that sends there, so you may prefer a separate Destination for this run.`
    : '';
  return `${list}. The format is set on each Destination in Stream, and the app doesn't change it. Parquet suits federated searches (a v2 Search dataset reads Parquet and NDJSON); Raw keeps only _raw.${change}`;
}

export function routeFilter(marker: string): string {
  return `__inputId=='${CRIBL_HTTP_INPUT}' && ${MARKER_FIELD}=='${marker}'`;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_');

/** The sends of a run that carry a marker (routing set), keyed 'send' (direct) or the destination id. */
export function routedTargets(config: Pick<RunConfig, 'delivery' | 'send' | 'lake'>): Array<{ key: string; send: SendTarget }> {
  const out: Array<{ key: string; send: SendTarget }> = [];
  if (config.delivery === 'direct' && config.send?.routing) out.push({ key: 'send', send: config.send });
  if (config.delivery === 'lake') {
    for (const d of config.lake?.destinations ?? []) if (d.kind === 'stream' && d.send?.routing) out.push({ key: d.id, send: d.send });
  }
  return out;
}

/** Setup records for every target in route mode. */
export function plannedSetups(runId: string, config: Pick<RunConfig, 'delivery' | 'send' | 'lake'>): StreamSetup[] {
  return routedTargets(config)
    .filter((t) => t.send.routing?.mode === 'route' && t.send.group !== CUSTOM_URL_GROUP)
    .map(({ key, send }) => setupFor(runId, key, send));
}

/** The setup record for one routed target (also New run's preview of the Route it will add). */
export function setupFor(runId: string, key: string, send: SendTarget): StreamSetup {
  const r = send.routing!;
  const group = send.group || 'default';
  const shared = !!r.reuse;
  const marker = targetMarker(send, runId, key);
  const id = shared ? `${ROUTE_PREFIX}${marker}` : `${ROUTE_PREFIX}${safe(runId)}_${safe(key)}`;
  const outputs = shared ? [...r.outputs].sort() : [...r.outputs];
  return {
    key,
    group,
    marker,
    routeId: id,
    routerId: outputs.length > 1 ? id : undefined,
    outputs,
    ...(shared ? { shared: true } : {}),
    ...(r.pipeline && r.pipeline !== PASSTHRU ? { pipeline: r.pipeline } : {}),
    ...(r.lakeOutputs?.length ? { lakeOutputs: r.lakeOutputs.map((l) => ({ ...l })) } : {}),
    state: 'pending',
    cleanup: 'pending',
  };
}

/** The Pipeline a setup's Route uses (passthru unless the run chose another). */
export const pipelineOf = (s: Pick<StreamSetup, 'pipeline'>): string => s.pipeline || PASSTHRU;

/** The Route for one setup: through its Pipeline (passthru by default), at the top, only this run's events. */
export function buildRoute(s: StreamSetup, runName: string): RawConf {
  if (s.shared) {
    return {
      id: s.routeId,
      name: `Search Splitter: reusable route to ${s.outputs.join(', ')}`.slice(0, 120),
      filter: routeFilter(s.marker),
      pipeline: pipelineOf(s),
      output: s.routerId ?? s.outputs[0],
      final: true,
      disabled: false,
      description: `Added by the Search Splitter app as a reusable Route: every run that routes to ${s.outputs.join(', ')} in this group sends its events (${MARKER_FIELD}=${s.marker}) here${pipelineOf(s) === PASSTHRU ? ' unchanged' : ` through Pipeline ${pipelineOf(s)}`}. Kept between runs; remove it in Stream when no longer needed.`,
    };
  }
  return {
    id: s.routeId,
    name: `Search Splitter: ${runName}`.slice(0, 120),
    filter: routeFilter(s.marker),
    pipeline: pipelineOf(s),
    output: s.routerId ?? s.outputs[0],
    final: true,
    disabled: false,
    description: `Added by the Search Splitter app for one run. Sends its events (${MARKER_FIELD}=${s.marker})${pipelineOf(s) === PASSTHRU ? ' unchanged' : ` through Pipeline ${pipelineOf(s)}`} to ${s.outputs.join(', ')}. Removed or disabled when the run ends.`,
  };
}

/** Output Router for more than one Destination: every rule matches, all but the last let the event
 * continue, so each Destination gets every event. */
export function buildRouter(s: StreamSetup): RawConf {
  return {
    id: s.routerId,
    type: 'router',
    description: `Added by the Search Splitter app for one run: copies its events to ${s.outputs.join(', ')}.`,
    rules: s.outputs.map((o, i) => ({ filter: 'true', output: o, final: i === s.outputs.length - 1, description: `Search Splitter → ${o}` })),
  };
}

/** The table with the Route at the top (replacing an earlier copy of it). Nothing else changes. */
export function withRoute(table: RoutesTable, route: RawConf): RoutesTable {
  assertAppId(route.id, 'route');
  return { ...table, routes: [route, ...table.routes.filter((r) => r.id !== route.id)] };
}

/** The table without the Route, or with it disabled. Only our own id is touched. */
export function withoutRoute(table: RoutesTable, routeId: string, mode: 'remove' | 'disable'): RoutesTable {
  assertAppId(routeId, 'route');
  return {
    ...table,
    routes: mode === 'remove' ? table.routes.filter((r) => r.id !== routeId) : table.routes.map((r) => (r.id === routeId ? { ...r, disabled: true } : r)),
  };
}

/** The table already holds this Route, enabled, with the same filter, pipeline, output and final. */
export function routeInPlace(table: RoutesTable, route: RawConf): boolean {
  const r = table.routes.find((x) => x.id === route.id);
  return !!r && r.disabled !== true && r.filter === route.filter && r.pipeline === route.pipeline && r.output === route.output && (r.final ?? true) === route.final;
}

/** The Destinations already hold this Output Router with the same rules (outputs and final flags). */
export function routerInPlace(outputs: RawConf[], router: RawConf): boolean {
  const o = outputs.find((x) => x.id === router.id);
  if (!o || o.type !== 'router' || !Array.isArray(o.rules)) return false;
  const want = router.rules as Array<{ output: string; final: boolean; filter: string }>;
  const have = o.rules as Array<{ output?: string; final?: boolean; filter?: string }>;
  return have.length === want.length && want.every((w, i) => have[i].output === w.output && (have[i].final ?? true) === w.final && have[i].filter === w.filter);
}

export function hasRoute(table: RoutesTable, routeId: string, enabled = true): boolean {
  return table.routes.some((r) => r.id === routeId && (!enabled || r.disabled !== true));
}

/** Config files a setup or cleanup changes, relative to the config root (for a selective commit). */
export function configFiles(group: string, opts: { router?: boolean; input?: boolean }): string[] {
  const dir = `groups/${group}/local/cribl`;
  // Cribl keeps the Routing table in pipelines/route.yml (there is no routes.yml; committing that
  // path fails with git's "pathspec … did not match any files").
  return [`${dir}/pipelines/route.yml`, ...(opts.router ? [`${dir}/outputs.yml`] : []), ...(opts.input ? [`${dir}/inputs.yml`] : [])];
}

function statusPaths(st: GitStatus): string[] {
  const renamed = (st.renamed ?? []).flatMap((r) => (typeof r === 'string' ? [r] : [r.from, r.to].filter((x): x is string => !!x)));
  return [...(st.modified ?? []), ...(st.created ?? []), ...(st.deleted ?? []), ...(st.not_added ?? []), ...(st.staged ?? []), ...(st.conflicted ?? []), ...renamed];
}

/** Files we would commit that already hold someone's uncommitted changes. Committing them would
 * publish those changes too, so setup and cleanup stop instead. */
export function pendingConflicts(st: GitStatus | undefined, files: string[]): string[] {
  if (!st) return [];
  const pending = new Set(statusPaths(st));
  return files.filter((f) => pending.has(f));
}

/** Every path the status reports as uncommitted. */
export function uncommittedPaths(st: GitStatus | undefined): Set<string> {
  return new Set(st ? statusPaths(st) : []);
}

/**
 * Other people's committed but undeployed changes in a group: the group's files that changed since
 * the version it runs (`/version/files?commit=<deployed>`), minus anything still uncommitted
 * (whether or not that endpoint counts the working tree). Deploying any new commit makes these live.
 */
export function undeployedChanges(group: string, changedSinceDeployed: string[] | undefined, st: GitStatus | undefined): string[] {
  if (!changedSinceDeployed) return [];
  const pending = uncommittedPaths(st);
  const dir = `groups/${group}/`;
  return [...new Set(changedSinceDeployed)].filter((f) => f.startsWith(dir) && !pending.has(f)).sort();
}

/** Short names for a list of config files, e.g. "pipelines/route.yml, outputs.yml". */
export function shortFiles(files: string[], group?: string): string {
  return files.map((f) => (group ? f.replace(`groups/${group}/local/cribl/`, '') : f.replace(/^groups\/[^/]+\/local\/cribl\//, ''))).join(', ');
}

/** What a pre-flight check of a group found (New run, list_stream_destinations). */
export interface Preflight {
  /** The group's own files with uncommitted edits (by anyone). */
  uncommitted: string[];
  /** Committed, undeployed changes that a deploy would make live too. */
  undeployed: string[];
  /** The version the group runs. */
  deployed?: string;
}

/** Reads a group's pre-flight state (read-only): uncommitted files, and committed files a deploy would publish. */
export async function readPreflight(
  api: { versionStatus(g: string): Promise<GitStatus | undefined>; groupConfigVersion(g: string): Promise<string | undefined>; filesChangedSince(g: string, c: string): Promise<string[] | undefined> },
  group: string,
): Promise<Preflight> {
  const [status, deployed] = await Promise.all([api.versionStatus(group), api.groupConfigVersion(group)]);
  const changed = deployed ? await api.filesChangedSince(group, deployed).catch(() => undefined) : undefined;
  const dir = `groups/${group}/`;
  return { uncommitted: [...uncommittedPaths(status)].filter((f) => f.startsWith(dir)).sort(), undeployed: undeployedChanges(group, changed, status), deployed };
}

/** Pre-flight advice for one routed target: what the user will commit and deploy, and what else that publishes. */
export function preflightAdvice(p: Preflight, s: Pick<StreamSetup, 'group' | 'routerId' | 'lakeOutputs'>, r: StreamRouting): { level: 'ok' | 'warning' | 'danger'; text: string } {
  const files = configFiles(s.group, { router: touchesOutputs(s), input: !!r.enableSource });
  const blocked = p.uncommitted.filter((f) => files.includes(f));
  const hold = `The run adds what it needs and then waits on hold: in Stream, commit ${shortFiles(files)} and deploy ${s.group}, and the chunks start by themselves once ${s.group} runs that version.`;
  const notes = [
    blocked.length ? `${shortFiles(blocked)} already ${blocked.length === 1 ? 'has' : 'have'} someone else's uncommitted edits, so your commit includes them too; check them in Stream first.` : '',
    p.undeployed.length ? `${s.group} also has committed changes that aren't deployed yet (${shortFiles(p.undeployed, s.group)}); your deploy makes them live too.` : '',
  ].filter(Boolean);
  return { level: notes.length ? 'warning' : 'ok', text: [hold, ...notes].join(' ') };
}

/** Routing problems for one send target (the same rules validateSendTarget applies). */
export function validateRouting(r: StreamRouting | undefined, target: SendTarget): string | undefined {
  if (!r || r.mode === 'manual') return undefined;
  return validateSendTarget({ ...target, routing: r });
}

/** Plain-language lines describing what route mode changes in Stream (the agent's confirmation). */
export function routingSummary(setups: StreamSetup[], routingFor: (s: StreamSetup) => StreamRouting | undefined): string[] {
  return planStreamChanges(setups, routingFor).flatMap((p) => describeStreamChanges(p).map((l) => `Worker Group ${p.group}: ${l}`));
}

export function cleanupLabel(mode: StreamRouting['cleanup']): string {
  return mode === 'remove' ? 'removed' : mode === 'disable' ? 'disabled' : 'kept';
}

/** Routing for a stream destination of a Lake cache run (helper for UI and agent spec). */
export function destinationRouting(d: CacheDestination): StreamRouting | undefined {
  return d.kind === 'stream' ? d.send?.routing : undefined;
}

/** Everything a routed run will change in one Worker Group, before it starts (Start confirm, plan_run). */
export interface StreamChangePlan {
  key: string;
  group: string;
  /** The run's Route: added at the top of the Routing table, matching only the run's events. */
  route: { id: string; to: string; pipeline: string; filter: string; reusable: boolean };
  /** An Output Router copying the events to several Destinations. */
  router?: { id: string; outputs: string[] };
  /** Lake datasets created first, when they don't exist yet. */
  createDatasets: Array<{ id: string; retentionDays: number }>;
  /** Cribl Lake Destinations added (cleanup removes the ones the run added, when it removes). */
  lakeDestinations: Array<{ id: string; dataset: string }>;
  /** The Cribl HTTP Source is turned on if it is off. */
  enableSource: boolean;
  /** The files to commit (Review, commit and deploy on the run page, or in Stream). */
  commitFiles: string[];
  /** What happens to the Route when the run ends. */
  afterRun: 'removed' | 'disabled' | 'kept' | 'reused';
}

/** The structured preview of a run's Stream changes, one entry per routed Worker Group target. */
export function planStreamChanges(setups: StreamSetup[], routingFor: (s: StreamSetup) => StreamRouting | undefined): StreamChangePlan[] {
  return setups.map((s) => {
    const r = routingFor(s);
    const enable = !!r?.enableSource;
    return {
      key: s.key,
      group: s.group,
      route: { id: s.routeId, to: s.routerId ?? s.outputs[0], pipeline: pipelineOf(s), filter: routeFilter(s.marker), reusable: !!s.shared },
      ...(s.routerId ? { router: { id: s.routerId, outputs: [...s.outputs] } } : {}),
      createDatasets: (s.lakeOutputs ?? []).filter((l) => l.create).map((l) => ({ id: l.datasetId, retentionDays: l.create!.retentionDays })),
      lakeDestinations: (s.lakeOutputs ?? []).map((l) => ({ id: lakeOutputId(l.datasetId), dataset: l.datasetId })),
      enableSource: enable,
      commitFiles: configFiles(s.group, { router: touchesOutputs(s), input: enable }),
      afterRun: s.shared ? 'reused' : (cleanupLabel(r?.cleanup ?? 'remove') as StreamChangePlan['afterRun']),
    };
  });
}

/** One plain line per change, for the Start confirm's list and for the agent. */
export function describeStreamChanges(p: StreamChangePlan): string[] {
  const files = shortFiles(p.commitFiles);
  return [
    `${p.route.reusable ? 'Uses the reusable Route' : 'Adds Route'} ${p.route.id} at the top of the Routing table: ${p.route.pipeline === PASSTHRU ? 'passthru (events unchanged)' : `through Pipeline ${p.route.pipeline}`}, only events where ${p.route.filter}, to ${p.router ? `Output Router ${p.router.id}` : `Destination ${p.route.to}`}.${p.route.reusable ? ' If it is already in place, nothing changes and nothing is deployed.' : ''}`,
    ...(p.router ? [`Adds Output Router ${p.router.id}, copying every event to ${p.router.outputs.join(', ')}.`] : []),
    ...p.createDatasets.map((d) => `Creates Lake dataset ${d.id} (${d.retentionDays} days retention) if it doesn't exist.`),
    ...p.lakeDestinations.map((d) => `Adds Cribl Lake Destination ${d.id}, writing to Lake dataset ${d.dataset}, if it isn't there yet.`),
    ...(p.enableSource ? [`Turns on the Cribl HTTP Source ${CRIBL_HTTP_ID} if it is off.`] : []),
    `Then the run is on hold until ${files} in ${p.group} ${files.includes(',') ? 'are' : 'is'} committed and deployed: Review, commit and deploy on the run page (you see the diff first), or in Stream. The run starts sending by itself once ${p.group} runs that version.`,
    p.afterRun === 'reused'
      ? 'The Route stays after the run for later runs to the same Destinations.'
      : p.afterRun === 'removed'
        ? `When the run ends, the app removes what it added (the Route${p.router ? ', the Output Router' : ''}${p.lakeDestinations.length ? ' and any Lake Destination it created that nothing else uses' : ''}); commit and deploy ${p.group} again to finish.`
        : p.afterRun === 'disabled'
          ? `When the run ends, the app disables the Route; commit and deploy ${p.group} again to finish.`
          : 'When the run ends, everything stays in Stream.',
  ];
}

/** New runs default to the reusable Route (1.3.10): one commit and deploy the first time, none after. */
export const DEFAULT_ROUTING: StreamRouting = { mode: 'route', outputs: [], cleanup: 'remove', reuse: true };

/** Routing loaded from a saved run, template or schedule: unset `reuse` meant a Route just for that run. */
export const loadedRouting = (r: StreamRouting | undefined): StreamRouting => (r ? { ...DEFAULT_ROUTING, reuse: false, ...r } : { ...DEFAULT_ROUTING });
