import { describe, expect, it } from 'vitest';
import { CriblApi, filePaths, gitDate, sameCommit } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { applyCommand } from '../shared/engine.ts';
import { chunkQuery, sharedRouteKey } from '../shared/query.ts';
import { deliveryQuery } from '../shared/deliver.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, needsEngine, RunStore } from '../shared/store.ts';
import {
  DEFAULT_ROUTING, loadedRouting, buildRoute, buildRouter, checkCriblHttp, planStreamChanges, preflightAdvice, routeInPlace, routerInPlace, undeployedChanges, configFiles, pendingConflicts, pickableOutputs, plannedSetups, routeFilter, routingSummary, validateRouting, withoutRoute, withRoute,
} from '../shared/streamRouting.ts';
import type { Run, RunConfig, SendTarget, StreamRouting } from '../shared/types.ts';
import { FakeCribl, GUARD_VIOLATIONS, newStreamGroup } from './fakeCribl.ts';
import { config } from './helpers.ts';

const routing = (over: Partial<StreamRouting> = {}): StreamRouting => ({ mode: 'route', outputs: ['splunk_hec'], cleanup: 'remove', ...over });
const direct = (r?: StreamRouting, group = 'default'): Partial<RunConfig> => ({ delivery: 'direct', send: { group, tee: false, routing: r } });

function setup(cfg: Partial<RunConfig>) {
  const cribl = new FakeCribl();
  const f = (u: string, i?: RequestInit) => cribl.fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const run = createRun(config(cfg), 'backend', 'r1', clock);
  const drive = () => driveRun('r1', { api, store, engine: 'backend', now });
  /** A person in Stream: commits the run's config files that are pending in the group, then deploys
   * the group's newest commit. (The app never commits or deploys.) */
  const user = (group = 'default', deploy = true) => {
    const commit = cribl.userCommitAndDeploy(group, configFiles(group, { router: true, input: true }), 'by hand in Stream', false);
    const latest = cribl.stream.get(group)!.commits.at(-1)?.commit;
    if (deploy && latest && cribl.stream.get(group)!.deployed !== latest) cribl.userDeploy(group, latest);
    return commit;
  };
  /** Drives the run until pred holds. With autoUser (default), a run on hold gets its commit and deploy. */
  const until = async (pred: (r: Run) => boolean, stepMs = 5_000, max = 300, autoUser = true) => {
    let r: Run | undefined;
    for (let i = 0; i < max; i++) {
      r = await drive();
      if (r && pred(r)) return r;
      if (autoUser) for (const s of r?.streamSetup ?? []) if (s.awaiting && s.state === 'pending') user(s.group);
      clock += stepMs;
    }
    throw new Error(`condition not met; last status ${r?.status}`);
  };
  const g = cribl.stream.get('default')!;
  return { cribl, api, store, run, drive, until, user, g, advance: (ms: number) => (clock += ms), now };
}

describe('stream routing: pure planning', () => {
  it('checks the Cribl HTTP Source: on, off, missing, QuickConnect', () => {
    expect(checkCriblHttp({ id: 'in_cribl_http', port: 10200, disabled: false, sendToRoutes: true })).toMatchObject({ state: 'ok', port: 10200 });
    expect(checkCriblHttp({ id: 'in_cribl_http', port: 10200, disabled: true }).state).toBe('disabled');
    expect(checkCriblHttp(undefined).state).toBe('missing');
    expect(checkCriblHttp({ id: 'in_cribl_http', port: 10200, sendToRoutes: false }).text).toMatch(/QuickConnect/);
  });

  it('offers real Destinations only (not the default alias, routers or our own)', () => {
    expect(pickableOutputs([{ id: 'default', type: 'default' }, { id: 'r', type: 'router' }, { id: 'search_splitter_x', type: 'router' }, { id: 'devnull', type: 'devnull' }, { id: 'hec', type: 'splunk_hec' }]).map((o) => o.id)).toEqual(['devnull', 'hec']);
  });

  it('one Destination: a passthru Route straight to it; several: through one Output Router', () => {
    const [one] = plannedSetups('r1', config(direct(routing())));
    expect(one).toMatchObject({ key: 'send', routeId: 'search_splitter_r1_send', marker: 'r1_send', routerId: undefined });
    expect(buildRoute(one, 'x')).toMatchObject({ pipeline: 'passthru', output: 'splunk_hec', final: true, filter: "__inputId=='cribl_http:in_cribl_http' && sc_route=='r1_send'" });
    const [many] = plannedSetups('r1', config(direct(routing({ outputs: ['splunk_hec', 's3_archive', 'devnull'] }))));
    expect(buildRoute(many, 'x').output).toBe('search_splitter_r1_send');
    const router = buildRouter(many);
    expect(router).toMatchObject({ type: 'router', id: 'search_splitter_r1_send' });
    expect((router.rules as Array<{ output: string; final: boolean }>).map((r) => [r.output, r.final])).toEqual([['splunk_hec', false], ['s3_archive', false], ['devnull', true]]);
  });

  it('manual mode and custom URLs plan nothing in Stream', () => {
    expect(plannedSetups('r1', config(direct(routing({ mode: 'manual', outputs: [] }))))).toEqual([]);
    expect(plannedSetups('r1', config({ delivery: 'direct', send: { group: '__url__', url: 'https://x:10200', tee: false, routing: routing() } }))).toEqual([]);
    expect(validateRouting(routing(), { group: '__url__', url: 'https://x:10200', tee: false })).toMatch(/Worker Group/);
    expect(validateRouting(routing({ outputs: [] }), { group: 'default', tee: false })).toMatch(/at least one/);
  });

  it('adds the Route at the top and leaves every other route, group and comment as it was', () => {
    const t = newStreamGroup().routes;
    const before = JSON.stringify(t);
    const route = { id: 'search_splitter_r1_send', name: 'x' };
    const next = withRoute(t, route);
    expect(next.routes[0]).toBe(route);
    expect(JSON.stringify({ ...next, routes: next.routes.slice(1) })).toBe(before);
    expect(withRoute(next, { ...route, name: 'y' }).routes.filter((r) => r.id === route.id)).toHaveLength(1);
    expect(JSON.stringify(withoutRoute(next, route.id, 'remove'))).toBe(before);
    expect(withoutRoute(next, route.id, 'disable').routes[0]).toMatchObject({ id: route.id, disabled: true });
    expect(() => withoutRoute(next, 'default', 'remove')).toThrow(/only changes its own/);
  });

  it('flags only the files it would commit that hold someone else’s changes', () => {
    const files = configFiles('default', { router: true });
    expect(files).toEqual(['groups/default/local/cribl/pipelines/route.yml', 'groups/default/local/cribl/outputs.yml']);
    expect(pendingConflicts({ modified: ['groups/default/local/cribl/pipelines/x/conf.yml'] }, files)).toEqual([]);
    expect(pendingConflicts({ modified: ['groups/default/local/cribl/pipelines/route.yml'] }, files)).toEqual(['groups/default/local/cribl/pipelines/route.yml']);
  });

  it('marks routed sends with sc_route, in chunks and in Lake deliveries', () => {
    expect(chunkQuery(config(direct(routing())), 'r1')).toMatch(/\| extend sc_route="r1_send" \| send$/);
    expect(chunkQuery(config(direct(routing({ mode: 'manual', outputs: [] }))), 'r1')).toMatch(/sc_route="r1_send" \| send$/);
    expect(chunkQuery(config(direct()), 'r1')).not.toMatch(/sc_route/);
    const send: SendTarget = { group: 'default', tee: false, routing: routing() };
    const q = deliveryQuery('cache', 'r1', { dest: 'd2', n: 1, tags: ['t'], earliest: 0, latest: 1, status: 'pending', tries: 0 }, { id: 'd2', kind: 'stream', send });
    expect(q).toMatch(/project-away sc_run, sc_try \| extend sc_route="r1_d2" \| send$/);
    expect(routeFilter('r1_d2')).toBe("__inputId=='cribl_http:in_cribl_http' && sc_route=='r1_d2'");
  });

  it('plans the Stream changes as data, for the Start confirm and the agent', () => {
    const [s] = plannedSetups('r1', config(direct(routing({ outputs: ['a', 'b'], lakeOutputs: [{ datasetId: 'web', create: { retentionDays: 7 } }] }))));
    expect(planStreamChanges([s], () => ({ mode: 'route', outputs: ['a', 'b'], cleanup: 'disable' }))).toEqual([{
      key: 'send',
      group: 'default',
      route: { id: 'search_splitter_r1_send', to: 'search_splitter_r1_send', pipeline: 'passthru', filter: "__inputId=='cribl_http:in_cribl_http' && sc_route=='r1_send'", reusable: false },
      router: { id: 'search_splitter_r1_send', outputs: ['a', 'b'] },
      createDatasets: [{ id: 'web', retentionDays: 7 }],
      lakeDestinations: [{ id: 'search_splitter_lake_web', dataset: 'web' }],
      enableSource: false,
      commitFiles: ['groups/default/local/cribl/pipelines/route.yml', 'groups/default/local/cribl/outputs.yml'],
      afterRun: 'disabled',
    }]);
  });

  it('summarizes exactly what changes, for the Start confirmation', () => {
    const setups = plannedSetups('r1', config(direct(routing({ outputs: ['a', 'b'] }))));
    const lines = routingSummary(setups, () => ({ mode: 'route', outputs: ['a', 'b'], cleanup: 'remove', enableSource: true }));
    expect(lines.join('\n')).toMatch(/Route search_splitter_r1_send/);
    expect(lines.join('\n')).toMatch(/Adds Output Router search_splitter_r1_send, copying every event to a, b/);
    expect(lines.join('\n')).toMatch(/on hold until pipelines\/route.yml, outputs.yml, inputs.yml in default are committed and deployed: Review, commit and deploy on the run page/);
    expect(lines.join('\n')).toMatch(/Turns on the Cribl HTTP Source in_cribl_http/);
    expect(lines.join('\n')).toMatch(/When the run ends, the app removes what it added \(the Route, the Output Router\); commit and deploy default again/);
  });
});

