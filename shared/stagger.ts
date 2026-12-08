// Starting several runs without piling onto Cribl Search at once: back to back (cascade), staggered
// starts N minutes apart, or all at once when the search capacity allows. Also the deterministic
// jitter schedules use so many schedules due at the same minute don't all launch together.

import type { CriblApi } from './api.js';
import type { Run, RunSummary } from './types.js';
import { groupFor, SYSTEM_GROUP, type UsageGroup } from './usageGroups.js';

/** How several runs (split parts, or a batch) start. */
export type StartMode = 'sequential' | 'staggered' | 'parallel';

export const START_MODES: { id: StartMode; label: string; description: string }[] = [
  { id: 'sequential', label: 'Back to back', description: 'Each run waits for the one before it to finish. Gentlest on Cribl Search; takes longest.' },
  { id: 'staggered', label: 'Staggered', description: 'Each run starts a set number of minutes after the one before, so their first searches never land together.' },
  { id: 'parallel', label: 'All at once', description: 'Every run starts now. Fastest, if your Cribl Search has room for all their searches.' },
];

export const DEFAULT_STAGGER_MINUTES = 5;
export const MAX_STAGGER_MINUTES = 24 * 60;

/** One run's start: now, after a delay, at a time, or after another run finishes. */
export interface RunStart {
  /** Epoch ms. */
  at?: number;
  delayMinutes?: number;
  /** Start once this run has finished (any outcome). */
  afterRunId?: string;
}

/** Applies a start to a new run (before it is saved). */
export function applyStart<R extends Pick<Run, 'startAt' | 'after' | 'log'>>(run: R, start: RunStart | undefined, now: number): R {
  if (!start) return run;
  const at = start.at ?? (start.delayMinutes ? now + Math.min(start.delayMinutes, MAX_STAGGER_MINUTES) * 60_000 : undefined);
  const out = { ...run };
  if (at && at > now) out.startAt = at;
  if (start.afterRunId) out.after = start.afterRunId;
  return out;
}

/**
 * Links runs created together (split parts, or a batch) for a start mode. Input runs are in order.
 * sequential: each waits for the previous (`after`). staggered: run i starts i × staggerMinutes
 * after the first. parallel: all start now.
 */
export function linkRuns<R extends Pick<Run, 'id' | 'startAt' | 'after'>>(runs: R[], mode: StartMode, now: number, staggerMinutes = DEFAULT_STAGGER_MINUTES): R[] {
  const step = Math.min(Math.max(1, staggerMinutes), MAX_STAGGER_MINUTES) * 60_000;
  return runs.map((r, i) => {
    const out = { ...r };
    delete out.after;
    delete out.startAt;
    if (mode === 'sequential' && i > 0) out.after = runs[i - 1].id;
    if (mode === 'staggered' && i > 0) out.startAt = now + i * step;
    return out;
  });
}

/**
 * A stable offset in [0, jitterMinutes) minutes for one start of one schedule: the same schedule and
 * start time always get the same offset (a redelivered tick agrees), different schedules differ.
 */
export function jitterOffsetMs(seed: string, jitterMinutes: number | undefined): number {
  if (!jitterMinutes || jitterMinutes <= 0) return 0;
  let h = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const span = Math.min(jitterMinutes, MAX_STAGGER_MINUTES) * 60_000;
  return Math.floor((h / 0x1_0000_0000) * span / 1000) * 1000;
}

/** Searches the app's runs use right now. */
export function activeLoad(summaries: Pick<RunSummary, 'status' | 'concurrency' | 'name' | 'id' | 'startAt' | 'after' | 'running'>[], now = Date.now()): { runs: number; searches: number; runningNow?: number; names: string[]; latestId?: string } {
  const live = summaries.filter((s) => s.status === 'running' && !s.after && !(s.startAt && s.startAt > now));
  const known = live.filter((s) => s.running !== undefined);
  return {
    runs: live.length,
    searches: live.reduce((n, s) => n + (s.concurrency ?? 1), 0),
    ...(known.length === live.length && live.length ? { runningNow: known.reduce((n, s) => n + s.running!, 0) } : {}),
    names: live.map((s) => s.name),
    latestId: live[0]?.id,
  };
}

