import { describeDestination, routedText, runDestinations } from '../../../shared/deliver';
import type { Key } from 'react-aria-components';
import {
  Alert,
  Button,
  Pill,
  SelectField,
  Table,
  Text,
  defineColumns,
} from '@capra/core';
import { type ChunkUnit } from '../../../shared/chunking';
import { CUSTOM_URL_GROUP } from '../../../shared/query';
import { describeChunkSize, evaluateChunkSize, sizeAdjective, fmtBytes, fmtEstimate, type ChunkOption, type Estimate, type Suggestion, type SuggestInput } from '../../../shared/suggest';
import { withDatasetSuffix } from '../../../shared/runs';
import { ENGINE_SIZE_INFO, type LakeSearchVersion, type RunConfig, type TimeZoneMode } from '../../../shared/types';
import { type QueryTip } from '../../../shared/optimize';
import { fmtNum, fmtTime } from '../../lib/format';
import { WithHelp } from '../HelpTip';

export function PlanRow({ index, from, to, tz, gap }: { index: number; from: number; to: number; tz: TimeZoneMode; gap: boolean }) {
  return (
    <>
      {gap && <><Text color="subtle">…</Text><Text color="subtle"> </Text></>}
      <Text variant="body-sm-semibold">{index}</Text>
      <Text variant="body-sm-normal">{fmtTime(from, tz)} → {fmtTime(to, tz)}</Text>
    </>
  );
}

/**
 * What the estimate found and what to expect from the chunk size that is selected now, in plain terms.
 * When the selection differs from the recommendation, it says how, and offers to switch back.
 */
export function EstimateSummary({
  estimate,
  suggestion,
  auto,
  rowLimit,
  input,
  selected,
  concurrency,
  onUseRecommended,
  storage,
}: {
  estimate: { est?: Estimate; note?: string; sampled: boolean };
  suggestion: Suggestion;
  auto: boolean;
  rowLimit: number;
  input: SuggestInput;
  selected: { amount: number; unit: ChunkUnit; seconds: number };
  concurrency: number;
  onUseRecommended: () => void;
  /** Lines about the stored objects behind the datasets (.show objects), when known. */
  storage?: string[];
}) {
  const e = estimate.est;
  const facts: string[] = [];
  if (e) {
    facts.push(`${estimate.sampled ? 'About' : 'Exactly'} ${fmtNum(e.events)} events${e.bytes ? ` (about ${fmtBytes(e.bytes)})` : ''}`);
    facts.push(`${fmtNum(Math.round(e.rate))} events per second on average${e.peak > 1.2 ? `, busiest sample ${e.peak.toFixed(1)}× that` : ''}`);
    if (e.cost !== undefined) facts.push(`searching takes about ${e.cost < 0.01 ? '<0.01' : e.cost.toFixed(2)} s per second of data`);
  }
  const isRecommended = selected.seconds === suggestion.seconds && concurrency === suggestion.concurrency;
  const option = evaluateChunkSize(input, selected, concurrency, suggestion);
  const lines = isRecommended ? [suggestion.reason] : describeChunkSize(input, option, concurrency, suggestion);
  const appearance =
    suggestion.problem || option.verdict === 'blocked' || (isRecommended && suggestion.neededChunks)
      ? 'danger'
      : estimate.note || option.verdict === 'risky' || option.verdict === 'slow'
        ? 'warning'
        : 'info';
  const label = isRecommended ? (auto ? 'Recommended' : 'Estimate') : `Your choice (${VERDICT[option.verdict][0].toLowerCase()})`;
  const total = option.totalSeconds !== undefined ? `, about ${fmtEstimate(option.totalSeconds)} in total` : '';
  const recLabel = `${sizeAdjective(suggestion)} chunks, ${suggestion.concurrency} at a time`;
  return (
    <Alert
      appearance={appearance}
      title={`${label}: ${sizeAdjective(selected)} chunks, ${fmtNum(option.chunks)} ${option.chunks === 1 ? 'search' : 'searches'}, ${concurrency} at a time${total}`}
      action={isRecommended ? undefined : { label: `Use recommended (${recLabel})`, onClick: onUseRecommended }}
    >
      <div className="stack-sm">
        {facts.length > 0 && <Text variant="body-sm-normal">{`${estimate.sampled ? 'From six samples spread across the range: ' : ''}${facts.join('; ')}.`}</Text>}
        {[
          estimate.note,
          suggestion.problem,
          ...lines,
          ...(storage ?? []),
          rowLimit > 0 && input.rowBound === false && e ? 'The row limit does not cap what this delivery writes, so chunks are sized by search time.' : undefined,
          isRecommended && auto ? 'Applied below. Pick another size from the options, or change it yourself.' : undefined,
          !isRecommended && (option.verdict === 'slow' || /timeout/.test(option.note)) ? `What to expect: ${option.note}` : undefined,
        ]
          .filter(Boolean)
          .map((t) => <Text key={t} variant="body-sm-normal">{t}</Text>)}
      </div>
    </Alert>
  );
}

