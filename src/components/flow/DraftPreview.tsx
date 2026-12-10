import { Button, Pill } from '@capra/core';
import { Pause, Play, Reload } from '@capra/icons';
import { memo, useMemo, useRef } from 'react';
import { countChunks } from '../../../shared/chunking';
import { flowLabels, modelFromRun, simulatedRun, type FlowStepId } from '../../../shared/flowModel';
import type { RunConfig } from '../../../shared/types';
import FlowDiagram from './FlowDiagram';
import { usePanelView } from '../../lib/collapse';
import { usePopout } from '../../lib/popout';
import PopoutHost from './Popout';
import { useFlowClock } from './useFlowClock';

/** Previews never simulate more chunks than this; longer plans are drawn from their first part. */
const PREVIEW_MAX_CHUNKS = 20_000;

interface Props {
  config: RunConfig;
  /** Average events per chunk from New run's estimate, for the counts in the preview. */
  eventsPerChunk?: number;
  selected?: FlowStepId;
  onSelect?: (s: FlowStepId) => void;
  /** Steps the user hasn't reached in the wizard, with what to say instead of the defaults. */
  pending?: Partial<Record<FlowStepId, string>>;
}

/**
 * New run's live preview: the run being set up, drawn with your datasets, range, chunk dates,
 * parallel searches at a time and destinations, and animated as a pretend run (labelled Preview; nothing runs
 * until Start). Owns its animation clock so the form does not re-render on every frame.
 */
function DraftPreview({ config, eventsPerChunk, selected, onSelect, pending }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const view = usePanelView('flow:newrun', 'medium', true);
  const pop = usePopout('search-splitter-flow-newrun', `${config.name ? `${config.name}: ` : ''}your run, step by step · Search Splitter`);
  const clock = useFlowClock(ref, 14_000, 0.4, !!pop.container);
  const valid = config.latest > config.earliest && config.chunkSeconds > 0;
  const cfg = useMemo(() => {
    if (!valid) {
      const e = Math.floor(Date.now() / 3_600_000) * 3600 - 86_400;
      return { ...config, earliest: e, latest: e + 86_400, chunkSeconds: 3600, chunkLabel: '1 hour' };
    }
    const n = countChunks(config.earliest, config.latest, config.chunkSeconds);
    return n > PREVIEW_MAX_CHUNKS ? { ...config, latest: config.earliest + PREVIEW_MAX_CHUNKS * config.chunkSeconds } : config;
  }, [config, valid]);
  const model = useMemo(() => {
    const m = modelFromRun(simulatedRun(cfg, clock.t, { eventsPerChunk }), flowLabels(cfg));
    const withRange = valid ? { ...m, rangeLabel: flowLabels(config).rangeLabel } : m;
    return pending && Object.keys(pending).length ? { ...withRange, pending } : withRange;
  }, [cfg, clock.t, eventsPerChunk, valid, config, pending]);
  const diagram = (out: boolean) => (
      <FlowDiagram
        model={model}
        selected={selected}
        onSelect={onSelect}
        collapsed={out ? false : view.collapsed}
        onToggleCollapsed={out ? undefined : view.toggle}
        size={out ? 'full' : view.size}
        onSizeChange={out ? undefined : view.setSize}
        onPopOut={out ? undefined : pop.open}
        title={valid ? 'Your run, step by step' : 'Your run (set a time range to see your own chunks)'}
        badge={
          <div className="row-tight">
            <Pill variant="muted" appearance="highlight" inline>Preview, nothing runs yet</Pill>
            <Button size="sm" variant="tertiary" leadingIcon={clock.playing ? Pause : Play} onClick={() => clock.setPlaying(!clock.playing)}>
              {clock.playing ? 'Pause' : 'Play'}
            </Button>
            <Button size="sm" variant="tertiary" leadingIcon={Reload} onClick={clock.restart}>Replay</Button>
          </div>
        }
      />
  );
  return (
    <div ref={ref}>
      <PopoutHost pop={pop} inline={diagram(false)} out={diagram(true)} />
    </div>
  );
}

// The page rebuilds `config` on every render; redraw only when it really changes.
export default memo(DraftPreview, (a, b) => JSON.stringify(a.config) === JSON.stringify(b.config) && a.eventsPerChunk === b.eventsPerChunk && a.selected === b.selected && a.onSelect === b.onSelect && JSON.stringify(a.pending) === JSON.stringify(b.pending));
