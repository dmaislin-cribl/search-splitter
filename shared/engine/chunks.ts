// Chunk searches: launch, poll, throttle on 429/queue-full, split, adapt sizes.
import { ApiError, PROVISIONING_GRACE_MS, isTerminalJobStatus } from '../api.js';
import { isUnstarted, launchOrder, leafChunks, splitChunk } from '../chunking.js';
import { isStalled, launchAllowance, progressDue, recordProgress, tuneFlow } from '../flow.js';
import { keptResultsCapCount, retrySafe, rowLimitApplies, sourceCapped } from '../limits.js';
import { chunkQuery, newCacheTag, writesAsItRuns } from '../query.js';
import { jobTool, readSid, readStatus, runPageSize } from '../splunk.js';
import type { Chunk, Run, RunStatus } from '../types.js';
import { type EngineDeps, LAUNCH_GRACE_MS, MAX_POLL_ERRORS, type PollErrors, backoffMs, errMessage, failAttempt, isQueryError, log, permissionFailure, permissionHint, queryErrorText } from './core.js';

export async function pollChunks(run: Run, deps: EngineDeps): Promise<void> {
  const timeoutMs = run.config.jobTimeoutMinutes * 60_000;
  for (const c of run.chunks as PollErrors[]) {
    const now = deps.now();
    if (c.status === 'launching' && !c.jobId) {
      // Intent recorded but the job id never came back: the engine died during the launch.
      if ((c.launchedAt ?? 0) + LAUNCH_GRACE_MS > now) continue;
      if (writesAsItRuns(run.config.delivery) && !(c.splunk && c.splunk.phase !== 'page')) {
        c.status = 'failed';
        c.completedAt = now;
        c.error = `The engine stopped while launching this chunk, so it may or may not have run and ${run.config.delivery === 'export' ? 'written events to the dataset' : 'sent events'}. Check the destination, then use Retry if needed.`;
        log(run, now, 'error', c.error, c.id);
      } else {
        // Search-only results are not delivered anywhere, and Lake reads only the tagged attempt
        // that completes, so relaunching cannot duplicate data.
        c.status = 'pending';
        log(run, now, 'warn', 'Launch was interrupted; launching again.', c.id);
      }
      continue;
    }
    if (c.status !== 'running' || !c.jobId) continue;
    if (deps.canSpend && !deps.canSpend(3)) return;

    let status: string;
    try {
      const st = await deps.api.jobState(c.jobId);
      status = st.status;
      // Cribl Search v2 starts compute on demand: the first search after a quiet spell waits for it.
      if (st.provisioning) {
        if (!c.provisioning) log(run, now, 'info', 'Cribl Search is provisioning compute for this search (Provisioning instances...). The first search on a dataset after a quiet spell can take a minute or two.', c.id);
        c.provisionedMs = (c.provisionedMs ?? 0) + (c.provisioning && c.provisionCheckedAt ? now - c.provisionCheckedAt : 0);
        c.provisioning = st.provisioning;
        c.provisionCheckedAt = now;
      } else if (c.provisioning) {
        c.provisionedMs = (c.provisionedMs ?? 0) + (c.provisionCheckedAt ? now - c.provisionCheckedAt : 0);
        delete c.provisioning;
        delete c.provisionCheckedAt;
      }
      delete c.pollErrors;
    } catch (e) {
      // The job's outcome is unknown. Search-only and Lake attempts can safely run again (Lake reads
      // only the tag of the attempt that completes); direct and export ones may already have written.
      const safe = retrySafe(run);
      const unsure = safe ? '' : ` It may have ${run.config.delivery === 'export' ? 'written events to the dataset' : 'sent events'}, so it was not run again automatically. Check the destination, then use Retry if needed.`;
      if (e instanceof ApiError && e.status === 404) {
        failAttempt(run, c, now, `The search job no longer exists in Cribl Search.${unsure}`, safe);
      } else if ((c.pollErrors = (c.pollErrors ?? 0) + 1) >= MAX_POLL_ERRORS) {
        const jobId = c.jobId;
        const canceled = await deps.api.cancelJob(jobId);
        if (!canceled) rememberCancel(run, jobId, now);
        failAttempt(run, c, now, `Could not check the job status: ${errMessage(e)}${unsure}`, safe);
      }
      continue;
    }
    c.jobStatus = status;

    if (!isTerminalJobStatus(status)) {
      if (status === 'running' && run.config.stallMinutes && progressDue(c, now) && (!deps.canSpend || deps.canSpend(4))) {
        const p = await deps.api.jobProgress(c.jobId);
        if (p) recordProgress(c, p.value, p.out, now);
      }
      if (status === 'running' && isStalled(c, run.config.stallMinutes, now)) {
        await handleStall(run, c, now, deps);
        continue;
      }
      // Time spent waiting for Cribl to provision compute doesn't count (up to PROVISIONING_GRACE_MS).
      if (c.startedAt && now - c.startedAt - Math.min(c.provisionedMs ?? 0, PROVISIONING_GRACE_MS) > timeoutMs) {
        if (!(await deps.api.cancelJob(c.jobId))) rememberCancel(run, c.jobId, now);
        if (run.config.adaptive && run.config.delivery === 'search') {
          const halves = splitChunk(c, run.config.minChunkSeconds);
          if (halves) {
            c.status = 'split';
            c.completedAt = now;
            c.error = `Timed out after ${run.config.jobTimeoutMinutes} minutes.`;
            run.chunks.splice(run.chunks.indexOf(c) + 1, 0, ...halves);
            log(run, now, 'info', `Timed out after ${run.config.jobTimeoutMinutes} minutes. Split into ${halves[0].id} and ${halves[1].id} (adaptive chunk sizing).`, c.id);
            continue;
          }
        }
        failAttempt(run, c, now, `Timed out after ${run.config.jobTimeoutMinutes} minutes.`, !writesAsItRuns(run.config.delivery));
      }
      continue;
    }
    if (status !== 'completed') {
      const failure = await deps.api.jobFailure(c.jobId);
      const reason = failure.reason ?? `The search ${status}.`;
      const hint = permissionHint(reason);
      if (hint) {
        permissionFailure(run, c, now, hint);
      } else if (isQueueFull(reason)) {
        // Cribl canceled the job because its search queue was full: it never ran, so this is
        // throttling, not a failure of the chunk.
        delete c.jobId;
        // A Splunk status or page search is part of an attempt already counted: don't give one back.
        if (c.splunk && c.splunk.phase !== 'job') { c.attempts += 1; c.tries = (c.tries ?? 0) + 1; }
        throttle(run, c, now, run.chunks.filter((x) => x.status === 'running' || x.status === 'launching').length, reason);
      } else if (status === 'canceled') {
        failAttempt(run, c, now, reason, false);
      } else if (retrySafe(run)) {
        failAttempt(run, c, now, reason, true);
      } else {
        // A direct or export job failed part-way: retry on its own only if it delivered nothing.
        const m = run.config.delivery === 'direct' ? await deps.api.sendMetrics(c.jobId).catch(() => undefined) : undefined;
        const nothingSent = !!m && (m.sent ?? 0) === 0 && (m.dropped ?? 0) === 0;
        failAttempt(
          run, c, now,
          nothingSent ? reason : `${reason} It may already have ${run.config.delivery === 'export' ? 'written some events to the dataset' : 'sent some events'}, so it was not run again automatically. Check the destination, then use Retry if needed.`,
          nothingSent,
        );
      }
      continue;
    }
    await completeChunk(run, c, deps);
  }
}

