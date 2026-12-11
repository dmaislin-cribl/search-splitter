// Stream routing: pre-flight, add the run's Route (and Output Router, Lake Destinations), commit, deploy, wait, clean up.
import { ApiError } from '../api.js';
import { CRIBL_HTTP_ID, DEPLOY_WAIT_MS, PASSTHRU, buildLakeOutput, pipelineOf, buildRoute, buildRouter, checkCriblHttp, cleanupLabel, configFiles, hasRoute, pendingConflicts, routeInPlace, routedTargets, routerInPlace, shortFiles, touchesOutputs, undeployedChanges, withRoute, withoutRoute } from '../streamRouting.js';
import type { RoutesTable } from '../streamRouting.js';
import type { Run, StreamRouting, StreamSetup } from '../types.js';
import { CREATE_RETRY_MS, type EngineDeps, backoffMs, createLakeDatasetLogged, errMessage, isTransient, layoutText, log, permissionHint } from './core.js';
import { setFinal } from './step.js';
import { arrivalHolding } from './arrival.js';
import { queueAlert } from './alerts.js';
import { LAKE_ARRIVAL_MIN_SECONDS, lastSentAt, stagedLakeOutputs } from '../arrival.js';

function routingOf(run: Run, s: StreamSetup): StreamRouting | undefined {
  return routedTargets(run.config).find((t) => t.key === s.key)?.send.routing;
}

/** Setups still to do before chunks may send (pending, not failed). */
export function routingPending(run: Run): StreamSetup[] {
  return (run.streamSetup ?? []).filter((s) => s.state === 'pending');
}

/**
 * Stream stages events for a Lake Destination and writes each file only when it closes, so cleanup
 * (which can remove the Lake Destinations the run created) waits until the Lake arrival check is done,
 * or, with the check off, LAKE_ARRIVAL_MIN_SECONDS after the last send.
 */
export function cleanupHeldForLake(run: Run, now: number): boolean {
  if (arrivalHolding(run)) return true;
  if (run.arrivalCheck || !stagedLakeOutputs(run.config).length) return false;
  const sent = lastSentAt(run);
  return !!sent && sent + LAKE_ARRIVAL_MIN_SECONDS * 1000 > now;
}

export function routingCleanupDue(run: Run, now: number): boolean {
  const held = cleanupHeldForLake(run, now);
  return (run.streamSetup ?? []).some((s) => (!held && (s.cleanup === 'pending' || s.cleanup === 'running') && (s.retryAt ?? 0) <= now) || cleanupWatchDue(s, now));
}

/** How long the app checks for the commit and deploy that make a cleanup live. */
export const CLEANUP_WATCH_MS = 24 * 3600_000;

/** The app is checking for this setup's cleanup to go live (until checkCleanupLive stops the watch). */
export function cleanupWatching(s: StreamSetup): boolean {
  return !!s.cleanupUncommitted && s.cleanup === 'completed' && s.cleanupWatchUntil !== undefined;
}

function cleanupWatchDue(s: StreamSetup, now: number): boolean {
  return cleanupWatching(s) && ((s.cleanupCheckAt ?? 0) <= now || (s.cleanupWatchUntil ?? 0) <= now);
}

/** Start (or restart, for Check again) checking for the cleanup's commit and deploy. */
export function watchCleanup(s: StreamSetup, now: number, checkNow = false): void {
  s.cleanupWatchUntil = now + CLEANUP_WATCH_MS;
  s.cleanupCheckAt = checkNow ? now : now + AWAIT_POLL_MS;
}

/**
 * A cleanup waiting for someone in Stream: live once none of its files are uncommitted and the
 * group runs a newer version than cleanupBaseVersion (or, with no base known, once committed).
 * Checks every AWAIT_POLL_MS for CLEANUP_WATCH_MS, then stops; the run page shows the steps either way.
 */