export const VERDICT: Record<ChunkOption['verdict'], [string, 'success' | 'info' | 'warning' | 'danger' | 'default']> = {
  recommended: ['Recommended', 'success'],
  ok: ['Good', 'info'],
  slow: ['Slow to retry', 'warning'],
  risky: ['Risky', 'warning'],
  blocked: ['Too many chunks', 'danger'],
};

export type OptionRow = ChunkOption & { id: string; selected: boolean };
export const optionColumns = defineColumns<OptionRow>([
  { id: 'label', label: 'Chunk size', allowsHiding: false, render: (v, r) => (r.selected ? <strong>{`${String(v)} (selected)`}</strong> : String(v)) },
  { id: 'chunks', label: 'Searches', render: (v) => fmtNum(Number(v)) },
  { id: 'perChunk', label: 'Events per chunk', render: (v) => (v === undefined ? '—' : fmtNum(Number(v))) },
  { id: 'chunkSearchSeconds', label: 'Time per search', render: (v) => (v === undefined ? '—' : fmtEstimate(Number(v))) },
  { id: 'totalSeconds', label: 'Whole run', render: (v) => (v === undefined ? '—' : fmtEstimate(Number(v))) },
  { id: 'verdict', label: 'Outcome', render: (v) => <Pill variant="muted" appearance={VERDICT[v as ChunkOption['verdict']][1]}>{VERDICT[v as ChunkOption['verdict']][0]}</Pill> },
  { id: 'note', label: 'What to expect', render: (v) => <Text variant="body-sm-normal">{String(v)}</Text> },
]);

/** Chunk sizes around the recommendation and what each would mean, with a button to use one. */
export function ChunkOptionsTable({ options, selected, onUse }: { options: ChunkOption[]; selected: number; onUse: (o: ChunkOption) => void }) {
  const rows: OptionRow[] = options.map((o) => ({ ...o, id: String(o.seconds), selected: o.seconds === selected }));
  return (
    <div className="stack-sm">
      <WithHelp label="Chunk size options" help="Smaller chunks mean more searches, each quick and cheap to retry. Larger chunks mean fewer searches with less overhead, but a failure redoes more, and they can reach the row limit or the chunk timeout. Times are estimates from the count or samples, assuming writes take twice as long as a count.">
        <Text variant="body-sm-semibold">Chunk size options</Text>
      </WithHelp>
      <div className="table-scroll">
      <Table
        aria-label="Chunk size options"
        columns={optionColumns}
        items={rows}
        visibleColumns={['label', 'chunks', 'perChunk', 'chunkSearchSeconds', 'totalSeconds', 'verdict', 'note']}
        density="compact"
        renderActionColumn={(r) => (r.selected ? <Text variant="body-sm-normal" color="subtle">Current</Text> : <Button size="sm" variant="tertiary" disabled={r.verdict === 'blocked'} onClick={() => onUse(r)}>Use</Button>)}
      />
      </div>
    </div>
  );
}

export type DeliveryChoice = 'direct' | 'lake' | 'search' | 'export-lake' | 'export-search';

