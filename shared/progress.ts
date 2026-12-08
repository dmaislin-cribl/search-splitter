// How far along the run's slow waits are, with a countdown or an estimate, so a step that takes
// minutes (counting the source, Lake settling, Stream's Lake staging, the alert) doesn't look stalled.
// Shown in the progress dialog, the stage tiles and the flow diagram. Pure, for tests.

import { leafChunks } from './chunking.js';
import { chunksToCount } from './countCheck.js';
import { alertFireAt, ALERT_LEAD_MS } from './notify.js';
import { lakeDestinationsOf, LAKE_STAGING_SECONDS, routedTargets } from './streamRouting.js';
import { lastSentAt, targetDone, waitText } from './arrival.js';
import type { Run } from './types.js';

/** Cache verify gives up after this (shared/engine/core.ts VERIFY_DEADLINE_MS). */
const VERIFY_LIMIT_MS = 15 * 60_000;
/** Lake usually settles within this. */
const VERIFY_TYPICAL_MS = 5 * 60_000;
/** After Cribl runs the alert search, email can take this long more. */
const EMAIL_EXTRA_MS = 5 * 60_000;

export interface WaitProgress {
  /** Which wait. */
  kind: 'count-check' | 'late-check' | 'cache-verify' | 'lake-staging' | 'lake-arrival' | 'alert';
  /** 0..100, when there is something to measure; otherwise only the text. */
  percent?: number;
  /** One short line: "12 of 40 chunks counted · about 3 min left". */
  text: string;
  /** Milliseconds left, when known or estimated. */
  leftMs?: number;
}

/** "4:05", "45 s", "about 12 min". */
export function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s >= 3600) return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Per-item progress with an ETA from the rate so far. */
function counted(kind: WaitProgress['kind'], done: number, total: number, startedAt: number | undefined, now: number, what: string): WaitProgress {
  const elapsed = startedAt ? now - startedAt : 0;
  const leftMs = done > 0 && done < total && elapsed > 0 ? (elapsed / done) * (total - done) : undefined;
  const eta = leftMs !== undefined ? `about ${clock(leftMs)} left` : done < total ? `${clock(elapsed)} so far, estimating time left` : '';
  return {
    kind,
    percent: total ? Math.round((done / total) * 100) : undefined,
    text: [`${done.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} ${what}`, eta].filter(Boolean).join(' · '),
    leftMs,
  };
}

/** Lake Destinations the run sends to through Stream (their events are staged in files first). */
export function stagedLakeDestinations(run: Pick<Run, 'config'>): string[] {
  return routedTargets(run.config).flatMap((t) => (t.send.routing ? lakeDestinationsOf(t.send.routing) : []));
}

/** The Lake arrival check: a countdown to when Stream has closed its files, then the counting. */
export function lakeArrival(run: Run, now: number): WaitProgress | undefined {
  const ac = run.arrivalCheck;
  if (!ac || (ac.state !== 'pending' && ac.state !== 'running')) return undefined;
  const ids = [...new Set(ac.targets.map((t) => t.outputId))].join(', ');
  if (ac.state === 'pending') {
    const total = ac.dueAt - ac.sentAt;
    const leftMs = Math.max(0, ac.dueAt - now);
    return {
      kind: 'lake-arrival',
      percent: total > 0 ? Math.min(100, Math.round(((total - leftMs) / total) * 100)) : undefined,
      text: `Stream is staging events for ${ids}: the app counts them in Lake in about ${clock(leftMs)} (it waits ${waitText(ac.waitSeconds)} after the last send, then counts once a minute)`,
      leftMs,
    };
  }
  const done = ac.targets.filter(targetDone).length;
  const left = ac.giveUpAt ? Math.max(0, ac.giveUpAt - now) : undefined;
  return {
    kind: 'lake-arrival',
    percent: ac.targets.length ? Math.round((done / ac.targets.length) * 100) : undefined,
    text: `Counting the run's events in Lake: ${done} of ${ac.targets.length} ${ac.targets.length === 1 ? 'dataset' : 'datasets'} complete${ac.nextAt && ac.nextAt > now ? ` · next count in ${clock(ac.nextAt - now)}` : ''}${left !== undefined ? ` · stops waiting in ${clock(left)}` : ''}`,
    leftMs: left,
  };
}