/** The Usage Group's concurrent-search limit when it is a plain number (a percentage of CPUs can't be read as a count). */
export function searchLimitOf(rules: Record<string, { limit?: number | string } | undefined> | undefined): number | undefined {
  for (const key of ['maxConcurrentAdhocSearchesPerUser', 'maxConcurrentSearches']) {
    const v = rules?.[key]?.limit;
    if (typeof v === 'string' && v.trim().endsWith('%')) continue;
    const n = typeof v === 'string' ? Number(v) : v;
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

export interface StartAdvice {
  mode: StartMode;
  staggerMinutes?: number;
  /** Searches at a time if everything ran together, including runs already going. */
  peak: number;
  capacity: number;
  /** Where `capacity` came from. */
  capacityFrom: 'usage group' | 'settings';
  lines: string[];
}

/**
 * Recommends how to start `runs` new runs of `concurrency` searches each, given what is already
 * running. Capacity is the Usage Group's concurrent-search limit when readable, else Settings'
 * "most parallel searches at a time" (a conservative stand-in). The engine also backs off on its own when
 * Cribl throttles, so this is about not causing the throttling in the first place.
 */
/** `outside`: searches not finished in Search history that are not this app's (1.3.25); they count against the same limits. */
export function startAdvice(p: { runs: number; concurrency: number; active: { runs: number; searches: number; runningNow?: number }; outside?: number; limit?: number; settingsMax: number }): StartAdvice {
  const capacity = p.limit ?? Math.max(p.settingsMax, p.concurrency);
  const capacityFrom = p.limit ? 'usage group' : 'settings';
  const newSearches = p.runs * p.concurrency;
  const outside = p.outside ?? 0;
  const peak = p.active.searches + outside + newSearches;
  const lines: string[] = [];
  const cap = `${capacity} searches at a time (${capacityFrom === 'usage group' ? 'your Usage Group limit' : "Settings' most parallel searches at a time; the app could not read your Usage Group's limit"})`;
  if (p.active.runs) {
    const now = p.active.runningNow;
    lines.push(`${p.active.runs} ${p.active.runs === 1 ? 'run is' : 'runs are'} going, set to use up to ${p.active.searches} ${p.active.searches === 1 ? 'search' : 'searches'} at a time${now !== undefined ? `; ${now} ${now === 1 ? 'search is' : 'searches are'} running right now` : ''}.`);
  }

  if (outside) lines.push(`Cribl Search is also running ${outside} ${outside === 1 ? 'search' : 'searches'} from outside this app (people, dashboards, scheduled searches), which count against the same limits.`);
  if (peak <= capacity) {
    if (p.runs > 1) {
      lines.push(`All ${p.runs} together would use about ${peak} searches at a time, within ${cap}.`);
      lines.push('Starting them a couple of minutes apart still spreads the first burst of launches.');
      return { mode: p.runs > 3 ? 'staggered' : 'parallel', staggerMinutes: p.runs > 3 ? 2 : undefined, peak, capacity, capacityFrom, lines };
    }
    lines.push(`Starting now uses about ${peak} searches at a time, within ${cap}.`);
    return { mode: 'parallel', peak, capacity, capacityFrom, lines };
  }
  const fitTogether = Math.max(0, Math.floor((capacity - p.active.searches - outside) / Math.max(1, p.concurrency)));
  lines.push(`Everything at once would need about ${peak} searches at a time, more than ${cap}. Cribl would queue or refuse the extra searches, and the app would slow down to match.`);
  if (p.runs > 1 && fitTogether >= 2) {
    lines.push(`About ${fitTogether} of these runs fit at a time. Staggered starts spread the load; back to back is gentlest.`);
    return { mode: 'staggered', staggerMinutes: 15, peak, capacity, capacityFrom, lines };
  }
  lines.push(p.runs > 1 ? 'Run them back to back.' : `Start it after the current ${outside ? 'searches' : 'runs'} finish, or lower its parallel searches at a time.`);
  return { mode: 'sequential', peak, capacity, capacityFrom, lines };
}

/** The run is waiting for its start time. */
export function waitingToStart(run: Pick<Run, 'startAt' | 'chunks'>, now: number): boolean {
  return !!run.startAt && run.startAt > now && !run.chunks.some((c) => c.attempts > 0 || (c.tries ?? 0) > 0);
}

/** The concurrent-search limit for `user`, from Cribl Search Usage Groups (one call). Undefined if unreadable. */
export async function searchCapacity(api: Pick<CriblApi, 'listUsageGroups'>, user?: string): Promise<number | undefined> {
  try {
    return capacityOf(await api.listUsageGroups(), user ? [user] : []);
  } catch {
    return undefined;
  }
}

/** The member's concurrent-search limit: their group's, capped by the system group's. */
export function capacityOf(groups: UsageGroup[], ids: string[]): number | undefined {
  const mine = searchLimitOf(groupFor(groups, ids)?.rules);
  const system = searchLimitOf(groups.find((g) => g.id === SYSTEM_GROUP)?.rules);
  return mine !== undefined && system !== undefined ? Math.min(mine, system) : mine ?? system;
}

/** Enabled schedules (other than `excludeId`) whose next start falls within 5 minutes of the same time of day as `atSec`. */
export function schedulesAtSameTime(schedules: { id: string; name: string; enabled: boolean; nextAt?: number; jitterMinutes?: number }[], atSec: number, excludeId?: string): string[] {
  const tod = (t: number) => ((t % 86_400) + 86_400) % 86_400;
  return schedules
    .filter((s) => s.enabled && s.id !== excludeId && s.nextAt !== undefined)
    .filter((s) => {
      const d = Math.abs(tod(s.nextAt!) - tod(atSec));
      return Math.min(d, 86_400 - d) <= 300;
    })
    .map((s) => s.name);
}
