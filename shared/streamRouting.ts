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

export const CRIBL_HTTP_ID = 'in_cribl_http';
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

/** Routes and Output Routers the app creates start with this; it never changes anything else. */
export const ROUTE_PREFIX = 'search_splitter_';
/** Prefix of the Cribl Lake Destinations the app creates (kept after runs; offered in the picker). */
export const LAKE_OUTPUT_PREFIX = `${ROUTE_PREFIX}lake_`;
export const PASSTHRU = 'passthru';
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
export function pickableOutputs(outputs: RawConf[]): Array<{ id: string; type: string }> {
  return outputs
    .filter((o) => typeof o.id === 'string' && o.type !== 'default' && o.type !== 'router' && (!String(o.id).startsWith(ROUTE_PREFIX) || String(o.id).startsWith(LAKE_OUTPUT_PREFIX)))
    .map((o) => ({ id: String(o.id), type: String(o.type ?? '') }))
    .sort((a, b) => a.id.localeCompare(b.id));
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
    .map(({ key, send }) => {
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
        ...(r.lakeOutputs?.length ? { lakeOutputs: r.lakeOutputs.map((l) => ({ ...l })) } : {}),
        state: 'pending',
        cleanup: 'pending',
      };
    });
}

/** The Route for one setup: passthru, at the top, only this run's events. */
export function buildRoute(s: StreamSetup, runName: string): RawConf {
  if (s.shared) {
    return {
      id: s.routeId,
      name: `Search Splitter: reusable route to ${s.outputs.join(', ')}`.slice(0, 120),
      filter: routeFilter(s.marker),
      pipeline: PASSTHRU,
      output: s.routerId ?? s.outputs[0],
      final: true,
      disabled: false,
      description: `Added by the Search Splitter app as a reusable Route: every run that routes to ${s.outputs.join(', ')} in this group sends its events (${MARKER_FIELD}=${s.marker}) here unchanged. Kept between runs; remove it in Stream when no longer needed.`,
    };
  }
  return {
    id: s.routeId,
    name: `Search Splitter: ${runName}`.slice(0, 120),
    filter: routeFilter(s.marker),
    pipeline: PASSTHRU,
    output: s.routerId ?? s.outputs[0],
    final: true,
    disabled: false,
    description: `Added by the Search Splitter app for one run. Sends its events (${MARKER_FIELD}=${s.marker}) unchanged to ${s.outputs.join(', ')}. Removed or disabled when the run ends.`,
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
  return { ...table, routes: [route, ...table.routes.filter((r) => r.id !== route.id)] };
}

/** The table without the Route, or with it disabled. Only our own id is touched. */
export function withoutRoute(table: RoutesTable, routeId: string, mode: 'remove' | 'disable'): RoutesTable {
  if (!routeId.startsWith(ROUTE_PREFIX)) throw new Error(`Refusing to change route ${routeId}: the app only changes its own routes.`);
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
  return [`${dir}/routes.yml`, ...(opts.router ? [`${dir}/outputs.yml`] : []), ...(opts.input ? [`${dir}/inputs.yml`] : [])];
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

/** Short names for a list of config files, e.g. "routes.yml, pipelines/main/conf.yml". */
export function shortFiles(files: string[], group?: string): string {
  return files.map((f) => (group ? f.replace(`groups/${group}/local/cribl/`, '') : f.split('/').pop())).join(', ');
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

/** Pre-flight advice for one routed target: which files block an auto commit, and what a deploy publishes. */
export function preflightAdvice(p: Preflight, s: Pick<StreamSetup, 'group' | 'routerId' | 'lakeOutputs'>, r: StreamRouting): { level: 'ok' | 'warning' | 'danger'; text: string } {
  const files = configFiles(s.group, { router: touchesOutputs(s), input: !!r.enableSource });
  const blocked = p.uncommitted.filter((f) => files.includes(f));
  if ((r.deploy ?? 'auto') === 'manual') {
    return { level: 'ok', text: `The run adds the Route and waits. In Stream, commit ${shortFiles(files)} and deploy ${s.group}; the chunks start once ${s.group} runs that version.${p.undeployed.length ? ` Note: ${s.group} also has committed changes that aren't deployed yet (${shortFiles(p.undeployed, s.group)}); your deploy makes them live too.` : ''}` };
  }
  if (blocked.length) {
    return { level: 'danger', text: `${s.group} has uncommitted changes in ${shortFiles(blocked)}, the file${blocked.length > 1 ? 's' : ''} the app would commit. The app never commits someone else's edits, so the run would stop. Choose "I'll commit and deploy in Stream", or commit or undo those changes in Stream first.` };
  }
  if (p.undeployed.length) {
    return r.deployOthers
      ? { level: 'warning', text: `${s.group} has committed changes that aren't deployed yet: ${shortFiles(p.undeployed, s.group)}. As you chose, the app's deploy makes them live too.` }
      : { level: 'warning', text: `${s.group} has committed changes that aren't deployed yet: ${shortFiles(p.undeployed, s.group)}. Deploying the Route would make them live too, so the app commits only its own files and then waits for someone to deploy ${s.group} in Stream. Tick "Deploy them too" to let the app deploy.` };
  }
  return { level: 'ok', text: `Nothing else is waiting to deploy in ${s.group}. The app commits only ${shortFiles(files)} and deploys.` };
}

/** Routing problems for one send target (the same rules validateSendTarget applies). */
export function validateRouting(r: StreamRouting | undefined, target: SendTarget): string | undefined {
  if (!r || r.mode === 'manual') return undefined;
  return validateSendTarget({ ...target, routing: r });
}

/** Plain-language lines describing what route mode changes in Stream, for confirmations. */
export function routingSummary(setups: StreamSetup[], routingFor: (s: StreamSetup) => StreamRouting | undefined): string[] {
  return setups.flatMap((s) => {
    const r = routingFor(s);
    const enable = !!r?.enableSource;
    const files = configFiles(s.group, { router: touchesOutputs(s), input: enable }).map((f) => f.split('/').pop()).join(', ');
    const manual = r?.deploy === 'manual';
    const lake = (s.lakeOutputs ?? []).map((l) => `${l.create ? `create Lake dataset ${l.datasetId} (${l.create.retentionDays} days retention, if it doesn't exist) and ` : ''}add Cribl Lake Destination ${lakeOutputId(l.datasetId)} writing to ${l.datasetId}, if it isn't there yet; it stays after the run`);
    const lakeLines = lake.map((l) => `Worker Group ${s.group}: ${l}.`);
    const how = manual
      ? `does not commit or deploy: you commit ${files} and deploy ${s.group} in Stream, and the run waits until ${s.group} runs that version`
      : r?.deployOthers
        ? `commits only ${files} and deploys the group (other committed, undeployed changes in ${s.group} go live too, as you chose)`
        : `commits only ${files} and deploys the group. If ${s.group} has other people's committed changes that aren't deployed yet, it commits only its own files and waits for someone to deploy in Stream instead`;
    if (s.shared) {
      return [
        ...lakeLines,
        `Worker Group ${s.group}: use the reusable Route ${s.routeId} (passthru, only events marked ${MARKER_FIELD}=${s.marker}) ${s.routerId ? `through Output Router ${s.routerId} to ${s.outputs.join(', ')}` : `to Destination ${s.outputs[0]}`}. If it is already in place, nothing in Stream changes and nothing is deployed. If it is missing or was changed, the run adds it at the top of the Routing table${enable ? ', turns on the Cribl HTTP Source if it is off,' : ''} and ${how}. The Route stays for later runs.`,
      ];
    }
    const lines = [
      `Worker Group ${s.group}: add Route ${s.routeId} at the top of the Routing table (passthru, only this run's events) ${s.routerId ? `to a new Output Router ${s.routerId} that copies them to ${s.outputs.join(', ')}` : `to Destination ${s.outputs[0]}`}.`,
    ];
    lines.push(...lakeLines);
    if (enable) lines.push(`Worker Group ${s.group}: turn on the Cribl HTTP Source ${CRIBL_HTTP_ID} if it is off.`);
    lines.push(`Worker Group ${s.group}: the app ${how}.`);
    return lines;
  });
}

export function cleanupLabel(mode: StreamRouting['cleanup']): string {
  return mode === 'remove' ? 'removed' : mode === 'disable' ? 'disabled' : 'kept';
}

/** Routing for a stream destination of a Lake cache run (helper for UI and agent spec). */
export function destinationRouting(d: CacheDestination): StreamRouting | undefined {
  return d.kind === 'stream' ? d.send?.routing : undefined;
}
