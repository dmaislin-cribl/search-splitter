// Short Cribl System Messages (the notification bell) as a run moves through its stages, when
// RunConfig.stageMessages is on. The engine posts them straight to /system/messages, so they appear
// at once (alerts to notification targets go through a scheduled saved search instead).

import { alertEvents, alertsOnStatus, type SystemMessage } from './notify.js';
import { leafChunks } from './chunking.js';
import { runStats } from './stats.js';
import type { Run } from './types.js';

export type StageKey = 'started' | 'held' | 'ready' | 'delivering' | 'completed' | 'completed_with_errors' | 'failed' | 'canceled';

const n = (v: number | undefined) => (v ?? 0).toLocaleString('en-US');

/** The stage a run is in now, if it is one that gets a message. */
export function currentStage(run: Run): StageKey | undefined {
  switch (run.status) {
    case 'completed':
    case 'completed_with_errors':
    case 'failed':
    case 'canceled':
      return run.status;
    case 'waiting_to_send':
      return run.cache?.sendRequested ? 'delivering' : 'ready';
    case 'running':
      if (run.streamSetup?.some((x) => x.awaiting && x.state === 'pending')) return 'held';
      return run.chunks.some((c) => c.attempts > 0) ? 'started' : undefined;
    default:
      return undefined;
  }
}

/** One short message for a stage: a title saying the stage, one line of text. */
export function stageMessage(run: Run, stage: StageKey, nowMs: number): SystemMessage {
  const name = `"${run.config.name}"`;
  const leaves = leafChunks(run.chunks);
  const failed = leaves.filter((c) => c.status === 'failed').length;
  const events = runStats(run, nowMs).events;
  const lake = run.config.delivery === 'lake';
  const groups = [...new Set((run.streamSetup ?? []).filter((x) => x.awaiting).map((x) => x.group))].join(', ');
  const m: Record<StageKey, [SystemMessage['severity'], string, string]> = {
    started: ['info', 'started', `${name} started: ${n(leaves.length)} chunks of ${run.config.chunkLabel}.`],
    held: ['warn', 'on hold', `${name} is waiting for you: commit and deploy ${groups || 'the Worker Group'} in Stream.`],
    ready: ['warn', 'ready to deliver', `${name}: cache ready, ${n(run.cache?.verifyCount)} events. Choose Deliver in Search Splitter.`],
    delivering: ['info', 'delivering', `${name}: delivering ${n(run.cache?.verifyCount)} events.`],
    completed: ['info', 'finished', lake ? `${name} delivered ${n(run.cache?.verifyCount ?? events)} events.` : `${name} finished: ${n(events)} events.`],
    completed_with_errors: ['warn', 'finished with errors', `${name} finished with errors: ${n(failed)} of ${n(leaves.length)} chunks failed.`],
    failed: ['error', 'failed', `${name} failed. Open it in Search Splitter to see why.`],
    canceled: ['info', 'stopped', `${name} was stopped.`],
  };
  const [severity, word, text] = m[stage];
  return { id: `search_splitter_${run.id}_${stage}`, severity, title: `Search Splitter: ${word}`, text, time: nowMs };
}

/** Skip a stage the run alert already reports. Every alert reaches the bell (Cribl copies each
 * notification to System Messages), so the bell doesn't say it twice. */
export function alertCovers(run: Run, stage: StageKey): boolean {
  const a = run.config.alert;
  if (!a?.notify?.length) return false;
  if (stage === 'ready') return alertEvents(a).includes('cache_ready');
  return ['completed', 'completed_with_errors', 'failed', 'canceled'].includes(stage) && alertsOnStatus(a, stage);
}
