import { WithHelp } from './HelpTip';
import { Card, Pill, Progress, Text } from '@capra/core';
import type { ReactNode } from 'react';
import type { ChunkStatus, RunStatus, StepStatus } from '../../shared/types';

type Appearance = 'default' | 'info' | 'danger' | 'warning' | 'success' | 'highlight';

const RUN: Record<RunStatus, [string, Appearance]> = {
  running: ['Running', 'info'],
  paused: ['Paused', 'warning'],
  waiting_to_send: ['Ready to send', 'warning'],
  completed: ['Completed', 'success'],
  completed_with_errors: ['Needs attention', 'warning'],
  failed: ['Failed', 'danger'],
  canceled: ['Stopped', 'default'],
};

const CHUNK: Record<ChunkStatus, [string, Appearance]> = {
  pending: ['Waiting', 'default'],
  launching: ['Starting', 'info'],
  running: ['Running', 'info'],
  completed: ['Done', 'success'],
  failed: ['Failed', 'danger'],
  canceled: ['Stopped', 'default'],
  split: ['Split', 'highlight'],
};

const STEP: Record<StepStatus, [string, Appearance]> = {
  pending: ['Waiting', 'default'],
  running: ['Running', 'info'],
  completed: ['Done', 'success'],
  failed: ['Failed', 'danger'],
  skipped: ['Skipped', 'default'],
};

export function RunStatusPill({ status }: { status: RunStatus }) {
  const [label, appearance] = RUN[status];
  return <Pill variant="muted" appearance={appearance}>{label}</Pill>;
}

export function ChunkStatusPill({ status, throttled, provisioning }: { status: ChunkStatus; throttled?: boolean; provisioning?: boolean }) {
  const [label, appearance] = throttled && status === 'pending' ? ['Throttled', 'warning' as Appearance] : provisioning && status === 'running' ? ['Provisioning', 'info' as Appearance] : CHUNK[status];
  return <Pill variant="muted" appearance={appearance}>{label}</Pill>;
}

export function StepPill({ status }: { status: StepStatus }) {
  const [label, appearance] = STEP[status];
  return <Pill variant="muted" appearance={appearance}>{label}</Pill>;
}

export function EnginePill({ engine }: { engine: 'backend' | 'browser' }) {
  return engine === 'backend' ? (
    <Pill variant="outline" appearance="success">Server-side</Pill>
  ) : (
    <Pill variant="outline" appearance="warning">In browser</Pill>
  );
}

export function Metric({ label, value, hint, action, help }: { label: string; value: ReactNode; hint?: string; action?: ReactNode; help?: string }) {
  return (
    <Card>
      <Card.Header>
        <div className="row-between">
          {help ? <WithHelp help={help} label={label}><Card.Title>{label}</Card.Title></WithHelp> : <Card.Title>{label}</Card.Title>}
          {action}
        </div>
      </Card.Header>
      <Card.Content>
        <div className="stack-sm">
          <Text variant="metric-lg">{value}</Text>
          {hint && <Text variant="body-sm-normal" color="subtle">{hint}</Text>}
        </div>
      </Card.Content>
    </Card>
  );
}

export function RunProgress({ done, total, failed }: { done: number; total: number; failed: number }) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <Progress
      aria-label="Chunks completed"
      value={pct}
      appearance={total > 0 && done === total ? 'success' : failed ? 'error' : 'default'}
    />
  );
}