export async function checkCleanupLive(run: Run, deps: EngineDeps): Promise<void> {
  for (const s of run.streamSetup ?? []) {
    const now = deps.now();
    if (!cleanupWatchDue(s, now)) continue;
    if (s.cleanupWatchUntil! <= now) {
      delete s.cleanupWatchUntil;
      delete s.cleanupCheckAt;
      log(run, now, 'info', `Stopped checking Worker Group ${s.group} for the cleanup's commit and deploy after a day. Commit and deploy it in Stream, then choose Check again on the run page.`);
      continue;
    }
    s.cleanupCheckAt = now + AWAIT_POLL_MS;
    const files = s.commitFiles ?? configFiles(s.group, { router: !!s.routerId || !!s.removedOutputs?.length });
    let pending: string[];
    let live: string | undefined;
    try {
      pending = pendingConflicts(await deps.api.versionStatus(s.group), files);
      live = await deps.api.groupConfigVersion(s.group).catch(() => undefined);
    } catch (e) {
      if (isTransient(e)) continue;
      throw e;
    }
    if (pending.length) continue;
    if (s.cleanupBaseVersion && (!live || sameVersion(live, s.cleanupBaseVersion))) continue;
    delete s.cleanupUncommitted;
    delete s.commitFiles;
    delete s.cleanupWatchUntil;
    delete s.cleanupCheckAt;
    s.cleanupLiveAt = now;
    const gone = [s.written ? `Route ${s.routeId} is disabled` : `Route ${s.routeId}`, ...(s.written ? [] : [...(s.routerId ? [`Output Router ${s.routerId}`] : []), ...(s.removedOutputs ?? []).map((id) => `Cribl Lake Destination ${id}`)])];
    const list = s.written ? gone[0] : `${gone.join(', ')} ${gone.length === 1 ? 'is' : 'are'} gone`;
    log(run, now, 'info', s.cleanupBaseVersion
      ? `Cleanup is live in Stream: ${list} in Worker Group ${s.group} (version ${live!.slice(0, 7)}).`
      : `Cleanup is committed in Worker Group ${s.group}. The app can't read which version the group runs; make sure ${s.group} is deployed.`);
  }
}

/** A transient error: wait and try again for up to CREATE_RETRY_MS. False when it's time to give up. */
function routingWait(run: Run, s: StreamSetup, now: number, e: unknown, what: string): boolean {
  if (!isTransient(e)) return false;
  s.errorSince ??= now;
  if (now - s.errorSince > CREATE_RETRY_MS) return false;
  const tries = (s.retries = (s.retries ?? 0) + 1);
  s.error = `Trying again (attempt ${tries + 1}): could not ${what} yet: ${errMessage(e)}`;
  s.retryAt = now + backoffMs(tries, 5_000, 120_000) + (e instanceof ApiError && e.retryAfterMs ? Math.min(e.retryAfterMs, 120_000) : 0);
  if (tries === 1) log(run, now, 'warn', `Could not ${what} in Worker Group ${s.group} yet (${errMessage(e)}). Trying again for up to ${CREATE_RETRY_MS / 60_000} minutes.`);
  return true;
}

export function routingRetryDone(s: StreamSetup): void {
  delete s.errorSince;
  delete s.retries;
  delete s.retryAt;
}

/** The deployed version matches a commit (Cribl may report either the short or the full hash). */
function sameVersion(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && (a.startsWith(b) || b.startsWith(a));
}

/** Polls between checks while a setup waits for someone to commit or deploy in Stream. */
const AWAIT_POLL_MS = 30_000;

/**
 * Sets up each pending Route: checks the Cribl HTTP Source, the Destinations and the Pipeline,
 * adds what the run needs (the Lake dataset and Cribl Lake Destination, the Output Router for
 * several Destinations, and the Route at the top of the table), then puts the run on hold
 * (awaiting 'commit'): the engine never commits or deploys on its own (a person does, on the run page after review or in Stream). The hold ends when none of its files are
 * uncommitted and the group runs a newer version than when the app wrote its changes
 * (baseVersion). Returns true when every setup is ready. A setup that cannot be done fails the
 * run; cleanup then removes whatever it wrote.
 *
 * Runs started by builds that committed and deployed (deployedAt set) only wait for that version.
 */
