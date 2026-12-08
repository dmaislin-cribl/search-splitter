import { Text, ToggleButtonGroup, type Key } from '@capra/core';
import { useEffect, useMemo, useState } from 'react';
import { fmtBytes, fmtSpan, runStats, totals, type Period, type RunStats } from '../../shared/runStats';
import type { DeliveryMode, RunSummary } from '../../shared/types';
import { DELIVERY_GUIDE } from '../../shared/deliveryGuide';
import { store } from '../lib/clients';
import { fmtDuration, fmtNum } from '../lib/format';
import { Metric } from './common';
import { WithHelp } from './HelpTip';

const PERIODS: Array<{ key: Period; text: string }> = [
  { key: 'day', text: '24 hours' },
  { key: 'week', text: '7 days' },
  { key: 'month', text: '30 days' },
  { key: 'all', text: 'All' },
];

// Summaries saved before 1.3.19 carry no stats: read those runs once (per update) and compute them.
const backfill = new Map<string, { at: number; stats: RunStats }>();

const plural = (n: number, one: string, many = `${one}s`) => `${fmtNum(n)} ${n === 1 ? one : many}`;

/** "Across all runs": what the runs created in the chosen period searched, found, delivered and how they validated. */
export default function RunTotals({ runs }: { runs: RunSummary[] }) {
  const [period, setPeriod] = useState<Period>('all');
  const [filled, setFilled] = useState(0);

  useEffect(() => {
    const todo = runs.filter((r) => !r.stats && backfill.get(r.id)?.at !== r.updatedAt).slice(0, 200);
    if (!todo.length) return;
    let live = true;
    (async () => {
      for (const r of todo) {
        const run = await store.getRun(r.id).catch(() => undefined);
        if (!live) return;
        if (run) backfill.set(r.id, { at: r.updatedAt, stats: runStats(run) });
      }
      setFilled((n) => n + 1);
    })();
    return () => { live = false; };
  }, [runs]);

  const t = useMemo(() => {
    const extra = new Map([...backfill].map(([id, v]) => [id, v.stats]));
    return totals(runs, period, Date.now(), extra);
  }, [runs, period, filled]); // eslint-disable-line react-hooks/exhaustive-deps -- backfill is a module cache; `filled` says it changed

  const deliveries = (Object.entries(t.byDelivery) as Array<[DeliveryMode, { runs: number; found: number; delivered: number }]>)
    .sort((a, b) => b[1].runs - a[1].runs)
    .map(([d, v]) => `${d === 'export' ? 'Export' : DELIVERY_GUIDE[d].label} ${fmtNum(v.runs)}`);
  const passed = t.verdicts.verified + t.verdicts['no-send'];
  const finished = passed + t.verdicts.review + t.verdicts.unchecked;
  const diff = t.source - t.foundWhereCounted;
  const partial = t.measured < t.done;

  return (
    <>
      <div className="span-12 row-between">
        <WithHelp label="Across all runs" help="Totals for the runs created in the chosen period, from each run's own record: what its searches read (Cribl job metrics), found and delivered, and how it validated.">
          <Text variant="heading-sm">Across all runs</Text>
        </WithHelp>
        <ToggleButtonGroup
          aria-label="Period"
          size="sm"
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={new Set<Key>([period])}
          onSelectionChange={(k) => { const v = [...k][0]; if (v) setPeriod(v as Period); }}
          items={PERIODS}
        />
      </div>
      <div className="span-3">
        <Metric label="Runs" help="Runs created in the period, by how they deliver." value={fmtNum(t.runs)} hint={deliveries.join(' · ') || 'No runs in this period'} />
      </div>
      <div className="span-3">
        <Metric label="Data searched" help="Bytes the searches read, from each finished chunk's Cribl job metrics. Chunks Cribl reported no figure for are left out, and the hint says how many were measured."
          value={t.measured ? fmtBytes(t.bytes) : '—'}
          hint={t.measured ? `${fmtNum(t.scanned)} events read${partial ? ` · measured for ${fmtNum(t.measured)} of ${fmtNum(t.done)} chunks` : ''}` : 'Not measured yet (runs from 1.3.19 on record it)'} />
      </div>
      <div className="span-3">
        <Metric label="Events found" help="Events the searches returned: results kept for Search only, written for exports, sent to Stream, or counted in the Lake cache." value={fmtNum(t.found)} hint={t.chunks ? `${fmtNum(Math.round(t.found / Math.max(1, t.done)))} per chunk on average` : '—'} />
      </div>
      <div className="span-3">
        <Metric label="Delivered" help="Events sent to Stream, written to a dataset, or sent from a Lake cache, and events the send or export operator dropped." value={fmtNum(t.delivered)} hint={t.dropped ? `${fmtNum(t.dropped)} dropped` : 'None dropped'} />
      </div>
      <div className="span-3">
        <Metric label="Source check" help="Runs with Verify counts count each window again at the source. This compares that count with what the same runs found."
          value={t.sourceRuns ? (diff === 0 ? 'Matches' : `${diff > 0 ? '+' : '−'}${fmtNum(Math.abs(diff))}`) : '—'}
          hint={t.sourceRuns ? `${fmtNum(t.source)} at the source, ${fmtNum(t.foundWhereCounted)} found, in ${plural(t.sourceRuns, 'run')}` : 'No run counted the source again'} />
      </div>
      <div className="span-3">
        <Metric label="Time covered" help="How much time the runs' windows span, and their chunks." value={t.windowSec ? fmtSpan(t.windowSec) : '—'}
          hint={`${fmtNum(t.done)} of ${plural(t.chunks, 'chunk')} done${t.failed ? ` · ${fmtNum(t.failed)} failed` : ''}${t.reruns ? ` · ${fmtNum(t.reruns)} re-run` : ''}`} />
      </div>
      <div className="span-3">
        <Metric label="Search time" help="Time the chunks' searches took, added up (chunks run in parallel, so this is more than the wall-clock time)." value={t.searchMs ? fmtDuration(t.searchMs) : '—'}
          hint={t.done ? `${fmtDuration(t.searchMs / t.done)} per chunk${t.slowest?.searchMs ? ` · longest: ${t.slowest.name}` : ''}` : '—'} />
      </div>
      <div className="span-3">
        <Metric label="Validation" help="Finished runs by their Validation verdict. Open a run's Validation tab for the chunks behind it." value={finished ? `${fmtNum(passed)} of ${fmtNum(finished)} passed` : '—'}
          hint={[t.verdicts.review ? `${fmtNum(t.verdicts.review)} need review` : '', t.verdicts.unchecked ? `${fmtNum(t.verdicts.unchecked)} not verified` : '', t.verdicts.running ? `${fmtNum(t.verdicts.running)} not finished` : ''].filter(Boolean).join(' · ') || 'Nothing to review'} />
      </div>
    </>
  );
}
