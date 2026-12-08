import { latestActivity } from '../lib/activity';
import { Button, Card, Pill, Progress, Text } from '@capra/core';
import { useMemo, type ReactNode } from 'react';
import { flowLabels, FLOW_STEPS, modelFromRun, STEP_TITLE, type FlowStepId, type FlowStepState } from '../../shared/flowModel';
import { alertEvents } from '../../shared/notify';
import { leafChunks } from '../../shared/chunking';
import { waitProgress } from '../../shared/progress';
import { runStats } from '../../shared/stats';
import type { Run } from '../../shared/types';
import { fmtAgo, fmtDuration, fmtNum, fmtStamp } from '../lib/format';
import { STATE_WORD } from './flow/FlowDiagram';

/** Where a tile's "one click deeper" goes: a run tab, or a card further down the page. */
export type OverviewTarget = 'chunks' | 'results' | 'validation' | 'activity' | 'stream' | 'cache' | 'flow';

export interface NextAction {
  /** One sentence: what is happening and what, if anything, you need to do. */
  text: string;
  appearance: 'info' | 'success' | 'warning' | 'danger' | 'default';
  action?: { label: string; onClick: () => void; pending?: boolean };
}

interface Tile {
  id: string;
  n?: number;
  title: string;
  state: FlowStepState;
  progress?: number;
  lines: string[];
  open?: OverviewTarget;
  /** Replaces the state word (e.g. none for the activity tile). */
  word?: string;
}

const STEP_OPEN: Record<FlowStepId, OverviewTarget> = { data: 'activity', plan: 'chunks', run: 'chunks', check: 'validation', deliver: 'cache', notify: 'activity' };

/** The Stream side of a routed run: on hold, live, cleanup. */
function streamTile(run: Run): Tile | undefined {
  const s = run.streamSetup;
  if (!s?.length) return undefined;
  const held = s.filter((x) => x.awaiting && x.state === 'pending');
  const failed = s.some((x) => x.state === 'failed');
  const cleanup = s.filter((x) => x.cleanupUncommitted);
  const groups = (xs: typeof s) => [...new Set(xs.map((x) => x.group))].join(', ');
  const ended = !['running', 'paused', 'waiting_to_send'].includes(run.status);
  const live = s.every((x) => x.cleanupLiveAt || x.shared || x.reused) && ended;
  return {
    id: 'stream',
    title: 'Stream',
    state: failed ? 'error' : held.length || cleanup.length ? 'waiting' : live || s.every((x) => x.state === 'ready') ? 'done' : 'active',
    lines: [
      held.length ? `On hold: commit and deploy ${groups(held)} in Stream` : failed ? 'Setup failed: see the Stream card' : `Route ${s.every((x) => x.reused) ? 'reused' : 'in place'} in ${groups(s)}`,
      cleanup.length ? `Cleanup not live: commit and deploy ${groups(cleanup)}` : ended && s.some((x) => x.cleanupLiveAt) ? 'Cleanup is live' : '',
    ].filter(Boolean),
    open: 'stream',
  };
}

/** Step 4 (Validate) extras: counts against the source, late data and the row limit. */
function validationLines(run: Run): { lines: string[]; worse?: FlowStepState } {
  const cc = run.countCheck;
  const lc = run.lateCheck;
  const truncated = leafChunks(run.chunks).filter((c) => c.maybeTruncated).length;
  const bad = !!cc?.mismatched?.length || !!lc?.grew?.length || truncated > 0;
  const running = cc?.state === 'running' || cc?.state === 'pending';
  return {
    worse: running ? 'active' : bad ? 'warning' : undefined,
    lines: [
      cc ? (running ? '' : cc.mismatched?.length ? `${fmtNum(cc.mismatched.length)} chunks differ from the source` : cc.state === 'completed' ? 'Every chunk matches the source' : '') : '',
      lc ? (lc.state === 'pending' ? `Late-data recount ${fmtStamp(lc.dueAt)}` : lc.grew?.length ? `${fmtNum(lc.grew.length)} chunks gained late events` : lc.state === 'completed' ? 'No late data' : 'Recounting late data') : '',
      truncated ? `${fmtNum(truncated)} chunks hit the row limit` : '',
    ].filter(Boolean),
  };
}