export async function setupStreamRouting(run: Run, deps: EngineDeps): Promise<boolean> {
  for (const s of routingPending(run)) {
    const now = deps.now();
    if ((s.retryAt ?? 0) > now) continue;
    const r = routingOf(run, s);
    const release = s.awaiting || s.deployedAt ? undefined : await lockGroup(run, s, deps, now);
    if (release === false) continue;
    try {
      try {
        if (s.awaiting) {
          await checkAwaiting(run, s, deps);
          continue;
        }
        if (!s.deployedAt) {
          const input = await deps.api.streamInput(s.group, CRIBL_HTTP_ID);
          const chk = checkCriblHttp(input);
          const enable = chk.state === 'disabled' && !!r?.enableSource;
          if (chk.state !== 'ok' && !enable) throw new SetupRefused(chk.text);
          const rawOutputs = await deps.api.streamOutputs(s.group);
          const outputs = new Set(rawOutputs.map((o) => String(o.id)));
          const lakeIds = new Set((s.lakeOutputs ?? []).map((l) => buildLakeOutput(l.datasetId).id as string));
          const missing = s.outputs.filter((o) => !outputs.has(o) && !lakeIds.has(o));
          if (missing.length) throw new SetupRefused(`Worker Group ${s.group} has no Destination ${missing.join(', ')}.`);
          const lakeMissing = (s.lakeOutputs ?? []).filter((l) => !outputs.has(buildLakeOutput(l.datasetId).id as string));
          const pipeline = pipelineOf(s);
          if (!(await deps.api.streamPipelineExists(s.group, pipeline))) {
            throw new SetupRefused(pipeline === PASSTHRU
              ? `Worker Group ${s.group} has no ${PASSTHRU} Pipeline. Restore Stream's default passthru Pipeline, or set up Stream yourself.`
              : `Worker Group ${s.group} has no Pipeline ${pipeline}. Pick one the group has, or passthru.`);
          }
          const files = configFiles(s.group, { router: touchesOutputs(s), input: enable || s.enabledSource });
          if (s.shared && !enable && !s.written) {
            // A reusable Route: if it is already in place and committed, use it as it is.
            const table = await deps.api.routesTable(s.group);
            const inPlace = !lakeMissing.length && routeInPlace(table, buildRoute(s, run.config.name)) && (!s.routerId || routerInPlace(rawOutputs, buildRouter(s)));
            if (inPlace) {
              const pending = pendingConflicts(await deps.api.versionStatus(s.group), files);
              if (!pending.length) {
                s.state = 'ready';
                delete s.broken;
                delete s.error;
                s.reused = true;
                routingRetryDone(s);
                log(run, now, 'info', `Using the reusable Route ${s.routeId} already in Worker Group ${s.group} (${s.routerId ? `Output Router ${s.routerId} to ${s.outputs.join(', ')}` : `to ${s.outputs[0]}`}). Nothing changed in Stream and nothing was deployed.`);
                continue;
              }
              // In place but not committed yet: committing is the user's job, so wait for it.
              s.baseVersion = await deps.api.groupConfigVersion(s.group);
              s.awaiting = 'commit';
              s.retryAt = now + AWAIT_POLL_MS;
              log(run, now, 'warn', `On hold: the reusable Route ${s.routeId} is in Worker Group ${s.group}, but ${shortFiles(pending)} ${pending.length === 1 ? 'is' : 'are'} not committed yet. Commit and deploy ${s.group} in Stream; the run starts sending by itself once ${s.group} runs that version.`);
              continue;
            }
          }
          // Before the first write, and again when the Route is set up again (Retry, or the watch found it gone).
          if (!s.written || !s.baseVersion) {
            const status = await deps.api.versionStatus(s.group);
            const theirs = pendingConflicts(status, files);
            s.othersInFiles = theirs.length ? theirs : undefined;
            if (theirs.length) log(run, now, 'warn', `${shortFiles(theirs)} in Worker Group ${s.group} already ${theirs.length === 1 ? 'has' : 'have'} someone else's uncommitted edits. The run's changes go into the same ${theirs.length === 1 ? 'file' : 'files'}, so check those edits in Stream before you commit.`);
            // Before writing anything: the version the group runs, and what a deploy would also publish.
            s.baseVersion = await deps.api.groupConfigVersion(s.group);
            const changed = s.baseVersion ? await deps.api.filesChangedSince(s.group, s.baseVersion).catch(() => undefined) : undefined;
            s.othersUndeployed = undeployedChanges(s.group, changed, status);
            s.written = true;
            await deps.checkpoint?.(run);
          }
          if (enable) {
            await deps.api.saveStreamInput(s.group, { ...input!, disabled: false });
            s.enabledSource = true;
            log(run, deps.now(), 'info', `Turned on the Cribl HTTP Source ${CRIBL_HTTP_ID} in Worker Group ${s.group}.`);
          }
          for (const l of lakeMissing) {
            // The Lake dataset first (Lake `default`), then the Cribl Lake Destination that writes to it.
            if (l.create && !s.createdDatasets?.includes(l.datasetId)) {
              const made = await createLakeDatasetLogged(run, deps, 'default', l.datasetId, l.create, `Created by the Search Splitter app for run ${run.config.name} (${run.id}), written through Stream.`);
              if (made) {
                (s.createdDatasets ??= []).push(l.datasetId);
                log(run, deps.now(), 'info', `Created Lake dataset ${l.datasetId} (${l.create.retentionDays} days retention)${layoutText(l.create)}.`);
              }
            }
            const out = buildLakeOutput(l.datasetId);
            await deps.api.putStreamOutput(s.group, out);
            if (!s.createdOutputs?.includes(String(out.id))) (s.createdOutputs ??= []).push(String(out.id));
            log(run, deps.now(), 'info', `Added Cribl Lake Destination ${out.id} in Worker Group ${s.group}, writing to Lake dataset ${l.datasetId}. Cleanup removes it after the run unless something else sends to it; the Lake dataset stays (Cleanup page).`);
          }
          if (s.routerId) await deps.api.putStreamOutput(s.group, buildRouter(s));
          const route = buildRoute(s, run.config.name);
          await changeRoutingTable(deps, s.group, (t) => withRoute(t, route), (t) => routeInPlace(t, route));
          const what = `${s.shared ? 'the reusable ' : ''}Route ${s.routeId} in Worker Group ${s.group} (${pipelineOf(s) === PASSTHRU ? 'passthru' : `Pipeline ${pipelineOf(s)}`} ${s.routerId ? `through Output Router ${s.routerId} to ${s.outputs.join(', ')}` : `to ${s.outputs[0]}`})`;
          // Nothing left to commit (everything was already in place and committed, perhaps by hand):
          // no hold, since there is nothing for the user to do here except maybe a deploy.
          // Only the files that now have uncommitted changes need committing (an existing Lake
          // Destination leaves outputs.yml as it was, for example).
          const toCommit = pendingConflicts(await deps.api.versionStatus(s.group), files);
          if (!toCommit.length) {
            s.state = 'ready';
            delete s.broken;
            delete s.error;
            routingRetryDone(s);
            log(run, deps.now(), 'warn', `${what[0].toUpperCase()}${what.slice(1)} was already in Stream and committed (perhaps by hand), so there is nothing to commit. If that commit isn't deployed yet, deploy ${s.group} in Stream; the run is starting now.`);
            continue;
          }
          // The engine never commits or deploys: hold the run until a person does (run page or Stream).
          s.awaiting = 'commit';
          s.commitFiles = toCommit;
          delete s.error;
          routingRetryDone(s);
          s.retryAt = deps.now() + AWAIT_POLL_MS;
          log(run, deps.now(), 'warn', `On hold: added ${what}. These changes aren't live until you commit and deploy them: in Stream, commit ${shortFiles(toCommit)} in Worker Group ${s.group} and deploy it${s.othersUndeployed?.length ? ` (the deploy also makes live ${shortFiles(s.othersUndeployed, s.group)}, committed earlier by someone else)` : ''}. The run starts sending by itself once ${s.group} runs that version.`);
          continue;
        }
        const live = await deps.api.groupConfigVersion(s.group);
        if (sameVersion(live, s.commit)) {
          s.state = 'ready';
          delete s.broken;
          delete s.error;
          routingRetryDone(s);
          log(run, deps.now(), 'info', `Worker Group ${s.group} is running the new Route.`);
        } else if (deps.now() - s.deployedAt! > DEPLOY_WAIT_MS) {
          s.state = 'ready';
          delete s.broken;
          delete s.error;
          routingRetryDone(s);
          log(run, deps.now(), 'warn', `Worker Group ${s.group} has not reported version ${s.commit!.slice(0, 7)} after ${DEPLOY_WAIT_MS / 60_000} minutes (it reports ${live ?? 'nothing'}). Starting anyway; events that arrive before its Workers update follow the group's other Routes.`);
        }
      } catch (e) {
        if (!(e instanceof SetupRefused) && routingWait(run, s, now, e, 'set up the Route')) continue;
        s.state = 'failed';
        s.error = e instanceof SetupRefused ? e.message : `Could not set up the Stream Route: ${permissionHint(errMessage(e)) ?? errMessage(e)}`;
        setFinal(run, 'failed', now);
        log(run, now, 'error', s.error);
        return false;
      }
    } finally {
      await release?.();
    }
  }
  return (run.streamSetup ?? []).every((s) => s.state === 'ready');
}

