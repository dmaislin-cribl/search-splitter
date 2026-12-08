// Lake arrival check: a run that routes to a Cribl Lake Destination through Stream sends its events
// to Stream, which stages them in files on its Workers and writes each file to Lake only when it
// closes (Max file open time, 300 s by default). So the run waits at least that long after its last
// send, then counts its events in each Lake dataset (they carry sc_route) and compares that with
// what it sent. The engine side is shared/engine/arrival.ts. Pure, for tests.

import { leafChunks } from './chunking.js';
import { kqlString, MARKER_FIELD, targetMarker } from './query.js';
import { lakeDestinationsOf, lakeOutputId, routedTargets } from './streamRouting.js';
import type { ArrivalCheck, ArrivalTarget, Run, RunConfig } from './types.js';

/** Stream's default Max file open time for a Cribl Lake Destination: the shortest wait allowed. */
export const LAKE_ARRIVAL_MIN_SECONDS = 300;
/** The longest wait New run and the tools accept. */
export const LAKE_ARRIVAL_MAX_SECONDS = 3600;
/** After the wait, count again this often until every dataset holds what was sent... */
export const ARRIVAL_RECOUNT_MS = 60_000;
/** ...for at most this long (Lake makes files searchable gradually). */
export const ARRIVAL_SETTLE_MS = 10 * 60_000;
/** Tries per dataset when a count search fails. */
export const ARRIVAL_TRIES = 3;

type Cfg = Pick<RunConfig, 'delivery' | 'send' | 'lake' | 'lakeArrivalCheck' | 'lakeArrivalWaitSeconds'>;

/** Cribl Lake Destinations the run sends to through Stream. */
export function stagedLakeOutputs(config: Pick<RunConfig, 'delivery' | 'send' | 'lake'>): string[] {
  return [...new Set(routedTargets(config).flatMap((t) => (t.send.routing ? lakeDestinationsOf(t.send.routing) : [])))];
}

/** The run sends to a Lake Destination through Stream and the check isn't turned off. */
export function arrivalApplies(config: Cfg): boolean {
  return config.lakeArrivalCheck !== false && stagedLakeOutputs(config).length > 0;
}

/** The wait the run asked for, in seconds: never under LAKE_ARRIVAL_MIN_SECONDS. */
export function arrivalWaitSeconds(config: Pick<RunConfig, 'lakeArrivalWaitSeconds'>): number {
  const asked = config.lakeArrivalWaitSeconds;
  const s = Number.isFinite(asked) ? Math.round(asked!) : LAKE_ARRIVAL_MIN_SECONDS;
  return Math.min(LAKE_ARRIVAL_MAX_SECONDS, Math.max(LAKE_ARRIVAL_MIN_SECONDS, s));
}

/** "5 minutes", "5 min 30 s", "1 hour". */
export function waitText(seconds: number): string {
  if (seconds >= 3600 && seconds % 3600 === 0) return seconds === 3600 ? '1 hour' : `${seconds / 3600} hours`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (!m) return `${s} seconds`;
  return s ? `${m} min ${s} s` : `${m} ${m === 1 ? 'minute' : 'minutes'}`;
}

/** What the check adds, for New run and the tools: the user should know the run isn't verified sooner. */
export function arrivalDelayText(config: Cfg): string {
  const w = arrivalWaitSeconds(config);
  const ids = stagedLakeOutputs(config);
  const which = ids.length === 1 ? `the Lake Destination ${ids[0]}` : `the Lake Destinations ${ids.join(', ')}`;
  return `Checking that the events arrived in Lake adds at least ${waitText(w)} after the last send, often a few minutes more: Stream stages events for ${which} and writes each file to Lake only when it closes (Max file open time, ${LAKE_ARRIVAL_MIN_SECONDS} seconds by default; the app waits longer if a Destination keeps files open longer). Then it counts the run's events in each dataset once a minute until they are all there, for up to ${ARRIVAL_SETTLE_MS / 60_000} minutes. The run itself finishes as usual, but its Validation verdict stays Not fully verified, and the app holds its Stream cleanup, until then.`;
}

/** When the run's last events went to Stream: the last chunk (direct), or the last delivery (Lake cache). */
export function lastSentAt(run: Pick<Run, 'config' | 'chunks' | 'cache' | 'finishedAt'>): number | undefined {
  if (run.config.delivery === 'direct') {
    const at = leafChunks(run.chunks).map((c) => c.completedAt ?? 0);
    return at.length ? Math.max(...at) || undefined : undefined;
  }
  const batches = (run.cache?.deliveries ?? []).map((b) => b.completedAt ?? 0);
  const last = batches.length ? Math.max(...batches) : 0;
  if (last) return last;
  return run.cache?.send === 'completed' ? run.finishedAt : undefined;
}