/**
 * A running chunk made no progress for stallMinutes: cancel it, then retry it where that cannot
 * duplicate data (search-only, Lake cache, tagged exports, or a send that delivered nothing yet).
 * A chunk that stalls a second time is split in half when it can be.
 */
async function handleStall(run: Run, c: PollErrors, now: number, deps: EngineDeps): Promise<void> {
  const jobId = c.jobId!;
  if (!(await deps.api.cancelJob(jobId))) rememberCancel(run, jobId, now);
  c.stalls = (c.stalls ?? 0) + 1;
  const mins = run.config.stallMinutes!;
  const why = `Made no progress for ${mins} minutes, so its search was canceled${c.stalls > 1 ? ` (stall ${c.stalls})` : ''}.`;
  const safe = retrySafe(run) || (run.config.delivery === 'direct' && (c.progress?.out ?? 0) === 0);
  if (safe && c.stalls >= 2) {
    const halves = splitChunk(c, run.config.minChunkSeconds);
    if (halves) {
      c.lastJobId = jobId;
      c.status = 'split';
      c.completedAt = now;
      c.error = why;
      run.chunks.splice(run.chunks.indexOf(c) + 1, 0, ...halves);
      log(run, now, 'warn', `${why} It stalled before too, so it was split into ${halves[0].id} and ${halves[1].id}.`, c.id);
      return;
    }
  }
  failAttempt(
    run, c, now,
    safe ? why : `${why} It may already have ${run.config.delivery === 'export' ? 'written some events to the dataset' : 'sent some events'}, so it was not run again automatically. Check the destination, then use Retry if needed.`,
    safe,
  );
}

