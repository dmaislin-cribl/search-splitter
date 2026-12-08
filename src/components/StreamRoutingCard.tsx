import { Alert, Button, Card, Link, Modal, Pill, Text } from '@capra/core';
import { useState } from 'react';
import type { Run, StreamSetup } from '../../shared/types';
import { configFiles, lakeDestinationsOf, lakeStagingText, MARKER_FIELD, PASSTHRU, pipelineOf, routedTargets, routeFilter, touchesOutputs } from '../../shared/streamRouting';
import { CUSTOM_URL_GROUP } from '../../shared/query';
import { HelpHeading } from './HelpTip';
import StreamSteps from './StreamSteps';
import StreamCommitDialog from './StreamCommitDialog';
import type { CommitStage } from '../../shared/streamCommit';

const SETUP: Record<StreamSetup['state'], { text: string; appearance: 'info' | 'success' | 'danger' | 'warning' }> = {
  pending: { text: 'Adding to Stream', appearance: 'info' },
  ready: { text: 'Live', appearance: 'success' },
  failed: { text: 'Setup failed', appearance: 'danger' },
};
const CLEANUP: Record<StreamSetup['cleanup'], { text: string; appearance: 'default' | 'info' | 'success' | 'warning' | 'danger' }> = {
  pending: { text: 'Cleanup when the run ends', appearance: 'default' },
  running: { text: 'Cleaning up', appearance: 'info' },
  completed: { text: 'Cleaned up', appearance: 'success' },
  failed: { text: 'Cleanup failed', appearance: 'danger' },
  skipped: { text: 'No cleanup', appearance: 'default' },
};

const FINISHED = new Set<Run['status']>(['completed', 'completed_with_errors', 'failed', 'canceled']);

/**
 * Run detail: what the run added in Stream (Route, Output Router, Lake Destinations) and its cleanup,
 * with what needs a commit and deploy (Review, commit and deploy here, or in Stream), and Clean up now for a
 * cleanup that failed or a Route that was kept. Custom URL targets show the filter that matches the
 * run's events.
 */
