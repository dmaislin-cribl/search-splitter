import { Alert, Button, NumberField, SelectField, Text, type Key } from '@capra/core';
import { useMemo } from 'react';
import { activeLoad, capacityOf, DEFAULT_STAGGER_MINUTES, MAX_STAGGER_MINUTES, START_MODES, startAdvice, type RunStart, type StartMode } from '../../../shared/stagger';
import type { RunSummary } from '../../../shared/types';
import type { UsageGroup } from '../../../shared/usageGroups';

export interface StartChoice {
  /** One run: now, after a delay, or after another run finishes. */
  when: 'now' | 'delay' | 'after';
  delayMinutes: number;
  afterRunId?: string;
  /** Split parts. */
  partsMode: StartMode;
  staggerMinutes: number;
}

/** How often New run reads the running runs again while How it runs is open. */
export const REFRESH_SECONDS = 15;

export const DEFAULT_START: StartChoice = { when: 'now', delayMinutes: 15, partsMode: 'sequential', staggerMinutes: DEFAULT_STAGGER_MINUTES };

/** The start for one run, from the choice. */
export function runStartOf(c: StartChoice): RunStart | undefined {
  if (c.when === 'delay' && c.delayMinutes > 0) return { delayMinutes: c.delayMinutes };
  if (c.when === 'after' && c.afterRunId) return { afterRunId: c.afterRunId };
  return undefined;
}

/** A sentence for the Start confirmation. */
export function startLine(c: StartChoice, parts: number | undefined, runName: (id: string) => string | undefined): string | undefined {
  if (parts && parts > 1) {
    if (c.partsMode === 'parallel') return `All ${parts} runs start now, at the same time.`;
    if (c.partsMode === 'staggered') return `The ${parts} runs start ${c.staggerMinutes} minutes apart; the last starts in about ${(parts - 1) * c.staggerMinutes} minutes.`;
    return `The ${parts} runs go back to back: each waits for the one before it to finish.`;
  }
  if (c.when === 'delay' && c.delayMinutes > 0) return `It starts in ${c.delayMinutes} minutes.`;
  if (c.when === 'after' && c.afterRunId) return `It starts once "${runName(c.afterRunId) ?? c.afterRunId}" has finished.`;
  return undefined;
}

/**
 * When the run (or its parts) start, with a recommendation: everything at once only if the searches
 * fit the Usage Group's concurrent-search limit together with runs already going (shared/stagger.ts).
 */
