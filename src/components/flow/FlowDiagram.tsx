import { Button, Progress, Text, ToggleButtonGroup } from '@capra/core';
import { PANEL_SIZES, PANEL_WIDTH, isPreset, sizeToWidth, widthToSize, type PanelSize } from '../../lib/collapse';
import { ArrowUpRightFromSquare, ChevronDown, ChevronUp } from '@capra/icons';
import type { KeyboardEvent, ReactNode } from 'react';
import { FLOW_STEPS, METHOD_LABEL, STEP_TITLE, type FlowCell, type FlowModel, type FlowStepId, type FlowStepState } from '../../../shared/flowModel';
import { fmtNum } from '../../lib/format';

/**
 * The flow diagram: data → plan → run → check → deliver, with the notification underneath, drawn
 * from a FlowModel (shared/flowModel.ts). Each step has its own colour, and animates while it is
 * active: data moves along the arrows, running chunks pulse, counts and deliveries fill. Every colour
 * comes from Capra tokens in App.css (.flow-*), so both themes work; animations stop with
 * prefers-reduced-motion. With `onSelect`, every step is a button (click, Enter or Space).
 */

interface Props {
  model: FlowModel;
  /** Highlights a step and makes every step a button. */
  selected?: FlowStepId;
  onSelect?: (step: FlowStepId) => void;
  /** Progress bars and a line per step under the diagram. */
  showSteps?: boolean;
  /** Shown above the diagram on the right, e.g. "Preview" or "Live". */
  badge?: ReactNode;
  title?: string;
  /** With onToggleCollapsed: a Minimize / Show diagram button in the caption; collapsed shows only the caption. */
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  /** With onSizeChange: S / M / L / Full width presets and a width slider in the caption. */
  size?: PanelSize;
  onSizeChange?: (s: PanelSize) => void;
  /** A Pop out button in the caption (src/lib/popout.ts). */
  onPopOut?: () => void;
}

const BOX: Record<Exclude<FlowStepId, 'notify'>, { x: number; w: number }> = {
  data: { x: 16, w: 180 },
  plan: { x: 236, w: 180 },
  run: { x: 456, w: 210 },
  check: { x: 706, w: 180 },
  deliver: { x: 926, w: 198 },
};
const TOP = 56;
const H = 272;
const MID = TOP + H / 2;
const NOTIFY_Y = TOP + H + 46;

const BADGE_MARK: Partial<Record<FlowStepState, string>> = { done: '✓', warning: '!', error: '×', waiting: '‖' };
export const STATE_WORD: Record<FlowStepState, string> = { idle: 'Not started', active: 'In progress', waiting: 'Waiting', done: 'Done', warning: 'Done with warnings', error: 'Stopped', skipped: 'Not used' };

/** Splits text into lines of at most `n` characters, at spaces. */
function wrap(text: string, n: number): string[] {
  const lines: string[] = [];
  for (const w of text.split(' ')) {
    const last = lines[lines.length - 1];
    if (last !== undefined && `${last} ${w}`.length <= n) lines[lines.length - 1] = `${last} ${w}`;
    else lines.push(w);
  }
  return lines.slice(0, 4);
}