/**
 * A setup waiting for someone in Stream: done when none of its files are uncommitted and the group
 * runs a newer version than baseVersion (or, with no base known, once they are committed).
 * Transient errors just wait for the next poll; the wait itself has no time limit (Stop ends it).
 */
async function checkAwaiting(run: Run, s: StreamSetup, deps: EngineDeps): Promise<void> {
  const now = deps.now();
  s.retryAt = now + AWAIT_POLL_MS;
  const files = configFiles(s.group, { router: touchesOutputs(s), input: !!s.enabledSource });
  let pending: string[];
  let live: string | undefined;
  try {
    pending = pendingConflicts(await deps.api.versionStatus(s.group), files);
    live = await deps.api.groupConfigVersion(s.group);
  } catch (e) {
    if (isTransient(e)) return;
    throw e;
  }
  if (pending.length) return;
  if (s.awaiting === 'commit' && s.baseVersion && (!live || sameVersion(live, s.baseVersion))) {
    s.awaiting = 'deploy';
    log(run, now, 'info', `${shortFiles(files)} ${files.length === 1 ? 'is' : 'are'} committed in Worker Group ${s.group}. Waiting for ${s.group} to be deployed.`);
    return;
  }
  if (s.baseVersion && (!live || sameVersion(live, s.baseVersion))) return;
  s.state = 'ready';
  delete s.broken;
  delete s.awaiting;
  delete s.commitFiles;
  delete s.error;
  routingRetryDone(s);
  log(run, now, 'info', s.baseVersion ? `Worker Group ${s.group} now runs version ${live!.slice(0, 7)}, with the Route. Starting.` : `The Route is committed in Worker Group ${s.group}. The app can't read which version the group runs, so it is starting now; make sure ${s.group} is deployed.`);
}

