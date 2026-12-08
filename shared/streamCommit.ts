// Commit and deploy from the app, only when a person presses it on the run page after reviewing the
// exact files and their diff. The engine never calls this: it only notices the new version, as it
// does when someone commits and deploys in Stream (checkAwaiting, watchCleanup).

import type { CriblApi } from './api.js';
import { buildLakeOutput, buildRoute, buildRouter, configFiles, pendingConflicts, shortFiles, touchesOutputs, undeployedChanges, uncommittedPaths } from './streamRouting.js';
import type { Run, StreamSetup } from './types.js';

export type CommitStage = 'setup' | 'cleanup';

export interface CommitReview {
  stage: CommitStage;
  group: string;
  /** The files the app changed that still have uncommitted changes: what it would commit. */
  files: string[];
  /** Each file's uncommitted diff (+/- lines); undefined when Cribl didn't return one. */
  diffs: Record<string, string[] | undefined>;
  /** What the app itself wrote, as Stream config (Route, Output Router, Lake Destination). */
  added: Array<{ what: string; conf: Record<string, unknown> }>;
  /** Of `files`, those that already held someone else's uncommitted edits when the app wrote them. */
  othersInFiles: string[];
  /** Other uncommitted files in the group: left alone, not committed. */
  leftAlone: string[];
  /** Other people's committed but undeployed files a deploy would make live too. */
  undeployed: string[];
  /** The commit message, naming the run. */
  message: string;
  /** Why the app won't commit (then the user commits in Stream). */
  blocked?: string;
}

/** The setup waiting for this stage, if any. */
export function commitTarget(s: StreamSetup, stage: CommitStage): boolean {
  return stage === 'setup' ? s.state === 'pending' && s.awaiting === 'commit' : !!s.cleanupUncommitted && !s.cleanupLiveAt;
}

export function commitMessage(run: Pick<Run, 'id' | 'config'>, s: StreamSetup, stage: CommitStage): string {
  const what = stage === 'setup' ? `add ${s.shared ? 'the reusable ' : ''}Route ${s.routeId}` : `clean up Route ${s.routeId}`;
  return `Search Splitter: ${what} for run "${run.config.name}" (${run.id})`.slice(0, 200);
}

/** Reads what a commit would contain. Read-only. */
export async function reviewCommit(api: CriblApi, run: Run, s: StreamSetup, stage: CommitStage): Promise<CommitReview> {
  const own = s.commitFiles ?? (stage === 'setup' ? configFiles(s.group, { router: touchesOutputs(s), input: !!s.enabledSource }) : configFiles(s.group, { router: !!s.routerId || !!s.removedOutputs?.length }));
  const status = await api.versionStatus(s.group);
  const files = status ? pendingConflicts(status, own) : own;
  const pending = uncommittedPaths(status);
  const dir = `groups/${s.group}/`;
  const leftAlone = [...pending].filter((f) => f.startsWith(dir) && !files.includes(f)).sort();
  const live = await api.groupConfigVersion(s.group).catch(() => undefined);
  const changed = live ? await api.filesChangedSince(s.group, live).catch(() => undefined) : undefined;
  const undeployed = undeployedChanges(s.group, changed, status);
  const diffs: CommitReview['diffs'] = {};
  await Promise.all(files.map(async (f) => {
    diffs[f] = await api.versionDiff(s.group, f).catch(() => undefined);
  }));
  const added: CommitReview['added'] = [];
  if (stage === 'setup') {
    added.push({ what: `Route ${s.routeId} (top of the Routing table)`, conf: buildRoute(s, run.config.name) });
    if (s.routerId) added.push({ what: `Output Router ${s.routerId}`, conf: buildRouter(s) });
    for (const id of s.createdOutputs ?? []) {
      const ds = s.lakeOutputs?.find((l) => buildLakeOutput(l.datasetId).id === id)?.datasetId;
      if (ds) added.push({ what: `Cribl Lake Destination ${id}`, conf: buildLakeOutput(ds) });
    }
    if (s.enabledSource) added.push({ what: 'Cribl HTTP Source in_cribl_http turned on', conf: { id: 'in_cribl_http', disabled: false } });
  }
  const othersInFiles = (s.othersInFiles ?? []).filter((f) => files.includes(f));
  const blocked = !files.length
    ? 'Nothing the app changed is left to commit. If it is committed but not deployed, deploy the group in Stream.'
    : othersInFiles.length
      ? `${shortFiles(othersInFiles, s.group)} also ${othersInFiles.length === 1 ? 'holds' : 'hold'} someone else's uncommitted edits, so committing ${othersInFiles.length === 1 ? 'it' : 'them'} would publish those too. Review and commit in Stream instead.`
      : undefined;
  return { stage, group: s.group, files, diffs, added, othersInFiles, leftAlone, undeployed, message: commitMessage(run, s, stage), blocked };
}

/**
 * Commits only `review.files` and deploys that commit. Refuses what the review refused, and a
 * deploy that would also publish others' undeployed changes unless `alsoUndeployed` was confirmed.
 * Re-reads the status first: if new files appeared in the set since the review, it stops.
 */
export async function commitAndDeploy(api: CriblApi, review: CommitReview, opts: { message: string; alsoUndeployed: boolean }): Promise<{ commit: string }> {
  if (review.blocked) throw new Error(review.blocked);
  if (review.undeployed.length && !opts.alsoUndeployed) throw new Error('Confirm that the deploy also makes the other committed changes live.');
  const status = await api.versionStatus(review.group);
  const now = status ? pendingConflicts(status, review.files) : review.files;
  if (!now.length) throw new Error('Someone committed these files since the review. Close and check the run: it starts by itself once the group is deployed.');
  const commit = await api.commitFiles(review.group, now, opts.message.trim() || review.message);
  if (!commit) throw new Error('Cribl reported nothing to commit. Deploy the group in Stream if it is committed.');
  await api.deployGroup(review.group, commit);
  return { commit };
}