describe('stream routing: engine', () => {
  it('adds the Route and holds: no chunk sends until the user commits and deploys; cleanup removes it and asks again', async () => {
    const t = setup(direct(routing({ outputs: ['splunk_hec', 's3_archive'] })));
    t.g.pending.add('groups/default/local/cribl/pipelines/main/conf.yml'); // someone else's edit elsewhere
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'commit', commitFiles: ['groups/default/local/cribl/pipelines/route.yml', 'groups/default/local/cribl/outputs.yml'] });
    expect(r!.log.some((l) => l.level === 'warn' && /^On hold: added Route search_splitter_r1_send .*commit pipelines\/route.yml, outputs.yml in Worker Group default and deploy it/.test(l.message))).toBe(true);
    expect(t.g.routes.routes[0]).toMatchObject({ id: 'search_splitter_r1_send', output: 'search_splitter_r1_send', pipeline: 'passthru' });
    expect(t.g.outputs.get('search_splitter_r1_send')).toMatchObject({ type: 'router' });
    expect(t.g.commits).toHaveLength(0);
    expect(t.g.deploys).toHaveLength(0);
    // Still on hold 30 s later: nothing committed, no chunk started.
    t.advance(30_000);
    r = await t.drive();
    expect(r!.streamSetup![0].awaiting).toBe('commit');
    expect(t.cribl.calls.some((c) => c.startsWith('POST /m/default_search/search/jobs'))).toBe(false);
    // The user commits the run's files (not the other edit) and deploys, in Stream.
    t.user();
    expect(t.g.commits[0].files).toEqual(['groups/default/local/cribl/pipelines/route.yml', 'groups/default/local/cribl/outputs.yml']);
    expect(t.g.pending.has('groups/default/local/cribl/pipelines/main/conf.yml')).toBe(true);
    t.advance(30_000);
    r = await t.drive();
    expect(r!.streamSetup![0].state).toBe('ready');
    expect(r!.streamSetup![0].awaiting).toBeUndefined();

    const done = await t.until((x) => x.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.streamSetup![0]).toMatchObject({ cleanup: 'completed', written: false, cleanupUncommitted: true, commitFiles: ['groups/default/local/cribl/pipelines/route.yml', 'groups/default/local/cribl/outputs.yml'] });
    expect(done.log.some((l) => /^Removed Route search_splitter_r1_send, Output Router search_splitter_r1_send in Worker Group default\. To finish, commit pipelines\/route.yml, outputs.yml/.test(l.message))).toBe(true);
    expect(t.g.routes.routes.map((x) => x.id)).toEqual(['r_fw', 'default']);
    expect(t.g.outputs.has('search_splitter_r1_send')).toBe(false);
    expect(t.g.commits).toHaveLength(1);
    // It keeps checking for the commit and deploy that make the cleanup live.
    expect(needsEngine(done)).toBe(true);
    expect(done.streamSetup![0].cleanupBaseVersion).toBeTruthy();
    t.advance(30_000);
    expect((await t.drive())!.streamSetup![0].cleanupUncommitted).toBe(true);
    // The app never called Stream's commit or deploy endpoints.
    expect(t.cribl.calls.some((c) => /\/version\/commit|\/deploy\b/.test(c))).toBe(false);
    t.user();
    expect(t.g.commits).toHaveLength(2);
    t.advance(30_000);
    const live = (await t.drive())!;
    expect(live.streamSetup![0]).toMatchObject({ cleanup: 'completed', cleanupLiveAt: expect.any(Number) });
    expect(live.streamSetup![0].cleanupUncommitted).toBeUndefined();
    expect(live.log.at(-1)!.message).toMatch(/^Cleanup is live in Stream: Route search_splitter_r1_send, Output Router search_splitter_r1_send are gone in Worker Group default \(version \w{7}\)\.$/);
    expect(needsEngine(live)).toBe(false);
  });

  it('cleanup not committed: checks for a day, then stops; Check again picks it up', async () => {
    const t = setup(direct(routing()));
    await t.store.saveRun(t.run);
    const done = await t.until((x) => x.status !== 'running');
    expect(done.streamSetup![0].cleanupUncommitted).toBe(true);
    expect(needsEngine(done)).toBe(true);
    t.advance(24 * 3600_000);
    const stopped = (await t.drive())!;
    expect(stopped.log.at(-1)!.message).toMatch(/^Stopped checking Worker Group default .* Check again/);
    expect(stopped.streamSetup![0].cleanupUncommitted).toBe(true);
    expect(needsEngine(stopped)).toBe(false);
    const callsBefore = t.cribl.calls.length;
    t.advance(60_000);
    await t.drive();
    expect(t.cribl.calls.slice(callsBefore).filter((c) => c.includes('/version/status'))).toEqual([]); // no more polling
    t.user();
    const again = await applyCommand(stopped, { id: 'c', runId: 'r1', type: 'checkCleanup', at: 1 }, { api: t.api, now: t.now, engine: 'backend' });
    expect(needsEngine(again)).toBe(true);
    await t.store.saveRun(again);
    const live = (await t.drive())!;
    expect(live.streamSetup![0].cleanupUncommitted).toBeUndefined();
    expect(live.streamSetup![0].cleanupLiveAt).toBe(t.now());
  });

  it('the engine never commits or deploys by itself; only a person, after review, through shared/streamCommit', async () => {
    const files = import.meta.glob(['../shared/engine/*.ts', '../shared/driver.ts', '../shared/engine.ts', '../backend/*.ts'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
    expect(Object.keys(files).length).toBeGreaterThan(5);
    for (const [f, text] of Object.entries(files)) expect(text, f).not.toMatch(/commitFiles\(|deployGroup\(|streamCommit/);
  });

  it('the Routing table lives in pipelines/route.yml (the file the user commits)', () => {
    expect(configFiles('default', { router: true, input: true })).toEqual([
      'groups/default/local/cribl/pipelines/route.yml', 'groups/default/local/cribl/outputs.yml', 'groups/default/local/cribl/inputs.yml',
    ]);
  });

  it('a Route someone already committed by hand: nothing to commit, so no hold and the run starts', async () => {
    const t = setup(direct(routing()));
    t.g.routes = withRoute(t.g.routes, buildRoute(t.run.streamSetup![0], t.run.config.name));
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'ready' });
    expect(r!.streamSetup![0].awaiting).toBeUndefined();
    expect(t.g.commits).toHaveLength(0);
    expect(r!.log.some((l) => /nothing to commit/.test(l.message))).toBe(true);
  });

  it('committed but not deployed yet: holds for the deploy, then starts', async () => {
    const t = setup(direct(routing()));
    t.g.deployLag = 2;
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0].awaiting).toBe('commit');
    t.user('default', false);
    t.advance(30_000);
    r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'deploy' });
    expect(r!.log.some((l) => /Waiting for default to be deployed/.test(l.message))).toBe(true);
    expect(r!.chunks.every((c) => c.attempts === 0)).toBe(true);
    t.cribl.userDeploy('default', t.g.commits.at(-1)!.commit);
    r = await t.until((x) => x.streamSetup![0].state === 'ready', 30_000, 10, false);
    expect(r.streamSetup![0].awaiting).toBeUndefined();
  });

  it('a Cribl HTTP Source that is off fails the run, unless the user chose to turn it on', async () => {
    const t = setup(direct(routing()));
    t.g.inputs.get('in_cribl_http')!.disabled = true;
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.status).toBe('failed');
    expect(r!.streamSetup![0].error).toMatch(/turned off/);
    expect(t.g.commits).toHaveLength(0);
    expect(r!.streamSetup![0].cleanup).toBe('skipped');

    const t2 = setup(direct(routing({ enableSource: true })));
    t2.g.inputs.get('in_cribl_http')!.disabled = true;
    await t2.store.saveRun(t2.run);
    const r2 = await t2.drive();
    expect(r2!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'commit', enabledSource: true });
    expect(t2.g.inputs.get('in_cribl_http')).toMatchObject({ disabled: false, port: 10200, tls: { disabled: false } });
    expect(r2!.streamSetup![0].commitFiles).toContain('groups/default/local/cribl/inputs.yml');
    expect(t2.g.commits).toHaveLength(0);
  });

  it('someone else\u2019s uncommitted edits in the routes file: warns, adds the Route, holds, and never commits', async () => {
    const t = setup(direct(routing()));
    t.g.pending.add('groups/default/local/cribl/pipelines/route.yml');
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'commit' });
    expect(r!.log.some((l) => l.level === 'warn' && /pipelines\/route.yml in Worker Group default already has someone else's uncommitted edits/.test(l.message))).toBe(true);
    expect(t.g.commits).toHaveLength(0);
    expect(t.g.routes.routes[0].id).toBe('search_splitter_r1_send');
  });

  it('a missing Destination fails before anything is written', async () => {
    const t = setup(direct(routing({ outputs: ['nope'] })));
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.status).toBe('failed');
    expect(r!.streamSetup![0].error).toMatch(/no Destination nope/);
    expect(r!.streamSetup![0].written).toBeFalsy();
  });

  it('retries a busy Stream API, then carries on', async () => {
    const t = setup(direct(routing()));
    t.cribl.streamFail.push({ match: /^PATCH \/m\/default\/routes\/default$/, status: 503 });
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0].state).toBe('pending');
    expect(r!.log.some((l) => /Trying again/.test(l.message))).toBe(true);
    expect(r!.streamSetup![0].error).toMatch(/^Trying again \(attempt 2\)/);
    r = await t.until((x) => x.streamSetup![0].state === 'ready', 30_000, 20);
    expect(t.g.routes.routes.filter((x) => x.id === 'search_splitter_r1_send')).toHaveLength(1);
    expect(r.streamSetup![0].error).toBeUndefined();
  });

  it('cleanup can disable or keep instead of removing', async () => {
    const d = setup(direct(routing({ cleanup: 'disable', outputs: ['splunk_hec', 'devnull'] })));
    await d.store.saveRun(d.run);
    const done = await d.until((r) => r.status !== 'running');
    expect(d.g.routes.routes[0]).toMatchObject({ id: 'search_splitter_r1_send', disabled: true });
    expect(done.streamSetup![0].cleanup).toBe('completed');

    const k = setup(direct(routing({ cleanup: 'keep' })));
    await k.store.saveRun(k.run);
    const kept = await k.until((r) => r.status !== 'running');
    expect(kept.streamSetup![0].cleanup).toBe('skipped');
    expect(k.g.routes.routes[0]).toMatchObject({ id: 'search_splitter_r1_send' });
    expect(k.g.routes.routes[0].disabled).toBeFalsy();
    // Clean up now removes a kept Route.
    const after = await applyCommand(kept, { id: 'c1', runId: 'r1', type: 'cleanupStream', at: 1, cleanupMode: 'remove' }, { api: k.api, now: k.now, engine: 'backend' });
    expect(needsEngine(after)).toBe(true);
    await k.store.saveRun(after, { wasActive: false });
    const cleaned = await k.until((r) => r.streamSetup![0].cleanup === 'completed');
    expect(cleaned.status).toBe('completed');
    expect(k.g.routes.routes.map((r) => r.id)).toEqual(['r_fw', 'default']);
  });

  it('a cleanup that fails is recorded without changing the outcome; Clean up now finishes it', async () => {
    const t = setup(direct(routing()));
    await t.store.saveRun(t.run);
    await t.until((r) => r.streamSetup![0].state === 'ready');
    t.cribl.streamFail.push({ match: /^PATCH \/m\/default\/routes\/default$/, status: 400 });
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.streamSetup![0].cleanup).toBe('failed');
    expect(done.streamSetup![0].error).toMatch(/Clean up now/);
    expect(done.streamSetup![0].cleanupUncommitted).toBeFalsy();
    const again = await applyCommand(done, { id: 'c2', runId: 'r1', type: 'cleanupStream', at: 1 }, { api: t.api, now: t.now, engine: 'backend' });
    await t.store.saveRun(again, { wasActive: false });
    const cleaned = await t.until((r) => r.streamSetup![0].cleanup === 'completed');
    expect(cleaned.status).toBe('completed');
    expect(cleaned.streamSetup![0].cleanupUncommitted).toBe(true);
    expect(t.g.routes.routes.some((r) => r.id === 'search_splitter_r1_send')).toBe(false);
  });

  it('a stopped run removes its Route too, and Retry sets it up again', async () => {
    const t = setup(direct(routing()));
    t.cribl.planner = () => ({ polls: 50, final: 'completed', count: 3 });
    await t.store.saveRun(t.run);
    await t.until((r) => r.chunks.some((c) => c.status === 'running'));
    const stopped = await applyCommand((await t.store.getRun('r1'))!, { id: 's1', runId: 'r1', type: 'stop', at: t.now() + 1 }, { api: t.api, now: t.now, engine: 'backend' });
    await t.store.saveRun(stopped, { wasActive: true });
    const done = await t.until((r) => r.streamSetup![0].cleanup === 'completed');
    expect(done.status).toBe('canceled');
    expect(t.g.routes.routes.some((r) => r.id === 'search_splitter_r1_send')).toBe(false);
    const retried = await applyCommand(done, { id: 'rt', runId: 'r1', type: 'retry', at: t.now() + 2 }, { api: t.api, now: t.now, engine: 'backend' });
    expect(retried.streamSetup![0]).toMatchObject({ state: 'pending', cleanup: 'pending' });
    await t.store.saveRun(retried, { wasActive: false });
    t.cribl.planner = () => ({ polls: 0, final: 'completed', count: 3 });
    const again = await t.until((r) => r.streamSetup![0].state === 'ready');
    expect(again.status).toBe('running');
    expect(t.g.routes.routes[0].id).toBe('search_splitter_r1_send');
  });

  it('Lake cache: each routed Stream destination gets its own Route and marker', async () => {
    const t = setup({
      delivery: 'lake',
      lake: {
        lakeId: 'default', datasetId: 'SearchChunker2_Cache_r1', retentionDays: 1, exportClause: 'export to lake {dataset}', deleteAfterSend: true, autoSend: true,
        destinations: [
          { id: 'd1', kind: 'stream', send: { group: 'default', tee: false, routing: routing({ outputs: ['splunk_hec'] }) } },
          { id: 'd2', kind: 'stream', send: { group: 'default', tee: false, routing: routing({ outputs: ['s3_archive', 'devnull'] }) } },
        ],
      },
    });
    expect(t.run.streamSetup!.map((s) => s.marker)).toEqual(['r1_d1', 'r1_d2']);
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.streamSetup!.every((s) => s.state === 'pending' && s.awaiting === 'commit')).toBe(true);
    expect(t.g.routes.routes.slice(0, 2).map((x) => x.id).sort()).toEqual(['search_splitter_r1_d1', 'search_splitter_r1_d2']);
  });
});

