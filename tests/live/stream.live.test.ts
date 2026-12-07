// Live Stream routing test against a real Cribl.Cloud workspace.
//
//   Read-only (LIVE=1): reads Worker Group GROUP's pre-flight (version/status, version/files,
//   configVersion), its Pipelines and the Usage Groups, and checks the app's parsers on the real
//   shapes. Changes nothing.
//
//   Writes (LIVE=1 LIVE_STREAM=1): a Direct to Stream run on GROUP (default `default`) that routes
//   to Destination `devnull` through one Route search_splitter_<run>_send. The engine adds the Route
//   and holds the run; the app never commits or deploys, so the test then plays the user: it
//   commits only pipelines/route.yml and DEPLOYS THE GROUP. The run sends a few hundred sample
//   events, cleanup removes the Route, and the test commits and deploys again. Then it checks that
//   the Routing table is exactly as it was.
//   With LIVE_STREAM_LAKE=1 a second run routes to Lake dataset search_splitter_livetest (created with
//   1 day of retention) through the Lake Destination search_splitter_lake_search_splitter_livetest.
//   Both are kept for later runs unless LIVE_CLEANUP_LAKE=1 (then the Destination is deleted,
//   outputs.yml committed and deployed, and the dataset deleted). A Lake Destination the run itself
//   created is removed by its cleanup.
//
//   Same credentials as cribl.live.test.ts: CRIBL_CLIENT_ID, CRIBL_CLIENT_SECRET, CRIBL_ORG,
//   optional CRIBL_WORKSPACE (main), LIVE_DATASET (cribl_search_sample), LIVE_GROUP (default).
import { beforeAll, describe, expect, it } from 'vitest';
import { CriblApi } from '../../shared/api.ts';
import { driveRun } from '../../shared/driver.ts';
import { createRun } from '../../shared/runs.ts';
import { KvStore, RunStore } from '../../shared/store.ts';
import { capacityOf } from '../../shared/stagger.ts';
import { configFiles, readPreflight, uncommittedPaths, withoutRoute } from '../../shared/streamRouting.ts';
import { lakeOutputId } from '../../shared/ids.ts';
import type { Run, StreamRouting } from '../../shared/types.ts';
import { FakeCribl } from '../fakeCribl.ts';
import { config } from '../helpers.ts';

const env: Record<string, string | undefined> = (globalThis as { process?: { env: Record<string, string> } }).process?.env ?? {};
const live = env.LIVE === '1';
const writes = live && env.LIVE_STREAM === '1';
const DATASET = env.LIVE_DATASET ?? 'cribl_search_sample';
const GROUP = env.LIVE_GROUP ?? 'default';
const LAKE_DS = 'search_splitter_livetest';
const log = (...a: unknown[]) => console.log('[live-stream]', ...a);