export default function StartOptions(p: {
  value: StartChoice;
  onChange: (c: StartChoice) => void;
  parts?: number;
  concurrency: number;
  summaries?: RunSummary[];
  usageGroups?: UsageGroup[];
  memberIds: string[];
  settingsMax: number;
  /** Reads the runs again (Refresh), and when they were last read. */
  onRefresh?: () => void;
  refreshedAt?: number;
  refreshing?: boolean;
  /** Searches running in Cribl Search from outside this app, from the last read of Search history. */
  outside?: number;
}) {
  const { value: v, onChange } = p;
  const set = (patch: Partial<StartChoice>) => onChange({ ...v, ...patch });
  const runs = p.parts ?? 1;
  const active = useMemo(() => activeLoad(p.summaries ?? []), [p.summaries]);
  const limit = useMemo(() => (p.usageGroups ? capacityOf(p.usageGroups, p.memberIds) : undefined), [p.usageGroups, p.memberIds]);
  const advice = startAdvice({ runs, concurrency: p.concurrency, active, outside: p.outside, limit, settingsMax: p.settingsMax });
  // Runs this one can follow: anything not finished yet.
  const followable = (p.summaries ?? []).filter((s) => s.status === 'running' || s.status === 'paused' || s.status === 'waiting_to_send');

  const fits = advice.peak <= advice.capacity;
  const recommendedHere =
    runs > 1
      ? v.partsMode === advice.mode && (advice.mode !== 'staggered' || v.staggerMinutes === (advice.staggerMinutes ?? v.staggerMinutes))
      : fits || v.when !== 'now';
  const useAdvice = () => {
    if (runs > 1) set({ partsMode: advice.mode, staggerMinutes: advice.staggerMinutes ?? v.staggerMinutes });
    else if (active.latestId) set({ when: 'after', afterRunId: active.latestId });
  };

  return (
    <div className="stack-sm">
      {runs > 1 ? (
        <div className="field-pair">
          <SelectField
            label={`How the ${runs} runs start`}
            items={START_MODES.map((m) => ({ id: m.id, label: m.label, description: m.description }))}
            value={v.partsMode}
            onChange={(k: Key | null) => k && set({ partsMode: k as StartMode })}
          />
          {v.partsMode === 'staggered' && (
            <NumberField label="Minutes between starts" min={1} max={MAX_STAGGER_MINUTES} value={v.staggerMinutes}
              onChange={(n) => set({ staggerMinutes: Number.isFinite(n) ? Math.min(MAX_STAGGER_MINUTES, Math.max(1, Math.round(n))) : DEFAULT_STAGGER_MINUTES })} />
          )}
        </div>
      ) : (
        <div className="field-pair">
          <SelectField
            label="When to start"
            items={[
              { id: 'now', label: 'Now' },
              { id: 'delay', label: 'In a few minutes', description: 'Staggers this run after others you are starting' },
              { id: 'after', label: 'After another run finishes', description: 'Cascade: waits for that run, whatever its outcome', isDisabled: !followable.length },
            ]}
            value={v.when}
            onChange={(k: Key | null) => k && set({ when: k as StartChoice['when'], afterRunId: k === 'after' ? v.afterRunId ?? followable[0]?.id : v.afterRunId })}
          />
          {v.when === 'delay' && (
            <NumberField label="Start in (minutes)" min={1} max={MAX_STAGGER_MINUTES} value={v.delayMinutes}
              onChange={(n) => set({ delayMinutes: Number.isFinite(n) ? Math.min(MAX_STAGGER_MINUTES, Math.max(1, Math.round(n))) : 15 })} />
          )}
          {v.when === 'after' && (
            <SelectField label="Run to wait for" items={followable.map((s) => ({ id: s.id, label: s.name, description: s.status.replaceAll('_', ' ') }))}
              value={v.afterRunId ?? null} onChange={(k: Key | null) => k && set({ afterRunId: String(k) })} />
          )}
        </div>
      )}
      {(runs > 1 || active.runs > 0) && (
        <Alert
          appearance={fits || recommendedHere ? 'info' : 'warning'}
          layout="inline"
          title={runs > 1 ? `Recommended: ${START_MODES.find((m) => m.id === advice.mode)!.label}${advice.mode === 'staggered' ? `, ${advice.staggerMinutes} minutes apart` : ''}` : fits ? 'Room to start now' : 'Cribl Search is busy'}
        >
          <div className="stack-sm">
            <ul className="tight-list">{advice.lines.map((l) => <li key={l}>{l}</li>)}</ul>
            {!recommendedHere && (runs > 1 || active.latestId) && (
              <div>
                <Button size="sm" variant="secondary" onClick={useAdvice}>
                  {runs > 1 ? 'Use the recommendation' : 'Start after the latest running run'}
                </Button>
              </div>
            )}
            <Text variant="body-sm-normal" color="subtle">Whatever you choose, the engine slows down on its own if Cribl throttles or its search queue is full.</Text>
            {p.onRefresh && (
              <div className="row-tight">
                <Button size="sm" variant="secondary" pending={p.refreshing} onClick={p.onRefresh}>Refresh</Button>
                <Text variant="body-xs-normal" color="subtle">{`Updates on its own every ${REFRESH_SECONDS} seconds${p.refreshedAt ? `; last read at ${new Date(p.refreshedAt).toLocaleTimeString()}` : ''}.`}</Text>
              </div>
            )}
          </div>
        </Alert>
      )}
    </div>
  );
}
