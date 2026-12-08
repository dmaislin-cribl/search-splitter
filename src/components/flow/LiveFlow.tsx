import { Alert, Button, Card, Pill, Text } from '@capra/core';
import { ArrowDownLeftAndArrowUpRightToCenter, ArrowUpRightFromSquare } from '@capra/icons';
import { useMemo, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { usePopout } from '../../lib/popout';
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
  const pop = usePopout(`search-splitter-flow-${run.id}`, `${run.config.name || 'Run'}: how the data is moving · Search Splitter`);
  const stats = runStats(run, Date.now());
  const s = STATUS[run.status];
  const live = run.status === 'running';
  const status = (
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
  );
  const header = (title: ReactNode, actions: ReactNode, note = 'Click a step for its detail; Run status above has each step\'s progress.') => (
    <Card.Header>
      <div className="row-between">
        <div className="stack-xs">
          <Card.Title>{title}</Card.Title>
          <Card.Description>{`${METHOD_LABEL[model.method]}. ${note}`}</Card.Description>
        </div>
        <div className="row-tight">{status}{actions}</div>
      </div>
    </Card.Header>
  );

  if (pop.container) {
    return (
      <Card>
        {header('How the data is moving', null)}
        <Card.Content>
          <div className="row-between">
            <Text variant="body-sm-normal" color="subtle">The diagram is in its own window and keeps updating there. Closing that window brings it back here.</Text>
            <div className="row-tight">
              <Button size="sm" variant="secondary" onClick={pop.focus}>Show the window</Button>
              <Button size="sm" variant="primary" leadingIcon={ArrowDownLeftAndArrowUpRightToCenter} onClick={pop.close}>Back to the app</Button>
            </div>
          </div>
        </Card.Content>
        {createPortal(
          <Card>
            {header(run.config.name ? `${run.config.name}: how the data is moving` : 'How the data is moving',
              <Button size="sm" variant="secondary" leadingIcon={ArrowDownLeftAndArrowUpRightToCenter} onClick={pop.close}>Back to the app</Button>,
              'Click a step to open its detail in the app. Resize this window to resize the diagram.')}
            <Card.Content>
              <FlowDiagram model={model} onSelect={onOpen} size="full" title="How this run moves data" />
            </Card.Content>
          </Card>,
          pop.container,
        )}
      </Card>
    );
  }

  return (
    <Card>
      {header('How the data is moving', !view.collapsed && (
        <Button size="sm" variant="tertiary" leadingIcon={ArrowUpRightFromSquare} onClick={pop.open}>Pop out</Button>
      ))}
      <Card.Content>
        {pop.blocked && (
          <div className="popout-blocked">
            <Alert appearance="warning" layout="inline">Your browser didn't open the window. Allow pop-ups for this Cribl page, then choose Pop out again.</Alert>
          </div>
        )}
        <FlowDiagram model={model} onSelect={onOpen} collapsed={view.collapsed} onToggleCollapsed={view.toggle} size={view.size} onSizeChange={view.setSize} title="How this run moves data" />
      </Card.Content>
    </Card>
  );
}
