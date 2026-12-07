import { Alert, Button, Card, Modal, Pill, Text } from '@capra/core';
import type { Run, StreamSetup } from '../../shared/types';
import { configFiles, lakeDestinationsOf, lakeStagingText, MARKER_FIELD, PASSTHRU, pipelineOf, routedTargets, routeFilter, shortFiles, touchesOutputs } from '../../shared/streamRouting';
import { CUSTOM_URL_GROUP } from '../../shared/query';
import { HelpHeading } from './HelpTip';

const SETUP: Record<StreamSetup['state'], { text: string; appearance: 'info' | 'success' | 'danger' | 'warning' }> = {
  pending: { text: 'Setting up', appearance: 'info' },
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
 * Run detail: what the run set up in Stream (Route, Output Router, commit, deploy) and its cleanup,
 * with Clean up now for a cleanup that failed or a Route that was kept. Manual targets show the
 * filter that matches the run's events.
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
      content: `In Worker Group ${s.group}, the app ${removes ? `removes Route ${s.routeId}${s.routerId ? ` and Output Router ${s.routerId}` : ''}` : `disables Route ${s.routeId}`}, commits only ${removes && s.routerId ? 'the Routes and Destinations files' : 'the Routes file'} and deploys the group. Nothing else changes.`,
      confirmButtonText: removes ? 'Remove Route' : 'Disable Route',
      onConfirm: () => onCleanup(mode),
    });
  };

  return (
    <Card>
      <Card.Header>
        <HelpHeading help={`send delivers to each Worker Group's Cribl HTTP Source. In Route mode the run added one Route (passthru unless it picked a Pipeline) that matches only its events (${MARKER_FIELD}) and cleans it up when it ends; manual targets leave Stream to you.`}>
          Stream routing
        </HelpHeading>
      </Card.Header>
      <Card.Content>
        <div className="stack-md">
          {setups.map((s) => {
            // After the run: say where the Route stands now, not how setup went.
            const st = s.awaiting && s.state === 'pending' && !finished
              ? { text: s.awaiting === 'commit' ? 'Waiting for you to commit and deploy' : 'Waiting for a deploy', appearance: 'warning' as const }
              : !finished || s.state !== 'ready'
              ? SETUP[s.state]
              : s.shared
                ? { text: 'Reusable, still in Stream', appearance: 'info' as const }
                : s.written
                ? { text: s.cleanup === 'completed' ? 'Disabled in Stream' : 'Still in Stream', appearance: 'info' as const }
                : s.cleanupUncommitted
                  ? { text: 'Removed, not yet deployed', appearance: 'warning' as const }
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
                  {s.commit && (<><Text variant="body-sm-normal" color="subtle">Added in commit</Text><Text variant="body-sm-normal">{`${s.commit.slice(0, 7)}${s.enabledSource ? ' (also turned the Cribl HTTP Source on)' : ''}`}</Text></>)}
                  {s.cleanupCommit && (<><Text variant="body-sm-normal" color="subtle">Cleaned up in commit</Text><Text variant="body-sm-normal">{s.cleanupCommit.slice(0, 7)}</Text></>)}
                </div>
                {s.shared && (
                  <Text variant="body-sm-normal" color="subtle">
                    {`${s.reused ? 'This run found the reusable Route already in place, so it changed nothing in Stream and deployed nothing.' : s.commit ? 'This run added the reusable Route.' : ''} It stays for later runs to the same Destinations and is never removed by the app: remove ${s.routeId}${s.routerId ? ` and Output Router ${s.routerId}` : ''} in Stream when no run needs it.`.trim()}
                  </Text>
                )}
                {s.awaiting && s.state === 'pending' && (
                  <Alert appearance="warning" layout="inline" title={s.awaiting === 'commit' ? 'Commit and deploy in Stream' : `Deploy ${s.group} in Stream`}>
                    {`${s.awaiting === 'commit'
                      ? `The app added the Route but, as chosen, did not commit or deploy. In Stream, commit ${shortFiles(configFiles(s.group, { router: touchesOutputs(s), input: !!s.enabledSource }))} and deploy ${s.group}.`
                      : `The app committed the Route${s.commit ? ` (${s.commit.slice(0, 7)})` : ''} but did not deploy${s.othersUndeployed?.length ? `, because ${s.group} also has other committed changes that aren't deployed yet (${shortFiles(s.othersUndeployed, s.group)}) and a deploy makes them live too` : ''}. Deploy ${s.group} in Stream when that's OK.`} The run checks every 30 seconds and starts by itself; Stop ends the wait.`}
                  </Alert>
                )}
                {finished && s.cleanupUncommitted && (
                  <Alert appearance="warning" layout="inline" title="Finish the cleanup in Stream">
                    {s.cleanupCommit
                      ? `The app ${s.written ? 'disabled' : 'removed'} the Route and committed ${s.cleanupCommit.slice(0, 7)}, but did not deploy, because ${s.group} has other committed changes that aren't deployed yet. Deploy ${s.group} in Stream to apply it.`
                      : `The app ${s.written ? 'disabled' : 'removed'} the Route in the Routing table but, as chosen, did not commit or deploy. In Stream, commit ${shortFiles(configFiles(s.group, { router: !!s.routerId }))} and deploy ${s.group}.`}
                  </Alert>
                )}
                {(() => {
                  const r = routedTargets(run.config).find((t) => t.key === s.key)?.send.routing;
                  const lake = r ? lakeDestinationsOf(r) : [];
                  return lake.length > 0 && <Text variant="body-sm-normal" color="subtle">{lakeStagingText(lake)}</Text>;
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