async function completeChunk(run: Run, c: Chunk, deps: EngineDeps): Promise<void> {
  const now = deps.now();
  const { delivery, rowLimit } = run.config;
  // Migrate from Splunk, paged: the job and status phases only move the chunk on to its next phase.
  const paged = run.config.splunk?.mode === 'paged';
  if (paged && c.splunk && c.splunk.phase !== 'page') {
    await splunkControlDone(run, c, deps);
    return;
  }
  // A page: count this page alone, then add it to the chunk's total (splunkPageDone).
  if (paged && c.splunk) for (const k of PAGE_FIELDS) delete c[k];
  if (delivery === 'direct') {
    const m = await deps.api.sendMetrics(c.jobId!);
    if (m?.bytesIn !== undefined) c.bytesRead = m.bytesIn;
    if (m?.eventsIn !== undefined) c.eventsScanned = m.eventsIn;
    c.sentCount = m?.sent;
    c.droppedCount = m?.dropped;
    c.eventCount = m?.sent ?? (run.config.send?.tee ? await deps.api.resultCount(c.jobId!) : undefined);
  } else if (delivery === 'search') {
    c.eventCount = await deps.api.resultCount(c.jobId!);
  } else if (delivery === 'export') {
    // Export reports what it wrote. Tagged runs replace this with an exact count after the run.
    // With tee=true the job keeps the events instead of export statistics, so count those.
    if (run.config.export?.tee) {
      c.eventCount = await deps.api.resultCount(c.jobId!);
      c.sentCount = c.eventCount;
    } else {
      const m = await deps.api.exportStats(c.jobId!);
      c.sentCount = m?.sent;
      c.droppedCount = m?.dropped;
      c.eventCount = m?.sent;
    }
  }
  else if (delivery === 'lake') {
    // The verify step reads the exact counts from the cache. What the export reported writing is
    // a floor for them, so verify never settles on a cache that is still filling (or empty).
    const m = await deps.api.exportStats(c.jobId!).catch(() => undefined);
    if (m?.sent !== undefined) c.writtenCount = m.sent;
    else delete c.writtenCount;
  }
  // What the search read, for the Runs page totals. Direct runs got it with their send metrics.
  // Others: one read-only metrics call, only when the tick has calls to spare, so it never slows a
  // run; a chunk without the figure only makes the totals partial (the Runs page says how many).
  if (c.bytesRead === undefined && (!deps.canSpend || deps.canSpend(10))) {
    const read = await deps.api.readStats(c.jobId!).catch(() => ({} as { bytes?: number; events?: number }));
    if (read.bytes !== undefined) c.bytesRead = read.bytes; else delete c.bytesRead;
    if (read.events !== undefined) c.eventsScanned = read.events; else delete c.eventsScanned;
  }
  if (paged && c.splunk && splunkPageDone(run, c, now)) return;
  const shortOfSplunk = paged && c.maybeTruncated === true;
  // Lake: counts come from the verify step, which reads the cache itself.
  // The row limit caps what a job keeps, not what export writes (shared/limits.ts). Splunk pages are
  // sized under it, so their total can pass it.
  const atLimit = !paged && rowLimit > 0 && c.eventCount !== undefined && c.eventCount >= rowLimit;
  const bySource = sourceCapped(run.config, c.eventCount ?? c.sentCount);
  c.maybeTruncated = (atLimit && rowLimitApplies(run.config)) || bySource || shortOfSplunk;
  if (bySource) c.sourceCapped = true; else delete c.sourceCapped;
  c.countIsMinimum = atLimit && keptResultsCapCount(run.config);
  if (!c.countIsMinimum) delete c.countIsMinimum;
  c.completedAt = now;
  c.jobStatus = 'completed';
  delete c.error;

  // Auto-split (Search only), or the API cut it off and a re-run can't duplicate events: run the halves.
  if (c.maybeTruncated && ((run.config.autoSplit && delivery === 'search') || (bySource && retrySafe(run))) && trySplit(run, c, now, bySource ? 'source' : 'rows')) return;

  c.status = 'completed';
  if (c.droppedCount) {
    c.error = `${c.droppedCount.toLocaleString()} events were dropped by the ${delivery === 'export' ? 'export' : 'send'} operator.`;
    log(run, now, 'warn', c.error, c.id);
  }
  if (c.sourceCapped) {
    log(run, now, 'warn', `Returned ${(c.eventCount ?? c.sentCount)?.toLocaleString()} events, the data source's limit per request (${run.config.sourceLimit?.toLocaleString()}), so the API probably cut it off. ${retrySafe(run) ? 'It is already at the minimum chunk size.' : 'This delivery may already have sent those events, so it is not re-run on its own: re-run it with smaller chunks if events are missing.'}`, c.id);
  } else if (c.maybeTruncated) {
    log(run, now, 'warn', `Returned ${c.eventCount?.toLocaleString()} events, at or above the row limit. Results may be truncated.`, c.id);
  }
  if (c.countIsMinimum) {
    log(run, now, 'info', `The search job kept only the first ${c.eventCount?.toLocaleString()} results (tee=true), so at least that many events were exported. The export itself wrote every event${run.config.export?.tag ? '; the exact count follows when the run finishes' : ''}.`, c.id);
  }
}

