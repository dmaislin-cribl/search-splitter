import { Alert, Button, Card, Modal, Pill, Text } from '@capra/core';
import type { Run, StreamSetup } from '../../shared/types';
import { configFiles, lakeDestinationsOf, lakeStagingText, MARKER_FIELD, PASSTHRU, pipelineOf, routedTargets, routeFilter, shortFiles, touchesOutputs } from '../../shared/streamRouting';
import { CUSTOM_URL_GROUP } from '../../shared/query';
import { HelpHeading } from './HelpTip';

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
 * with what the user must commit and deploy in Stream (the app never does), and Clean up now for a
 * cleanup that failed or a Route that was kept. Custom URL targets show the filter that matches the
 * run's events.
 */
export default function StreamRoutingCard({ run, busy, onCleanup }: { run: Run; busy?: boolean; onCleanup: (mode?: 'remove') => void }) {
  const setups = run.streamSetup ?? [];
  const manual = routedTargets(run.config).filter((t) => t.send.routing?.mode === 'manual' || t.send.group === CUSTOM_URL_GROUP);
  if (!setups.length && !manual.length) return null;
  const finished = FINISHED.has(run.status);

  /** mode 'remove' overrides the run's choice (a kept or disabled Route); undefined retries it. */
  const confirm = (s: StreamSetup, mode?: 'remove') => {
    const chosen = routedTargets(run.config).find((t) => t.key === s.key)?.send.routing?.cleanup;
    const removes = mode === 'remove' || chosen !== 'disable';
    Modal.confirm({
      title: removes ? 'Remove the Stream Route now?' : 'Disable the Stream Route now?',
      content: `In Worker Group ${s.group}, the app ${removes ? `removes Route ${s.routeId}${s.routerId ? `, Output Router ${s.routerId}` : ''}${s.createdOutputs?.length ? ` and the Cribl Lake Destinations it created that nothing else uses (${s.createdOutputs.join(', ')})` : ''}` : `disables Route ${s.routeId}`}. Nothing else changes. The app doesn't commit or deploy: afterwards, commit and deploy ${s.group} in Stream to make the cleanup live.`,
      confirmButtonText: removes ? 'Remove Route' : 'Disable Route',
      onConfirm: () => onCleanup(mode),
    });
  };

  return (
    <Card>
      <Card.Header>
        <HelpHeading help={`send delivers to each Worker Group's Cribl HTTP Source. The run adds one Route (passthru unless it picked a Pipeline) that matches only its events (${MARKER_FIELD}), plus any Output Router or Lake Destination it needs, and takes them out when it ends. The app never commits or deploys: you do both in Stream, once to start sending and once to finish the cleanup.`}>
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
                  : { text: 'Removed from Stream', appearance: 'success' as const };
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
                    {`${s.reused ? 'This run found the reusable Route already in place, so it changed nothing in Stream.' : s.written ? 'This run added the reusable Route.' : ''} It stays for later runs to the same Destinations and is never removed by the app: remove ${s.routeId}${s.routerId ? ` and Output Router ${s.routerId}` : ''} in Stream when no run needs it.`.trim()}
                  </Text>
                )}
                {s.awaiting && s.state === 'pending' && !finished && (
                  <Alert appearance="warning" layout="inline" title={s.awaiting === 'commit' ? 'On hold: commit and deploy in Stream to start sending' : `On hold: deploy ${s.group} in Stream to start sending`}>
                    {`${s.awaiting === 'commit'
                      ? `The app added the Route${s.routerId ? ', the Output Router' : ''}${s.createdOutputs?.length ? ' and the Lake Destinations' : ''} the run needs, but these changes aren't live until you commit and deploy them; the app never does that itself. In Stream, commit ${shortFiles(s.commitFiles ?? configFiles(s.group, { router: touchesOutputs(s), input: !!s.enabledSource }), s.group)} in Worker Group ${s.group}, then deploy ${s.group}.${s.othersUndeployed?.length ? ` The deploy also makes live ${shortFiles(s.othersUndeployed, s.group)}, committed earlier by someone else.` : ''}`
                      : `The changes are committed. Deploy ${s.group} in Stream so it runs them.`} The run checks every 30 seconds and starts sending by itself; Stop ends the wait.`}
                  </Alert>
                )}
                {finished && s.cleanupUncommitted && (
                  <Alert appearance="warning" layout="inline" title="Commit and deploy in Stream to finish the cleanup">
                    {s.cleanupCommit
                      ? `The app ${s.written ? 'disabled' : 'removed'} the Route and committed ${s.cleanupCommit.slice(0, 7)}, but did not deploy. Deploy ${s.group} in Stream to apply it, if you haven't already.`
                      : `The app ${s.written ? 'disabled the Route' : `removed the Route${s.routerId ? ', the Output Router' : ''}${s.removedOutputs?.length ? ` and the Cribl Lake ${s.removedOutputs.length === 1 ? 'Destination' : 'Destinations'} ${s.removedOutputs.join(', ')}` : ''}`} but doesn't commit or deploy. If you haven't already, commit ${shortFiles(s.commitFiles ?? configFiles(s.group, { router: !!s.routerId }), s.group)} in Worker Group ${s.group} in Stream, then deploy ${s.group}. Until then the group keeps running the old version.`}
                  </Alert>
                )}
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
