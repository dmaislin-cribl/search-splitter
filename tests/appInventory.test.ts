import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { appDatasets, classifyGroup, deleteStreamItem, filesForDelete, lakeDestinationFor, ownerRun, runIndex } from '../shared/appInventory.ts';
import { createRun } from '../shared/runs.ts';
import { summarize } from '../shared/store.ts';
import type { RoutesTable } from '../shared/streamRouting.ts';
import { streamActions } from '../shared/streamActions.ts';
import { streamStepTexts } from '../src/components/StreamSteps.tsx';
import { FakeCribl, GUARD_VIOLATIONS } from './fakeCribl.ts';
import { config } from './helpers.ts';

const runs = [{ id: 'abc12', name: 'Replay A', active: false }, { id: 'abc1', name: 'Short', active: true }];
const table: RoutesTable = {
  id: 'default',
  routes: [
    { id: 'search_splitter_abc12_send', output: 'search_splitter_lake_fw', disabled: true },
    { id: 'search_splitter_abc1_send', output: 'search_splitter_abc1_send' },
    { id: 'search_splitter_shared_9f', output: 'splunk_hec' },
    { id: 'r_fw', output: 'search_splitter_lake_used' },
    { id: 'default', output: 'default' },
  ],
};
const outputs = [
  { id: 'search_splitter_abc1_send', type: 'router', rules: [{ output: 'splunk_hec' }] },
  { id: 'search_splitter_lake_fw', type: 'cribl_lake', destPath: 'fw' },
  { id: 'search_splitter_lake_used', type: 'cribl_lake', destPath: 'used' },
  { id: 'splunk_hec', type: 'splunk_hec' },
];

