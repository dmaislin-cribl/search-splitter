import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { driveRun } from '../shared/driver.ts';
import { applyCommand } from '../shared/engine.ts';
import { chunkQuery, sharedRouteKey } from '../shared/query.ts';
import { deliveryQuery } from '../shared/deliver.ts';
import { createRun } from '../shared/runs.ts';
import { KvStore, needsEngine, RunStore } from '../shared/store.ts';
import {
  buildRoute, buildRouter, checkCriblHttp, preflightAdvice, routeInPlace, routerInPlace, undeployedChanges, configFiles, pendingConflicts, pickableOutputs, plannedSetups, routeFilter, routingSummary, validateRouting, withoutRoute, withRoute,
} from '../shared/streamRouting.ts';
import type { Run, RunConfig, SendTarget, StreamRouting } from '../shared/types.ts';
import { FakeCribl, newStreamGroup } from './fakeCribl.ts';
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
  const until = async (pred: (r: Run) => boolean, stepMs = 5_000, max = 300) => {
    let r: Run | undefined;
    for (let i = 0; i < max; i++) {
      r = await drive();
      if (r && pred(r)) return r;
      clock += stepMs;
    }
    throw new Error(`condition not met; last status ${r?.status}`);
  };
  const g = cribl.stream.get('default')!;
  return { cribl, api, store, run, drive, until, g, advance: (ms: number) => (clock += ms), now };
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
    expect(files).toEqual(['groups/default/local/cribl/routes.yml', 'groups/default/local/cribl/outputs.yml']);
    expect(pendingConflicts({ modified: ['groups/default/local/cribl/pipelines/x/conf.yml'] }, files)).toEqual([]);
    expect(pendingConflicts({ modified: ['groups/default/local/cribl/routes.yml'] }, files)).toEqual(['groups/default/local/cribl/routes.yml']);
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

  it('summarizes exactly what changes, for the Start confirmation', () => {
    const setups = plannedSetups('r1', config(direct(routing({ outputs: ['a', 'b'] }))));
    const lines = routingSummary(setups, () => ({ mode: 'route', outputs: ['a', 'b'], cleanup: 'remove', enableSource: true }));
    expect(lines.join('\n')).toMatch(/Route search_splitter_r1_send/);
    expect(lines.join('\n')).toMatch(/Output Router search_splitter_r1_send that copies them to a, b/);
    expect(lines.join('\n')).toMatch(/commits only routes.yml, outputs.yml, inputs.yml and deploys the group/);
  });
});