const PAGE_FIELDS = ['eventCount', 'sentCount', 'droppedCount', 'writtenCount', 'bytesRead', 'eventsScanned'] as const;

/** Migrate from Splunk, paged: the job phase gave the sid, or the status phase says whether Splunk is done. */
async function splunkControlDone(run: Run, c: Chunk, deps: EngineDeps): Promise<void> {
  const now = deps.now();
  const st = c.splunk!;
  const s = run.config.splunk!;
  const tool = jobTool(s);
  const xsiam = s.api === 'xsiam';
  let rows: Record<string, unknown>[] = [];
  try {
    rows = (await deps.api.results(c.jobId!, 5)).rows;
  } catch (e) {
    failAttempt(run, c, now, `Could not read the ${tool} ${st.phase === 'job' ? (xsiam ? 'query id' : 'search job id') : 'job status'}: ${errMessage(e)}`, true);
    return;
  }
  const next = (phase: 'wait' | 'page', notBefore?: number) => {
    st.phase = phase;
    c.status = 'pending';
    c.jobStatus = phase === 'wait' ? `waiting for ${tool}` : 'reading pages';
    delete c.jobId;
    if (notBefore) c.notBefore = notBefore; else delete c.notBefore;
  };
  if (st.phase === 'job') {
    const sid = readSid(rows);
    if (!sid) {
      failAttempt(run, c, now, xsiam
        ? `XSIAM didn't return a query id. Check the XQL, the API key and its ID (${JSON.stringify(rows[0] ?? {}).slice(0, 300)}).`
        : `Splunk didn't return a search job id (sid). Check that ${s.dataset} creates a job (POST /services/search/jobs with output_mode=json and no data field).`, true);
      return;
    }
    Object.assign(st, { sid, offset: 0, pages: 0, total: {}, jobs: [], since: now });
    log(run, now, 'info', `${tool} ${xsiam ? 'XQL query' : 'search job'} ${sid} started.`, c.id);
    next(s.statusDataset ? 'wait' : 'page');
    return;
  }
  const status = readStatus(rows);
  if (!status) {
    failAttempt(run, c, now, xsiam
      ? `Could not read the XSIAM query's status from ${s.statusDataset} (get_query_results should return reply.status).`
      : `Could not read the Splunk job's status from ${s.statusDataset}. It should return the job's entry (isDone, resultCount): GET /services/search/v2/jobs/\${sid}?output_mode=json with data field entry.`, true);
    return;
  }
  if (status.failed) {
    failAttempt(run, c, now, `${tool}: ${status.failed}`, true);
    return;
  }
  if (!status.done) {
    if (now - (st.since ?? now) > run.config.jobTimeoutMinutes * 60_000) {
      failAttempt(run, c, now, `${tool}'s ${xsiam ? 'query' : 'search job'} ${st.sid} didn't finish within ${run.config.jobTimeoutMinutes} minutes.`, true);
      return;
    }
    next('wait', now + SPLUNK_WAIT_MS);
    return;
  }
  if (status.resultCount !== undefined) st.expected = status.resultCount;
  // XSIAM returns at most 1,000 results per query in one read: split a chunk that found more before
  // reading anything (nothing was delivered yet, so this is always safe).
  if (xsiam && st.expected !== undefined && st.expected > runPageSize(run.config)) {
    c.eventCount = st.expected;
    if (trySplit(run, c, now, 'source')) return;
  }
  log(run, now, 'info', `${tool} finished the ${xsiam ? 'query' : 'search'}${st.expected !== undefined ? `: ${st.expected.toLocaleString()} events` : ''}; reading them ${xsiam ? 'in one call' : `${runPageSize(run.config).toLocaleString()} at a time`}.`, c.id);
  next('page');
}

