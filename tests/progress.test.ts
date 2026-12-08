import { describe, expect, it } from 'vitest';
import { createRun } from '../shared/runs.ts';
import { summarize } from '../shared/store.ts';
import { waitingReason } from '../shared/health.ts';
import { LAKE_STAGING_SECONDS, lakeDestinationsOf, lakeStagingText } from '../shared/streamRouting.ts';
import type { Run, StreamRouting } from '../shared/types.ts';
import { slowStep } from '../src/components/RunProgressDialog.tsx';
import { config } from './helpers.ts';

const routing = (over: Partial<StreamRouting> = {}): StreamRouting => ({ mode: 'route', outputs: ['devnull'], cleanup: 'remove', ...over });
const run = (r: StreamRouting = routing()): Run => createRun(config({ delivery: 'direct', send: { group: 'default', tee: false, routing: r } }), 'backend', 'r1', 1_000);

describe('progress dialogs and the Lake staging note', () => {
  it('says the app adds the Route without committing, then asks the user to commit and deploy', () => {
    const r = run();
    expect(r.streamSetup?.[0].state).toBe('pending');
    const step = slowStep(r)!;
    expect(step.key).toBe('r1:stream-setup');
    expect(step.text).toMatch(/waits for them to be committed and deployed: press Review, commit and deploy/);
    r.streamSetup![0].awaiting = 'commit';
    r.streamSetup![0].commitFiles = ['groups/default/local/cribl/pipelines/route.yml'];
    const hold = slowStep(r)!;
    expect(hold).toMatchObject({ title: 'Commit and deploy to start sending', action: true });
    expect(hold.text).toMatch(/commit .*route\.yml.* in Worker Group default, then deploy default/);
    r.streamSetup![0].awaiting = 'deploy';
    expect(slowStep(r)!.key).not.toBe(hold.key);
    expect(slowStep(r)!.text).toMatch(/deploy Worker Group default/);
    Object.assign(r.streamSetup![0], { state: 'ready', awaiting: undefined });
    expect(slowStep(r)).toBeUndefined();
  });

  it('after the run: cleanup, then a reminder to commit and deploy it for an hour', () => {
    const r = run();
    Object.assign(r.streamSetup![0], { state: 'ready', written: true, cleanup: 'pending' });
    r.status = 'completed';
    r.finishedAt = 10_000;
    expect(slowStep(r, 10_000)?.key).toBe('r1:stream-cleanup');
    Object.assign(r.streamSetup![0], { cleanup: 'completed', written: false, cleanupUncommitted: true });
    expect(slowStep(r, 10_000)).toMatchObject({ key: 'r1:stream-cleanup-commit', action: true });
    expect(slowStep(r, 10_000)!.text).toMatch(/removed .*commit .* deploy default/);
    expect(slowStep(r, 10_000 + 2 * 60 * 60_000)).toBeUndefined();
    r.streamSetup![0].cleanupUncommitted = false;
    expect(slowStep(r, 10_000)).toBeUndefined();
  });

  it('the Runs list and Health show a run on hold', () => {
    const r = run();
    r.status = 'running';
    expect(summarize(r).streamHold).toBeUndefined();
    r.streamSetup![0].awaiting = 'commit';
    expect(summarize(r).streamHold).toEqual([{ group: 'default', awaiting: 'commit' }]);
    expect(waitingReason(r, 1_000)).toBe('On hold: commit and deploy Worker Group default in Stream to start sending.');
    r.status = 'canceled';
    expect(summarize(r).streamHold).toBeUndefined();
  });

  it('explains count checks and late recounts while they run', () => {
    const r = run();
    r.streamSetup![0].state = 'ready';
    r.countCheck = { state: 'running', then: 'completed', startedAt: 1 };
    expect(slowStep(r)).toMatchObject({ key: 'r1:count-check', title: 'Checking the counts' });
    r.countCheck.state = 'completed';
    r.lateCheck = { state: 'running', dueAt: 1 };
    expect(slowStep(r)?.key).toBe('r1:late-check');
  });

  it('Lake Destinations: the ones the app creates and existing cribl_lake ones, only when routed to', () => {
    const r = routing({ outputs: ['devnull', 'search_splitter_lake_fw', 'my_lake'], lakeOutputs: [{ datasetId: 'fw' }], lakeDestinations: ['my_lake', 'gone'] });
    expect(lakeDestinationsOf(r)).toEqual(['search_splitter_lake_fw', 'my_lake']);
    expect(lakeDestinationsOf(routing())).toEqual([]);
    expect(lakeStagingText(['my_lake'])).toMatch(new RegExp(`${LAKE_STAGING_SECONDS} seconds by default.*about 5 minutes`));
  });

  it('the setup dialog carries the Lake note when the run routes to Lake', () => {
    const step = slowStep(run(routing({ outputs: ['my_lake'], lakeDestinations: ['my_lake'] })))!;
    expect(step.note).toMatch(/Cribl Lake Destination my_lake are staged|Cribl Lake Destination my_lake is|staged first/);
  });
});
