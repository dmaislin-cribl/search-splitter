import { describe, expect, it } from 'vitest';
import { createRun } from '../shared/runs.ts';
import { LAKE_STAGING_SECONDS, lakeDestinationsOf, lakeStagingText } from '../shared/streamRouting.ts';
import type { Run, StreamRouting } from '../shared/types.ts';
import { slowStep } from '../src/components/RunProgressDialog.tsx';
import { config } from './helpers.ts';

const routing = (over: Partial<StreamRouting> = {}): StreamRouting => ({ mode: 'route', outputs: ['devnull'], cleanup: 'remove', ...over });
const run = (r: StreamRouting = routing()): Run => createRun(config({ delivery: 'direct', send: { group: 'default', tee: false, routing: r } }), 'backend', 'r1', 1_000);

describe('progress dialogs and the Lake staging note', () => {
  it('explains the commit and deploy while Stream is being set up, then nothing once it is live', () => {
    const r = run();
    expect(r.streamSetup?.[0].state).toBe('pending');
    const step = slowStep(r)!;
    expect(step.key).toBe('r1:stream-setup');
    expect(step.text).toMatch(/commit.*deploy.*few moments/i);
    r.streamSetup![0].state = 'ready';
    expect(slowStep(r)).toBeUndefined();
  });

  it('no setup dialog while the run waits for the user to commit or deploy', () => {
    const r = run();
    r.streamSetup![0].awaiting = 'commit';
    expect(slowStep(r)).toBeUndefined();
  });

  it('explains the cleanup commit and deploy after the run ends', () => {
    const r = run();
    Object.assign(r.streamSetup![0], { state: 'ready', written: true, cleanup: 'pending' });
    r.status = 'completed';
    expect(slowStep(r)?.key).toBe('r1:stream-cleanup');
    r.streamSetup![0].cleanup = 'completed';
    expect(slowStep(r)).toBeUndefined();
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