describe('stream routing: AI tool spec', () => {
  it('routeTo becomes route mode with cleanup; manualRouting marks only; nothing set changes nothing', async () => {
    const { routingFromSpec, destinationsFromSpec } = await import('../shared/agent/spec.ts');
    expect(routingFromSpec({ routeTo: ['a', 'b'], routeCleanup: 'disable' })).toEqual({ mode: 'route', outputs: ['a', 'b'], cleanup: 'disable', enableSource: undefined, reuse: true });
    expect(routingFromSpec({ manualRouting: true })).toMatchObject({ mode: 'manual' });
    expect(routingFromSpec({})).toBeUndefined();
    const [d] = destinationsFromSpec([{ kind: 'stream', group: 'prod', routeTo: ['hec'] }], 'default');
    expect(d.send?.routing).toMatchObject({ mode: 'route', outputs: ['hec'], cleanup: 'remove' });
  });
});

describe('stream routing: reusable Route', () => {
  const reuse = (over: Partial<StreamRouting> = {}) => routing({ reuse: true, ...over });

  it('one id and marker per group and Destination set, whatever the run or the order', () => {
    const [a] = plannedSetups('r1', config(direct(reuse({ outputs: ['splunk_hec', 's3_archive'] }))));
    const [b] = plannedSetups('r9', config(direct(reuse({ outputs: ['s3_archive', 'splunk_hec'] }))));
    expect(a).toMatchObject({ shared: true, marker: b.marker, routeId: b.routeId, outputs: ['s3_archive', 'splunk_hec'] });
    expect(a.marker).toBe(sharedRouteKey('default', ['splunk_hec', 's3_archive']));
    expect(a.routeId).toBe(`search_splitter_${a.marker}`);
    const [other] = plannedSetups('r1', config(direct(reuse({ outputs: ['splunk_hec'] }))));
    expect(other.marker).not.toBe(a.marker);
    const [prod] = plannedSetups('r1', config(direct(reuse(), 'prod')));
    expect(prod.marker).not.toBe(other.marker);
    expect(chunkQuery(config(direct(reuse())), 'r1')).toContain(`sc_route="${other.marker}"`);
    expect(routingSummary([a], () => undefined).join('\n')).toMatch(/If it is already in place, nothing changes/);
  });

  it('recognizes the Route and Output Router only when they still match', () => {
    const [s] = plannedSetups('r1', config(direct(reuse({ outputs: ['a', 'b'] }))));
    const route = buildRoute(s, 'x');
    const table = withRoute(newStreamGroup().routes, route);
    expect(routeInPlace(table, route)).toBe(true);
    expect(routeInPlace(withoutRoute(table, String(route.id), 'disable'), route)).toBe(false);
    expect(routeInPlace(withRoute(table, { ...route, output: 'devnull' }), route)).toBe(false);
    const router = buildRouter(s);
    expect(routerInPlace([router], router)).toBe(true);
    expect(routerInPlace([{ ...router, rules: (router.rules as unknown[]).slice(1) }], router)).toBe(false);
  });

  it('the first run adds it and keeps it; the next run reuses it with nothing to commit', async () => {
    const t = setup(direct(reuse({ outputs: ['splunk_hec', 's3_archive'] })));
    await t.store.saveRun(t.run);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    const s = done.streamSetup![0];
    expect(s).toMatchObject({ shared: true, state: 'ready', cleanup: 'skipped' });
    expect(s.reused).toBeFalsy();
    expect(t.g.routes.routes[0].id).toBe(s.routeId);
    expect(t.g.outputs.has(s.routerId!)).toBe(true);
    expect(t.g.commits).toHaveLength(1);
    expect(t.g.deploys).toHaveLength(1);
    expect(done.log.some((l) => /Kept the reusable Route/.test(l.message))).toBe(true);
    expect(needsEngine(done)).toBe(false);
    // Clean up now without a mode leaves a reusable Route alone; Remove the reusable Route asks for it.
    const untouched = await applyCommand(structuredClone(done), { id: 'c', runId: 'r1', type: 'cleanupStream', at: 1 }, { api: t.api, now: t.now, engine: 'backend' });
    expect(untouched.streamSetup![0].cleanup).toBe('skipped');
    const asked = await applyCommand(structuredClone(done), { id: 'c', runId: 'r1', type: 'cleanupStream', at: 1, cleanupMode: 'remove' }, { api: t.api, now: t.now, engine: 'backend' });
    expect(asked.streamSetup![0]).toMatchObject({ cleanup: 'pending', cleanupMode: 'remove' });

    const r2 = createRun(config(direct(reuse({ outputs: ['s3_archive', 'splunk_hec'] }))), 'backend', 'r2', t.now());
    await t.store.saveRun(r2);
    const second = await driveRun('r2', { api: t.api, store: t.store, engine: 'backend', now: t.now });
    expect(second!.streamSetup![0]).toMatchObject({ state: 'ready', reused: true, routeId: s.routeId });
    expect(t.g.commits).toHaveLength(1);
    expect(t.g.deploys).toHaveLength(1);
    expect(t.g.routes.routes.filter((x) => x.id === s.routeId)).toHaveLength(1);
  });

  it('puts back a reusable Route that was changed or disabled, and holds for one commit and deploy', async () => {
    const t = setup(direct(reuse()));
    const [plan] = t.run.streamSetup!;
    t.g.routes = withRoute(t.g.routes, { ...buildRoute(plan, 'x'), disabled: true });
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'commit' });
    expect(r!.streamSetup![0].reused).toBeFalsy();
    expect(t.g.routes.routes[0]).toMatchObject({ id: plan.routeId, output: 'splunk_hec' });
    expect(t.g.routes.routes[0].disabled).toBeFalsy();
    expect(t.g.commits).toHaveLength(0);
  });

  it('a reusable Route in place but not committed: holds until the user commits and deploys', async () => {
    const t = setup(direct(reuse()));
    const [plan] = t.run.streamSetup!;
    t.g.routes = withRoute(t.g.routes, buildRoute(plan, 'x'));
    t.g.pending.add('groups/default/local/cribl/pipelines/route.yml');
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'commit' });
    expect(r!.log.some((l) => /^On hold:/.test(l.message))).toBe(true);
    expect(r!.chunks.every((c) => c.attempts === 0)).toBe(true);
    r = await t.until((x) => x.streamSetup![0].state === 'ready', 30_000, 10);
    expect(t.g.commits.map((c) => c.message)).toEqual(['by hand in Stream']);
    expect(t.g.routes.routes[0].id).toBe(plan.routeId);
  });

  it('the AI tool spec passes routeReuse through', async () => {
    const { routingFromSpec } = await import('../shared/agent/spec.ts');
    expect(routingFromSpec({ routeTo: ['a'], routeReuse: true })).toMatchObject({ mode: 'route', reuse: true });
    // Reusable by default (1.3.10); routeReuse false asks for a Route just for this run.
    expect(routingFromSpec({ routeTo: ['a'] })).toMatchObject({ reuse: true });
    expect(routingFromSpec({ routeTo: ['a'], routeReuse: false })).toMatchObject({ reuse: false });
  });

  it('new runs default to the reusable Route; loaded runs keep what they had', () => {
    expect(DEFAULT_ROUTING.reuse).toBe(true);
    expect(loadedRouting(undefined).reuse).toBe(true);
    // Saved before 1.3.10 with no reuse: that was a Route just for that run, and stays one.
    expect(loadedRouting({ mode: 'route', outputs: ['a'], cleanup: 'remove' })).toMatchObject({ reuse: false, outputs: ['a'] });
    expect(loadedRouting({ mode: 'route', outputs: ['a'], cleanup: 'remove', reuse: true }).reuse).toBe(true);
    const [s] = plannedSetups('r1', config(direct(routing({ reuse: false }))));
    expect(s.shared).toBeFalsy();
  });
});