async function connect() {
  const tokRes = await fetch('https://login.cribl.cloud/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: 'client_credentials', client_id: env.CRIBL_CLIENT_ID, client_secret: env.CRIBL_CLIENT_SECRET, audience: 'https://api.cribl.cloud' }),
  });
  if (!tokRes.ok) throw new Error(`OAuth token request failed: HTTP ${tokRes.status}`);
  const token = (await tokRes.json()).access_token as string;
  const base = `https://${env.CRIBL_WORKSPACE ?? 'main'}-${env.CRIBL_ORG}.cribl.cloud/api/v1`;
  const kv = new FakeCribl(); // in-memory app KV store
  const raw = (url: string, init?: RequestInit) => fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${token}` } });
  const fetchFn = (url: string, init?: RequestInit) => (url.includes('/kvstore') ? kv.fetch(url.replace(base, '/api/v1'), init) : raw(url, init));
  return { base, raw, api: new CriblApi(fetchFn as never, base), store: new RunStore(new KvStore(fetchFn as never, base)) };
}

/** Shape only (keys and types, values elided), so the log shows the real response without data. */
function shape(v: unknown, depth = 0): unknown {
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth + 1), `…${v.length}`] : [];
  if (v && typeof v === 'object') return depth > 4 ? '{…}' : Object.fromEntries(Object.entries(v).slice(0, 12).map(([k, x]) => [k, shape(x, depth + 1)]));
  return typeof v;
}

const routeIds = (t: { routes: { id?: unknown }[] }) => t.routes.map((r) => String(r.id));

type Raw = (url: string, init?: RequestInit) => Promise<Response>;

/** What the user does in Stream (the app never does it): commit only these files and deploy. */
async function userCommitAndDeploy(c: { raw: Raw; base: string }, files: string[], message: string): Promise<string | undefined> {
  const json = { 'content-type': 'application/json' };
  const res = await c.raw(`${c.base}/version/commit`, { method: 'POST', headers: json, body: JSON.stringify({ message, group: GROUP, effective: true, files }) });
  if (!res.ok) throw new Error(`commit: HTTP ${res.status} ${await res.text()}`);
  const commit: string | undefined = (await res.json())?.items?.[0]?.commit;
  if (!commit) return undefined;
  const dep = await c.raw(`${c.base}/products/stream/groups/${encodeURIComponent(GROUP)}/deploy`, { method: 'PATCH', headers: json, body: JSON.stringify({ version: commit }) });
  if (!dep.ok) throw new Error(`deploy: HTTP ${dep.status} ${await dep.text()}`);
  log('user committed and deployed', commit.slice(0, 7), files.join(', '));
  return commit;
}

async function drive(run: Run, deps: { api: CriblApi; store: RunStore; raw: Raw; base: string }, maxMs: number): Promise<Run & { userCommits: string[] }> {
  await deps.store.saveRun(run);
  let r = run;
  const userCommits: string[] = [];
  const t0 = Date.now();
  for (;;) {
    r = (await driveRun(run.id, { ...deps, engine: 'browser' }))!;
    const s = r.streamSetup?.[0];
    // On hold for the user: commit and deploy what the app added.
    if (s?.awaiting === 'commit' && !userCommits.length) {
      const c = await userCommitAndDeploy(deps, configFiles(GROUP, { router: !!s.routerId || !!s.createdOutputs?.length, input: !!s.enabledSource }), `Search Splitter live test: route for ${run.id}`);
      if (c) userCommits.push(c);
    }
    if (r.status !== 'running' && (!s || ['completed', 'failed', 'skipped'].includes(s.cleanup))) {
      if (s?.cleanupUncommitted) {
        const c = await userCommitAndDeploy(deps, configFiles(GROUP, { router: !!s.routerId || !!s.removedOutputs?.length }), `Search Splitter live test: cleanup for ${run.id}`);
        if (c) userCommits.push(c);
      }
      return Object.assign(r, { userCommits });
    }
    if (Date.now() - t0 > maxMs) throw new Error(`still going after ${maxMs / 1000}s: ${r.status} ${JSON.stringify(s)}`);
    await new Promise((res) => setTimeout(res, 5000));
  }
}

describe.skipIf(!live)(`live Stream: Worker Group ${GROUP} (read-only)`, () => {
  it('reads the pre-flight, Pipelines and Usage Group limits in their real shapes', async () => {
    const { api, raw, base } = await connect();
    const status = await api.versionStatus(GROUP);
    const deployed = await api.groupConfigVersion(GROUP);
    log('version/status shape', JSON.stringify(shape(status)));
    log('configVersion', deployed ? `${deployed.slice(0, 7)}…` : deployed);
    expect(typeof deployed).toBe('string');
    if (deployed) {
      const res = await raw(`${base}/m/${GROUP}/version/files?commit=${encodeURIComponent(deployed)}`);
      log('version/files HTTP', res.status, 'shape', JSON.stringify(shape(await res.json().catch(() => undefined))));
      const changed = await api.filesChangedSince(GROUP, deployed);
      log('filesChangedSince parsed', changed === undefined ? 'undefined (unreadable shape)' : `${changed.length} files`);
      expect(changed).toBeDefined();
    }
    const pre = await readPreflight(api, GROUP);
    log('preflight', { uncommitted: pre.uncommitted.length, undeployed: pre.undeployed.length, pendingAll: [...uncommittedPaths(status)].length });
    const pipelines = await api.streamPipelines(GROUP);
    log('pipelines', pipelines.length, pipelines.includes('passthru') ? 'includes passthru' : 'NO passthru');
    expect(pipelines).toContain('passthru');
    const groups = await api.listUsageGroups().catch((e: unknown) => (log('usage groups unreadable', String(e)), undefined));
    if (groups) {
      log('usage group rules', JSON.stringify(groups.map((g) => ({ id: g.id, rules: Object.fromEntries(Object.entries(g.rules ?? {}).map(([k, v]) => [k, v?.limit])) }))));
      log('concurrent-search capacity for the app', capacityOf(groups, ['search-splitter']));
    }
  }, 120_000);
});

/** Routes this test file made (runs lst…, lsl…) that an earlier, interrupted test left behind. */
const LEFTOVER = /^search_splitter_ls[tl][a-z0-9]+_send$/;

/** The commit really holds the Routing table (pipelines/route.yml), not just a commit id. */
async function expectRouteFileIn(api: CriblApi, commit: string | undefined) {
  expect(commit, 'a commit id').toBeTruthy();
  const files = await api.commitFilesOf(GROUP, commit!);
  log('commit', commit!.slice(0, 7), 'files', files.join(', '));
  expect(files.some((f) => f.endsWith('pipelines/route.yml'))).toBe(true);
}

describe.skipIf(!writes)(`live Stream: route to devnull on ${GROUP} (WRITES: the test commits and deploys ${GROUP} as the user)`, () => {
  beforeAll(async () => {
    const c = await connect();
    const { api } = c;
    const table = await api.routesTable(GROUP);
    // An interrupted Lake case can leave its Lake Destination created but uncommitted in outputs.yml.
    const st = await api.versionStatus(GROUP);
    const outputsFile = `groups/${GROUP}/local/cribl/outputs.yml`;
    if (uncommittedPaths(st).has(outputsFile) && (await api.streamOutputs(GROUP)).some((o) => o.id === lakeOutputId(LAKE_DS))) {
      const done = await userCommitAndDeploy(c, [outputsFile], `Search Splitter live test: commit the test Lake Destination ${lakeOutputId(LAKE_DS)} left by an interrupted run`);
      log('committed the leftover test Lake Destination', lakeOutputId(LAKE_DS), done?.slice(0, 7));
    }
    const stale = table.routes.map((r) => String(r.id)).filter((id) => LEFTOVER.test(id));
    if (!stale.length) return;
    await api.saveRoutesTable(GROUP, stale.reduce((t, id) => withoutRoute(t, id, 'remove'), table));
    const commit = await userCommitAndDeploy(c, configFiles(GROUP, {}), `Search Splitter live test: remove leftover test Routes ${stale.join(', ')}`);
    log('removed leftover test Routes', stale.join(', '), 'commit', commit?.slice(0, 7));
  }, 120_000);

  it('adds the Route, delivers, removes it, and leaves the Routing table exactly as it was', async () => {
    const deps = await connect();
    const before = await deps.api.routesTable(GROUP);
    const pre = await readPreflight(deps.api, GROUP);
    if (pre.undeployed.length) log(`${GROUP} has ${pre.undeployed.length} undeployed files from others; the test's deploy makes them live too`);
    const now = Math.floor(Date.now() / 1000);
    const latest = now - (now % 60) - 300;
    const routing: StreamRouting = { mode: 'route', outputs: ['devnull'], cleanup: 'remove' };
    const run = createRun(
      config({ name: 'live stream test', query: `dataset="${DATASET}" | limit 200`, earliest: latest - 3600, latest, chunkSeconds: 1800, chunkLabel: '30 minutes', concurrency: 2, delivery: 'direct', send: { group: GROUP, tee: false, routing }, retries: 1 }),
      'browser', `lst${Date.now().toString(36)}`, Date.now(),
    );
    const r = await drive(run, deps, 10 * 60_000);
    const s = r.streamSetup![0];
    log('run', r.status, 'setup', s.state, 'cleanup', s.cleanup, 'user commits', r.userCommits.map((c) => c.slice(0, 7)).join(', '), s.error ?? '');
    log('chunks', r.chunks.map((c) => `${c.id}:${c.status}:${c.sentCount ?? c.eventCount ?? '?'}`).join(' '));
    for (const l of r.log.filter((x) => x.level !== 'info')) log('log', l.level, l.message);
    expect(s.state).toBe('ready');
    expect(r.status).toBe('completed');
    expect(s.cleanup).toBe('completed');
    // The app itself committed and deployed nothing.
    expect(s.commit).toBeUndefined();
    expect(s.cleanupCommit).toBeUndefined();
    expect(r.log.some((l) => /On hold: added Route/.test(l.message))).toBe(true);
    expect(r.userCommits).toHaveLength(2);
    for (const c of r.userCommits) await expectRouteFileIn(deps.api, c);
    const after = await deps.api.routesTable(GROUP);
    expect(routeIds(after)).toEqual(routeIds(before));
    expect(JSON.stringify(after.routes)).toBe(JSON.stringify(before.routes));
  }, 16 * 60_000);

  it.skipIf(env.LIVE_STREAM_LAKE !== '1')('routes into a new Lake dataset through the Lake Destination it creates', async () => {
    const deps = await connect();
    const before = await deps.api.routesTable(GROUP);
    const now = Math.floor(Date.now() / 1000);
    const latest = now - (now % 60) - 300;
    const routing: StreamRouting = { mode: 'route', outputs: [lakeOutputId(LAKE_DS)], lakeOutputs: [{ datasetId: LAKE_DS, create: { retentionDays: 1 } }], cleanup: 'remove' };
    const run = createRun(
      config({ name: 'live lake route test', query: `dataset="${DATASET}" | limit 100`, earliest: latest - 1800, latest, chunkSeconds: 1800, chunkLabel: '30 minutes', concurrency: 1, delivery: 'direct', send: { group: GROUP, tee: false, routing }, retries: 1 }),
      'browser', `lsl${Date.now().toString(36)}`, Date.now(),
    );
    const r = await drive(run, deps, 10 * 60_000);
    const s = r.streamSetup![0];
    log('lake run', r.status, s.state, s.cleanup, s.error ?? '');
    expect(r.status).toBe('completed');
    expect(s.commit).toBeUndefined();
    await expectRouteFileIn(deps.api, r.userCommits[0]);
    // A Lake Destination this run created is removed by its cleanup; one that was already there stays.
    const outputs = await deps.api.streamOutputs(GROUP);
    expect(outputs.some((o) => o.id === lakeOutputId(LAKE_DS))).toBe(!s.createdOutputs?.length);
    expect(routeIds(await deps.api.routesTable(GROUP))).toEqual(routeIds(before));
    if (env.LIVE_CLEANUP_LAKE === '1') {
      await deps.api.deleteStreamOutput(GROUP, lakeOutputId(LAKE_DS));
      await userCommitAndDeploy(deps, [`groups/${GROUP}/local/cribl/outputs.yml`], 'Search Splitter live test: remove the test Lake Destination');
      await deps.api.deleteDataset('default', LAKE_DS).catch((e: unknown) => log('dataset delete', String(e)));
      log('removed', lakeOutputId(LAKE_DS), 'and', LAKE_DS);
    } else log('kept', lakeOutputId(LAKE_DS), 'and dataset', LAKE_DS, '(LIVE_CLEANUP_LAKE=1 removes them)');
  }, 16 * 60_000);
});