function activityTile(run: Run): Tile {
  const last = latestActivity(run.log);
  const worst = last.some((l) => l.level === 'error') ? 'error' : last.some((l) => l.level === 'warn') ? 'warning' : 'done';
  const clipped = (m: string) => (m.length > 110 ? `${m.slice(0, 107)}…` : m);
  return {
    id: 'activity',
    title: 'Latest activity',
    state: last.length ? worst : 'idle',
    word: last.length ? (worst === 'done' ? 'OK' : STATE_WORD[worst]) : '',
    lines: last.length ? last.map((l) => `${fmtAgo(l.at)}${l.times > 1 ? ` (${l.times.toLocaleString('en-US')} times)` : ''}: ${clipped(l.message)}`) : ['Nothing logged yet'],
    open: 'activity',
  };
}

function Kpi({ label, value, hint, children }: { label: string; value: ReactNode; hint?: string; children?: ReactNode }) {
  return (
    <div className="status-kpi">
      <Text variant="body-sm-normal" color="subtle">{label}</Text>
      <Text variant="metric-sm">{value}</Text>
      {children}
      {hint && <Text variant="body-xs-normal" color="subtle">{hint}</Text>}
    </div>
  );
}

/**
 * The run on one screen: what is happening and what to do next, the headline numbers, and one tile
 * per stage (the six flow steps, then Stream, Lake cache, Validation and the latest activity), each
 * one click from its detail. Built from the same model as the diagram, so the two always agree.
 */
