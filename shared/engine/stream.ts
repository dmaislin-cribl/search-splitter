// Stream routing: pre-flight, add the run's Route (and Output Router, Lake Destinations), commit, deploy, wait, clean up.
import { ApiError } from '../api.js';
import { CRIBL_HTTP_ID, DEPLOY_WAIT_MS, PASSTHRU, buildLakeOutput, pipelineOf, buildRoute, buildRouter, checkCriblHttp, cleanupLabel, configFiles, hasRoute, pendingConflicts, routeInPlace, routedTargets, routerInPlace, shortFiles, touchesOutputs, undeployedChanges, withRoute, withoutRoute } from '../streamRouting.js';
import type { RoutesTable } from '../streamRouting.js';
import type { Run, StreamRouting, StreamSetup } from '../types.js';
import { CREATE_RETRY_MS, type EngineDeps, backoffMs, errMessage, isTransient, log, permissionHint } from './core.js';
import { setFinal } from './step.js';

function routingOf(run: Run, s: StreamSetup): StreamRouting | undefined {
  return routedTargets(run.config).find((t) => t.key === s.key)?.send.routing;
}

/** Setups still to do before chunks may send (pending, not failed). */
export function routingPending(run: Run): StreamSetup[] {
  return (run.streamSetup ?? []).filter((s) => s.state === 'pending');
}