/** How long to wait between Splunk job status checks. */
const SPLUNK_WAIT_MS = 10_000;

/**
 * Migrate from Splunk, paged: adds the finished page to the chunk's total. Returns true when another
 * page follows (the chunk goes back to pending), false on the last page (the chunk completes).
 */
function splunkPageDone(run: Run, c: Chunk, now: number): boolean {
  const st = c.splunk!;
  const t = (st.total ??= {});
  const page = { events: c.eventCount, sent: c.sentCount, dropped: c.droppedCount, written: c.writtenCount, bytes: c.bytesRead, scanned: c.eventsScanned };
  for (const [k, v] of Object.entries(page) as Array<[keyof typeof page, number | undefined]>) if (v !== undefined) t[k] = (t[k] ?? 0) + v;
  st.pages = (st.pages ?? 0) + 1;
  st.jobs = [...(st.jobs ?? []), c.jobId!].slice(-50);
  const d = run.config.delivery;
  const got = d === 'lake' ? page.written : d === 'direct' ? (page.sent === undefined ? undefined : page.sent + (page.dropped ?? 0)) : page.events;
  const size = runPageSize(run.config);
  const offset = st.offset ?? 0;
  // The chunk shows what all its pages delivered so far.
  c.eventCount = t.events; c.sentCount = t.sent; c.droppedCount = t.dropped; c.writtenCount = t.written; c.bytesRead = t.bytes; c.eventsScanned = t.scanned;
  for (const k of PAGE_FIELDS) if (c[k] === undefined) delete c[k];
  let more: boolean;
  const tool = jobTool(run.config.splunk);
  // XSIAM: one read per query, no offsets.
  if (run.config.splunk?.api === 'xsiam') more = false;
  else if (st.expected !== undefined) more = offset + size < st.expected;
  else if (got === undefined) {
    failAttempt(run, c, now, `Could not tell how many events the ${tool} page had, so the next page is unknown.`, retrySafe(run));
    return true;
  } else more = got >= size;
  if (more) {
    st.offset = offset + size;
    c.status = 'pending';
    c.jobStatus = 'reading pages';
    delete c.jobId;
    if (st.pages % 10 === 0) log(run, now, 'info', `Read ${st.pages} pages from ${tool} (${(st.offset).toLocaleString()} events so far).`, c.id);
    return true;
  }
  const delivered = d === 'lake' ? t.written : d === 'direct' ? t.sent : t.events;
  if (st.expected !== undefined) {
    c.check = { ...c.check, source: st.expected };
    if (delivered !== undefined && delivered < st.expected) {
      c.maybeTruncated = true;
      log(run, now, 'warn', `${tool} found ${st.expected.toLocaleString()} events; ${delivered.toLocaleString()} came through its ${st.pages} ${st.pages === 1 ? 'page' : 'pages'}.`, c.id);
    }
  }
  log(run, now, 'info', `Read all ${st.pages} ${st.pages === 1 ? 'page' : 'pages'} of ${tool} job ${st.sid}${delivered !== undefined ? ` (${delivered.toLocaleString()} events)` : ''}.`, c.id);
  return false;
}

/** Replaces `c` with two halves. Returns false when the chunk is already at the minimum size. */
export function trySplit(run: Run, c: Chunk, now: number, why: 'rows' | 'source' = 'rows'): boolean {
  const halves = splitChunk(c, run.config.minChunkSeconds);
  const what = why === 'source' ? "the data source's limit per request" : 'the row limit';
  if (!halves) {
    log(run, now, 'warn', `Hit ${what} but is already at the minimum chunk size, so it was not split.`, c.id);
    return false;
  }
  c.status = 'split';
  const idx = run.chunks.indexOf(c);
  run.chunks.splice(idx + 1, 0, ...halves);
  log(run, now, 'info', `Hit ${what} (${(c.eventCount ?? c.sentCount)?.toLocaleString()} events). Split into ${halves[0].id} and ${halves[1].id}.`, c.id);
  return true;
}