describe('stream routing: engine', () => {
  it('sets up the Route before any chunk sends, commits only its files, deploys, and removes it at the end', async () => {
    const t = setup(direct(routing({ outputs: ['splunk_hec', 's3_archive'] })));
    t.g.pending.add('groups/default/local/cribl/pipelines/main/conf.yml'); // someone else's edit elsewhere
    await t.store.saveRun(t.run);
    const first = await t.drive();
    expect(first!.streamSetup![0].state).toBe('ready');
    const setupCalls = t.cribl.calls.filter((c) => !c.includes('kvstore'));
    const firstJob = setupCalls.findIndex((c) => c.startsWith('POST /m/default_search/search/jobs'));
    const deploy = setupCalls.findIndex((c) => c.startsWith('POST /products/stream/groups/default/deploy'));
    expect(deploy).toBeGreaterThan(-1);
    expect(firstJob === -1 || deploy < firstJob).toBe(true);
    expect(t.g.routes.routes[0]).toMatchObject({ id: 'search_splitter_r1_send', output: 'search_splitter_r1_send', pipeline: 'passthru' });
    expect(t.g.outputs.get('search_splitter_r1_send')).toMatchObject({ type: 'router' });
    expect(t.g.commits[0]).toMatchObject({ files: ['groups/default/local/cribl/routes.yml', 'groups/default/local/cribl/outputs.yml'], effective: true });
    expect(t.g.pending.has('groups/default/local/cribl/pipelines/main/conf.yml')).toBe(true);
    expect(t.g.deploys[0].version).toBe(t.g.commits[0].commit);

    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.streamSetup![0]).toMatchObject({ cleanup: 'completed', written: false });
    expect(t.g.routes.routes.map((r) => r.id)).toEqual(['r_fw', 'default']);
    expect(t.g.outputs.has('search_splitter_r1_send')).toBe(false);
    expect(t.g.commits).toHaveLength(2);
    expect(t.g.deploys).toHaveLength(2);
    expect(needsEngine(done)).toBe(false);
  });

  it('commits through the Leader with the group named (Cribl refuses effective commits without it)', async () => {
    const t = setup(direct(routing()));
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.streamSetup![0].state).toBe('ready');
    expect(t.cribl.calls).toContain('POST /version/commit');
    expect(t.cribl.calls.some((c) => c.startsWith('POST /m/default/version/commit'))).toBe(false);
    expect(t.g.commits[0]).toMatchObject({ effective: true, files: ['groups/default/local/cribl/routes.yml'] });
  });

  it('a Route someone already committed by hand: no empty commit, no deploy, and the run starts', async () => {
    const t = setup(direct(routing()));
    t.g.routes = withRoute(t.g.routes, buildRoute(t.run.streamSetup![0], t.run.config.name));
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'ready' });
    expect(t.g.commits).toHaveLength(0);
    expect(t.g.deploys).toHaveLength(0);
    expect(r!.log.some((l) => /nothing left to commit/.test(l.message))).toBe(true);
  });

  it('waits for the group to run the new version before chunks start', async () => {
    const t = setup(direct(routing()));
    t.g.deployLag = 2;
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0].state).toBe('pending');
    expect(r!.chunks.every((c) => c.attempts === 0)).toBe(true);
    r = await t.drive();
    expect(r!.chunks.every((c) => c.attempts === 0)).toBe(true);
    r = await t.drive();
    expect(r!.streamSetup![0].state).toBe('ready');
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
    expect(r2!.streamSetup![0]).toMatchObject({ state: 'ready', enabledSource: true });
    expect(t2.g.inputs.get('in_cribl_http')).toMatchObject({ disabled: false, port: 10200, tls: { disabled: false } });
    expect(t2.g.commits[0].files).toContain('groups/default/local/cribl/inputs.yml');
  });

  it('refuses when the routes file holds someone else’s uncommitted changes, and never commits them', async () => {
    const t = setup(direct(routing()));
    t.g.pending.add('groups/default/local/cribl/routes.yml');
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.status).toBe('failed');
    expect(r!.streamSetup![0].error).toMatch(/uncommitted changes in routes.yml/);
    expect(t.g.commits).toHaveLength(0);
    expect(t.g.routes.routes[0].id).toBe('r_fw');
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
    t.g.pending.add('groups/default/local/cribl/routes.yml'); // someone edits routes during the run
    const done = await t.until((r) => r.status !== 'running');
    expect(done.status).toBe('completed');
    expect(done.streamSetup![0].cleanup).toBe('failed');
    expect(done.streamSetup![0].error).toMatch(/Clean up now/);
    t.g.pending.delete('groups/default/local/cribl/routes.yml');
    const again = await applyCommand(done, { id: 'c2', runId: 'r1', type: 'cleanupStream', at: 1 }, { api: t.api, now: t.now, engine: 'backend' });
    await t.store.saveRun(again, { wasActive: false });
    const cleaned = await t.until((r) => r.streamSetup![0].cleanup === 'completed');
    expect(cleaned.status).toBe('completed');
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
    expect(r!.streamSetup!.every((s) => s.state === 'ready')).toBe(true);
    expect(t.g.routes.routes.slice(0, 2).map((x) => x.id).sort()).toEqual(['search_splitter_r1_d1', 'search_splitter_r1_d2']);
  });
});