describe('stream routing: the user commits and deploys', () => {
  /** Someone else's change, committed in default but never deployed. */
  const othersCommit = (t: ReturnType<typeof setup>) => {
    t.g.pending.add('groups/default/local/cribl/pipelines/main/conf.yml');
    return t.cribl.userCommitAndDeploy('default', undefined, 'someone else', false);
  };

  it('pre-flight: what the user commits and deploys, and what else that brings along', () => {
    const changed = ['groups/default/local/cribl/pipelines/main/conf.yml', 'groups/default/local/cribl/pipelines/route.yml', 'groups/prod/local/cribl/pipelines/route.yml'];
    expect(undeployedChanges('default', changed, { modified: ['groups/default/local/cribl/pipelines/route.yml'] })).toEqual(['groups/default/local/cribl/pipelines/main/conf.yml']);
    expect(undeployedChanges('default', undefined, undefined)).toEqual([]);
    const s = { group: 'default', routerId: undefined };
    const plain = preflightAdvice({ uncommitted: [], undeployed: [] }, s, routing());
    expect(plain.level).toBe('ok');
    expect(plain.text).toMatch(/waits on hold: in Stream, commit pipelines\/route.yml and deploy default/);
    const theirs = preflightAdvice({ uncommitted: ['groups/default/local/cribl/pipelines/route.yml'], undeployed: [] }, s, routing());
    expect(theirs.level).toBe('warning');
    expect(theirs.text).toMatch(/someone else's uncommitted edits, so your commit includes them too/);
    expect(preflightAdvice({ uncommitted: [], undeployed: ['groups/default/local/cribl/pipelines/main/conf.yml'] }, s, routing()).text).toMatch(/your deploy makes them live too/);
  });

  it('other people\'s undeployed commits: the hold says the deploy makes them live too', async () => {
    const t = setup(direct(routing()));
    othersCommit(t);
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'commit', othersUndeployed: ['groups/default/local/cribl/pipelines/main/conf.yml'] });
    expect(r!.log.some((l) => /the deploy also makes live pipelines\/main\/conf.yml, committed earlier by someone else/.test(l.message))).toBe(true);
    expect(t.g.commits.map((c) => c.message)).toEqual(['someone else']);
    r = await t.until((x) => x.streamSetup![0].state === 'ready', 30_000, 10);
    expect(t.g.deploys).toHaveLength(1);
  });

  it('Stop ends the hold and takes out what the run added', async () => {
    const t = setup(direct(routing()));
    await t.store.saveRun(t.run);
    const held = await t.drive();
    expect(held!.streamSetup![0].awaiting).toBe('commit');
    const stopped = await applyCommand(held!, { id: 's1', runId: 'r1', type: 'stop', at: t.now() + 1 }, { api: t.api, now: t.now, engine: 'backend' });
    await t.store.saveRun(stopped, { wasActive: true });
    const done = await t.until((r) => r.streamSetup![0].cleanup === 'completed', 5_000, 30, false);
    expect(done.status).toBe('canceled');
    expect(done.streamSetup![0].cleanupUncommitted).toBe(true);
    expect(t.g.routes.routes.some((r) => r.id === 'search_splitter_r1_send')).toBe(false);
    expect(t.g.commits).toHaveLength(0);
  });
});