export default function RunOverview({ run, next, onOpen }: { run: Run; next: NextAction; onOpen: (t: OverviewTarget) => void }) {
  const model = useMemo(() => modelFromRun(run, flowLabels(run.config)), [run]);
  const stats = runStats(run, Date.now());
  const wait = waitProgress(run, Date.now());
  const leaves = leafChunks(run.chunks);
  const paused = run.status === 'paused';
  const going = run.status === 'running' || paused;
  const lakeCache = run.config.delivery === 'lake';

  const tiles: Tile[] = FLOW_STEPS.map((s, i) => {
    const st = model.steps[s];
    const extra: string[] = s === 'notify' && run.cacheAlerted
      ? [run.cacheAlerted.error ? `Cache-complete alert: ${run.cacheAlerted.error.slice(0, 80)}` : `Cache-complete alert sent ${fmtAgo(run.cacheAlerted.at)}`]
      : s === 'notify' && lakeCache && alertEvents(run.config.alert).includes('cache_ready') && !run.cacheAlerted
        ? ['Cache-complete alert: when the cache is ready']
        : [];
    const v = s === 'check' ? validationLines(run) : undefined;
    const c = run.cache;
    if (s === 'deliver' && c && !run.config.export) {
      if (run.status === 'waiting_to_send' && !c.sendRequested) extra.push(`${fmtNum(c.verifyCount)} events ready in the cache`);
      if (c.cleanup === 'completed') extra.push('Cache deleted');
      else if (c.cleanup === 'failed') extra.push('Could not delete the cache');
      else if (c.send === 'completed') extra.push(run.config.lake?.deleteAfterSend ? 'Deleting the cache' : 'Cache kept');
    }
    const state = v?.worse && (st.state === 'done' || st.state === 'idle') ? v.worse : st.state;
    return { id: s, n: i + 1, title: STEP_TITLE[s], state, progress: st.state === 'skipped' ? undefined : st.progress, lines: [st.detail, ...extra, ...(v?.lines.filter((l) => l !== st.detail) ?? [])], open: STEP_OPEN[s] };
  });
  for (const t of [streamTile(run), activityTile(run)]) if (t) tiles.push(t);
  tiles[4] = { ...tiles[4], open: run.cache ? 'cache' : run.config.delivery === 'search' ? 'results' : 'chunks' };

  return (
    <Card>
      <Card.Content>
        <div className="status-board-wrap">
          <div className={`status-next is-${next.appearance}`} role="status" aria-live="polite">
            <Pill variant="muted" appearance={next.appearance} inline>{run.status === 'running' ? 'Live' : run.status.replaceAll('_', ' ')}</Pill>
            <Text variant="body-md-semibold">{next.text}</Text>
            {next.action && <Button size="sm" variant="primary" pending={next.action.pending} onClick={next.action.onClick}>{next.action.label}</Button>}
          </div>
          <div className="status-kpis">
            <Kpi label="Progress" value={`${Math.round(stats.fraction * 100)}%`} hint={`${fmtNum(stats.completed)} of ${fmtNum(leaves.length)} chunks${stats.failed ? ` · ${fmtNum(stats.failed)} failed` : ''}${stats.running ? ` · ${stats.running} running` : ''}`}>
              <Progress size="sm" aria-label="Run progress" value={Math.round(stats.fraction * 100)} appearance={stats.failed ? 'error' : stats.fraction >= 1 ? 'success' : 'default'} />
            </Kpi>
            <Kpi label={run.cache && !run.config.export ? 'Events in cache' : 'Events'} value={fmtNum(stats.events)} hint={stats.eventsPerMinute !== undefined && run.status === 'running' ? `${fmtNum(stats.eventsPerMinute)} a minute` : run.cache?.sendEvents !== undefined ? `${fmtNum(run.cache.sendEvents)} delivered` : undefined} />
            <Kpi label={going ? 'Time left' : 'Duration'} value={going ? (stats.etaMs !== undefined && stats.fraction < 1 ? `≈ ${fmtDuration(stats.etaMs)}` : wait?.leftMs !== undefined ? `≈ ${fmtDuration(wait.leftMs)}` : 'Estimating…') : fmtDuration(stats.elapsedMs)} hint={wait && going && stats.fraction >= 1 ? `${wait.kind === 'cache-verify' ? 'Lake settling' : 'counting the source'}, started ${fmtStamp(run.startedAt ?? run.createdAt)}` : `started ${fmtStamp(run.startedAt ?? run.createdAt)}`} />
            <Kpi label="Engine" value={fmtAgo(run.heartbeat?.at)} hint={run.engine === 'backend' ? 'Server-side, checks every minute' : 'In this browser'} />
          </div>
          <ol className="status-board" aria-label="Run stages">
            {tiles.map((t) => (
              <li key={t.id} className={`status-tile is-${t.state}`}>
                <button type="button" className="flow-steps-btn" onClick={() => t.open && onOpen(t.open)} aria-label={`${t.title}: ${STATE_WORD[t.state]}. ${t.lines.join('. ')}`}>
                  {t.n ? <span className={`flow-steps-n fs-${t.id}`} aria-hidden="true">{t.n}</span> : <span className="flow-steps-n status-extra" aria-hidden="true">•</span>}
                  <div className="stack-xs grow">
                    <div className="row-between">
                      <Text variant="body-sm-semibold">{t.title}</Text>
                      <Text variant="body-xs-normal" color="subtle">{t.word ?? STATE_WORD[t.state]}</Text>
                    </div>
                    {t.progress !== undefined && (
                      <Progress size="sm" aria-label={`${t.title} progress`} value={Math.round(t.progress * 100)} appearance={t.state === 'error' ? 'error' : t.state === 'done' && t.progress >= 1 ? 'success' : 'default'} />
                    )}
                    {t.lines.filter(Boolean).slice(0, 4).map((l) => <span key={l} className="tile-line" title={l}><Text variant="body-xs-normal" color="subtle">{l}</Text></span>)}
                  </div>
                </button>
              </li>
            ))}
          </ol>
        </div>
      </Card.Content>
    </Card>
  );
}