/** Events the run sent to one routed target (send metrics). */
export function sentTo(run: Pick<Run, 'config' | 'chunks' | 'cache'>, key: string): number | undefined {
  if (run.config.delivery === 'direct') {
    const done = leafChunks(run.chunks).filter((c) => c.status === 'completed' || c.sentCount !== undefined);
    if (!done.length || done.some((c) => c.sentCount === undefined)) return undefined;
    return done.reduce((n, c) => n + (c.sentCount ?? 0), 0);
  }
  const mine = (run.cache?.deliveries ?? []).filter((b) => b.dest === key && (b.status === 'completed' || b.events !== undefined));
  if (mine.length) return mine.some((b) => b.events === undefined) ? undefined : mine.reduce((n, b) => n + (b.events ?? 0), 0);
  return run.cache?.sendEvents;
}

/** One target per Lake Destination the run routes to, with what it sent there. */
export function arrivalTargets(run: Pick<Run, 'id' | 'config' | 'chunks' | 'cache'>): ArrivalTarget[] {
  const out: ArrivalTarget[] = [];
  for (const t of routedTargets(run.config)) {
    const r = t.send.routing;
    if (!r) continue;
    const created = new Map((r.lakeOutputs ?? []).map((l) => [lakeOutputId(l.datasetId), l.datasetId]));
    for (const outputId of lakeDestinationsOf(r)) {
      out.push({
        key: t.key,
        group: t.send.group || 'default',
        outputId,
        ...(created.has(outputId) ? { dataset: created.get(outputId) } : {}),
        marker: targetMarker(t.send, run.id, t.key),
        ...(r.mode === 'route' && r.reuse ? { shared: true } : {}),
        ...(sentTo(run, t.key) !== undefined ? { expected: sentTo(run, t.key) } : {}),
      });
    }
  }
  return out;
}

/** Counts the run's events (by sc_route) in one Lake dataset. */
export function arrivalCountQuery(dataset: string, marker: string): string {
  return `dataset=${kqlString(dataset)} | where ${MARKER_FIELD} == ${kqlString(marker)} | summarize n=count()`;
}

/** The time range to count over, seconds: the run's range, or all time when _time comes from an event field. */
export function arrivalRange(config: Pick<RunConfig, 'earliest' | 'latest' | 'eventTime'>, now: number): [number, number] {
  return config.eventTime?.field ? [0, Math.ceil(now / 1000)] : [config.earliest, config.latest];
}

/** A target is finished: everything sent is there, it gave up, or it can't be counted. */
export function targetDone(t: ArrivalTarget): boolean {
  if (t.stable) return true;
  if (!t.dataset) return !!t.error;
  if (t.found !== undefined && t.expected !== undefined && t.found >= t.expected) return true;
  return !!t.error && !t.jobId && (t.tries ?? 0) >= ARRIVAL_TRIES;
}

export type ArrivalResult = 'pass' | 'missing' | 'extra' | 'unknown';

/** One target's outcome. */
export function targetResult(t: ArrivalTarget): ArrivalResult {
  if (t.found === undefined || t.expected === undefined) return 'unknown';
  if (t.found < t.expected) return 'missing';
  if (t.found > t.expected && !t.shared) return 'extra';
  return 'pass';
}

function line(t: ArrivalTarget): string {
  const where = t.dataset ? `${t.dataset} (${t.outputId})` : t.outputId;
  const found = t.found === undefined ? '?' : t.found.toLocaleString('en-US');
  const sent = t.expected === undefined ? '?' : t.expected.toLocaleString('en-US');
  switch (targetResult(t)) {
    case 'pass':
      return `${where}: ${found} of ${sent} sent${t.shared ? ' (a reusable Route: the count can include other runs’ events)' : ''}.`;
    case 'missing':
      return `${where}: ${found} of ${sent} sent, ${(t.expected! - t.found!).toLocaleString('en-US')} not there yet.`;
    case 'extra':
      return `${where}: ${found}, more than the ${sent} sent (a retried chunk can send some events twice).`;
    default:
      return `${where}: ${t.error ?? (t.expected === undefined ? 'Cribl reported no send count to compare with.' : 'not counted.')}`;
  }
}

/** One line for the log and the Validation tab. */
export function describeArrival(ac: Pick<ArrivalCheck, 'targets' | 'waitSeconds'>): string {
  return `Counted in Lake ${waitText(ac.waitSeconds)} or more after the last send. ${ac.targets.map(line).join(' ')}`;
}

/** The check's state for Validation: pass, fail (events missing), warn (extra or not counted), unknown (waiting). */
export function arrivalState(ac: ArrivalCheck | undefined): 'pass' | 'fail' | 'warn' | 'unknown' {
  if (!ac || ac.state === 'pending' || ac.state === 'running') return 'unknown';
  const r = ac.targets.map(targetResult);
  if (r.includes('missing')) return 'fail';
  if (ac.state === 'failed' || r.includes('unknown') || r.includes('extra')) return 'warn';
  return 'pass';
}
