// Scheduled runs. A schedule holds a run's settings and when to start it. The server-side engine
// checks for due schedules on every one-minute tick and starts each one as an ordinary run.
//
//   once    start the saved run (its own time range) at `startAt`
//   repeat  every N hours/days/weeks, start a run over the period that just ended, minus a lag
//           for late data: a run fired at T covers [T - every - lag, T - lag). Periods sit back to
//           back, so repeated runs leave no gaps or overlaps, and missed periods catch up one per tick.
//
// KV layout:
//   schedules/doc/<id>          the Schedule
//   schedules/next/<id>/<at>    present while the schedule is enabled and has a next fire time;
//                               the tick lists these keys (one call) to find what's due.

import { countChunks } from './chunking.js';
import { createRun, validateConfig } from './runs.js';
import { jitterOffsetMs, MAX_STAGGER_MINUTES } from './stagger.js';
import type { Run, RunConfig, Settings } from './types.js';

export type RepeatUnit = 'hours' | 'days' | 'weeks';

export interface Schedule {
  id: string;
  name: string;
  enabled: boolean;
  mode: 'once' | 'repeat';
  /** The run to start. For repeat schedules, earliest/latest are replaced for every run. */
  config: RunConfig;
  /** Epoch seconds of the first (or only) start. */
  startAt: number;
  every?: { amount: number; unit: RepeatUnit };
  /** Repeat only: how far behind the start time each run ends, so late events are in. */
  lagSeconds?: number;
  /** Spread each start by a stable 0 to N minutes, so schedules due at the same time don't all
   * launch their searches together. The time range each run covers does not move. */
  jitterMinutes?: number;
  /** Epoch seconds of the next start; absent once a schedule has nothing left to start. */
  nextAt?: number;
  lastAt?: number;
  lastRunId?: string;
  /** Why the last start didn't happen; the schedule is turned off when this is set. */
  lastError?: string;
  /** Newest first, at most 50. */
  runIds: string[];
  createdAt: number;
  createdBy?: string;
  updatedAt: number;
}

const UNIT_SECONDS: Record<RepeatUnit, number> = { hours: 3600, days: 86_400, weeks: 604_800 };

export function periodSeconds(s: Pick<Schedule, 'every'>): number {
  return s.every ? s.every.amount * UNIT_SECONDS[s.every.unit] : 0;
}

export function newScheduleId(now = Date.now()): string {
  return `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** One id per (schedule, start time), so a redelivered or overlapping tick never starts a run twice. */
export function scheduledRunId(scheduleId: string, at: number): string {
  return `s${scheduleId}${at.toString(36)}`;
}

/** The time range a start at `at` covers. */
export function windowFor(s: Schedule, at: number): { earliest: number; latest: number } {
  if (s.mode === 'once') return { earliest: s.config.earliest, latest: s.config.latest };
  const latest = at - (s.lagSeconds ?? 0);
  return { earliest: latest - periodSeconds(s), latest };
}

/** The run a start at `at` creates (not yet saved). */
export function runFor(s: Schedule, at: number): Run {
  const config: RunConfig = { ...s.config, ...windowFor(s, at), name: `${s.name} · ${new Date(at * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC` };
  const now = Date.now();
  const run = createRun(config, 'backend', scheduledRunId(s.id, at), now, `schedule "${s.name}"`);
  const offset = jitterOffsetMs(`${s.id}@${at}`, s.jitterMinutes);
  if (offset > 0) run.startAt = now + offset;
  return run;
}

/** Problems that should block saving a schedule. */
export function validateSchedule(s: Schedule, settings: Settings, now = Date.now() / 1000): string[] {
  const errors: string[] = [];
  if (!s.name.trim()) errors.push('Give the schedule a name.');
  if (!(s.startAt > 0)) errors.push('Choose when it starts.');
  if (s.mode === 'once' && s.startAt < now - 60) errors.push('The start time is in the past.');
  if (s.mode === 'repeat') {
    if (!s.every || !(s.every.amount >= 1) || !Number.isInteger(s.every.amount)) errors.push('Repeat every whole number of hours, days or weeks.');
    if ((s.lagSeconds ?? 0) < 0) errors.push('The delay for late data cannot be negative.');
  }
  if (s.jitterMinutes !== undefined && (!(s.jitterMinutes >= 0) || s.jitterMinutes > MAX_STAGGER_MINUTES)) errors.push(`Spread starts by 0 to ${MAX_STAGGER_MINUTES} minutes.`);
  if (s.mode === 'repeat' && s.every && s.jitterMinutes && s.jitterMinutes * 60 >= periodSeconds(s)) errors.push('The start spread must be shorter than the repeat interval.');
  // Check the run it would start, using the first window.
  const first = { ...s.config, ...windowFor(s, s.startAt), name: s.name || 'x' };
  for (const e of validateConfig(first, settings)) {
    if (s.mode === 'repeat' && /end time|chunks\. The limit/.test(e)) continue;
    errors.push(e);
  }
  if (s.mode === 'repeat' && s.every) {
    const n = countChunks(0, periodSeconds(s), s.config.chunkSeconds);
    if (n > settings.maxChunks) errors.push(`Each run would have ${n.toLocaleString()} chunks; the limit is ${settings.maxChunks.toLocaleString()}. Use a larger chunk size or repeat more often.`);
  }
  return errors;
}

/** The start after `at`, or undefined when there is none. */
export function nextAfter(s: Schedule, at: number): number | undefined {
  return s.mode === 'repeat' && s.every ? at + periodSeconds(s) : undefined;
}

/** Plain-language description, e.g. "Every day, covering the day before, starting 15 min after it ends". */
export function describeSchedule(s: Pick<Schedule, 'mode' | 'every' | 'lagSeconds' | 'jitterMinutes'>): string {
  const spread = s.jitterMinutes ? `; each start spread by up to ${s.jitterMinutes} min` : '';
  return describeBase(s) + spread;
}

function describeBase(s: Pick<Schedule, 'mode' | 'every' | 'lagSeconds'>): string {
  if (s.mode === 'once') return 'Once';
  const a = s.every?.amount ?? 1;
  const unit = s.every?.unit ?? 'days';
  const span = a === 1 ? unit.slice(0, -1) : `${a} ${unit}`;
  const lag = s.lagSeconds ? `, starting ${fmtLag(s.lagSeconds)} after it ends` : '';
  return `Every ${span}, covering the ${span} before${lag}`;
}

function fmtLag(sec: number): string {
  if (sec % 3600 === 0) return `${sec / 3600} h`;
  return `${Math.round(sec / 60)} min`;
}

export function nextKey(id: string, at: number): string {
  return `schedules/next/${id}/${at}`;
}

export function parseNextKey(key: string): { id: string; at: number } | undefined {
  const m = /^schedules\/next\/([^/]+)\/(\d+)$/.exec(key);
  return m ? { id: m[1], at: Number(m[2]) } : undefined;
}