const fmtShort = (n?: number) => (n === undefined ? '—' : n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}K` : fmtNum(n));

export default function FlowDiagram({ model, selected, onSelect, showSteps, badge, title, collapsed, onToggleCollapsed, size = 'medium', onSizeChange, onPopOut }: Props) {
  const m = model;
  const interactive = !!onSelect;
  const btn = (step: FlowStepId) =>
    interactive
      ? {
          role: 'button',
          tabIndex: 0,
          'aria-pressed': selected === step,
          onClick: () => onSelect!(step),
          onKeyDown: (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelect!(step);
            }
          },
        }
      : {};
  // Each box is named by an SVG <title> that starts with its visible title (WCAG 2.5.3) and also shows on hover; the drawing inside is hidden.
  const pending = (step: FlowStepId) => m.pending?.[step];
  const label = (step: FlowStepId) => pending(step) ? `${STEP_TITLE[step]}, step ${FLOW_STEPS.indexOf(step) + 1}: not chosen yet. ${pending(step)}.` : `${STEP_TITLE[step]}, step ${FLOW_STEPS.indexOf(step) + 1}: ${STATE_WORD[m.steps[step].state]}. ${m.steps[step].detail}`;
  const stepClass = (step: FlowStepId) =>
    `flow-step fs-${step} is-${m.steps[step].state}${pending(step) ? ' is-pending' : ''}${selected === step ? ' is-selected' : ''}${interactive ? ' is-button' : ''}`;
  const live = (step: FlowStepId) => !pending(step) && m.steps[step].state === 'active';

  // A plain function, not a component: a component defined here would remount every render and restart the animations.
  const frame = (step: Exclude<FlowStepId, 'notify'>, children: ReactNode) => {
    const { x, w } = BOX[step];
    const s = m.steps[step];
    const n = FLOW_STEPS.indexOf(step) + 1;
    const p = s.progress;
    return (
      <g className={stepClass(step)} {...btn(step)}>
        <title>{label(step)}</title>
        <rect className="flow-ring" x={x - 5} y={TOP - 5} width={w + 10} height={H + 10} rx={16} />
        <rect className="flow-box" x={x} y={TOP} width={w} height={H} rx={12} />
        <rect className="flow-head" x={x} y={TOP} width={w} height={44} rx={12} />
        <rect className="flow-head" x={x} y={TOP + 30} width={w} height={14} />
        <circle className="flow-badge" cx={x + 22} cy={TOP + 22} r={12} />
        <text className="flow-badge-n" aria-hidden="true" x={x + 22} y={TOP + 26.5} textAnchor="middle">{pending(step) ? n : (BADGE_MARK[s.state] ?? n)}</text>
        <text className="flow-head-text" x={x + 42} y={TOP + 27}>{STEP_TITLE[step]}</text>
        {/* The drawing inside repeats what the label says (state and detail), so it is hidden from the accessible name. */}
        <g aria-hidden="true">{pending(step) ? (
          <>
            <text className="flow-small flow-subtle" x={x + 14} y={TOP + 74}>Not chosen yet</text>
            {wrap(pending(step)!, step === 'run' ? 30 : 25).map((line, i) => <text key={i} className="flow-small flow-subtle" x={x + 14} y={TOP + 96 + i * 18}>{line}</text>)}
          </>
        ) : children}</g>
        {p !== undefined && s.state !== 'skipped' && !pending(step) && (
          <g aria-hidden="true">
            <rect className="flow-track" x={x + 14} y={TOP + H - 20} width={w - 28} height={6} rx={3} />
            <rect className="flow-fill" x={x + 14} y={TOP + H - 20} width={Math.max(p > 0 ? 6 : 0, (w - 28) * p)} height={6} rx={3} />
          </g>
        )}
      </g>
    );
  };

  const arrow = (from: Exclude<FlowStepId, 'notify'>, to: Exclude<FlowStepId, 'notify'>) => {
    const x1 = BOX[from].x + BOX[from].w + 2;
    const x2 = BOX[to].x - 6;
    const on = live(from) || live(to);
    return (
      <g key={`${from}-${to}`} aria-hidden="true">
        <line className="flow-line" x1={x1} y1={MID} x2={x2} y2={MID} markerEnd="url(#flow-arrow)" />
        {on && <line className="flow-packets" x1={x1} y1={MID} x2={x2 - 4} y2={MID} />}
      </g>
    );
  };

  // ---- 1. data
  const sources = m.sources.length ? m.sources : ['Your query'];
  // ---- 2. plan grid
  const cols = 12;
  const cell = (c: FlowCell, i: number) => (
    <rect key={i} className={`flow-cell cell-${c}`} x={BOX.plan.x + 14 + (i % cols) * 13} y={TOP + 84 + Math.floor(i / cols) * 13} width={10} height={10} rx={2}
      style={c === 'running' || c === 'retry' ? { animationDelay: `${(i % 5) * 0.15}s` } : undefined} />
  );
  // ---- 4. check bars
  const ck = m.check;
  const barW = BOX.check.w - 28;
  const ratio = ck.source ? Math.min(1, (ck.delivered ?? 0) / ck.source) : ck.delivered !== undefined ? 1 : 0;

  return (
    <figure className={`flow flow-size-${isPreset(size) ? size : 'custom'}${collapsed ? ' is-collapsed' : ''}`}>
      {(badge || title || onToggleCollapsed || onSizeChange || onPopOut) && (
        <div className="row-between flow-caption">
          <Text variant="body-sm-semibold" color="subtle">{title ?? METHOD_LABEL[m.method]}</Text>
          <div className="row-tight">
            {!collapsed && badge}
            {!collapsed && onSizeChange && (
              <>
                <ToggleButtonGroup size="sm" aria-label="Diagram size" selectedKeys={new Set(isPreset(size) ? [size] : [])}
                  onSelectionChange={(k) => { const v = [...k][0]; if (isPreset(v)) onSizeChange(v); }} items={PANEL_SIZES} />
                <label className="flow-width">
                  <input type="range" className="flow-width-range" aria-label="Diagram width" min={PANEL_WIDTH.min} max={PANEL_WIDTH.max} step={PANEL_WIDTH.step}
                    value={sizeToWidth(size)} aria-valuetext={size === 'full' ? 'Full width' : `${sizeToWidth(size)} pixels`}
                    onChange={(e) => onSizeChange(widthToSize(Number(e.target.value)))} />
                  <Text variant="body-sm-normal" color="subtle" FORCE__className="flow-width-text">{size === 'full' ? 'Full' : `${sizeToWidth(size).toLocaleString('en-US')} px`}</Text>
                </label>
              </>
            )}
            {!collapsed && onPopOut && (
              <Button size="sm" variant="tertiary" leadingIcon={ArrowUpRightFromSquare} onClick={onPopOut}>Pop out</Button>
            )}
            {onToggleCollapsed && (
              <Button size="sm" variant="tertiary" leadingIcon={collapsed ? ChevronDown : ChevronUp} aria-expanded={!collapsed} onClick={onToggleCollapsed}>
                {collapsed ? 'Show diagram' : 'Minimize'}
              </Button>
            )}
          </div>
        </div>
      )}
      {!collapsed && (<>
      <div className="flow-scroll">
          <svg viewBox="0 44 1140 380" className="flow-svg" style={typeof size === 'number' ? { maxInlineSize: `${size}px` } : undefined} role="group" aria-label={`${METHOD_LABEL[m.method]}: how this run moves data`}>
            <defs>
              <marker id="flow-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className="flow-arrowhead" />
              </marker>
            </defs>
  
            {frame('data', <>
              {sources.slice(0, 4).map((s, i) => (
                <g key={s + i}>
                  <rect className="flow-pill" x={BOX.data.x + 14} y={TOP + 58 + i * 38} width={BOX.data.w - 28} height={30} rx={8} />
                  <circle className="flow-dot-accent" cx={BOX.data.x + 30} cy={TOP + 73 + i * 38} r={5} />
                  <text className="flow-pill-text" x={BOX.data.x + 42} y={TOP + 78 + i * 38}>{s}</text>
                </g>
              ))}
              {m.moreSources > 0 && <text className="flow-small flow-subtle" x={BOX.data.x + 14} y={TOP + 222}>{`+${m.moreSources} more datasets`}</text>}
              <text className="flow-small flow-subtle" x={BOX.data.x + 14} y={TOP + 240}>{m.sourceNote}</text>
            </>)}
  
            {frame('plan', <>
              <text className="flow-small" x={BOX.plan.x + 14} y={TOP + 66}>{m.rangeLabel}</text>
              {m.cells.map(cell)}
              <text className="flow-metric" x={BOX.plan.x + 14} y={TOP + 196}>{fmtNum(m.chunks)}</text>
              <text className="flow-small flow-subtle" x={BOX.plan.x + 14} y={TOP + 216}>{`chunks of ${m.chunkLabel}`}</text>
              <text className="flow-small flow-subtle" x={BOX.plan.x + 14} y={TOP + 234}>{m.perCell > 1 ? `each square is ${m.perCell} chunks` : 'no gaps, no overlaps'}</text>
            </>)}
  
            {frame('run', <>
              {m.rows.map((r, i) => {
                const y = TOP + 56 + i * 36;
                return (
                  <g key={i}>
                    {r.gap && [-6, 0, 6].map((d) => <circle key={d} className="flow-gap" cx={BOX.run.x + BOX.run.w / 2 + d} cy={y - 2} r={1.5} />)}
                    <rect className={`flow-row row-${r.status}`} x={BOX.run.x + 12} y={y + 2} width={BOX.run.w - 24} height={28} rx={6} />
                    {(r.status === 'running' || r.status === 'retry') && (
                      <rect className="flow-row-scan" x={BOX.run.x + 12} y={y + 26} width={BOX.run.w - 24} height={4} rx={2} />
                    )}
                    <circle className={`flow-dot cell-${r.status === 'failed' ? 'failed' : r.status}`} cx={BOX.run.x + 28} cy={y + 16} r={5} />
                    <text className="flow-small" x={BOX.run.x + 40} y={y + 20}>{r.label}</text>
                    <text className="flow-small flow-subtle" x={BOX.run.x + BOX.run.w - 22} y={y + 20} textAnchor="end">
                      {r.status === 'retry' ? 'retry 2' : r.status === 'pending' ? 'waiting' : r.status}
                    </text>
                  </g>
                );
              })}
              <text className="flow-small flow-subtle" x={BOX.run.x + 14} y={TOP + 212}>{`${m.lanes} at a time`}</text>
              {Array.from({ length: Math.min(8, m.lanes) }, (_, i) => (
                <rect key={i} className={`flow-lane${live('run') ? ' is-live' : ''}`} x={BOX.run.x + 14 + i * 22} y={TOP + 222} width={18} height={8} rx={3} style={{ animationDelay: `${i * 0.18}s` }} />
              ))}
              {m.events !== undefined && <text className="flow-small" x={BOX.run.x + BOX.run.w - 14} y={TOP + 212} textAnchor="end">{`${fmtShort(m.events)} events`}</text>}
            </>)}
  
            {frame('check', <>
              {ck.kind === 'cache' && (
                <g aria-hidden="true">
                  <ellipse className="flow-can" cx={BOX.check.x + 34} cy={TOP + 66} rx={18} ry={6} />
                  <path className="flow-can" d={`M ${BOX.check.x + 16} ${TOP + 66} v 26 a 18 6 0 0 0 36 0 v -26`} />
                  <text className="flow-small" x={BOX.check.x + 62} y={TOP + 72}>temporary</text>
                  <text className="flow-small flow-subtle" x={BOX.check.x + 62} y={TOP + 88}>Lake dataset</text>
                </g>
              )}
              {ck.kind === 'tags' && (
                <g>
                  <rect className="flow-pill" x={BOX.check.x + 14} y={TOP + 58} width={70} height={26} rx={13} />
                  <text className="flow-pill-text" x={BOX.check.x + 49} y={TOP + 75} textAnchor="middle">sc_run</text>
                  <rect className="flow-pill" x={BOX.check.x + 92} y={TOP + 58} width={70} height={26} rx={13} />
                  <text className="flow-pill-text" x={BOX.check.x + 127} y={TOP + 75} textAnchor="middle">sc_try</text>
                </g>
              )}
              {(ck.kind === 'verify' || ck.kind === 'chunk') && (
                <text className="flow-small flow-subtle" x={BOX.check.x + 14} y={TOP + 74}>{ck.kind === 'verify' ? 'source counted again' : 'counted as each finishes'}</text>
              )}
              {ck.kind === 'chunk' ? (
                <>
                  <text className="flow-small" x={BOX.check.x + 14} y={TOP + 124}>Events counted</text>
                  <text className="flow-small" x={BOX.check.x + BOX.check.w - 14} y={TOP + 124} textAnchor="end">{fmtShort(ck.delivered)}</text>
                  <rect className="flow-track" x={BOX.check.x + 14} y={TOP + 132} width={barW} height={10} rx={5} />
                  <rect className="flow-bar-b" x={BOX.check.x + 14} y={TOP + 132} width={barW * (ck.progress ?? 0)} height={10} rx={5} />
                  <text className="flow-small" x={BOX.check.x + 14} y={TOP + 170}>Dropped or cut off</text>
                  <text className={`flow-small${ck.issues ? ' flow-warn' : ''}`} x={BOX.check.x + BOX.check.w - 14} y={TOP + 170} textAnchor="end">{fmtShort(ck.issues ?? 0)}</text>
                </>
              ) : (
                <>
                  <text className="flow-small" x={BOX.check.x + 14} y={TOP + 124}>{ck.kind === 'cache' ? 'Written by chunks' : ck.kind === 'verify' ? 'At the source' : 'Written'}</text>
                  <text className="flow-small" x={BOX.check.x + BOX.check.w - 14} y={TOP + 124} textAnchor="end">{fmtShort(ck.source ?? ck.delivered)}</text>
                  <rect className="flow-track" x={BOX.check.x + 14} y={TOP + 132} width={barW} height={10} rx={5} />
                  <rect className="flow-bar-a" x={BOX.check.x + 14} y={TOP + 132} width={(ck.source ?? ck.delivered) ? barW : 0} height={10} rx={5} />
                  <text className="flow-small" x={BOX.check.x + 14} y={TOP + 166}>{ck.kind === 'cache' ? 'In the cache' : ck.kind === 'verify' ? 'Delivered' : 'Counted exactly'}</text>
                  <text className="flow-small" x={BOX.check.x + BOX.check.w - 14} y={TOP + 166} textAnchor="end">{fmtShort(ck.kind === 'tags' && !ck.matched ? undefined : ck.delivered)}</text>
                  <rect className="flow-track" x={BOX.check.x + 14} y={TOP + 174} width={barW} height={10} rx={5} />
                  <rect className="flow-bar-b" x={BOX.check.x + 14} y={TOP + 174} width={ck.kind === 'tags' && !ck.matched ? 0 : barW * ratio} height={10} rx={5} />
                </>
              )}
              <text className={`flow-verdict${ck.matched ? ' is-match' : ''}`} x={BOX.check.x + 14} y={TOP + 220}>
                {ck.matched === true ? '✓ Totals match' : ck.matched === false ? '≠ Totals differ' : ck.kind === 'chunk' ? (ck.issues ? '! Check the chunks' : '✓ Nothing dropped') : live('check') ? 'Validating…' : ck.kind === 'cache' ? 'Checked before delivery' : 'Checked after the run'}
              </text>
            </>)}
  
            {frame('deliver', <>
              {m.destinations.map((d, i) => {
                const y = TOP + 58 + i * 44;
                const w = BOX.deliver.w - 28;
                return (
                  <g key={d.label + i}>
                    <rect className={`flow-pill dest-${d.state}`} x={BOX.deliver.x + 14} y={y} width={w} height={34} rx={8} />
                    <rect className="flow-dest-fill" x={BOX.deliver.x + 14} y={y + 30} width={w * d.progress} height={4} rx={2} />
                    <text className="flow-pill-text" x={BOX.deliver.x + 26} y={y + 21}>{d.label}</text>
                    {d.state === 'done' && <text className="flow-check" x={BOX.deliver.x + 14 + w - 12} y={y + 22} textAnchor="end">✓</text>}
                    {d.state === 'active' && <circle className="flow-dot cell-running" cx={BOX.deliver.x + 14 + w - 16} cy={y + 17} r={5} />}
                  </g>
                );
              })}
              {m.moreDestinations > 0 && <text className="flow-small flow-subtle" x={BOX.deliver.x + 14} y={TOP + 240}>{`+${m.moreDestinations} more`}</text>}
              {m.method === 'lake' && !m.moreDestinations && <text className="flow-small flow-subtle" x={BOX.deliver.x + 14} y={TOP + 240}>{`up to 5, fed from the cache`}</text>}
              {m.method === 'direct' && <text className="flow-small flow-subtle" x={BOX.deliver.x + 14} y={TOP + 240}>Stream routes fan out</text>}
            </>)}
  
            {arrow('data', 'plan')}
            {arrow('plan', 'run')}
            {arrow('run', 'check')}
            {arrow('check', 'deliver')}
  
            <g className={stepClass('notify')} {...btn('notify')}>
              <title>{`${label('notify')}${m.notifyAll.length > 0 ? `. Notify: ${m.notifyAll.join('; ')}` : ''}`}</title>
              <line className="flow-line" x1={BOX.deliver.x + 99} y1={TOP + H + 2} x2={BOX.deliver.x + 99} y2={NOTIFY_Y - 6} markerEnd="url(#flow-arrow)" aria-hidden="true" />
              <rect className="flow-ring" x={BOX.plan.x - 5} y={NOTIFY_Y - 5} width={BOX.deliver.x + BOX.deliver.w - BOX.plan.x + 10} height={54} rx={14} />
              <rect className="flow-box" x={BOX.plan.x} y={NOTIFY_Y} width={BOX.deliver.x + BOX.deliver.w - BOX.plan.x} height={44} rx={10} />
              <circle className="flow-badge" cx={BOX.plan.x + 24} cy={NOTIFY_Y + 22} r={12} />
              <text className="flow-badge-n" aria-hidden="true" x={BOX.plan.x + 24} y={NOTIFY_Y + 26.5} textAnchor="middle">{pending('notify') ? 6 : (BADGE_MARK[m.steps.notify.state] ?? 6)}</text>
              <text className="flow-pill-text" aria-hidden="true" x={BOX.plan.x + 46} y={NOTIFY_Y + 27}>{pending('notify') ? `Notify: not chosen yet. ${pending('notify')}` : m.notifyLine}</text>
            </g>
          </svg>
        </div>
        {showSteps && <StepBars model={m} selected={selected} onSelect={onSelect} />}
      </>)}
    </figure>
  );
}

/** One line and a progress bar per step, under the diagram. */
export function StepBars({ model, selected, onSelect }: { model: FlowModel; selected?: FlowStepId; onSelect?: (s: FlowStepId) => void }) {
  return (
    <ol className="flow-steps">
      {FLOW_STEPS.map((s, i) => {
        const st = model.steps[s];
        const body = (
          <>
            <span className={`flow-steps-n fs-${s}`} aria-hidden="true">{i + 1}</span>
            <div className="stack-xs grow">
              <div className="row-between">
                <Text variant="body-sm-semibold">{STEP_TITLE[s]}</Text>
                <Text variant="body-sm-normal" color="subtle">{STATE_WORD[st.state]}</Text>
              </div>
              {st.progress !== undefined && st.state !== 'skipped' && (
                <Progress size="sm" aria-label={`${STEP_TITLE[s]} progress`} value={Math.round(st.progress * 100)}
                  appearance={st.state === 'error' ? 'error' : st.state === 'done' && st.progress >= 1 ? 'success' : 'default'} />
              )}
              <Text variant="body-sm-normal" color="subtle">{st.detail}</Text>
            </div>
          </>
        );
        return (
          <li key={s} className={`flow-steps-item${selected === s ? ' is-selected' : ''}`}>
            {onSelect ? <button type="button" className="flow-steps-btn" onClick={() => onSelect(s)} aria-pressed={selected === s}>{body}</button> : <div className="flow-steps-btn">{body}</div>}
          </li>
        );
      })}
    </ol>
  );
}