export function routingCleanupDue(run: Run, now: number): boolean {
  return (run.streamSetup ?? []).some((s) => (s.cleanup === 'pending' || s.cleanup === 'running') && (s.retryAt ?? 0) <= now);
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
 * Sets up each pending Route: checks the Cribl HTTP Source, the Destinations and the Pipeline
 * Pipeline, adds the Output Router (several Destinations) and the Route at the top of the table,
 * then, by the routing's deploy mode:
 *   - auto: refuses when the files it would commit hold someone's uncommitted edits, commits only
 *     its files and deploys. If the group has other people's committed, undeployed changes and the
 *     user didn't allow deploying them, it commits and waits for someone to deploy (awaiting 'deploy').
 *   - manual: commits and deploys nothing and waits for someone to do both (awaiting 'commit').
 * A wait ends when none of its files are uncommitted and the group runs a newer version than when
 * the app wrote its changes (baseVersion). Returns true when every setup is ready. A setup that
 * cannot be done fails the run; cleanup then removes whatever it wrote.
 */
export async function setupStreamRouting(run: Run, deps: EngineDeps): Promise<boolean> {
  for (const s of routingPending(run)) {
    const now = deps.now();
    if ((s.retryAt ?? 0) > now) continue;
    const r = routingOf(run, s);
    const manual = r?.deploy === 'manual';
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
                delete s.error;
                s.reused = true;
                routingRetryDone(s);
                log(run, now, 'info', `Using the reusable Route ${s.routeId} already in Worker Group ${s.group} (${s.routerId ? `Output Router ${s.routerId} to ${s.outputs.join(', ')}` : `to ${s.outputs[0]}`}). Nothing changed in Stream and nothing was deployed.`);
                continue;
              }
              if (manual) {
                // In place but not committed yet: in manual mode that's the user's job, so wait for it.
                s.baseVersion = await deps.api.groupConfigVersion(s.group);
                s.awaiting = 'commit';
                s.retryAt = now + AWAIT_POLL_MS;
                log(run, now, 'info', `The reusable Route ${s.routeId} is in Worker Group ${s.group} but ${shortFiles(pending)} ${pending.length === 1 ? 'is' : 'are'} not committed yet. Commit and deploy ${s.group} in Stream; the run starts when ${s.group} runs that version.`);
                continue;
              }
              // Another run may be committing it right now: wait a little, then refuse.
              s.errorSince ??= now;
              if (now - s.errorSince <= CREATE_RETRY_MS) {
                s.retries = (s.retries ?? 0) + 1;
                s.retryAt = now + 15_000;
                if (s.retries === 1) log(run, now, 'info', `The reusable Route ${s.routeId} is in Worker Group ${s.group} but not committed yet (${shortFiles(pending)}). Waiting for it to be committed.`);
                continue;
              }
              throw new SetupRefused(`The reusable Route ${s.routeId} is in Worker Group ${s.group}, but ${shortFiles(pending)} still ${pending.length === 1 ? 'has' : 'have'} uncommitted changes, so the app can't tell whether it is deployed and won't commit someone else's edits. Commit and deploy in Stream, then Retry.`);
            }
          }
          if (!s.written) {
            const status = await deps.api.versionStatus(s.group);
            if (!manual) {
              const conflicts = pendingConflicts(status, files);
              if (conflicts.length) throw new SetupRefused(`Worker Group ${s.group} has uncommitted changes in ${shortFiles(conflicts)}. The app commits only the files it changes, and would publish those changes too, so it stopped. Commit or undo them in Stream, or choose "I'll commit and deploy in Stream", then Retry.`);
            }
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
              const made = await deps.api.createDataset('default', l.datasetId, l.create.retentionDays, `Created by the Search Splitter app for run ${run.config.name} (${run.id}), written through Stream.`, l.create.searchVersion);
              if (made) {
                (s.createdDatasets ??= []).push(l.datasetId);
                log(run, deps.now(), 'info', `Created Lake dataset ${l.datasetId} (${l.create.retentionDays} days retention).`);
              }
            }
            const out = buildLakeOutput(l.datasetId);
            await deps.api.putStreamOutput(s.group, out);
            (s.createdOutputs ??= []).push(String(out.id));
            log(run, deps.now(), 'info', `Added Cribl Lake Destination ${out.id} in Worker Group ${s.group}, writing to Lake dataset ${l.datasetId}. It stays after the run.`);
          }
          if (s.routerId) await deps.api.putStreamOutput(s.group, buildRouter(s));
          const route = buildRoute(s, run.config.name);
          await changeRoutingTable(deps, s.group, (t) => withRoute(t, route), (t) => routeInPlace(t, route));
          const what = `${s.shared ? 'the reusable ' : ''}Route ${s.routeId} in Worker Group ${s.group} (${pipelineOf(s) === PASSTHRU ? 'passthru' : `Pipeline ${pipelineOf(s)}`} ${s.routerId ? `through Output Router ${s.routerId} to ${s.outputs.join(', ')}` : `to ${s.outputs[0]}`})`;
          if (manual) {
            s.awaiting = 'commit';
            delete s.error;
            routingRetryDone(s);
            s.retryAt = deps.now() + AWAIT_POLL_MS;
            log(run, deps.now(), 'info', `Added ${what}. As chosen, the app did not commit or deploy: in Stream, commit ${shortFiles(files)} and deploy ${s.group}. The chunks start once ${s.group} runs that version.`);
            continue;
          }
          const commit = await commitIfPending(deps, s.group, files, s.shared ? `Search Splitter: reusable route to ${s.outputs.join(', ')} (run ${run.id})` : `Search Splitter: route for run ${run.config.name} (${run.id})`);
          s.commit = commit ?? s.commit;
          if (!s.commit) {
            log(run, deps.now(), 'warn', `Added ${what}, but there was nothing left to commit (it was already committed, perhaps by hand). The app did not deploy; if that commit isn't deployed yet, deploy ${s.group} in Stream.`);
            s.state = 'ready';
            delete s.error;
            routingRetryDone(s);
            continue;
          }
          if (s.othersUndeployed?.length && !r?.deployOthers) {
            s.awaiting = 'deploy';
            delete s.error;
            routingRetryDone(s);
            s.retryAt = deps.now() + AWAIT_POLL_MS;
            log(run, deps.now(), 'warn', `Added ${what} and committed ${s.commit.slice(0, 7)}, but did not deploy: ${s.group} also has committed changes that aren't deployed yet (${shortFiles(s.othersUndeployed, s.group)}), and a deploy would make them live too. Deploy ${s.group} in Stream when that's OK; the chunks start once it runs the new version.`);
            continue;
          }
          await deps.api.deployGroup(s.group, s.commit);
          s.deployedAt = deps.now();
          log(run, s.deployedAt, 'info', `Added ${what}, committed ${s.commit.slice(0, 7)} and deployed${s.othersUndeployed?.length ? ` (as chosen, this also made ${shortFiles(s.othersUndeployed, s.group)} live)` : ''}.`);
        }
        const live = await deps.api.groupConfigVersion(s.group);
        if (sameVersion(live, s.commit)) {
          s.state = 'ready';
          delete s.error;
          routingRetryDone(s);
          log(run, deps.now(), 'info', `Worker Group ${s.group} is running the new Route.`);
        } else if (deps.now() - s.deployedAt! > DEPLOY_WAIT_MS) {
          s.state = 'ready';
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
  delete s.awaiting;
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
export async function changeRoutingTable(deps: EngineDeps, group: string, change: (t: RoutesTable) => RoutesTable, landed: (t: RoutesTable) => boolean): Promise<void> {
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

/** Commits the files only if any of them has changes; undefined when there is nothing to commit
 * (for example, someone already committed the Route by hand). Unknown status: commit anyway. */
async function commitIfPending(deps: EngineDeps, group: string, files: string[], message: string): Promise<string | undefined> {
  const status = await deps.api.versionStatus(group);
  if (status && !pendingConflicts(status, files).length) return undefined;
  return deps.api.commitFiles(group, files, message);
}

/**
 * When the run has ended: removes or disables each Route it added (and deletes its Output Router
 * when removing), commits only those files and deploys. A failure is recorded on the run without
 * changing its outcome; Clean up now (command cleanupStream) tries again.
 */
export async function cleanupStreamRouting(run: Run, deps: EngineDeps): Promise<void> {
  for (const s of run.streamSetup ?? []) {
    if (s.cleanup !== 'pending' && s.cleanup !== 'running') continue;
    const now = deps.now();
    if ((s.retryAt ?? 0) > now) continue;
    const mode = s.cleanupMode ?? routingOf(run, s)?.cleanup ?? 'remove';
    if (s.shared) {
      s.cleanup = 'skipped';
      if (s.state === 'ready') log(run, now, 'info', `Kept the reusable Route ${s.routeId} in Worker Group ${s.group} for later runs. Remove it in Stream when no run needs it.`);
      continue;
    }
    if (!s.written) {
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
    const manual = routingOf(run, s)?.deploy === 'manual';
    try {
      try {
        const files = configFiles(s.group, { router: !!s.routerId && mode === 'remove' });
        const status = await deps.api.versionStatus(s.group);
        const conflicts = manual ? [] : pendingConflicts(status, files);
        const table = await deps.api.routesTable(s.group);
        const present = hasRoute(table, s.routeId, false);
        if (conflicts.length && present) throw new SetupRefused(`Worker Group ${s.group} has uncommitted changes in ${shortFiles(conflicts)}, so the app did not commit its cleanup (it would publish those changes too). Commit or undo them in Stream, then choose Clean up now.`);
        // What a deploy would also publish, read before changing anything.
        let others: string[] = [];
        if (!manual && !routingOf(run, s)?.deployOthers) {
          const live = await deps.api.groupConfigVersion(s.group).catch(() => undefined);
          const changed = live ? await deps.api.filesChangedSince(s.group, live).catch(() => undefined) : undefined;
          others = undeployedChanges(s.group, changed, status);
        }
        if (present) {
          await changeRoutingTable(deps, s.group, (t) => withoutRoute(t, s.routeId, mode), (t) => (mode === 'remove' ? !hasRoute(t, s.routeId, false) : hasRoute(t, s.routeId, false) && !hasRoute(t, s.routeId)));
        }
        if (s.routerId && mode === 'remove') await deps.api.deleteStreamOutput(s.group, s.routerId);
        const verb = mode === 'remove' ? 'Removed' : 'Disabled';
        const what = `Route ${s.routeId}${s.routerId ? (mode === 'remove' ? ` and Output Router ${s.routerId}` : ` (Output Router ${s.routerId} kept, unused)`) : ''} in Worker Group ${s.group}`;
        let commit: string | undefined;
        if (manual) {
          s.cleanupUncommitted = true;
          log(run, deps.now(), 'info', `${verb} ${what}. As chosen, the app did not commit or deploy: in Stream, commit ${shortFiles(files)} and deploy ${s.group} to finish.`);
        } else {
          commit = await commitIfPending(deps, s.group, files, `Search Splitter: ${mode === 'remove' ? 'remove' : 'disable'} route for run ${run.config.name} (${run.id})`);
          if (commit && others.length) {
            s.cleanupCommit = commit;
            s.cleanupUncommitted = true;
            log(run, deps.now(), 'warn', `${verb} ${what} and committed ${commit.slice(0, 7)}, but did not deploy: ${s.group} also has committed changes that aren't deployed yet (${shortFiles(others, s.group)}). Deploy ${s.group} in Stream when that's OK.`);
          } else {
            if (commit) {
              await deps.api.deployGroup(s.group, commit);
              s.cleanupCommit = commit;
            }
            delete s.cleanupUncommitted;
            log(run, deps.now(), 'info', `${verb} ${what}${commit ? `, committed ${commit.slice(0, 7)} and deployed` : ''}.`);
          }
        }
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

/** A run that becomes active again (Retry, Deliver again) needs its Routes back. */
export function reactivateRouting(run: Run): void {
  for (const s of run.streamSetup ?? []) {
    if (s.state === 'pending' && s.cleanup === 'pending') continue;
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
    if (s.shared) delete s.written;
    routingRetryDone(s);
  }
}
