// Lake arrival check (shared/arrival.ts): after a run that routes to a Cribl Lake Destination through
// Stream finishes, wait at least LAKE_ARRIVAL_MIN_SECONDS after its last send (longer when a
// Destination keeps its files open longer), then count the run's events in each Lake dataset once a
// minute until they are all there or ARRIVAL_SETTLE_MS passes. Reports only: nothing is resent.
// Every step tolerates being run twice.
import { ApiError, isTerminalJobStatus } from '../api.js';
import {
  ARRIVAL_RECOUNT_MS, ARRIVAL_SETTLE_MS, ARRIVAL_TRIES, LAKE_ARRIVAL_MAX_SECONDS, arrivalApplies, arrivalCountQuery, arrivalRange,
  arrivalTargets, arrivalWaitSeconds, describeArrival, lastSentAt, targetDone, waitText,
} from '../arrival.js';
import { alertEvents } from '../notify.js';
import type { Run } from '../types.js';
import { isQueueFull } from './chunks.js';
import { type EngineDeps, errMessage, log } from './core.js';

const CHECKED = new Set<Run['status']>(['completed', 'completed_with_errors', 'canceled', 'failed']);

const utc = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

/** Called on every step of a finished run: sets the check up once, when the run sent anything to a Lake Destination. */
export function scheduleArrival(run: Run, now: number): void {
  if (run.arrivalCheck || !CHECKED.has(run.status) || !arrivalApplies(run.config)) return;
  const sentAt = lastSentAt(run);
  if (!sentAt) return;
  const targets = arrivalTargets(run);
  if (!targets.length || targets.every((t) => t.expected === 0)) return;
  const waitSeconds = arrivalWaitSeconds(run.config);
  const dueAt = sentAt + waitSeconds * 1000;
  run.arrivalCheck = { state: 'pending', dueAt, waitSeconds, sentAt, targets };
  log(run, now, 'info', `Checking that the events arrived in Lake at ${utc(dueAt)} UTC, ${waitText(waitSeconds)} after the last send: Stream stages events for ${[...new Set(targets.map((t) => t.outputId))].join(', ')} and writes each file to Lake only when it closes. Until then the run is not fully verified, and its Stream cleanup waits${run.status === 'completed' && alertEvents(run.config.alert).includes('success') && !run.alerted ? ', and so does the success alert, which then says whether the events landed' : ''}.`);
}

/** The check is due (or counting and due for its next count). */
export function arrivalDue(run: Run, now: number): boolean {
  const ac = run.arrivalCheck;
  if (!ac) return false;
  if (ac.state === 'pending') return ac.dueAt <= now;
  return ac.state === 'running' && (ac.nextAt ?? 0) <= now;
}

/** The run still waits for the check: its Stream cleanup holds until the events have landed. */
export function arrivalHolding(run: Pick<Run, 'arrivalCheck'>): boolean {
  const s = run.arrivalCheck?.state;
  return s === 'pending' || s === 'running';
}

/** Before counting: find each Destination's dataset and Max file open time, and wait longer if it is longer. */
async function prepare(run: Run, deps: EngineDeps, now: number): Promise<boolean> {
  const ac = run.arrivalCheck!;
  for (const group of [...new Set(ac.targets.map((t) => t.group))]) {
    if (deps.canSpend && !deps.canSpend(1)) return false;
    let outputs: Array<Record<string, unknown>>;
    try {
      outputs = await deps.api.streamOutputs(group);
    } catch (e) {
      for (const t of ac.targets.filter((x) => x.group === group && !x.dataset)) t.error = `Couldn't read the Destination ${t.outputId} in Worker Group ${group}: ${errMessage(e)}`;
      continue;
    }
    for (const t of ac.targets.filter((x) => x.group === group)) {
      const o = outputs.find((x) => x.id === t.outputId);
      if (!o) {
        if (!t.dataset) t.error = `The Destination ${t.outputId} is no longer in Worker Group ${group}, so its dataset is unknown.`;
        continue;
      }
      if (!t.dataset && typeof o.destPath === 'string' && o.destPath) t.dataset = o.destPath;
      if (!t.dataset) t.error = `The Destination ${t.outputId} writes to a dataset chosen per event, so the app can't count it. Search the Lake dataset yourself.`;
      const open = Number(o.maxFileOpenTimeSec);
      if (Number.isFinite(open) && open > ac.waitSeconds) {
        const longer = Math.min(LAKE_ARRIVAL_MAX_SECONDS, Math.round(open));
        if (longer > ac.waitSeconds) {
          ac.waitSeconds = longer;
          ac.dueAt = ac.sentAt + longer * 1000;
          log(run, now, 'info', `The Destination ${t.outputId} keeps files open up to ${waitText(Math.round(open))} (Max file open time), so the Lake check waits ${waitText(longer)} after the last send, until ${utc(ac.dueAt)} UTC.`);
        }
      }
    }
  }
  return true;
}

