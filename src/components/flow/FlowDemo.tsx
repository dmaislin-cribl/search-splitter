import { BooleanPillter, Button, Pill, Text, ToggleButtonGroup, type Key } from '@capra/core';
import { Pause, Play, Reload } from '@capra/icons';
import { useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import GoalTiles from '../GoalTiles';
import { TEMPLATES, type Template } from '../../lib/templates';
import {
  DEMO_DATASETS, DEMO_DEFAULTS, demoModel, METHOD_LABEL, STEP_TITLE, stepExplanation, type DemoChoices, type FlowMethod, type FlowStepId,
} from '../../../shared/flowModel';
import FlowDiagram from './FlowDiagram';
import DeliveryExplainer, { DeliveryTiles } from '../DeliveryExplainer';
import { usePanelView } from '../../lib/collapse';
import { usePopout } from '../../lib/popout';
import PopoutHost from './Popout';
import { useFlowClock } from './useFlowClock';

const RANGES = [{ key: '7', text: '7 days' }, { key: '30', text: '30 days' }, { key: '365', text: '1 year' }];
const SIZES = [{ key: '3600', text: '1 hour' }, { key: '21600', text: '6 hours' }, { key: '86400', text: '1 day' }, { key: '604800', text: '1 week' }];
const LANES = [{ key: '2', text: '2' }, { key: '4', text: '4' }, { key: '8', text: '8' }];

interface Props {
  /** Start on this method; with `fixed`, no method tabs. */
  method?: FlowMethod;
  fixed?: boolean;
  /** Show the pick-the-data and plan choices. */
  controls?: boolean;
  periodMs?: number;
  /** Lets the user minimize the demo (remembered per user under this key). */
  collapseKey?: string;
  /** Pick a goal, exactly as New run lists them (Welcome), instead of a delivery method. */
  goals?: boolean;
}

/** Made-up source names for a goal's demo, so a migration shows where it reads from. */
function goalDatasets(t: Template): string[] | undefined {
  if (t.id === 'splunk') return ['splunk_oneshot'];
  if (t.vendor === 'api') return ['search_splitter_api_logs'];
  if (t.vendor) return [`search_splitter_${t.vendor}_logs`];
  if (t.id === 'repartition') return ['security_lake'];
  return undefined;
}

const one = (k: Set<Key>) => String([...k][0]);

/**
 * An animated, made-up run (no Cribl calls) drawn with the same diagram as real runs. Pick a method,
 * datasets, range, chunk size and parallel searches at a time, and the diagram redraws; click a step to read
 * what it does for that method.
 */
export default function FlowDemo({ method = DEMO_DEFAULTS.method, fixed, controls, periodMs = 16_000, collapseKey, goals }: Props) {
  const navigate = useNavigate();
  const [goal, setGoal] = useState<Template | undefined>(goals ? TEMPLATES.find((t) => t.delivery === method) : undefined);
  const view = usePanelView(collapseKey ?? 'flow:demo');
  const collapsed = !!collapseKey && view.collapsed;
  const ref = useRef<HTMLDivElement>(null);
  const [c, setC] = useState<DemoChoices>({ ...DEMO_DEFAULTS, method });
  const [step, setStep] = useState<FlowStepId>('run');
  const pop = usePopout(`search-splitter-flow-${collapseKey ?? 'demo'}`, 'Example run · Search Splitter');
  const clock = useFlowClock(ref, periodMs, undefined, !!pop.container);
  const model = useMemo(() => demoModel(c, clock.t), [c, clock.t]);
  const set = (patch: Partial<DemoChoices>) => {
    setC((x) => ({ ...x, ...patch }));
    clock.restart();
  };
  const diagram = (out: boolean) => (
        <FlowDiagram
          model={model}
          selected={step}
          onSelect={setStep}
          title={`${METHOD_LABEL[c.method]} · example run`}
          collapsed={out ? false : collapsed}
          onToggleCollapsed={collapseKey && !out ? view.toggle : undefined}
          size={collapseKey && !out ? view.size : 'full'}
          onSizeChange={collapseKey && !out ? view.setSize : undefined}
          onPopOut={collapseKey && !out ? pop.open : undefined}
          badge={
            <div className="row-tight">
              <Pill variant="muted" appearance="highlight" inline>Made-up data</Pill>
              <Button size="sm" variant="tertiary" leadingIcon={clock.playing ? Pause : Play} onClick={() => clock.setPlaying(!clock.playing)}>
                {clock.playing ? 'Pause' : 'Play'}
              </Button>
              <Button size="sm" variant="tertiary" leadingIcon={Reload} onClick={clock.restart}>Replay</Button>
            </div>
          }
        />
  );
  // A week of 1-hour chunks is fine; a year of hours is 8,760 chunks, still drawn as grouped squares.
  return (
    <div className="stack-md" ref={ref}>
      {!fixed && !collapsed && goals && (
        <>
          <Text variant="body-sm-semibold" color="subtle">Start from a goal</Text>
          <GoalTiles name="demo-goal" value={goal?.id ?? ''} onChange={(t) => { setGoal(t); set({ method: t.delivery, ...(goalDatasets(t) ? { datasets: goalDatasets(t)! } : { datasets: DEMO_DEFAULTS.datasets }) }); }} />
          <DeliveryExplainer method={c.method} {...(goal ? { goal } : {})} />
          {goal && <div className="row"><Button variant="secondary" onClick={() => navigate('/runs/new', { state: { template: goal.id } })}>{`Start ${goal.title} in New run`}</Button></div>}
        </>
      )}
      {!fixed && !collapsed && !goals && (
        <>
          <DeliveryTiles value={c.method} onChange={(m) => set({ method: m })} />
          <DeliveryExplainer method={c.method} />
        </>
      )}
      {controls && !collapsed && (
        <div className="flow-demo-controls">
          <div className="stack-xs">
            <Text variant="body-sm-semibold">1. Datasets</Text>
            <div className="row-tight">
              {[...new Set([...c.datasets.filter((d) => !(DEMO_DATASETS as readonly string[]).includes(d)), ...DEMO_DATASETS])].map((d) => (
                <BooleanPillter key={d} label={d} checked={c.datasets.includes(d)}
                  onPress={() => set({ datasets: c.datasets.includes(d) ? c.datasets.filter((x) => x !== d) : [...c.datasets, d] })} />
              ))}
            </div>
          </div>
          <div className="stack-xs">
            <Text variant="body-sm-semibold">2. Time range</Text>
            <ToggleButtonGroup size="sm" aria-label="Time range" disallowEmptySelection selectedKeys={new Set([String(c.days)])} onSelectionChange={(k) => set({ days: Number(one(k)) })} items={RANGES} />
          </div>
          <div className="stack-xs">
            <Text variant="body-sm-semibold">2. Chunk size</Text>
            <ToggleButtonGroup size="sm" aria-label="Chunk size" disallowEmptySelection selectedKeys={new Set([String(c.chunkSeconds)])} onSelectionChange={(k) => set({ chunkSeconds: Number(one(k)) })} items={SIZES} />
          </div>
          <div className="stack-xs">
            <Text variant="body-sm-semibold">3. Parallel searches</Text>
            <ToggleButtonGroup size="sm" aria-label="Parallel searches at a time" disallowEmptySelection selectedKeys={new Set([String(c.concurrency)])} onSelectionChange={(k) => set({ concurrency: Number(one(k)) })} items={LANES} />
          </div>
          <div className="stack-xs">
            <Text variant="body-sm-semibold">4 and 6. Extras</Text>
            <div className="row-tight">
              <BooleanPillter label="Verify counts" checked={c.verify} onPress={() => set({ verify: !c.verify })} />
              <BooleanPillter label="Notify" checked={c.notify} onPress={() => set({ notify: !c.notify })} />
            </div>
          </div>
        </div>
      )}
      <PopoutHost pop={pop} inline={diagram(false)} out={diagram(true)} />
      {!collapsed && (
        <div className={`flow-explain fs-${step}`} aria-live="polite">
          <Text variant="body-md-semibold">{STEP_TITLE[step]}</Text>
          <Text variant="body-sm-normal">{stepExplanation(step, c.method)}</Text>
          <Text variant="body-sm-normal" color="subtle">{model.steps[step].detail}</Text>
        </div>
      )}
    </div>
  );
}