class SetupRefused extends Error {}

/** How long a Worker Group lease lasts if its holder dies without releasing it. */
export const GROUP_LOCK_MS = 5 * 60_000;
/** Lease waits are retried this often. */
const LOCK_RETRY_MS = 15_000;
const LOCK_WAIT = 'Waiting for another Search Splitter run to finish changing';
/** Times the app re-applies its Routing table change when another writer overwrote it. */
export const TABLE_WRITE_ATTEMPTS = 3;

/**
 * Takes the Worker Group's lease, so two of the app's runs never edit the same group's Routing
 * table or commit its files at once. Undefined: no lock available (tests); false: another run holds
 * it, so this setup waits and tries again shortly.
 */
async function lockGroup(run: Run, s: StreamSetup, deps: EngineDeps, now: number): Promise<(() => Promise<void>) | undefined | false> {
  if (!deps.lock) return undefined;
  const release = await deps.lock(`stream/${s.group}`, GROUP_LOCK_MS).catch(() => undefined);
  if (release) {
    if (s.error?.startsWith(LOCK_WAIT)) delete s.error;
    return release;
  }
  s.retryAt = now + LOCK_RETRY_MS;
  if (!s.error?.startsWith(LOCK_WAIT)) {
    s.error = `${LOCK_WAIT} Worker Group ${s.group}.`;
    log(run, now, 'info', `${s.error} Trying again every ${LOCK_RETRY_MS / 1000} seconds.`);
  }
  return false;
}

/**
 * Changes the Routing table and confirms the change stuck. Cribl replaces the table whole, so a
 * person or tool saving an older copy at the same moment could undo the app's change: the table is
 * read just before writing, read back after, and the change re-applied to the newer table when it
 * is missing. `landed` says whether a table already holds the change, which also makes a repeated
 * step a no-op.
 */
