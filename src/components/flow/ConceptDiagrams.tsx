import { Button } from '@capra/core';
import { Pause, Play } from '@capra/icons';
import { useRef, type ReactNode } from 'react';
import { useFlowClock } from './useFlowClock';

/**
 * Small animated diagrams for Help: why export funnels through the coordinator while send fans out,
 * how a chunk recovers (retry, stall restart, split), and how throughput tuning finds its level.
 * Colours come from the .flow-* and .cc-* token classes in App.css; animation follows the shared
 * clock (paused off screen and with reduced motion).
 */

function Frame({ title, desc, children, clock }: { title: string; desc: string; children: ReactNode; clock: ReturnType<typeof useFlowClock> }) {
  return (
    <figure className="concept">
      <div className="row-between flow-caption">
        <span className="concept-title">{title}</span>
        <Button size="sm" variant="tertiary" leadingIcon={clock.playing ? Pause : Play} onClick={() => clock.setPlaying(!clock.playing)}>
          {clock.playing ? 'Pause' : 'Play'}
        </Button>
      </div>
      <div className="flow-scroll">{children}</div>
      <figcaption className="concept-desc">{desc}</figcaption>
    </figure>
  );
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * Math.min(1, Math.max(0, t));

/** Export: every executor's events queue at the coordinator. Send: each executor delivers itself. */
export function CoordinatorDiagram() {
  const ref = useRef<HTMLDivElement>(null);
  const clock = useFlowClock(ref, 4000, 0.5);
  const t = clock.t;
  const execs = [0, 1, 2, 3];
  const packet = (k: number, x1: number, y1: number, x2: number, y2: number, offset: number, cls: string) => {
    const p = (t + offset) % 1;
    return <circle key={k} className={cls} cx={lerp(x1, x2, p)} cy={lerp(y1, y2, p)} r={5} />;
  };
  return (
    <div ref={ref}>
      <Frame clock={clock} title="Why Direct to Stream scales: export funnels, send fans out"
        desc="Left: every export is written by the Search coordinator, so more parallel searches at a time queue behind one node. Right: send runs on every executor, and each delivers its own events to the Stream Worker Group in parallel. Throughput tuning and the Recommended approach card use this.">
        <svg viewBox="0 0 1000 260" className="flow-svg concept-svg" role="img" aria-label="Export goes through one coordinator; send goes from every executor in parallel">
          {/* Export side */}
          <text className="flow-head-text" x={20} y={24}>export to lake / search</text>
          {execs.map((i) => (
            <g key={i}>
              <rect className="cc-exec" x={20} y={44 + i * 50} width={120} height={36} rx={8} />
              <text className="flow-small" x={80} y={67 + i * 50} textAnchor="middle">{`Executor ${i + 1}`}</text>
              <line className="flow-line" x1={140} y1={62 + i * 50} x2={260} y2={130} />
              {packet(i, 140, 62 + i * 50, 260, 130, i * 0.25, 'cc-packet')}
            </g>
          ))}
          <rect className="cc-coord" x={260} y={100} width={130} height={60} rx={10} />
          <text className="flow-small" x={325} y={126} textAnchor="middle">Coordinator</text>
          <text className="flow-small flow-subtle" x={325} y={144} textAnchor="middle">one node writes</text>
          {[0, 1, 2].map((q) => <rect key={q} className="cc-queue" x={270 + q * 14} y={168} width={10} height={10} rx={2} style={{ opacity: ((t * 3 + q) % 3) / 3 + 0.3 }} />)}
          <line className="flow-line" x1={390} y1={130} x2={440} y2={130} markerEnd="url(#cc-arrow)" />
          {packet(9, 390, 130, 436, 130, 0, 'cc-packet')}
          <rect className="cc-dest" x={440} y={110} width={60} height={40} rx={8} />
          <text className="flow-small" x={470} y={135} textAnchor="middle">Lake</text>

          {/* Send side */}
          <text className="flow-head-text" x={560} y={24}>send to a Stream Worker Group</text>
          {execs.map((i) => (
            <g key={i}>
              <rect className="cc-exec" x={560} y={44 + i * 50} width={120} height={36} rx={8} />
              <text className="flow-small" x={620} y={67 + i * 50} textAnchor="middle">{`Executor ${i + 1}`}</text>
              <line className="flow-line" x1={680} y1={62 + i * 50} x2={830} y2={62 + i * 50} markerEnd="url(#cc-arrow)" />
              {packet(i + 4, 680, 62 + i * 50, 826, 62 + i * 50, i * 0.13, 'cc-packet-fast')}
              {packet(i + 8, 680, 62 + i * 50, 826, 62 + i * 50, i * 0.13 + 0.5, 'cc-packet-fast')}
            </g>
          ))}
          <rect className="cc-stream" x={830} y={44} width={150} height={186} rx={12} />
          <text className="flow-small" x={905} y={130} textAnchor="middle">Stream</text>
          <text className="flow-small flow-subtle" x={905} y={148} textAnchor="middle">routes to Lake, S3,</text>
          <text className="flow-small flow-subtle" x={905} y={164} textAnchor="middle">a SIEM, anywhere</text>
          <defs>
            <marker id="cc-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" className="flow-arrowhead" />
            </marker>
          </defs>
        </svg>
      </Frame>
    </div>
  );
}

/** A chunk fails and retries; one stalls and restarts; one hits the row limit and splits in two. */
export function RecoveryDiagram() {
  const ref = useRef<HTMLDivElement>(null);
  const clock = useFlowClock(ref, 9000, 0.7);
  const t = clock.t;
  const lane = (y: number, label: string, phases: Array<{ until: number; cls: string; text: string }>) => {
    const ph = phases.find((p) => t < p.until) ?? phases[phases.length - 1];
    const w = 520;
    const prog = Math.min(1, t / phases[phases.length - 1].until);
    return (
      <g>
        <text className="flow-small" x={20} y={y + 22}>{label}</text>
        <rect className="flow-track" x={200} y={y + 8} width={w} height={20} rx={6} />
        <rect className={ph.cls} x={200} y={y + 8} width={w * prog} height={20} rx={6} />
        <text className="flow-small" x={740} y={y + 23}>{ph.text}</text>
      </g>
    );
  };
  return (
    <div ref={ref}>
      <Frame clock={clock} title="How a chunk recovers"
        desc="A failed search is retried (up to the retries you set). A search whose progress counters stop moving is canceled and restarted, and split in half if it stalls again. A Search only chunk that reaches the row limit is split into two halves, down to one-minute chunks. Writing deliveries that may have sent part of their events are never rerun on their own.">
        <svg viewBox="0 0 1000 200" className="flow-svg concept-svg" role="img" aria-label="Retry, stall restart and split, shown as three chunks over time">
          {lane(10, 'Chunk fails', [{ until: 0.3, cls: 'cc-bar-run', text: 'running' }, { until: 0.38, cls: 'cc-bar-fail', text: 'failed: Cribl busy' }, { until: 0.8, cls: 'cc-bar-retry', text: 'retry 2 of 2' }, { until: 1.01, cls: 'cc-bar-done', text: '✓ done on retry' }])}
          {lane(70, 'Chunk stalls', [{ until: 0.25, cls: 'cc-bar-run', text: 'running' }, { until: 0.5, cls: 'cc-bar-fail', text: 'no progress for 15 min' }, { until: 0.85, cls: 'cc-bar-retry', text: 'canceled, restarted' }, { until: 1.01, cls: 'cc-bar-done', text: '✓ done' }])}
          {lane(130, 'Chunk too big', [{ until: 0.35, cls: 'cc-bar-run', text: 'running' }, { until: 0.45, cls: 'cc-bar-fail', text: 'hit the row limit' }, { until: 0.9, cls: 'cc-bar-retry', text: 'split into 2 halves' }, { until: 1.01, cls: 'cc-bar-done', text: '✓ both halves done' }])}
        </svg>
      </Frame>
    </div>
  );
}

/** Throughput tuning: events per minute as parallel searches at a time rise, then the step back. */
export function TuningDiagram() {
  const ref = useRef<HTMLDivElement>(null);
  const clock = useFlowClock(ref, 8000, 1);
  const levels = [{ n: 2, rate: 0.42 }, { n: 3, rate: 0.66 }, { n: 4, rate: 0.82 }, { n: 5, rate: 0.85 }, { n: 4, rate: 0.82 }];
  const shown = Math.min(levels.length, Math.floor(clock.t * levels.length) + 1);
  return (
    <div ref={ref}>
      <Frame clock={clock} title="Throughput tuning finds the right number of parallel searches at a time"
        desc="The run starts at about half your setting and adds one chunk at a time while events per minute rise by at least 10%. When one more stops helping, often because exports queue at the coordinator, it steps back and holds for 15 minutes before trying again. It never runs more than your setting.">
        <svg viewBox="0 0 1000 224" className="flow-svg concept-svg" role="img" aria-label="Bars of events per minute at 2, 3, 4 and 5 parallel searches at a time; 5 adds less than 10%, so the run steps back to 4">
          <line className="flow-line" x1={60} y1={180} x2={940} y2={180} />
          <text className="flow-small flow-subtle" x={940} y={214} textAnchor="end">parallel searches at a time →</text>
          <text className="flow-small flow-subtle" x={20} y={30}>events a minute</text>
          {levels.slice(0, shown).map((l, i) => {
            const h = 140 * l.rate;
            const back = i === 4;
            return (
              <g key={i}>
                <rect className={back ? 'cc-bar-done' : i === 3 ? 'cc-bar-fail' : 'cc-bar-run'} x={100 + i * 170} y={180 - h} width={90} height={h} rx={6} />
                <text className="flow-pill-text" x={145 + i * 170} y={172 - h} textAnchor="middle">{`${l.n}${back ? ' (kept)' : ''}`}</text>
                <text className="flow-small flow-subtle" x={145 + i * 170} y={198} textAnchor="middle">
                  {i === 0 ? 'start at half' : i === 3 ? '+4%: step back' : back ? 'hold 15 min' : `+${Math.round((l.rate / levels[i - 1].rate - 1) * 100)}%: add one`}
                </text>
              </g>
            );
          })}
        </svg>
      </Frame>
    </div>
  );
}