describe('stream routing: Cribl Lake Destinations', () => {
  it('creates the Lake dataset and a Cribl Lake Destination, routes there, and removes the Destination after the run', async () => {
    const r = routing({ outputs: ['splunk_hec', 'search_splitter_lake_fw_replay'], lakeOutputs: [{ datasetId: 'fw_replay', create: { retentionDays: 14 } }] });
    const t = setup(direct(r));
    expect(t.run.streamSetup![0].lakeOutputs).toEqual([{ datasetId: 'fw_replay', create: { retentionDays: 14 } }]);
    await t.store.saveRun(t.run);
    const first = await t.drive();
    expect(first!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'commit', createdDatasets: ['fw_replay'], createdOutputs: ['search_splitter_lake_fw_replay'] });
    expect(first!.streamSetup![0].commitFiles).toEqual(['groups/default/local/cribl/pipelines/route.yml', 'groups/default/local/cribl/outputs.yml']);
    expect(t.cribl.datasets.has('fw_replay')).toBe(true);
    expect(t.g.outputs.get('search_splitter_lake_fw_replay')).toMatchObject({ type: 'cribl_lake', destPath: 'fw_replay', storageLocationId: 'cribl_lake' });
    const router = t.g.outputs.get('search_splitter_r1_send')!;
    expect((router.rules as Array<{ output: string }>).map((x) => x.output)).toEqual(['splunk_hec', 'search_splitter_lake_fw_replay']);
    const ended = await t.until((x) => x.status !== 'running');
    // Stream still holds staged files for the Lake Destination: cleanup waits for the Lake arrival check.
    expect(ended.arrivalCheck?.state).toBe('pending');
    expect(ended.streamSetup![0].cleanup).toBe('pending');
    expect(t.g.outputs.has('search_splitter_lake_fw_replay')).toBe(true);
    const done = await t.until((x) => x.streamSetup![0].cleanup === 'completed', 30_000);
    expect(done.arrivalCheck?.state).toBe('completed');
    expect(done.streamSetup![0]).toMatchObject({ cleanup: 'completed', removedOutputs: ['search_splitter_lake_fw_replay'], cleanupUncommitted: true });
    expect(t.g.outputs.has('search_splitter_r1_send')).toBe(false);
    expect(t.g.outputs.has('search_splitter_lake_fw_replay')).toBe(false);
    expect(t.cribl.datasets.has('fw_replay')).toBe(true); // the dataset and its events stay
    expect(done.log.some((l) => /Cribl Lake Destination search_splitter_lake_fw_replay[^]*The Lake dataset fw_replay and its events stay in Lake/.test(l.message))).toBe(true);
  });

  it('keeps a Lake Destination it created when another Route still sends to it', async () => {
    const r = routing({ outputs: ['search_splitter_lake_web'], lakeOutputs: [{ datasetId: 'web' }] });
    const t = setup(direct(r));
    await t.store.saveRun(t.run);
    await t.until((x) => x.streamSetup![0].state === 'ready');
    t.g.routes = { ...t.g.routes, routes: [...t.g.routes.routes, { id: 'human_lake', filter: 'true', output: 'search_splitter_lake_web' }] };
    const done = await t.until((x) => x.status !== 'running' && x.streamSetup![0].cleanup !== 'pending', 30_000);
    expect(done.streamSetup![0].removedOutputs).toBeUndefined();
    expect(t.g.outputs.has('search_splitter_lake_web')).toBe(true);
    expect(done.log.some((l) => /Kept search_splitter_lake_web: another Route or Output Router still sends to it/.test(l.message))).toBe(true);
  });

  it('one Lake dataset alone: the Route points straight at its Destination; an existing one is reused and stays', async () => {
    const r = routing({ outputs: ['search_splitter_lake_web'], lakeOutputs: [{ datasetId: 'web' }] });
    const t = setup(direct(r));
    t.g.outputs.set('search_splitter_lake_web', { id: 'search_splitter_lake_web', type: 'cribl_lake', destPath: 'web' });
    await t.store.saveRun(t.run);
    const first = await t.drive();
    expect(first!.streamSetup![0].createdOutputs).toBeUndefined();
    expect(t.g.routes.routes[0]).toMatchObject({ output: 'search_splitter_lake_web' });
    expect(first!.streamSetup![0].commitFiles).toEqual(['groups/default/local/cribl/pipelines/route.yml']);
    await t.until((x) => x.status !== 'running');
    expect(t.g.outputs.has('search_splitter_lake_web')).toBe(true);
  });

  it('offers the app\'s Lake Destinations and Lakehouse Destinations, not its routers', () => {
    expect(pickableOutputs([{ id: 'search_splitter_lake_web', type: 'cribl_lake' }, { id: 'search_splitter_r1_send', type: 'router' }, { id: 'search_splitter_x', type: 'devnull' }, { id: 'CS_Lakehouse_Engine', type: 'cribl_search_engine' }]).map((o) => o.id))
      .toEqual(['CS_Lakehouse_Engine', 'search_splitter_lake_web']);
  });

  it('validates the dataset names and the AI spec builds the same routing', async () => {
    expect(validateRouting(routing({ outputs: ['search_splitter_lake_bad_name'], lakeOutputs: [{ datasetId: 'bad name' }] }), { group: 'default', tee: false })).toMatch(/not a valid Lake dataset/);
    expect(validateRouting(routing({ outputs: ['splunk_hec'], lakeOutputs: [{ datasetId: 'web' }] }), { group: 'default', tee: false })).toMatch(/missing from the Destinations/);
    const { routingFromSpec } = await import('../shared/agent/spec.ts');
    expect(routingFromSpec({ routeToLake: [{ dataset: 'fw_replay', createDataset: true }] })).toMatchObject({
      mode: 'route', outputs: ['search_splitter_lake_fw_replay'], lakeOutputs: [{ datasetId: 'fw_replay', create: { retentionDays: 30 } }],
    });
    const [s] = plannedSetups('r1', config(direct(routing({ outputs: ['search_splitter_lake_web'], lakeOutputs: [{ datasetId: 'web', create: { retentionDays: 7 } }] }))));
    expect(routingSummary([s], () => undefined).join('\n')).toMatch(/Creates Lake dataset web \(7 days retention[^]*Adds Cribl Lake Destination search_splitter_lake_web/);
  });
});