export { retrySafe };

/** Cribl canceled the job because its search queue was full ("Search queue limit reached"). */
export function isQueueFull(reason: string): boolean {
  return /queue limit reached|search queue (is )?full|too many (concurrent|queued) searches/i.test(reason);
}

/** Cribl is refusing new searches: give the attempt back, back off, and lower the run's launch limit. */
export function throttle(run: Run, c: PollErrors, now: number, inFlight: number, reason?: string, retryAfterMs?: number): void {
  c.attempts -= 1;
  if (c.tries) c.tries -= 1;
  c.status = 'pending';
  c.jobStatus = 'throttled';
  c.throttles = (c.throttles ?? 0) + 1;
  c.notBefore = now + Math.max(backoffMs(c.throttles), Math.min(retryAfterMs ?? 0, 10 * 60_000));
  delete (c as PollErrors).pollErrors;
  const lowered = Math.max(1, Math.min(run.throttle?.limit ?? run.config.concurrency, inFlight || 1) - (inFlight > 1 ? 1 : 0));
  if (!run.throttle || lowered < run.throttle.limit) {
    run.throttle = { limit: lowered, at: now };
    log(run, now, 'warn', `${reason ? `${reason} ` : ''}Cribl Search is throttling new searches; running at most ${lowered} at a time for now, and raising it again as searches are accepted.`, c.id);
  } else run.throttle.at = now;
}

/** Keeps a job whose cancel failed, so later steps try again (it may still be running or sending). */
export function rememberCancel(run: Run, jobId: string, now = Date.now()): void {
  run.pendingCancels = [...new Set([...(run.pendingCancels ?? []), jobId])].slice(-200);
  run.pendingCancelSince = { ...run.pendingCancelSince, [jobId]: run.pendingCancelSince?.[jobId] ?? now };
}

/**
 * How long a failed cancel is retried. After that the run stops waiting for it, so a search Cribl
 * keeps refusing to cancel can't hold the run active (and showing as running) forever.
 */
export const CANCEL_GIVE_UP_MS = 15 * 60_000;

/** Retries cancels that failed earlier. Runs on every step, including for stopped runs. */
export async function retryCancels(run: Run, deps: EngineDeps): Promise<void> {
  if (!run.pendingCancels?.length) return;
  const now = deps.now();
  const left: string[] = [];
  const gaveUp: string[] = [];
  for (const id of run.pendingCancels) {
    if (deps.canSpend && !deps.canSpend(2)) {
      left.push(id);
      continue;
    }
    if (await deps.api.cancelJob(id)) continue;
    const since = run.pendingCancelSince?.[id] ?? now;
    if (now - since >= CANCEL_GIVE_UP_MS) gaveUp.push(id);
    else left.push(id);
  }
  const since = Object.fromEntries(left.map((id) => [id, run.pendingCancelSince?.[id] ?? now]));
  if (gaveUp.length) {
    log(run, now, 'warn', `Cribl Search refused to cancel ${gaveUp.length === 1 ? 'search' : 'searches'} ${gaveUp.join(', ')} for ${Math.round(CANCEL_GIVE_UP_MS / 60_000)} minutes, so the run no longer waits for ${gaveUp.length === 1 ? 'it' : 'them'}. If Jobs and logs still shows ${gaveUp.length === 1 ? 'it' : 'one'} running, choose Cancel there, or cancel it in Cribl Search.`);
  }
  if (left.length) {
    run.pendingCancels = left;
    run.pendingCancelSince = since;
  } else {
    delete run.pendingCancels;
    delete run.pendingCancelSince;
    if (!gaveUp.length) log(run, now, 'info', 'Canceled the searches that could not be canceled earlier.');
  }
}