describe('stream routing: AI tool spec', () => {
  it('routeTo becomes route mode with cleanup; manualRouting marks only; nothing set changes nothing', async () => {
    const { routingFromSpec, destinationsFromSpec } = await import('../shared/agent/spec.ts');
    expect(routingFromSpec({ routeTo: ['a', 'b'], routeCleanup: 'disable' })).toEqual({ mode: 'route', outputs: ['a', 'b'], cleanup: 'disable', enableSource: undefined });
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
    expect(routingSummary([a], () => undefined).join('\n')).toMatch(/already in place, nothing in Stream changes/);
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

  it('the first run adds it and keeps it; the next run reuses it with no commit or deploy', async () => {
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
    // Clean up now does not touch a reusable Route.
    const after = await applyCommand(done, { id: 'c', runId: 'r1', type: 'cleanupStream', at: 1, cleanupMode: 'remove' }, { api: t.api, now: t.now, engine: 'backend' });
    expect(after.streamSetup![0].cleanup).toBe('skipped');

    const r2 = createRun(config(direct(reuse({ outputs: ['s3_archive', 'splunk_hec'] }))), 'backend', 'r2', t.now());
    await t.store.saveRun(r2);
    const second = await driveRun('r2', { api: t.api, store: t.store, engine: 'backend', now: t.now });
    expect(second!.streamSetup![0]).toMatchObject({ state: 'ready', reused: true, routeId: s.routeId });
    expect(t.g.commits).toHaveLength(1);
    expect(t.g.deploys).toHaveLength(1);
    expect(t.g.routes.routes.filter((x) => x.id === s.routeId)).toHaveLength(1);
  });

  it('puts back a reusable Route that was changed or disabled, with one commit and deploy', async () => {
    const t = setup(direct(reuse()));
    const [plan] = t.run.streamSetup!;
    t.g.routes = withRoute(t.g.routes, { ...buildRoute(plan, 'x'), disabled: true });
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'ready' });
    expect(r!.streamSetup![0].reused).toBeFalsy();
    expect(t.g.routes.routes[0]).toMatchObject({ id: plan.routeId, output: 'splunk_hec' });
    expect(t.g.routes.routes[0].disabled).toBeFalsy();
    expect(t.g.commits).toHaveLength(1);
  });

  it('a Route in place but not committed: waits, then refuses without committing anything', async () => {
    const t = setup(direct(reuse()));
    const [plan] = t.run.streamSetup!;
    t.g.routes = withRoute(t.g.routes, buildRoute(plan, 'x'));
    t.g.pending.add('groups/default/local/cribl/routes.yml');
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0].state).toBe('pending');
    expect(r!.chunks.every((c) => c.attempts === 0)).toBe(true);
    r = await t.until((x) => x.status === 'failed', 60_000, 30);
    expect(r.streamSetup![0].error).toMatch(/uncommitted changes/);
    expect(t.g.commits).toHaveLength(0);
    expect(t.g.routes.routes[0].id).toBe(plan.routeId); // left as it was
  });

  it('the AI tool spec passes routeReuse through', async () => {
    const { routingFromSpec } = await import('../shared/agent/spec.ts');
    expect(routingFromSpec({ routeTo: ['a'], routeReuse: true })).toMatchObject({ mode: 'route', reuse: true });
    expect(routingFromSpec({ routeTo: ['a'] })).not.toHaveProperty('reuse');
  });
});