describe('Cleanup page inventory', () => {
  it('finds the owning run by the longest matching id', () => {
    expect(ownerRun('search_splitter_abc12_send', runs)?.name).toBe('Replay A');
    expect(ownerRun('search_splitter_abc1_send', runs)?.name).toBe('Short');
    expect(ownerRun('search_splitter_zzz_send', runs)).toBeUndefined();
  });

  it('lists only the app’s items and says what is in use, left over or reusable', () => {
    const inv = classifyGroup('default', table, outputs, { modified: ['groups/default/local/cribl/pipelines/route.yml'] }, runs, new Map());
    const by = Object.fromEntries(inv.items.map((i) => [`${i.kind}:${i.id}`, i]));
    expect(Object.keys(by).sort()).toEqual(['lake:search_splitter_lake_fw', 'lake:search_splitter_lake_used', 'route:search_splitter_abc12_send', 'route:search_splitter_abc1_send', 'route:search_splitter_shared_9f', 'router:search_splitter_abc1_send']);
    expect(by['route:search_splitter_abc12_send']).toMatchObject({ status: 'left_over', disabled: true, runName: 'Replay A' });
    expect(by['route:search_splitter_abc1_send']).toMatchObject({ status: 'in_use', blocked: 'Run Short is still using it.' });
    expect(by['route:search_splitter_shared_9f'].status).toBe('reusable');
    // A disabled Route doesn't count as sending; an enabled Route of someone else does.
    expect(by['lake:search_splitter_lake_fw']).toMatchObject({ status: 'left_over', dataset: 'fw' });
    expect(by['lake:search_splitter_lake_used']).toMatchObject({ status: 'in_use', blocked: 'Route r_fw still sends to it.' });
    expect(inv.pendingFiles).toEqual(['groups/default/local/cribl/pipelines/route.yml']);
  });

  it('lists the datasets the app created, and the Lake Destination still writing to one', () => {
    const a = createRun(config({ name: 'A' }), 'backend', 'ra', 1);
    a.status = 'completed';
    a.streamSetup = [{ key: 'send', group: 'default', routeId: 'search_splitter_ra_send', marker: 'ra_send', outputs: ['x'], state: 'ready', cleanup: 'completed', createdDatasets: ['Dev07A'], createdOutputs: ['search_splitter_lake_Dev07A'] }];
    const b = createRun(config({ name: 'B', export: { kind: 'lake', datasetId: 'exp1', lakeId: 'default', create: { retentionDays: 7 }, tag: true } }), 'backend', 'rb', 1);
    const ds = appDatasets([a, b], (r) => r.status === 'running');
    expect(ds.map((d) => [d.id, d.why, d.runName ?? '', !!d.inUse])).toEqual([['Dev07A', 'lake_destination', 'A', false], ['exp1', 'export', 'B', true], ['search_splitter_alerts', 'alerts', '', false]]);
    const { creators } = runIndex([a], () => false);
    expect(creators.get('search_splitter_lake_Dev07A')?.name).toBe('A');
    const inv = classifyGroup('default', { id: 'default', routes: [] }, [{ id: 'search_splitter_lake_Dev07A', type: 'cribl_lake', destPath: 'Dev07A' }], undefined, [], creators);
    expect(lakeDestinationFor('Dev07A', [inv])).toMatchObject({ id: 'search_splitter_lake_Dev07A', runName: 'A', status: 'left_over' });
  });

  it('deletes one left-over item, and refuses what an active run or another Route uses, or anything not the app’s', async () => {
    const cribl = new FakeCribl();
    const api = new CriblApi((u, i) => cribl.fetch(u, i), '/api/v1');
    const g = cribl.stream.get('default')!;
    g.routes.routes.unshift({ id: 'search_splitter_old_send', output: 'search_splitter_old_send', disabled: true }, { id: 'r_mine', output: 'search_splitter_lake_x' });
    g.outputs.set('search_splitter_old_send', { id: 'search_splitter_old_send', type: 'router', rules: [] });
    g.outputs.set('search_splitter_lake_x', { id: 'search_splitter_lake_x', type: 'cribl_lake', destPath: 'x' });
    const before = g.routes.routes.length;
    await deleteStreamItem(api, { group: 'default', kind: 'route', id: 'search_splitter_old_send' }, []);
    expect(g.routes.routes.map((r) => r.id)).not.toContain('search_splitter_old_send');
    expect(g.routes.routes.length).toBe(before - 1);
    await deleteStreamItem(api, { group: 'default', kind: 'router', id: 'search_splitter_old_send' }, []);
    expect(g.outputs.has('search_splitter_old_send')).toBe(false);
    await expect(deleteStreamItem(api, { group: 'default', kind: 'lake', id: 'search_splitter_lake_x' }, [])).rejects.toThrow(/still sends/);
    await expect(deleteStreamItem(api, { group: 'default', kind: 'route', id: 'search_splitter_run9_send' }, ['run9'])).rejects.toThrow(/still using/);
    await expect(deleteStreamItem(api, { group: 'default', kind: 'route', id: 'r_mine' }, [])).rejects.toThrow(/Refusing/);
    await expect(deleteStreamItem(api, { group: 'default', kind: 'route', id: 'search_splitter_a_send' }, [], async () => undefined)).rejects.toThrow(/changing Worker Group default/);
    expect(filesForDelete({ group: 'default', kind: 'lake' })).toEqual(['groups/default/local/cribl/outputs.yml']);
    expect(GUARD_VIOLATIONS).toEqual([]);
  });
});

describe('commit and deploy steps', () => {
  it('numbered steps name the group and files', () => {
    expect(streamStepTexts('default', ['groups/default/local/cribl/pipelines/route.yml', 'groups/default/local/cribl/outputs.yml'], 'cleanup')).toEqual([
      'Open Worker Group default in Stream.',
      'Commit pipelines/route.yml, outputs.yml.',
      'Deploy default.',
      'The app checks every 30 seconds and marks the cleanup live by itself. Until then the group keeps running the old version.',
    ]);
  });

  it('a finished run whose cleanup is not live shows in the summary and the banner', () => {
    const r = createRun(config({ name: 'Replay' }), 'backend', 'r1', 1);
    r.status = 'completed';
    r.streamSetup = [{ key: 'send', group: 'default', routeId: 'search_splitter_r1_send', marker: 'r1_send', outputs: ['x'], state: 'ready', cleanup: 'completed', cleanupUncommitted: true }];
    const s = summarize(r);
    expect(s.streamCleanup).toEqual(['default']);
    const held = { ...summarize(createRun(config({ name: 'Held' }), 'backend', 'r2', 1)), status: 'running' as const, streamHold: [{ group: 'default', awaiting: 'commit' as const }] };
    expect(streamActions([s, held])).toEqual([{ group: 'default', hold: [{ id: 'r2', name: 'Held' }], cleanup: [{ id: 'r1', name: 'Replay' }] }]);
    delete r.streamSetup[0].cleanupUncommitted;
    expect(summarize(r).streamCleanup).toBeUndefined();
  });
});