export async function launchChunks(run: Run, deps: EngineDeps): Promise<void> {
  const inFlight = run.chunks.filter((c) => c.status === 'running' || c.status === 'launching').length;
  const now0 = deps.now();
  // After throttling, raise the limit by one every THROTTLE_RECOVER_MS without another refusal.
  if (run.throttle && now0 - run.throttle.at >= THROTTLE_RECOVER_MS) {
    run.throttle = { limit: run.throttle.limit + 1, at: now0 };
    if (run.throttle.limit >= run.config.concurrency) {
      delete run.throttle;
      log(run, now0, 'info', `Cribl Search stopped throttling; back to ${run.config.concurrency} at a time.`);
    }
  }
  const pending = run.chunks.some((c) => c.status === 'pending');
  const flow = tuneFlow(run, now0, pending);
  if (flow.message) log(run, now0, 'info', flow.message);
  const limit = Math.min(run.config.concurrency, run.throttle?.limit ?? Infinity, flow.limit);
  let slots = Math.max(0, limit - inFlight);
  if (!slots) return;
  const gapMs = (run.config.launchGapSeconds ?? 0) * 1000;
  // Launch gap: one start per gap since the last one, so a step a minute later fills every slot.
  slots = Math.min(slots, launchAllowance(gapMs, run.lastLaunchAt, now0));
  if (!slots) return;
  // Pick the chunks first and save the launch intent once for all of them: on the server-side
  // engine each save is one of its 25 calls a minute, so one save per chunk let it start only
  // about one search a minute (seen live: 3 at a time ran 1 at a time).
  const batch: PollErrors[] = [];
  let calls = 0;
  for (const c of launchOrder(run.chunks, run.config.order) as PollErrors[]) {
    if (batch.length >= slots) break;
    if (c.status !== 'pending' || (c.notBefore ?? 0) > now0) continue;
    // One save for the batch, then a create (and the run's save after) per chunk.
    if (deps.canSpend && !deps.canSpend(calls + (batch.length ? 1 : 4))) break;
    calls += batch.length ? 1 : 4;
    batch.push(c);
  }
  if (!batch.length) return;
  // Migrate from Splunk, paged: the next phase of a chunk's Splunk job (status, next page) is part of
  // the same attempt, with the same Lake tag; a new attempt starts at the job phase.
  const paged = run.config.splunk?.mode === 'paged';
  const continuing = new Set<Chunk>();
  for (const c of batch) {
    if (paged && c.splunk && !c.splunk.retry) continuing.add(c);
    else {
      c.attempts += 1;
      c.tries = Math.max((c.tries ?? 0) + 1, c.attempts);
      if (run.config.delivery === 'lake' || (run.config.delivery === 'export' && run.config.export?.tag)) c.cacheTag = newCacheTag(run.id, c.id, c.tries);
      if (paged) {
        if (c.splunk) delete c.splunk.retry;
        else c.splunk = { phase: 'job' };
      }
    }
    c.status = 'launching';
    c.launchedAt = now0;
    delete c.jobId;
    delete c.error;
  }
  /** Gives a picked chunk back, unlaunched. */
  const unpick = (c: PollErrors, notBefore?: number) => {
    if (c.status !== 'launching' || c.jobId) return;
    if (!continuing.has(c)) {
      c.attempts -= 1;
      if (c.tries) c.tries -= 1;
      delete c.cacheTag;
      if (c.splunk?.phase === 'job') delete c.splunk;
    }
    c.status = 'pending';
    delete c.launchedAt;
    if (notBefore) c.notBefore = notBefore;
  };
  if (deps.checkpoint) {
    try {
      await deps.checkpoint(run);
    } catch (e) {
      // The launch intent couldn't be saved, so don't launch: nothing has run yet.
      for (const c of batch) unpick(c, now0 + 15_000);
      log(run, now0, 'warn', `Could not save the launch before starting it (${errMessage(e)}); trying again shortly.`, batch[0]!.id);
      return;
    }
  }
  // Stopped part-way (throttled, a query error, handed off): the rest go back unlaunched.
  const giveBack = (from: number) => { for (const r of batch.slice(from)) unpick(r); };
  for (const [i, c] of batch.entries()) {
    const now = deps.now();
    try {
      const query = chunkQuery(run.config, run.id, c.cacheTag, c);
      const id = await deps.api.createJob(query, c.earliest, c.latest);
      c.jobId = id;
      c.status = 'running';
      c.jobStatus = 'new';
      c.startedAt = deps.now();
      run.lastLaunchAt = c.startedAt;
      delete c.progress;
      delete c.notBefore;
      delete c.throttles;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 429 || e.status === 503)) {
        // Cribl Search is limiting new searches. Not the chunk's fault: give the attempt back.
        giveBack(i + 1);
        if (continuing.has(c)) { c.attempts += 1; c.tries = (c.tries ?? 0) + 1; } // throttle gives back an attempt this launch didn't take
        throttle(run, c, now, inFlight, undefined, e.retryAfterMs);
        return; // don't hammer the API with more launches this step
      }
      const msg = errMessage(e);
      const hint = permissionHint(msg);
      if (isQueryError(e)) {
        // Same query in every chunk: fail them all once instead of retrying each one.
        giveBack(i + 1);
        failAttempt(run, c, now, queryErrorText(msg), false);
        for (const o of leafChunks(run.chunks)) {
          if (o === c || o.status !== 'pending') continue;
          o.status = 'failed';
          o.error = 'Not started: the query has an error (see the first failed chunk).';
          o.completedAt = now;
        }
        return;
      } else if (hint) {
        permissionFailure(run, c, now, hint);
        if (run.engine !== deps.engine) return giveBack(i + 1); // handed off: launch nothing more here
      } else if (!retrySafe(run) && !(e instanceof ApiError && e.status >= 400 && e.status < 500)) {
        // A network error or 5xx: the request may have reached Cribl and started a job that writes.
        failAttempt(run, c, now, `${msg} The search may have started anyway, so it was not run again automatically. Check the destination and Cribl Search's job list, then use Retry if needed.`, false);
      } else {
        failAttempt(run, c, now, msg, true);
      }
    }
  }
}

