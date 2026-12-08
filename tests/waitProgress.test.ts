import { describe, expect, it } from 'vitest';
import { alertFireAt } from '../shared/notify.ts';
import { alertWait, clock, lakeStaging, waitProgress } from '../shared/progress.ts';
import { createRun } from '../shared/runs.ts';
import type { Run } from '../shared/types.ts';
import { config } from './helpers.ts';

const T0 = 1_800_000_000_000;

function finishedChunks(run: Run, at: number): Run {
  run.chunks = run.chunks.map((c) => ({ ...c, status: 'completed' as const, startedAt: at - 60_000, completedAt: at }));
  return run;
}

describe('progress of slow waits', () => {
  it('formats the countdown', () => {
    expect(clock(45_000)).toBe('45 s');
    expect(clock(245_000)).toBe('4:05');
    expect(clock(2 * 3600_000 + 10 * 60_000)).toBe('2 h 10 min');
  });

  it('Verify counts: chunks counted, with the time left at the rate so far', () => {
    const run = finishedChunks(createRun(config({ verifyCounts: true }), 'backend', 'r1', T0), T0);
    run.status = 'running';
    run.countCheck = { state: 'running', then: 'completed', startedAt: T0 };
    run.chunks[0].check = { source: 10 };
    const w = waitProgress(run, T0 + 60_000)!;
    expect(w.kind).toBe('count-check');
    expect(w.percent).toBe(33);
    expect(w.text).toBe('1 of 3 chunks counted at the source · about 2:00 left');
    run.chunks[0].check = undefined;
    expect(waitProgress(run, T0 + 30_000)!.text).toMatch(/0 of 3 .*30 s so far, estimating time left/);
  });

  it('Lake cache: elapsed against the usual time, and the next count', () => {
    const run = createRun(config({ delivery: 'lake' }), 'backend', 'r2', T0);
    run.cache = { create: 'completed', verify: 'running', send: 'pending', cleanup: 'pending', verifyStartedAt: T0, verifyNextAt: T0 + 90_000, verifyCount: 1200 };
    const w = waitProgress(run, T0 + 60_000)!;
    expect(w.kind).toBe('cache-verify');
    expect(w.percent).toBe(20);
    expect(w.text).toMatch(/1:00 so far \(usually under 5 min, at most 15\), 1,200 counted · next count in 30 s/);
  });

  it('Stream Lake staging: counts down the file-close time after the last chunk', () => {
    const run = finishedChunks(createRun(config({ delivery: 'direct', send: { group: 'default', routing: { mode: 'route', outputs: ['search_splitter_lake_fw'], lakeOutputs: [{ datasetId: 'fw' }] } } as never }), 'backend', 'r3', T0), T0);
    const w = lakeStaging(run, T0 + 60_000)!;
    expect(w.leftMs).toBe(240_000);
    expect(w.percent).toBe(20);
    expect(w.text).toMatch(/files close in about 4:00/);
    expect(lakeStaging(run, T0 + 301_000)).toBeUndefined();
  });

  it('alerts: when Cribl sends it, and the extra time email takes', () => {
    const run = createRun(config({ alert: { on: 'always', notify: [{ id: 'mail', type: 'smtp', to: 'a@x.io' }] } }), 'backend', 'r4', T0);
    run.alerted = { at: T0, notified: ['mail'] };
    const fire = alertFireAt(T0);
    expect(alertWait(run, fire - 30_000)!.text).toBe('Cribl sends the alert in about 30 s; email can take a few minutes more');
    expect(alertWait(run, fire + 60_000)!.text).toMatch(/email can take a few minutes to arrive/);
    expect(alertWait(run, fire + 10 * 60_000)).toBeUndefined();
  });
});

import { objectFormatText, objectStoreFormat, pickableOutputs } from '../shared/streamRouting.ts';

describe('federated Destination format (shown, never changed)', () => {
  it('reads the format object stores write, JSON by default', () => {
    expect(objectStoreFormat({ id: 's', type: 's3' })).toBe('json');
    expect(objectStoreFormat({ id: 's', type: 's3', format: 'parquet' })).toBe('parquet');
    expect(objectStoreFormat({ id: 'b', type: 'azure_blob', format: 'raw' })).toBe('raw');
    expect(objectStoreFormat({ id: 'x', type: 'splunk' })).toBeUndefined();
    expect(pickableOutputs([{ id: 'arch', type: 's3', format: 'parquet' }, { id: 'siem', type: 'splunk' }])).toEqual([{ id: 'arch', type: 's3', format: 'parquet' }, { id: 'siem', type: 'splunk' }]);
  });

  it('says where to change a Destination whose format differs from the one wanted', () => {
    const t = objectFormatText('default', [{ id: 'arch', type: 's3', format: 'json' }], 'parquet');
    expect(t).toMatch(/^arch \(Amazon S3\) writes JSON\./);
    expect(t).toMatch(/To land Parquet, change arch in Stream \(Worker Group default > Data > Destinations/);
    expect(objectFormatText('default', [{ id: 'arch', type: 's3', format: 'parquet' }], 'parquet')).not.toMatch(/To land/);
  });
});