describe('stream routing: commit and deploy', () => {
  const post = (t: ReturnType<typeof setup>, path: string, body: unknown) =>
    t.cribl.fetch(`/api/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  /** Someone commits everything pending in default and deploys it, in Stream. */
  const userCommitDeploy = async (t: ReturnType<typeof setup>, deploy = true) => {
    const c = await post(t, '/version/commit', { message: 'by hand', group: 'default', effective: true });
    if (deploy) await post(t, '/products/stream/groups/default/deploy', { version: c.items[0].commit });
  };
  /** Someone else's change, committed in default but never deployed. */
  const othersCommit = (t: ReturnType<typeof setup>) => {
    t.g.pending.add('groups/default/local/cribl/pipelines/main/conf.yml');
    return userCommitDeploy(t, false);
  };

  it('pre-flight: only the group\'s committed, undeployed files count, not uncommitted ones', () => {
    const changed = ['groups/default/local/cribl/pipelines/main/conf.yml', 'groups/default/local/cribl/routes.yml', 'groups/prod/local/cribl/routes.yml'];
    expect(undeployedChanges('default', changed, { modified: ['groups/default/local/cribl/routes.yml'] })).toEqual(['groups/default/local/cribl/pipelines/main/conf.yml']);
    expect(undeployedChanges('default', undefined, undefined)).toEqual([]);
    const s = { group: 'default', routerId: undefined };
    expect(preflightAdvice({ uncommitted: ['groups/default/local/cribl/routes.yml'], undeployed: [] }, s, routing()).level).toBe('danger');
    expect(preflightAdvice({ uncommitted: [], undeployed: ['groups/default/local/cribl/pipelines/main/conf.yml'] }, s, routing()).text).toMatch(/waits for someone to deploy default/);
    expect(preflightAdvice({ uncommitted: [], undeployed: ['groups/default/local/cribl/pipelines/main/conf.yml'] }, s, routing({ deployOthers: true })).text).toMatch(/makes them live too/);
    expect(preflightAdvice({ uncommitted: ['groups/default/local/cribl/routes.yml'], undeployed: [] }, s, routing({ deploy: 'manual' })).level).toBe('ok');
    expect(preflightAdvice({ uncommitted: [], undeployed: [] }, s, routing()).text).toMatch(/commits only routes.yml and deploys/);
  });

  it('never deploys other people\'s undeployed commits: commits its own files and waits for a deploy in Stream', async () => {
    const t = setup(direct(routing()));
    await othersCommit(t);
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'deploy', othersUndeployed: ['groups/default/local/cribl/pipelines/main/conf.yml'] });
    expect(t.g.commits.map((c) => c.message)).toEqual(['by hand', 'Search Splitter: route for run ' + t.run.config.name + ' (r1)']);
    expect(t.g.deploys).toHaveLength(0);
    expect(r!.log.some((l) => /did not deploy/.test(l.message))).toBe(true);
    t.advance(60_000);
    r = await t.drive();
    expect(r!.chunks.every((c) => c.attempts === 0)).toBe(true);
    // Someone deploys in Stream: the run notices and starts.
    await post(t, '/products/stream/groups/default/deploy', { version: t.g.commits[1].commit });
    t.advance(60_000);
    r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'ready' });
    expect(r!.streamSetup![0].awaiting).toBeUndefined();
  });

  it('deploys them too when the user allowed it', async () => {
    const t = setup(direct(routing({ deployOthers: true })));
    await othersCommit(t);
    await t.store.saveRun(t.run);
    const r = await t.drive();
    expect(r!.streamSetup![0].state).toBe('ready');
    expect(t.g.deploys).toHaveLength(1);
    expect(r!.log.some((l) => /also made pipelines\/main\/conf.yml live/.test(l.message))).toBe(true);
  });

  it('manual: writes the Route, commits and deploys nothing, and starts once someone does both', async () => {
    const t = setup(direct(routing({ deploy: 'manual', outputs: ['splunk_hec', 's3_archive'] })));
    t.g.pending.add('groups/default/local/cribl/routes.yml'); // someone's edit: fine in manual mode
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'commit' });
    expect(t.g.routes.routes[0].id).toBe('search_splitter_r1_send');
    expect(t.g.commits).toHaveLength(0);
    expect(t.g.deploys).toHaveLength(0);
    // Committed but not deployed yet: still waiting, now for the deploy.
    await userCommitDeploy(t, false);
    t.advance(60_000);
    r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'deploy' });
    await post(t, '/products/stream/groups/default/deploy', { version: t.g.commits[0].commit });
    t.advance(60_000);
    r = await t.drive();
    expect(r!.streamSetup![0].state).toBe('ready');
    // Cleanup: removes the Route and Router, leaves commit and deploy to the user.
    const done = await t.until((x) => x.status !== 'running');
    expect(done.streamSetup![0]).toMatchObject({ cleanup: 'completed', cleanupUncommitted: true });
    expect(t.g.routes.routes.some((x) => x.id === 'search_splitter_r1_send')).toBe(false);
    expect(t.g.commits).toHaveLength(1);
    expect(t.g.deploys).toHaveLength(1);
  });

  it('cleanup commits but does not deploy over other people\'s undeployed commits', async () => {
    const t = setup(direct(routing()));
    await t.store.saveRun(t.run);
    await t.until((r) => r.streamSetup![0].state === 'ready');
    await othersCommit(t);
    const done = await t.until((r) => r.status !== 'running');
    expect(done.streamSetup![0]).toMatchObject({ cleanup: 'completed', cleanupUncommitted: true });
    expect(t.g.deploys).toHaveLength(1); // only setup's
    expect(done.log.some((l) => /committed .* but did not deploy/.test(l.message))).toBe(true);
  });

  it('a reusable Route in place but uncommitted waits in manual mode instead of refusing', async () => {
    const t = setup(direct(routing({ reuse: true, deploy: 'manual' })));
    t.g.routes = withRoute(t.g.routes, buildRoute(t.run.streamSetup![0], 'x'));
    t.g.pending.add('groups/default/local/cribl/routes.yml');
    await t.store.saveRun(t.run);
    let r = await t.drive();
    expect(r!.streamSetup![0]).toMatchObject({ state: 'pending', awaiting: 'commit' });
    await userCommitDeploy(t);
    t.advance(60_000);
    r = await t.drive();
    expect(r!.streamSetup![0].state).toBe('ready');
    expect(t.g.commits.map((c) => c.message)).toEqual(['by hand']);
  });
});

describe('stream routing: Cribl Lake Destinations', () => {
  it('creates the Lake dataset, then a Cribl Lake Destination for it, routes there and keeps both', async () => {
    const r = routing({ outputs: ['splunk_hec', 'search_splitter_lake_fw_replay'], lakeOutputs: [{ datasetId: 'fw_replay', create: { retentionDays: 14 } }] });
    const t = setup(direct(r));
    expect(t.run.streamSetup![0].lakeOutputs).toEqual([{ datasetId: 'fw_replay', create: { retentionDays: 14 } }]);
    await t.store.saveRun(t.run);
    const first = await t.drive();
    expect(first!.streamSetup![0]).toMatchObject({ state: 'ready', createdDatasets: ['fw_replay'], createdOutputs: ['search_splitter_lake_fw_replay'] });
    expect(t.cribl.datasets.has('fw_replay')).toBe(true);
    expect(t.g.outputs.get('search_splitter_lake_fw_replay')).toMatchObject({ type: 'cribl_lake', destPath: 'fw_replay', storageLocationId: 'cribl_lake' });
    const router = t.g.outputs.get('search_splitter_r1_send')!;
    expect((router.rules as Array<{ output: string }>).map((x) => x.output)).toEqual(['splunk_hec', 'search_splitter_lake_fw_replay']);
    expect(t.g.commits[0].files).toEqual(['groups/default/local/cribl/routes.yml', 'groups/default/local/cribl/outputs.yml']);
    const done = await t.until((x) => x.status !== 'running');
    expect(done.streamSetup![0].cleanup).toBe('completed');
    expect(t.g.outputs.has('search_splitter_r1_send')).toBe(false); // the router goes
    expect(t.g.outputs.has('search_splitter_lake_fw_replay')).toBe(true); // the Lake Destination stays
  });

  it('one Lake dataset alone: the Route points straight at its Destination; an existing one is reused', async () => {
    const r = routing({ outputs: ['search_splitter_lake_web'], lakeOutputs: [{ datasetId: 'web' }] });
    const t = setup(direct(r));
    t.g.outputs.set('search_splitter_lake_web', { id: 'search_splitter_lake_web', type: 'cribl_lake', destPath: 'web' });
    await t.store.saveRun(t.run);
    const first = await t.drive();
    expect(first!.streamSetup![0].createdOutputs).toBeUndefined();
    expect(t.g.routes.routes[0]).toMatchObject({ output: 'search_splitter_lake_web' });
    expect(t.g.commits[0].files).toEqual(['groups/default/local/cribl/routes.yml']);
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
    expect(routingSummary([s], () => undefined).join('\n')).toMatch(/create Lake dataset web \(7 days retention.*add Cribl Lake Destination search_splitter_lake_web/);
  });
});