/** Stream's Lake staging: files close LAKE_STAGING_SECONDS after the last events, then are searchable. */
export function lakeStaging(run: Run, now: number): WaitProgress | undefined {
  const ids = stagedLakeDestinations(run);
  const sent = lastSentAt(run);
  if (!ids.length || !sent) return undefined;
  const total = LAKE_STAGING_SECONDS * 1000;
  const leftMs = sent + total - now;
  if (leftMs <= 0 || leftMs > total) return undefined;
  return {
    kind: 'lake-staging',
    percent: Math.round(((total - leftMs) / total) * 100),
    text: `Stream is staging events for ${ids.join(', ')}: files close in about ${clock(leftMs)}, then the data is searchable in Lake`,
    leftMs,
  };
}

/** The run alert: when Cribl sends it, and that email can take a few minutes more. */
export function alertWait(run: Run, now: number): WaitProgress | undefined {
  const a = run.alerted;
  if (!a?.notified?.length) return undefined;
  const fireAt = alertFireAt(a.at);
  const email = (run.config.alert?.notify ?? []).some((t) => t.type === 'smtp' && a.notified!.includes(t.id));
  const end = fireAt + (email ? EMAIL_EXTRA_MS : 60_000);
  if (now >= end) return undefined;
  const span = Math.max(ALERT_LEAD_MS, fireAt - a.at);
  if (now < fireAt) {
    return {
      kind: 'alert',
      percent: span > 0 ? Math.round(((now - a.at) / span) * 100) : undefined,
      text: `Cribl sends the alert in about ${clock(fireAt - now)}${email ? '; email can take a few minutes more' : ''}`,
      leftMs: fireAt - now,
    };
  }
  return { kind: 'alert', text: email ? 'Cribl has sent the alert; email can take a few minutes to arrive (check Spam if it doesn\'t)' : 'Cribl has sent the alert' };
}

/** The slow wait the run is in right now, if any. */
export function waitProgress(run: Run, now: number): WaitProgress | undefined {
  const leaves = leafChunks(run.chunks);
  if (run.countCheck?.state === 'running') {
    const toCount = leaves.filter((c) => c.status === 'completed');
    const left = chunksToCount(leaves).length;
    return counted('count-check', toCount.length - left, toCount.length, run.countCheck.startedAt, now, 'chunks counted at the source');
  }
  if (run.lateCheck?.state === 'running') {
    const done = leaves.filter((c) => c.late?.source !== undefined || (c.late?.error && !c.late.jobId)).length;
    return counted('late-check', done, leaves.length, run.lateCheck.startedAt, now, 'chunks recounted');
  }
  const c = run.cache;
  if (c?.verify === 'running' && c.verifyStartedAt) {
    const elapsed = now - c.verifyStartedAt;
    const next = c.verifyNextAt && c.verifyNextAt > now ? ` · next count in ${clock(c.verifyNextAt - now)}` : ' · counting now';
    return {
      kind: 'cache-verify',
      percent: Math.min(95, Math.round((elapsed / VERIFY_TYPICAL_MS) * 100)),
      text: `Waiting for Lake to make every event searchable: ${clock(elapsed)} so far (usually under ${VERIFY_TYPICAL_MS / 60_000} min, at most ${VERIFY_LIMIT_MS / 60_000})${c.verifyCount !== undefined ? `, ${c.verifyCount.toLocaleString('en-US')} counted` : ''}${next}`,
    };
  }
  return lakeArrival(run, now) ?? lakeStaging(run, now) ?? alertWait(run, now);
}