describe('stream routing: safe Routing table writes', () => {
  const ROUTES = /^PATCH \/m\/default\/routes\/default$/;

  it('another writer saving an older table right after the app: the app re-applies its Route and keeps their change', async () => {
    const t = setup(direct(routing()));
    let raced = false;
    t.cribl.afterRoutesPatch = (g) => {
      if (raced) return;
      raced = true;
      // Someone saves the copy they read before the app's write, plus a Route of their own.
      g.routes = { ...g.routes, routes: [...g.routes.routes.filter((r) => r.id !== 'search_splitter_r1_send'), { id: 'human_new', filter: 'true', output: 'devnull' }] };
    };
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.streamSetup![0].awaiting).toBe('commit');
    expect(t.g.routes.routes.map((x) => x.id)).toEqual(['search_splitter_r1_send', 'r_fw', 'default', 'human_new']);
    expect(t.cribl.calls.filter((c) => ROUTES.test(c))).toHaveLength(2);
  });

  it('a table that keeps changing: tries three times, then waits and tries again later', async () => {
    const t = setup(direct(routing()));
    let fights = 0;
    t.cribl.afterRoutesPatch = (g) => {
      if (fights++ >= 3) return;
      g.routes = { ...g.routes, routes: g.routes.routes.filter((r) => r.id !== 'search_splitter_r1_send') };
    };
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending' });
    expect(r!.streamSetup![0].error).toMatch(/kept changing while the app wrote to it/);
    expect(t.g.commits).toHaveLength(0);
    r = await t.until((x) => x.streamSetup![0].state === 'ready', 30_000, 20);
    expect(t.g.routes.routes[0].id).toBe('search_splitter_r1_send');
  });

  it('a step repeated after a crash does not write the table again when the Route is already in place', async () => {
    const t = setup(direct(routing()));
    const route = buildRoute({ routeId: 'search_splitter_r1_send', marker: 'r1_send', outputs: ['splunk_hec'] } as never, 'x');
    t.g.routes = withRoute(t.g.routes, route);
    await t.store.saveRun(t.run);
    await t.drive();
    expect(t.cribl.calls.filter((c) => ROUTES.test(c))).toHaveLength(0);
  });

  it('two runs never change the same Worker Group at once: the second waits for the lease', async () => {
    const t = setup(direct(routing()));
    expect(await t.store.acquireLease('stream/default', 'another-run', 5 * 60_000, t.now())).toBe(true);
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending' });
    expect(r!.streamSetup![0].error).toMatch(/^Waiting for another Search Splitter run to finish changing Worker Group default/);
    expect(t.cribl.calls.some((c) => ROUTES.test(c))).toBe(false);
    await t.store.releaseLease('stream/default', 'another-run');
    r = await t.until((x) => x.streamSetup![0].state === 'ready', 15_000, 10);
    expect(r.streamSetup![0].error).toBeUndefined();
    expect(await t.store.kv.get('lease/stream/default')).toBeUndefined();
  });

  it('the guard: the app refuses to change what it did not create, and the fake would catch it', async () => {
    const t = setup(direct(routing()));
    await expect(t.api.deleteStreamOutput('default', 'devnull')).rejects.toThrow(/only deletes its own/);
    await expect(t.api.putStreamOutput('default', { id: 'splunk_hec', type: 'splunk_hec' })).rejects.toThrow(/only changes its own/);
    await expect(t.api.saveStreamInput('default', { id: 'in_syslog', disabled: false })).rejects.toThrow(/only turns on in_cribl_http/);
    expect(() => withRoute(t.g.routes, { id: 'default' })).toThrow(/only changes its own/);
    // And the fake refuses (and records) such a write if one ever got through.
    const res = await t.cribl.fetch('/api/v1/m/default/system/outputs/devnull', { method: 'DELETE' });
    expect(res.status).toBe(403);
    expect(GUARD_VIOLATIONS.splice(0)).toEqual(['DELETE /m/default/system/outputs/devnull: deleted Destination devnull']);
  });
});