/** One step of the check. */
export async function runArrival(run: Run, deps: EngineDeps): Promise<void> {
  const ac = run.arrivalCheck!;
  const now = deps.now();
  if (ac.state === 'pending') {
    if (!(await prepare(run, deps, now))) return;
    if (ac.dueAt > now) return; // a Destination keeps files open longer: wait on
    ac.state = 'running';
    ac.startedAt = now;
    ac.giveUpAt = now + ARRIVAL_SETTLE_MS;
    // The figures may have arrived since the check was set up (a late send metric).
    const fresh = new Map(arrivalTargets(run).map((t) => [`${t.key}|${t.outputId}`, t.expected]));
    for (const t of ac.targets) t.expected ??= fresh.get(`${t.key}|${t.outputId}`);
  }
  // Read the counts in flight.
  for (const t of ac.targets) {
    if (!t.jobId) continue;
    if (deps.canSpend && !deps.canSpend(3)) return;
    let status: string;
    try {
      status = await deps.api.jobStatus(t.jobId);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        delete t.jobId;
        t.error = 'The count search no longer exists.';
      }
      continue;
    }
    if (!isTerminalJobStatus(status)) continue;
    const jobId = t.jobId;
    delete t.jobId;
    if (status !== 'completed') {
      const reason = (await deps.api.jobFailureReason(jobId).catch(() => undefined)) ?? `The count search ${status}.`;
      if (isQueueFull(reason)) t.tries = Math.max(0, (t.tries ?? 1) - 1);
      t.error = reason;
      continue;
    }
    try {
      const n = Number((await deps.api.results(jobId, 10)).rows[0]?.n ?? 0);
      if (Number.isFinite(n)) {
        t.found = n;
        t.tries = 0; // a good count resets the failure budget
        delete t.error;
      } else t.error = 'The count search returned no number.';
    } catch (e) {
      t.error = `Could not read the count: ${errMessage(e)}`;
    }
  }
  const late = now >= (ac.giveUpAt ?? Infinity);
  if (late) for (const t of ac.targets) if (!t.jobId && !targetDone(t)) t.stable = true; // gave up waiting
  // Launch the next round, once a minute.
  if ((ac.nextAt ?? 0) <= now && !late) {
    const [earliest, latest] = arrivalRange(run.config, now);
    let launched = false;
    for (const t of ac.targets) {
      if (t.jobId || targetDone(t) || !t.dataset) continue;
      if (deps.canSpend && !deps.canSpend(4)) return;
      t.tries = (t.tries ?? 0) + 1;
      try {
        t.jobId = await deps.api.createJob(arrivalCountQuery(t.dataset, t.marker), earliest, latest);
        launched = true;
      } catch (e) {
        t.error = errMessage(e);
        if (e instanceof ApiError && (e.status === 429 || e.status === 503)) {
          t.tries -= 1;
          return;
        }
        if ((t.tries ?? 0) >= ARRIVAL_TRIES) t.stable = true;
      }
    }
    if (launched) ac.nextAt = now + ARRIVAL_RECOUNT_MS;
  }
  if (ac.targets.some((t) => t.jobId || !targetDone(t))) return;

  ac.finishedAt = deps.now();
  delete ac.nextAt;
  const counted = ac.targets.filter((t) => t.found !== undefined);
  ac.state = counted.length ? 'completed' : 'failed';
  const missing = ac.targets.some((t) => t.found !== undefined && t.expected !== undefined && t.found < t.expected);
  log(run, ac.finishedAt, missing || !counted.length ? 'warn' : 'info', `Lake arrival: ${describeArrival(ac)}${missing ? ' Events still missing after the wait can arrive later (search the dataset again), or were dropped by a Pipeline or the Destination: check its Status in Stream.' : ''}`);
}