export async function changeRoutingTable(deps: Pick<EngineDeps, 'api'>, group: string, change: (t: RoutesTable) => RoutesTable, landed: (t: RoutesTable) => boolean): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const before = await deps.api.routesTable(group);
    if (landed(before)) return;
    await deps.api.saveRoutesTable(group, change(before));
    if (landed(await deps.api.routesTable(group))) return;
    if (attempt >= TABLE_WRITE_ATTEMPTS) {
      // A 503 is transient: routingWait tries again with backoff before giving up.
      throw new ApiError(503, `The Routing table in Worker Group ${group} kept changing while the app wrote to it (someone else is saving Routes), so its change did not stick after ${attempt} tries.`);
    }
  }
}


/**
 * When the run has ended: removes everything it added in Stream (the Route, its Output Router and
 * the Cribl Lake Destinations it created that nothing else uses), or only disables the Route, as
 * chosen. The engine never commits or deploys: the run page then asks the user to commit and deploy
 * to finish. A failure is recorded on the run without changing its outcome; Clean up now
 * (command cleanupStream) tries again.
 */
export async function cleanupStreamRouting(run: Run, deps: EngineDeps): Promise<void> {
  if (cleanupHeldForLake(run, deps.now())) {
    if (!run.log.some((l) => l.message.startsWith('Stream cleanup waits'))) {
      log(run, deps.now(), 'info', 'Stream cleanup waits until the events have landed in Lake: Stream writes staged files to a Lake Destination only when they close, and the cleanup can remove that Destination.');
    }
    return;
  }
  for (const s of run.streamSetup ?? []) {
    if (s.cleanup !== 'pending' && s.cleanup !== 'running') continue;
    const now = deps.now();
    if ((s.retryAt ?? 0) > now) continue;
    let mode = s.cleanupMode ?? routingOf(run, s)?.cleanup ?? 'remove';
    if (s.shared) {
      const want = s.cleanupMode ?? routingOf(run, s)?.reuseCleanup ?? 'keep';
      const users = want !== 'keep' && deps.routeInUse ? await deps.routeInUse(s.routeId, run.id).catch(() => undefined) : undefined;
      if (want === 'keep' || !deps.routeInUse || !users || users.length || s.state !== 'ready') {
        s.cleanup = 'skipped';
        if (s.state === 'ready') {
          log(run, now, 'info', want === 'keep'
            ? `Kept the reusable Route ${s.routeId} in Worker Group ${s.group} for later runs. Remove it in Stream when no run needs it.`
            : users?.length
              ? `Kept the reusable Route ${s.routeId} in Worker Group ${s.group}: ${users.slice(0, 3).join(', ')}${users.length > 3 ? ` and ${users.length - 3} more` : ''} still ${users.length === 1 ? 'uses' : 'use'} it. Remove or disable it in Stream once they finish.`
              : `Kept the reusable Route ${s.routeId} in Worker Group ${s.group}: the app couldn't check whether another run still uses it.`);
        }
        continue;
      }
      mode = want;
    } else if (!s.written) {
      s.cleanup = 'skipped';
      continue;
    }
    if (mode === 'keep') {
      s.cleanup = 'skipped';
      log(run, now, 'info', `Kept Route ${s.routeId} in Worker Group ${s.group}, as chosen. Remove it in Stream when you no longer need it.`);
      continue;
    }
    const release = await lockGroup(run, s, deps, now);
    if (release === false) continue;
    s.cleanup = 'running';
    try {
      try {
        // Someone else's uncommitted edits in the files cleanup changes: Commit and deploy refuses them.
        const theirs = pendingConflicts(await deps.api.versionStatus(s.group).catch(() => undefined), configFiles(s.group, { router: mode === 'remove' && (!!s.routerId || !!s.createdOutputs?.length) }));
        s.othersInFiles = theirs.length ? theirs : undefined;
        const table = await deps.api.routesTable(s.group);
        if (hasRoute(table, s.routeId, false)) {
          await changeRoutingTable(deps, s.group, (t) => withoutRoute(t, s.routeId, mode), (t) => (mode === 'remove' ? !hasRoute(t, s.routeId, false) : hasRoute(t, s.routeId, false) && !hasRoute(t, s.routeId)));
        }
        const removed: string[] = [];
        const keptLake: string[] = [];
        if (mode === 'remove') {
          if (s.routerId) {
            await deps.api.deleteStreamOutput(s.group, s.routerId);
            removed.push(`Output Router ${s.routerId}`);
          }
          // Lake Destinations this run created, unless a Route or Output Router still sends to them.
          const lake = (s.createdOutputs ?? []).filter((id) => !s.removedOutputs?.includes(id));
          if (lake.length) {
            const [after, outputs] = await Promise.all([deps.api.routesTable(s.group), deps.api.streamOutputs(s.group)]);
            for (const id of lake) {
              if (outputUsed(id, after, outputs, s.routerId)) {
                keptLake.push(id);
                continue;
              }
              await deps.api.deleteStreamOutput(s.group, id);
              (s.removedOutputs ??= []).push(id);
              removed.push(`Cribl Lake Destination ${id}`);
            }
          }
        }
        const files = configFiles(s.group, { router: mode === 'remove' && (!!s.routerId || removed.length > 0) });
        const verb = mode === 'remove' ? 'Removed' : 'Disabled';
        const what = `Route ${s.routeId}${removed.length ? `, ${removed.join(', ')}` : s.routerId && mode !== 'remove' ? ` (Output Router ${s.routerId} kept, unused)` : ''} in Worker Group ${s.group}`;
        s.cleanupUncommitted = true;
        s.commitFiles = files;
        s.cleanupBaseVersion = await deps.api.groupConfigVersion(s.group).catch(() => undefined);
        delete s.cleanupLiveAt;
        watchCleanup(s, deps.now());
        log(run, deps.now(), 'warn', `${verb} ${what}. To finish, commit ${shortFiles(files)} in Worker Group ${s.group} in Stream and deploy it; until then the group keeps running the old version.${keptLake.length ? ` Kept ${keptLake.join(', ')}: another Route or Output Router still sends to ${keptLake.length === 1 ? 'it' : 'them'}.` : ''}${s.createdDatasets?.length && mode === 'remove' ? ` The Lake ${s.createdDatasets.length === 1 ? 'dataset' : 'datasets'} ${s.createdDatasets.join(', ')} and ${s.createdDatasets.length === 1 ? 'its' : 'their'} events stay in Lake.` : ''}${s.enabledSource ? ` The Cribl HTTP Source ${CRIBL_HTTP_ID} stays on.` : ''}`);
        s.cleanup = 'completed';
        s.written = mode === 'disable';
        delete s.error;
        routingRetryDone(s);
      } catch (e) {
        if (!(e instanceof SetupRefused) && routingWait(run, s, now, e, `${cleanupLabel(mode) === 'removed' ? 'remove' : 'disable'} the Route`)) {
          s.cleanup = 'pending';
          continue;
        }
        s.cleanup = 'failed';
        s.error = e instanceof SetupRefused ? e.message : `The run finished, but its Stream Route could not be cleaned up: ${errMessage(e)}. Choose Clean up now, or remove ${s.routeId} in Stream.`;
        routingRetryDone(s);
        log(run, now, 'error', s.error);
      }
    } finally {
      await release?.();
    }
  }
}