describe('stream routing: Pipeline choice', () => {
  it('passthru by default; a chosen Pipeline goes on the Route, the preview and the reusable key', () => {
    const [plain] = plannedSetups('r1', config(direct(routing())));
    expect(plain.pipeline).toBeUndefined();
    expect(buildRoute(plain, 'x').pipeline).toBe('passthru');
    const [viaMain] = plannedSetups('r1', config(direct(routing({ pipeline: 'main' }))));
    expect(viaMain.pipeline).toBe('main');
    expect(buildRoute(viaMain, 'x')).toMatchObject({ pipeline: 'main' });
    expect(String(buildRoute(viaMain, 'x').description)).toMatch(/through Pipeline main/);
    expect(routingSummary([viaMain], () => routing({ pipeline: 'main' })).join(' ')).toMatch(/through Pipeline main/);
    // passthru keeps the key reusable Routes had before; another Pipeline gets its own Route.
    expect(sharedRouteKey('default', ['a'], 'passthru')).toBe(sharedRouteKey('default', ['a']));
    expect(sharedRouteKey('default', ['a'], 'main')).not.toBe(sharedRouteKey('default', ['a']));
    const [shared] = plannedSetups('r1', config(direct(routing({ reuse: true, pipeline: 'main' }))));
    expect(shared.marker).toBe(sharedRouteKey('default', ['splunk_hec'], 'main'));
  });

  it('validates the Pipeline id, and the AI spec passes routePipeline through', async () => {
    expect(validateRouting(routing({ pipeline: 'bad id"' }), { group: 'default', tee: false })).toMatch(/Pipeline id/);
    const { routingFromSpec } = await import('../shared/agent/spec.ts');
    expect(routingFromSpec({ routeTo: ['a'], routePipeline: 'main' })).toMatchObject({ pipeline: 'main' });
    expect(routingFromSpec({ routeTo: ['a'], routePipeline: 'passthru' })?.pipeline).toBeUndefined();
  });

  it('the engine routes through the chosen Pipeline, and refuses one the group does not have', async () => {
    const t = setup(direct(routing({ pipeline: 'main' })));
    await t.store.saveRun(t.run);
    const first = await t.drive();
    expect(first!.streamSetup![0].awaiting).toBe('commit');
    expect(t.g.routes.routes[0]).toMatchObject({ id: 'search_splitter_r1_send', pipeline: 'main' });

    const u = setup(direct(routing({ pipeline: 'nope' })));
    await u.store.saveRun(u.run);
    const r = await u.drive();
    expect(r!.streamSetup![0].state).toBe('failed');
    expect(r!.streamSetup![0].error).toMatch(/no Pipeline nope/);
    expect(u.g.commits).toHaveLength(0);
  });

  it('lists the group\'s Pipelines for the picker', async () => {
    const t = setup(direct(routing()));
    expect(await t.api.streamPipelines('default')).toEqual(['devnull', 'main', 'passthru']);
  });
});

