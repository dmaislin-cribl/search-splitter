import { Alert, Button, Card, Modal, Pill, Text } from '@capra/core';
import { useNavigate } from 'react-router-dom';
import { describeLate } from '../../shared/countCheck';
import type { Run } from '../../shared/types';
import { lateDataState } from '../lib/templates';
import { fmtNum } from '../lib/format';
import { HelpHeading } from './HelpTip';

const when = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
const SHOWN = 20;

/**
 * Run detail: the late recount (RunConfig.lateRecountMinutes). Lists the chunks whose window gained
 * events after the run read it, and offers a new run over those windows. Nothing is resent here.
 */
export default function LateDataCard({ run }: { run: Run }) {
  const navigate = useNavigate();
  const lc = run.lateCheck;
  if (!lc) return null;
  const grew = lc.grew ?? [];
  const pill =
    lc.state === 'pending' ? { text: `Recount at ${when(lc.dueAt)} UTC`, appearance: 'default' as const }
    : lc.state === 'running' ? { text: 'Counting again', appearance: 'info' as const }
    : lc.state === 'failed' ? { text: 'Recount failed', appearance: 'warning' as const }
    : grew.length ? { text: `${fmtNum(grew.length)} ${grew.length === 1 ? 'chunk' : 'chunks'} gained events`, appearance: 'warning' as const }
    : { text: 'No late data', appearance: 'success' as const };

  const rerun = () => {
    const state = lateDataState(run);
    if (!state) return;
    Modal.confirm({
      title: 'New run for the windows with late data?',
      content: `The new run searches ${when(state.from!.earliest * 1000)} to ${when(state.from!.latest * 1000)} UTC again with the same settings. It delivers every event in that range, including the ones this run already delivered, so the destination gets duplicates unless it removes them. You can change anything before starting it.`,
      confirmButtonText: 'Open in New run',
      onConfirm: () => navigate('/runs/new', { state }),
    });
  };

  return (
    <Card>
      <Card.Header>
        <HelpHeading help="Some minutes after the run finished, each chunk's window was counted again. A window that now holds more events had data indexed after the chunk ran, which the run did not deliver.">
          Late data
        </HelpHeading>
      </Card.Header>
      <Card.Content>
        <div className="stack-sm">
          <div className="row-tight">
            <Pill variant="muted" appearance={pill.appearance} inline>{pill.text}</Pill>
          </div>
          {lc.state === 'completed' && <Text variant="body-sm-normal">{describeLate(lc)}</Text>}
          {grew.length > 0 && (
            <>
              <div className="routing-list">
                {grew.slice(0, SHOWN).map((g) => (
                  <Text key={g.id} variant="body-sm-normal">{`${g.id}: ${when(g.earliest * 1000)} to ${when(g.latest * 1000)} UTC, ${fmtNum(g.before)} → ${fmtNum(g.after)} (+${fmtNum(g.after - g.before)})`}</Text>
                ))}
              </div>
              {grew.length > SHOWN && <Text variant="body-sm-normal" color="subtle">{`And ${fmtNum(grew.length - SHOWN)} more; the chunk table has them all.`}</Text>}
              <Alert appearance="warning" layout="inline">
                Re-running a chunk would deliver all of its events again, so the run does not do it by itself. To pick up the late events, start a new run over those windows and remove duplicates at the destination, or accept them.
              </Alert>
              <div className="row-tight">
                <Button size="sm" variant="secondary" onClick={rerun}>New run for these windows</Button>
              </div>
            </>
          )}
        </div>
      </Card.Content>
    </Card>
  );
}