export default function StreamRoutingCard({ run, busy, onCleanup, onCheckCleanup }: { run: Run; busy?: boolean; onCleanup: (mode?: 'remove' | 'disable') => void; onCheckCleanup?: () => void }) {
  const setups = run.streamSetup ?? [];
  const [review, setReview] = useState<{ key: string; stage: CommitStage }>();
  const reviewing = review && setups.find((x) => x.key === review.key);
  const manual = routedTargets(run.config).filter((t) => t.send.routing?.mode === 'manual' || t.send.group === CUSTOM_URL_GROUP);
  if (!setups.length && !manual.length) return null;
  const finished = FINISHED.has(run.status);

  /** A reusable Route, on request: remove or disable it (kept while another active run uses it). */
  const confirmShared = (s: StreamSetup, mode: 'remove' | 'disable') => {
    Modal.confirm({
      title: mode === 'remove' ? 'Remove the reusable Route?' : 'Disable the reusable Route?',
      content: `In Worker Group ${s.group}, the app ${mode === 'remove' ? `removes Route ${s.routeId}${s.routerId ? ` and Output Router ${s.routerId}` : ''}` : `disables Route ${s.routeId}`}, unless another active run still uses it (then it stays). Later runs to these Destinations add it again (one more commit and deploy). Afterwards, commit and deploy ${s.group} to make the change live: here with Commit and deploy, or in Stream.`,
      confirmButtonText: mode === 'remove' ? 'Remove Route' : 'Disable Route',
      onConfirm: () => onCleanup(mode),
    });
  };

  /** mode 'remove' overrides the run's choice (a kept or disabled Route); undefined retries it. */
  const confirm = (s: StreamSetup, mode?: 'remove') => {
    const chosen = routedTargets(run.config).find((t) => t.key === s.key)?.send.routing?.cleanup;
    const removes = mode === 'remove' || chosen !== 'disable';
    Modal.confirm({
      title: removes ? 'Remove the Stream Route now?' : 'Disable the Stream Route now?',
      content: `In Worker Group ${s.group}, the app ${removes ? `removes Route ${s.routeId}${s.routerId ? `, Output Router ${s.routerId}` : ''}${s.createdOutputs?.length ? ` and the Cribl Lake Destinations it created that nothing else uses (${s.createdOutputs.join(', ')})` : ''}` : `disables Route ${s.routeId}`}. Nothing else changes. Afterwards, commit and deploy ${s.group} to make the cleanup live: here with Commit and deploy (you review the diff first), or in Stream.`,
      confirmButtonText: removes ? 'Remove Route' : 'Disable Route',
      onConfirm: () => onCleanup(mode),
    });
  };

  return (
    <Card>
      <Card.Header>
        <HelpHeading help={`send delivers to each Worker Group's Cribl HTTP Source. The run adds one Route (passthru unless it picked a Pipeline) that matches only its events (${MARKER_FIELD}), plus any Output Router or Lake Destination it needs, and takes them out when it ends. Each change is live only after a commit and deploy, once to start sending and once to finish the cleanup: press Commit and deploy here (you review the exact files and diff first, and only the app's files are committed), or do it in Stream.`}>
          Stream routing
        </HelpHeading>
      </Card.Header>
      <Card.Content>
        <div className="stack-md">
          {setups.map((s) => {
            // After the run: say where the Route stands now, not how setup went.
            const st = s.awaiting && s.state === 'pending' && !finished
              ? { text: s.awaiting === 'commit' ? 'On hold: commit and deploy' : 'On hold: deploy', appearance: 'warning' as const }
              : !finished || s.state !== 'ready'
              ? SETUP[s.state]
              : s.shared
                ? { text: 'Reusable, still in Stream', appearance: 'info' as const }
                : s.written
                ? { text: s.cleanup === 'completed' ? 'Disabled in Stream' : 'Still in Stream', appearance: 'info' as const }
                : s.cleanupUncommitted
                  ? { text: 'Removed: commit and deploy', appearance: 'warning' as const }
                  : { text: s.cleanupLiveAt ? 'Removed, live in Stream' : 'Removed from Stream', appearance: 'success' as const };
            const cl = CLEANUP[s.cleanup];
            const keptOrFailed = !s.shared && finished && s.written && (s.cleanup === 'failed' || s.cleanup === 'skipped');
            const canRemoveDisabled = !s.shared && finished && s.written && s.cleanup === 'completed';
            return (
              <div key={s.key} className="panel stack-sm">
                <div className="row-between">
                  <Text variant="body-md-semibold">{`Worker Group ${s.group}${s.key === 'send' ? '' : ` · destination ${s.key}`}`}</Text>
                  <div className="row-tight">
                    <Pill variant="muted" appearance={st.appearance} inline>{st.text}</Pill>
                    {s.shared && <Pill variant="muted" appearance="default" inline>{s.reused ? 'Reused' : 'Reusable'}</Pill>}
                    {!s.shared && !(finished && s.cleanup === 'completed' && !s.written) && <Pill variant="muted" appearance={cl.appearance} inline>{s.cleanup === 'skipped' && s.written ? 'Kept' : cl.text}</Pill>}
                  </div>
                </div>
                <div className="routing-list">
                  <Text variant="body-sm-normal" color="subtle">Route</Text>
                  <Text variant="body-sm-normal">{`${s.routeId} (${pipelineOf(s) === PASSTHRU ? 'passthru' : `Pipeline ${pipelineOf(s)}`}, top of the table${s.shared ? ', reusable' : ''})`}</Text>
                  <Text variant="body-sm-normal" color="subtle">{s.routerId ? 'Output Router' : 'Destination'}</Text>
                  <Text variant="body-sm-normal">{s.routerId ? `${s.routerId} → ${s.outputs.join(', ')}` : s.outputs[0]}</Text>
                  <Text variant="body-sm-normal" color="subtle">Matches</Text>
                  <Text variant="body-sm-normal">{routeFilter(s.marker)}</Text>
                  {s.createdOutputs?.length ? (<><Text variant="body-sm-normal" color="subtle">Lake Destinations</Text><Text variant="body-sm-normal">{`${s.createdOutputs.join(', ')} (added by this run${s.removedOutputs?.length ? `; removed: ${s.removedOutputs.join(', ')}` : ''})`}</Text></>) : null}
                  {s.enabledSource && (<><Text variant="body-sm-normal" color="subtle">Source</Text><Text variant="body-sm-normal">Turned the Cribl HTTP Source on (it stays on)</Text></>)}
                  {s.commit && (<><Text variant="body-sm-normal" color="subtle">Added in commit</Text><Text variant="body-sm-normal">{`${s.commit.slice(0, 7)} (by an earlier version of the app)`}</Text></>)}
                  {s.cleanupCommit && (<><Text variant="body-sm-normal" color="subtle">Cleaned up in commit</Text><Text variant="body-sm-normal">{`${s.cleanupCommit.slice(0, 7)} (by an earlier version of the app)`}</Text></>)}
                </div>
                {s.shared && (
                  <Text variant="body-sm-normal" color="subtle">
                    {`${s.reused ? 'This run found the reusable Route already in place, so it changed nothing in Stream.' : s.written ? 'This run added the reusable Route.' : ''} ${s.cleanup === 'completed' ? '' : `It stays for later runs to the same Destinations. Remove or disable it when no run needs it (kept while another active run uses it).`}`.trim()}
                  </Text>
                )}
                {s.shared && finished && s.state === 'ready' && (s.cleanup === 'skipped' || s.cleanup === 'failed') && (
                  <div className="row-tight">
                    <Button size="sm" variant="secondary" pending={busy} onClick={() => confirmShared(s, 'remove')}>Remove the reusable Route</Button>
                    <Button size="sm" variant="tertiary" pending={busy} onClick={() => confirmShared(s, 'disable')}>Disable it</Button>
                  </div>
                )}
                {s.awaiting && s.state === 'pending' && !finished && (
                  <Alert appearance="warning" title={s.awaiting === 'commit' ? `Your turn: commit and deploy ${s.group} to start sending` : `Your turn in Stream: deploy ${s.group} to start sending`}>
                    <div className="stack-sm">
                      <Text variant="body-sm-normal">{s.awaiting === 'commit'
                        ? `The app added the Route${s.routerId ? ', the Output Router' : ''}${s.createdOutputs?.length ? ' and the Lake Destinations' : ''} the run needs. They aren't live until they are committed and deployed. Review and commit them here (only the app's files), or do it in Stream. Stop ends the wait.`
                        : `The changes are committed. Deploy ${s.group} so it runs them. Stop ends the wait.`}</Text>
                      {s.awaiting === 'commit' && (
                        <div className="row-tight">
                          <Button size="sm" variant="primary" onClick={() => setReview({ key: s.key, stage: 'setup' })}>Review, commit and deploy…</Button>
                          <Text variant="body-xs-normal" color="subtle">Shows the exact files and diff first; nothing changes until you confirm.</Text>
                        </div>
                      )}
                      <StreamSteps group={s.group} variant="hold" runName={run.config.name} files={s.awaiting === 'commit' ? s.commitFiles ?? configFiles(s.group, { router: touchesOutputs(s), input: !!s.enabledSource }) : []} others={s.othersUndeployed} />
                    </div>
                  </Alert>
                )}
                {finished && s.cleanupUncommitted && (
                  <Alert appearance="warning" title={`Your turn: commit and deploy ${s.group} to finish the cleanup`} action={onCheckCleanup && s.cleanupWatchUntil === undefined ? { label: 'Check again', onClick: onCheckCleanup } : undefined}>
                    <div className="stack-sm">
                      <Text variant="body-sm-normal">{s.cleanupCommit
                        ? `The app ${s.written ? 'disabled' : 'removed'} the Route and committed ${s.cleanupCommit.slice(0, 7)}, but did not deploy. Deploy ${s.group} in Stream to apply it, if you haven't already.`
                        : `The app ${s.written ? 'disabled the Route' : `removed the Route${s.routerId ? ', the Output Router' : ''}${s.removedOutputs?.length ? ` and the Cribl Lake ${s.removedOutputs.length === 1 ? 'Destination' : 'Destinations'} ${s.removedOutputs.join(', ')}` : ''}`} in Stream's working copy. It is live once committed and deployed.`}</Text>
                      {!s.cleanupCommit && (
                        <div className="row-tight">
                          <Button size="sm" variant="primary" onClick={() => setReview({ key: s.key, stage: 'cleanup' })}>Review, commit and deploy…</Button>
                          <Text variant="body-xs-normal" color="subtle">Shows the exact files and diff first; nothing changes until you confirm.</Text>
                        </div>
                      )}
                      <StreamSteps group={s.group} variant="cleanup" runName={run.config.name} files={s.cleanupCommit ? [] : s.commitFiles ?? configFiles(s.group, { router: !!s.routerId })} />
                      {s.cleanupWatchUntil === undefined && <Text variant="body-sm-normal" color="subtle">The app isn't checking Stream for this now (it stops after a day, and runs from before 1.3.9 never started). Choose Check again once you have committed and deployed.</Text>}
                    </div>
                  </Alert>
                )}
                {finished && s.cleanup === 'completed' && !s.shared && <CleanupItems s={s} />}
                {(() => {
                  const r = routedTargets(run.config).find((t) => t.key === s.key)?.send.routing;
                  const lake = r ? lakeDestinationsOf(r) : [];
                  return lake.length > 0 && !finished && <Text variant="body-sm-normal" color="subtle">{lakeStagingText(lake)}</Text>;
                })()}
                {s.error && <Alert appearance={s.state === 'failed' ? 'danger' : 'warning'} layout="inline">{s.error}</Alert>}
                {(keptOrFailed || canRemoveDisabled) && (
                  <div className="row-tight">
                    {keptOrFailed && <Button size="sm" variant="secondary" pending={busy} onClick={() => confirm(s, s.cleanup === 'skipped' ? 'remove' : undefined)}>Clean up now</Button>}
                    {canRemoveDisabled && (
                      <Button size="sm" variant="tertiary" pending={busy} onClick={() => confirm(s, 'remove')}>Remove the disabled Route</Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {reviewing && <StreamCommitDialog run={run} setup={reviewing} stage={review!.stage} onClose={() => setReview(undefined)} />}
          {manual.map((t) => (
            <div key={t.key} className="panel stack-sm">
              <Text variant="body-md-semibold">{`${t.send.group === CUSTOM_URL_GROUP ? `URL ${t.send.url ?? ''}` : `Worker Group ${t.send.group}`}${t.key === 'send' ? '' : ` · destination ${t.key}`}: set up in Stream by you`}</Text>
              <Text variant="body-sm-normal" color="subtle">The app changed nothing in Stream. A Route with this filter matches exactly this run&apos;s events:</Text>
              <code className="mono route-filter">{routeFilter(`${run.id}_${t.key}`)}</code>
            </div>
          ))}
        </div>
      </Card.Content>
    </Card>
  );
}

/** After a cleanup: what the app removed (and whether that is live yet) and what it kept, and why. */
function CleanupItems({ s }: { s: StreamSetup }) {
  const live = !s.cleanupUncommitted;
  const state = live ? 'live' : 'commit and deploy to make it live';
  const removed = s.written
    ? [`Route ${s.routeId}: disabled (${state})`]
    : [`Route ${s.routeId}: removed (${state})`, ...(s.routerId ? [`Output Router ${s.routerId}: removed (${state})`] : []), ...(s.removedOutputs ?? []).map((id) => `Cribl Lake Destination ${id}: removed (${state})`)];
  const keptOutputs = s.written ? s.createdOutputs ?? [] : (s.createdOutputs ?? []).filter((id) => !s.removedOutputs?.includes(id));
  return (
    <div className="stack-xs">
      <Text variant="body-sm-semibold">What the cleanup did</Text>
      <ul className="stream-steps">
        {removed.map((t) => <li key={t}><Text variant="body-sm-normal">{t}</Text></li>)}
        {keptOutputs.map((id) => <li key={id}><Text variant="body-sm-normal">{`Kept: Cribl Lake Destination ${id}${s.written ? ' (the Route is only disabled)' : ': another Route or Output Router still sends to it'}. Manage it on the Cleanup page.`}</Text></li>)}
        {(s.createdDatasets ?? []).map((id) => (
          <li key={id}>
            <Text variant="body-sm-normal">
              {`Kept: Lake dataset ${id} holds the replayed events. `}
              <Link href={`/explore/${encodeURIComponent(id)}`}>{`Open ${id} in Datasets to delete it`}</Link>
              {' when you no longer need them.'}
            </Text>
          </li>
        ))}
        {s.enabledSource && <li><Text variant="body-sm-normal">{`Kept: the Cribl HTTP Source ${'in_cribl_http'} stays on; other senders may use it.`}</Text></li>}
      </ul>
    </div>
  );
}