describe('stream routing: undeployed changes, as Cribl reports them', () => {
  it('flattens the /version/files tree of path segments', () => {
    const tree = [{ name: 'groups', children: [{ name: 'default', children: [{ name: 'local', children: [{ name: 'cribl', children: [{ name: 'inputs.yml' }, { name: 'samples.yml' }] }] }, { name: 'data', children: [{ name: 'samples', children: [{ name: 'x.json' }] }] }] }] }];
    expect(filePaths(tree)).toEqual(['groups/default/local/cribl/inputs.yml', 'groups/default/local/cribl/samples.yml', 'groups/default/data/samples/x.json']);
    expect(filePaths(['a/b.yml', { name: 'c/d.yml' }])).toEqual(['a/b.yml', 'c/d.yml']);
    expect(filePaths(undefined)).toEqual([]);
  });

  it('reads git log dates and matches short and full hashes', () => {
    expect(gitDate('2026-08-19 19:31:44 +0000')).toBe(Date.UTC(2026, 7, 19, 19, 31, 44));
    expect(gitDate('2026-08-19 21:31:44 +0200')).toBe(Date.UTC(2026, 7, 19, 19, 31, 44));
    expect(gitDate('not a date')).toBeUndefined();
    expect(sameCommit('ee35d93', 'ee35d93238c4d4c9e002ce752d9af849ac8d1981')).toBe(true);
    expect(sameCommit('', 'ee35d93')).toBe(false);
  });

  it('lists only commits newer than the deployed one, even when the deployed commit is another group\'s', async () => {
    const t = setup({});
    t.cribl.stream.set('other', newStreamGroup());
    const other = t.cribl.stream.get('other')!;
    // default: one deployed commit, then the deploy of a commit made in another group, then a new default commit.
    t.g.pending.add('groups/default/local/cribl/pipelines/route.yml');
    const c1 = t.cribl.userCommitAndDeploy('default', undefined, 'a', false)!;
    other.pending.add('groups/other/local/cribl/pipelines/route.yml');
    const c2 = t.cribl.userCommitAndDeploy('other', undefined, 'b', false)!;
    t.g.pending.add('groups/default/local/cribl/pipelines/main/conf.yml');
    t.cribl.userCommitAndDeploy('default', undefined, 'c', false);
    expect(await t.api.filesChangedSince('default', c1.slice(0, 7))).toEqual(['groups/default/local/cribl/pipelines/main/conf.yml']);
    expect(await t.api.filesChangedSince('default', c2)).toEqual(['groups/default/local/cribl/pipelines/main/conf.yml']);
    expect(await t.api.filesChangedSince('default', 'fffffff')).toBeUndefined();
  });
});

describe('Commit and deploy from the run page (after review)', () => {
  it('reviews the exact files, diff and Route, commits only those files with a message naming the run, deploys, and the run starts', async () => {
    const { reviewCommit, commitAndDeploy } = await import('../shared/streamCommit.ts');
    const t = setup(direct(routing()));
    await t.store.saveRun(t.run);
    let r = (await t.drive())!;
    const s = r.streamSetup![0];
    expect(s.awaiting).toBe('commit');
    t.g.pending.add('groups/default/local/cribl/pipelines/other.yml'); // someone else's, elsewhere
    const review = await reviewCommit(t.api, r, s, 'setup');
    expect(review.files).toEqual(['groups/default/local/cribl/pipelines/route.yml']);
    expect(review.leftAlone).toEqual(['groups/default/local/cribl/pipelines/other.yml']);
    expect(review.diffs['groups/default/local/cribl/pipelines/route.yml']).toContain('+  - id: search_splitter_route');
    expect(review.added[0].conf).toMatchObject({ id: s.routeId, filter: expect.stringContaining('sc_route==') });
    expect(review.message).toMatch(/run ".*" \(r1\)/);
    expect(review.blocked).toBeUndefined();
    t.cribl.userApproved = true;
    const { commit } = await commitAndDeploy(t.api, review, { message: review.message, alsoUndeployed: false });
    t.cribl.userApproved = false;
    expect(t.g.commits.at(-1)).toMatchObject({ commit, files: ['groups/default/local/cribl/pipelines/route.yml'] });
    expect(t.g.pending.has('groups/default/local/cribl/pipelines/other.yml')).toBe(true);
    expect(t.g.deploys.at(-1)?.version).toBe(commit);
    r = await t.until((x) => x.streamSetup![0].state === 'ready', 30_000, 10, false);
    expect(r.streamSetup![0].awaiting).toBeUndefined();
  });

  it('refuses a file that also holds someone else\'s uncommitted edits, and an unconfirmed deploy of others\' undeployed commits', async () => {
    const { reviewCommit, commitAndDeploy } = await import('../shared/streamCommit.ts');
    const t = setup(direct(routing()));
    t.g.pending.add('groups/default/local/cribl/pipelines/route.yml');
    await t.store.saveRun(t.run);
    const r = (await t.drive())!;
    const review = await reviewCommit(t.api, r, r.streamSetup![0], 'setup');
    expect(review.othersInFiles).toEqual(['groups/default/local/cribl/pipelines/route.yml']);
    expect(review.blocked).toMatch(/someone else's uncommitted edits/);
    await expect(commitAndDeploy(t.api, review, { message: 'x', alsoUndeployed: true })).rejects.toThrow(/someone else/);
    await expect(commitAndDeploy(t.api, { ...review, blocked: undefined, undeployed: ['groups/default/local/cribl/outputs.yml'] }, { message: 'x', alsoUndeployed: false })).rejects.toThrow(/Confirm/);
    expect(t.g.commits).toHaveLength(0);
  });
});

describe('reusable Route cleanup', () => {
  const finish = async (reuseCleanup: StreamRouting['reuseCleanup'], otherActive: boolean) => {
    const t = setup(direct(routing({ reuse: true, reuseCleanup })));
    t.cribl.planner = () => ({ polls: 1, final: 'completed', count: 1 });
    await t.store.saveRun(t.run);
    const first = (await t.drive())!;
    const routeId = first.streamSetup![0].routeId;
    if (otherActive) {
      const other = createRun(config(direct(routing({ reuse: true }))), 'browser', 'r2', t.now());
      other.streamSetup = [{ ...first.streamSetup![0] }];
      await t.store.saveRun(other);
    }
    const r = await t.until((x) => x.status !== 'running' && x.streamSetup![0].cleanup !== 'pending' && x.streamSetup![0].cleanup !== 'running');
    return { t, r, routeId, inTable: () => t.g.routes.routes.some((x) => x.id === routeId && x.disabled !== true) };
  };

  it('keeps it by default', async () => {
    const { r, inTable } = await finish(undefined, false);
    expect(r.streamSetup![0].cleanup).toBe('skipped');
    expect(inTable()).toBe(true);
  });

  it('removes it when chosen and no other run uses it', async () => {
    const { r, inTable } = await finish('remove', false);
    expect(r.streamSetup![0].cleanup).toBe('completed');
    expect(inTable()).toBe(false);
    expect(r.streamSetup![0].cleanupUncommitted).toBe(true);
  });

  it('keeps it while another active run uses it', async () => {
    const { r, inTable } = await finish('disable', true);
    expect(r.streamSetup![0].cleanup).toBe('skipped');
    expect(r.log.some((l) => /still uses it/.test(l.message))).toBe(true);
    expect(inTable()).toBe(true);
  });
});