export const TERMINAL = new Set<RunStatus>(['completed', 'completed_with_errors', 'failed', 'canceled']);
/** After Cribl throttles new searches, how long without another refusal before one more runs at a time. */
export const THROTTLE_RECOVER_MS = 2 * 60_000;
/** Adaptive sizing splits an unstarted chunk when finished ones suggest it would pass this share of a limit. */
export const ADAPT_SHARE = 0.8;

/**
 * Adaptive chunk sizing: once a few chunks have finished, estimate each unstarted chunk from what
 * they returned and how long they took, and halve any that would come close to the row limit or the
 * chunk timeout. Only unstarted chunks are split, so no data is redone.
 */
export function adaptChunks(run: Run, now: number): number {
  const leaves = leafChunks(run.chunks);
  const done = leaves.filter((c) => c.status === 'completed' && c.eventCount !== undefined && c.startedAt && c.completedAt);
  if (done.length < 2) return 0;
  const seconds = done.reduce((a, c) => a + (c.latest - c.earliest), 0);
  const peakRate = Math.max(...done.map((c) => c.eventCount! / Math.max(1, c.latest - c.earliest)));
  const avgRate = done.reduce((a, c) => a + c.eventCount!, 0) / Math.max(1, seconds);
  const rate = Math.max(avgRate, peakRate * 0.75);
  const msPerSec = Math.max(...done.map((c) => (c.completedAt! - c.startedAt!) / Math.max(1, c.latest - c.earliest)));
  const rows = rowLimitApplies(run.config) && run.config.rowLimit > 0 ? run.config.rowLimit : Infinity;
  const timeoutMs = run.config.jobTimeoutMinutes * 60_000;
  let split = 0;
  for (const c of [...leaves]) {
    if (!isUnstarted(c) || split >= 50) continue;
    const width = c.latest - c.earliest;
    const tooMany = rate * width > rows * ADAPT_SHARE || (!!run.config.targetEvents && rate * width > run.config.targetEvents * 1.5);
    const tooSlow = msPerSec * width > timeoutMs * 0.5;
    if (!tooMany && !tooSlow) continue;
    const halves = splitChunk(c, run.config.minChunkSeconds);
    if (!halves) continue;
    c.status = 'split';
    run.chunks.splice(run.chunks.indexOf(c) + 1, 0, ...halves);
    split++;
  }
  if (split) log(run, now, 'info', `Adaptive chunk sizing: halved ${split} unstarted ${split === 1 ? 'chunk' : 'chunks'}, because finished chunks show ${run.config.chunkLabel} chunks come close to the row limit or the chunk timeout${run.config.targetEvents ? `, or hold well over the ${run.config.targetEvents.toLocaleString()} events per chunk you chose` : ''}.`);
  return split;
}

/** Whether a finished run should alert under its config. */