/** Whether a Route (other than one being removed) or another Output Router still sends to a Destination. */
export function outputUsed(id: string, table: RoutesTable, outputs: Record<string, unknown>[], ownRouter?: string): boolean {
  if ((table.routes ?? []).some((r) => r.output === id)) return true;
  return outputs.some((o) => o.id !== ownRouter && o.id !== id && JSON.stringify(o.rules ?? o.conf ?? '').includes(`"${id}"`));
}

/** A run that becomes active again (Retry, Deliver again) needs its Routes back. */
export function reactivateRouting(run: Run): void {
  for (const s of run.streamSetup ?? []) {
    if (s.state === 'pending' && s.cleanup === 'pending') continue;
    resetSetup(s);
  }
}

/** Back to pending, so the next step checks Stream and sets the Route up again. */
function resetSetup(s: StreamSetup): void {
  s.state = 'pending';
  s.cleanup = 'pending';
  delete s.deployedAt;
  delete s.commit;
  delete s.cleanupCommit;
  delete s.error;
  delete s.reused;
  delete s.awaiting;
  delete s.baseVersion;
  delete s.othersUndeployed;
  delete s.cleanupUncommitted;
  delete s.cleanupBaseVersion;
  delete s.cleanupWatchUntil;
  delete s.cleanupCheckAt;
  delete s.cleanupLiveAt;
  delete s.removedOutputs;
  delete s.commitFiles;
  delete s.watchAt;
  if (s.shared) delete s.written;
  routingRetryDone(s);
}

