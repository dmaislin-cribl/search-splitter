// Run page: Restore from DDAA, then copy. Where the wait is, and Start copying now, Restore failed,
// Clear restore (shared/engine/restore.ts runs it).
import { Alert, Button, Card, Text } from '@capra/core';
import { RESTORE_KEEP_DAYS, restoreExpiresAt } from '../../shared/ddaa';
import type { Run } from '../../shared/types';
import { confirmWarning } from '../lib/confirm';
import { fmtNum, fmtStamp } from '../lib/format';
import { HelpHeading } from './HelpTip';

const TERMINAL = new Set(['completed', 'completed_with_errors', 'failed', 'canceled']);

interface Props {
  run: Run;
  busy?: string;
  onCommand: (type: 'restoreReady' | 'restoreFailed' | 'clearRestore', label: string, done: string) => void;
}

export default function RestoreCard({ run, busy, onCommand }: Props) {
  const rc = run.config.splunk?.restore;
  if (!rc) return null;
  const st = run.restore;
  const ended = TERMINAL.has(run.status);
  const waiting = !ended && st?.state !== 'ready';
  const giveUp = (st?.since ?? Date.now()) + rc.maxWaitHours * 3_600_000;
  const statuses = Object.entries(st?.splunk ?? {});

  const line = st?.state === 'ready'
    ? `Searchable since ${fmtStamp(st.readyAt!)} (${st.readyBy === 'status' ? 'Splunk reported Success' : st.readyBy === 'user' ? 'started by hand' : `the count held at ${fmtNum(st.lastCount ?? 0)} events`}). Splunk keeps it until about ${new Date(restoreExpiresAt(st.readyAt!)).toISOString().slice(0, 10)}.`
    : st?.state === 'failed'
      ? st.error ?? 'The restore failed.'
      : `Waiting for Splunk${st?.checks ? `: ${st.checks} ${st.checks === 1 ? 'check' : 'checks'}, last count ${fmtNum(st.lastCount ?? 0)} events (${fmtNum(rc.baseline ?? 0)} when asked for)` : ''}. Next check ${st?.nextAt ? `at ${fmtStamp(st.nextAt)}` : 'within a minute'}; gives up ${fmtStamp(giveUp)}.`;

  return (
    <Card>
      <Card.Header>
        <HelpHeading help={`The run restores ${rc.indexes.join(', ')} from Splunk Cloud's DDAA first. Before any chunk it counts the range in Splunk every ${rc.pollMinutes} minutes, and copies once the count rose and held twice, or Splunk says Success. Restored data stays ${RESTORE_KEEP_DAYS} days.`}>
          Restore from DDAA
        </HelpHeading>
      </Card.Header>
      <Card.Content>
        <div className="stack-sm">
          <Text variant="body-sm-normal">{`${rc.indexes.join(', ')}, asked for ${fmtStamp(rc.requestedAt)} ${rc.via === 'app' ? 'by the app' : 'in Splunk Web'}.`}</Text>
          <Alert layout="inline" appearance={st?.state === 'ready' ? 'success' : st?.state === 'failed' ? 'danger' : 'info'}>{line}</Alert>
          {statuses.length > 0 && <Text variant="body-sm-normal" color="subtle">{`Splunk's status: ${statuses.map(([i, s]) => `${i} ${s}`).join(', ')}.`}</Text>}
          {st?.error && st.state === 'waiting' && <Alert layout="inline" appearance="warning">{st.error}</Alert>}
          <div className="row">
            {waiting && run.status === 'running' && (
              <>
                <Button variant="secondary" size="sm" pending={busy === 'Start copying now'} onClick={() => onCommand('restoreReady', 'Start copying now', 'The run starts copying within a minute.')}>Start copying now</Button>
                <Button variant="secondary" size="sm" pending={busy === 'Restore failed'} onClick={() => confirmWarning({
                  title: 'The restore failed',
                  confirmButtonText: 'Fail the run',
                  content: <Text variant="body-sm-normal">Use this when Splunk Web shows the restore as Failed or Expired. The run stops waiting and fails; restore again, then Retry it.</Text>,
                  onConfirm: () => onCommand('restoreFailed', 'Restore failed', 'The run stopped waiting.'),
                })}>Restore failed</Button>
              </>
            )}
            {(ended || st?.state === 'ready') && (
              <Button variant="secondary" size="sm" pending={busy === 'Clear restore'} disabled={!rc.clearDataset || !!st?.cleared && !st.cleared.error} onClick={() => confirmWarning({
                title: 'Clear the restore in Splunk',
                confirmButtonText: 'Clear restore',
                content: <Text variant="body-sm-normal">{`Splunk removes the restored data of ${rc.indexes.join(', ')} from the index now, instead of after ${RESTORE_KEEP_DAYS} days. Searches over that range find nothing afterwards, so clear only once the copy is done and checked.`}</Text>,
                onConfirm: () => onCommand('clearRestore', 'Clear restore', 'Clear requested from Splunk.'),
              })}>{st?.cleared && !st.cleared.error ? 'Clear requested' : 'Clear restore'}</Button>
            )}
          </div>
          {ended && !st?.cleared && <Text variant="body-sm-normal" color="subtle">{`Done with the restored data? Clear it here${rc.clearDataset ? '' : ' (this connection has no Clear call, so use Splunk Web)'} or in Splunk Web: Settings › Indexes › the index › Restore › Clear.`}</Text>}
          {st?.cleared?.error && <Alert layout="inline" appearance="warning">{st.cleared.error}</Alert>}
        </div>
      </Card.Content>
    </Card>
  );
}
