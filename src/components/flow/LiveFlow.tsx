import { Card, Pill, Text } from '@capra/core';
import { useMemo } from 'react';
import { flowLabels, METHOD_LABEL, modelFromRun, type FlowStepId } from '../../../shared/flowModel';
import { runStats } from '../../../shared/stats';
import type { Run } from '../../../shared/types';
import { fmtDuration, fmtNum } from '../../lib/format';
import FlowDiagram from './FlowDiagram';
import { usePanelView } from '../../lib/collapse';

const STATUS: Record<Run['status'], { text: string; appearance: 'info' | 'success' | 'warning' | 'danger' | 'default' }> = {
  running: { text: 'Live', appearance: 'info' },
  paused: { text: 'Paused', appearance: 'warning' },
  waiting_to_send: { text: 'Waiting for Deliver', appearance: 'warning' },
  completed: { text: 'Finished', appearance: 'success' },
  completed_with_errors: { text: 'Finished with errors', appearance: 'warning' },
  failed: { text: 'Failed', appearance: 'danger' },
  canceled: { text: 'Stopped', appearance: 'default' },
};

/**
 * The run's flow, live: the same diagram as Welcome and New run, drawn from the run document the
 * page already refreshes. Steps animate while active; the bars underneath show each step's progress.
 * Clicking a step opens the tab with its detail.
 */
export default function LiveFlow({ run, onOpen }: { run: Run; onOpen: (step: FlowStepId) => void }) {
  const view = usePanelView('flow:run');
  const model = useMemo(() => modelFromRun(run, flowLabels(run.config)), [run]);
  const stats = runStats(run, Date.now());
  const s = STATUS[run.status];
  const live = run.status === 'running';
  return (
    <Card>
      <Card.Header>
        <div className="row-between">
          <div className="stack-xs">
            <Card.Title>How the data is moving</Card.Title>
            <Card.Description>{`${METHOD_LABEL[model.method]}. Click a step for its detail; Run status above has each step's progress.`}</Card.Description>
          </div>
          <div className="row-tight">
            {live && <span className="live-dot" aria-hidden="true" />}
            <Pill variant="muted" appearance={s.appearance} inline>{s.text}</Pill>
            <Text variant="body-sm-normal" color="subtle">
              {[
                stats.events !== undefined ? `${fmtNum(stats.events)} events` : undefined,
                stats.eventsPerMinute !== undefined && live ? `${fmtNum(stats.eventsPerMinute)} a minute` : undefined,
                live ? `${model.lanes} at a time` : undefined,
                live && stats.etaMs !== undefined ? `≈ ${fmtDuration(stats.etaMs)} left` : undefined,
              ].filter(Boolean).join(' · ')}
            </Text>
          </div>
        </div>
      </Card.Header>
      <Card.Content>
        <FlowDiagram model={model} onSelect={onOpen} collapsed={view.collapsed} onToggleCollapsed={view.toggle} size={view.size} onSizeChange={view.setSize} title="How this run moves data" />
      </Card.Content>
    </Card>
  );
}