/** While a run sends, how often it checks that its Route, Destinations and Source are still in Stream. */
export const ROUTE_WATCH_MS = 5 * 60_000;

/** What is gone or changed in Stream for a ready setup, or undefined when all is in place. */
async function routingProblem(run: Run, s: StreamSetup, deps: EngineDeps): Promise<string | undefined> {
  const table = await deps.api.routesTable(s.group);
  const route = table.routes.find((r) => r.id === s.routeId);
  if (!route) return `the Route ${s.routeId} is gone from Worker Group ${s.group}`;
  if (route.disabled === true) return `the Route ${s.routeId} is turned off in Worker Group ${s.group}`;
  if (!routeInPlace(table, buildRoute(s, run.config.name))) return `the Route ${s.routeId} in Worker Group ${s.group} was changed (its filter, Pipeline or Destination)`;
  const outputs = await deps.api.streamOutputs(s.group);
  const ids = new Set(outputs.map((o) => String(o.id)));
  if (s.routerId && !ids.has(s.routerId)) return `the Output Router ${s.routerId} is gone from Worker Group ${s.group}`;
  const gone = s.outputs.filter((o) => !ids.has(o));
  if (gone.length) return `Worker Group ${s.group} no longer has the Destination ${gone.join(', ')}`;
  const chk = checkCriblHttp(await deps.api.streamInput(s.group, CRIBL_HTTP_ID));
  if (chk.state !== 'ok') return chk.text.replace(/\.$/, '');
  return undefined;
}

/**
 * While a run sends through Stream, checks every ROUTE_WATCH_MS that what setup checked is still
 * there: the Route (on, unchanged), the Output Router, every Destination and the Cribl HTTP Source.
 * Something gone: a running run pauses (a Lake delivery holds), its setup goes back to pending so
 * Resume checks Stream and sets the Route up again, and the run's alert targets hear about it.
 * A failed read is skipped until the next check. It reads the Leader's config, not what the Workers
 * run, so an undeployed change is only caught once it is in the config.
 */
export async function watchRouting(run: Run, deps: EngineDeps): Promise<void> {
  const now = deps.now();
  for (const s of run.streamSetup ?? []) {
    if (s.state !== 'ready' || s.cleanup !== 'pending') continue;
    if (s.watchAt === undefined) { s.watchAt = now + ROUTE_WATCH_MS; continue; }
    if (s.watchAt > now) continue;
    if (deps.canSpend && !deps.canSpend(3)) return;
    s.watchAt = now + ROUTE_WATCH_MS;
    let problem: string | undefined;
    try {
      problem = await routingProblem(run, s, deps);
    } catch {
      continue;
    }
    if (!problem) continue;
    resetSetup(s);
    s.broken = problem;
    const running = run.status === 'running';
    if (running) {
      run.status = 'paused';
      run.pausedAt = now;
    }
    const text = `${running ? 'Paused' : 'Delivery on hold'}: ${problem}. Events sent now would be lost. ${running ? 'Resume' : 'The next step'} checks Stream and sets the Route up again, then waits for you to commit and deploy ${s.group}.`;
    log(run, now, 'warn', text);
    const notify = run.config.alert?.notify ?? [];
    if (notify.length) {
      const r = await queueAlert(deps.api, run, notify, now, { status: running ? 'paused' : 'on hold', message: `"${run.config.name}" ${running ? 'paused' : 'on hold'}: ${problem}.` }, deps.markAlertSearches).catch((e) => ({ ready: [], problems: [errMessage(e)] }));
      if (r.ready.length) log(run, now, 'info', `Alert queued for ${r.ready.map((t) => t.id).join(', ')}.`);
      if (r.problems.length) log(run, now, 'warn', `Could not alert ${r.problems.join('; ')}.`);
    }
  }
}