export const DELIVERY_LABEL: Record<DeliveryChoice, string> = {
  direct: 'Direct to Stream',
  lake: 'Lake cache, then Stream',
  search: 'Search only',
  'export-lake': 'Export to a Lake dataset',
  'export-search': 'Export to Lakehouse',
};

export function destinationText(c: RunConfig): string {
  switch (c.delivery) {
    case 'search':
      return 'Cribl Search history';
    case 'direct':
      return c.send?.group === CUSTOM_URL_GROUP ? (c.send.url || 'Custom URL') : `Stream group ${c.send?.group ?? 'default'}${c.send?.routing?.mode === 'route' && c.send.routing.outputs.length ? `, routed to ${routedText(c.send.routing.outputs, c.send.routing.lakeOutputs)}` : ''}`;
    case 'lake':
      return `Lake cache, then ${runDestinations(c).map((d) => {
        const x = d.export?.create;
        if (!x) return describeDestination(d);
        if (d.kind === 'lake') return `${describeDestination(d)} (new)`;
        return x.newEngine ? `new ${describeDestination(d)} on new engine ${x.engineId} (${ENGINE_SIZE_INFO[x.newEngine.tierSize].label})` : `new ${describeDestination(d)} on engine ${x.engineId}`;
      }).join(' + ') || 'no destination yet'}`;
    case 'export':
      if (!c.export?.datasetId) return 'Choose a dataset';
      c = withDatasetSuffix(c, Date.now());
      if (!c.export) return 'Choose a dataset';
      if (c.export.kind === 'lake') return `Lake dataset ${c.export.datasetId}${c.export.create ? ' (new)' : ''}`;
      if (c.export.create?.newEngine) return `New Lakehouse dataset ${c.export.datasetId} on new engine ${c.export.create.engineId} (${ENGINE_SIZE_INFO[c.export.create.newEngine.tierSize].label})`;
      if (c.export.create) return `New Lakehouse dataset ${c.export.datasetId} on engine ${c.export.create.engineId}`;
      return `Lakehouse dataset ${c.export.datasetId}`;
  }
}

/** Search version for a Lake dataset the run creates: v2 by default, v1 on request. */
export function LakeVersionField({ value, onChange }: { value: LakeSearchVersion; onChange: (v: LakeSearchVersion) => void }) {
  return (
    <SelectField
      label="Dataset type"
      items={[
        { id: 'v2', label: 'v2 (recommended)', description: 'Searched by Cribl Search v2. Needs an Enterprise license with Search v2 turned on.' },
        { id: 'v1', label: 'v1', description: 'The original Lake dataset type.' },
      ]}
      value={value}
      onChange={(k: Key | null) => k && onChange(String(k) as LakeSearchVersion)}
      helperText="Set when the dataset is created. If Cribl refuses v2, the run stops and says so; start it again with v1."
    />
  );
}

/** The app's own query tips (shared/optimize.ts), each with a one-click fix when one is safe. */
export function QueryTips({ tips, more, onMore, onFix }: { tips: QueryTip[]; more: number; onMore: () => void; onFix: (query: string) => void }) {
  return (
    <div className="stack-sm">
      <WithHelp label="Query tips" help="Suggestions from the query's syntax and the size scan, based on Cribl's Optimize Log Searches guidance. Fixes that can change which events match say so; check them with Test on the first chunk.">
        <Text variant="body-md-semibold">{`Query tips (${tips.length + more})`}</Text>
      </WithHelp>
      {tips.map((t) => (
        <Alert key={t.id} layout="inline" appearance={t.level === 'warning' ? 'warning' : 'info'} title={t.title}
          action={t.fix ? { label: t.changesMatches ? 'Apply (check results)' : 'Apply', onClick: () => onFix(t.fix!) } : undefined}>
          {t.detail}
        </Alert>
      ))}
      {more > 0 && <div><Button size="sm" variant="tertiary" onClick={onMore}>{`Show ${more} more`}</Button></div>}
    </div>
  );
}
