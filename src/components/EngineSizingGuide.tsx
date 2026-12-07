import { Alert, Button, NumberField, Pill, Table, Text, defineColumns } from '@capra/core';
import { useMemo, useState } from 'react';
import { engineSizingGuide, recommendEngineSize, type GuideRow } from '../../shared/engineSizing';
import { ENGINE_SIZE_INFO, type EngineSize } from '../../shared/types';

type Row = GuideRow & { id: string; pick: string; [key: string]: unknown };

const columns = defineColumns<Row>([
  { id: 'label', label: 'Size', allowsHiding: false },
  { id: 'perDay', label: 'Raw data a day' },
  { id: 'fits', label: 'Typical fit', render: (v) => <Text variant="body-sm-normal">{String(v)}</Text> },
  { id: 'pick', label: '', render: (v) => (v ? <Pill variant="muted" appearance={v === 'Recommended' ? 'success' : 'info'}>{String(v)}</Pill> : <span />) },
]);

/**
 * Lakehouse engine sizing guide: every size with what it takes in a day, and a recommendation from
 * the run's estimate plus the data that keeps arriving (shared/engineSizing.ts).
 */
export default function EngineSizingGuide(p: {
  value: EngineSize;
  onChange: (s: EngineSize) => void;
  /** From the run's estimate, when there is one. */
  runBytes?: number;
  runSeconds?: number;
  rangeSeconds?: number;
  /** No run to size from (creating an engine on its own): ask for the data to load and how fast. */
  standalone?: boolean;
}) {
  const [ongoing, setOngoing] = useState<number>(0);
  const [loadGb, setLoadGb] = useState<number>(0);
  const [loadHours, setLoadHours] = useState<number>(24);
  const runBytes = p.standalone ? (loadGb > 0 ? loadGb * 1e9 : undefined) : p.runBytes;
  const runSeconds = p.standalone ? (loadGb > 0 ? Math.max(1, loadHours) * 3600 : undefined) : p.runSeconds;
  const advice = useMemo(
    () => recommendEngineSize({ ongoingGbPerDay: ongoing || undefined, runBytes, runSeconds, rangeSeconds: p.standalone ? undefined : p.rangeSeconds, subject: p.standalone ? 'load' : 'run' }),
    [ongoing, runBytes, runSeconds, p.rangeSeconds, p.standalone],
  );
  const rows: Row[] = engineSizingGuide().map((r) => ({ ...r, id: r.size, pick: r.size === p.value ? 'Chosen' : r.size === advice?.size ? 'Recommended' : '' }));

  return (
    <div className="stack-sm">
      {p.standalone && (
        <div className="field-pair">
          <NumberField label="Data to load first (GB)" min={0} value={loadGb} onChange={(v) => setLoadGb(Number.isFinite(v) ? Math.max(0, v) : 0)}
            helperText="A migration or backfill you plan to load into it. 1 TB = 1,000 GB." />
          <NumberField label="Loaded over (hours)" min={1} value={loadHours} onChange={(v) => setLoadHours(Number.isFinite(v) ? Math.max(1, v) : 24)}
            helperText="How long the load takes. Fewer parallel searches at a time makes it longer and the engine smaller." />
        </div>
      )}
      <NumberField
        label={p.standalone ? 'New data a day (GB)' : 'New data a day after this run (GB)'}
        min={0}
        value={ongoing}
        onChange={(v) => setOngoing(Number.isFinite(v) ? Math.max(0, v) : 0)}
        helperText="If other data will keep flowing into this engine, how much raw data a day. Leave 0 if it only holds this run's data."
      />
      {advice ? (
        <Alert appearance={advice.overLargest ? 'warning' : 'info'} layout="inline" title={`Recommended: ${ENGINE_SIZE_INFO[advice.size].label}`}>
          <div className="stack-sm">
            <ul className="tight-list">{advice.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
            {advice.size !== p.value && (
              <div>
                <Button size="sm" variant="secondary" onClick={() => p.onChange(advice.size)}>{`Use ${ENGINE_SIZE_INFO[advice.size].label}`}</Button>
              </div>
            )}
          </div>
        </Alert>
      ) : (
        <Text variant="body-sm-normal" color="subtle">
          {p.standalone
            ? 'Enter the data to load or the data a day to get a recommendation.'
            : 'No size estimate yet. Enter the query and time range so the app can estimate the data, or enter the data a day above.'}
        </Text>
      )}
      <Table aria-label="Lakehouse engine sizes" columns={columns} items={rows} visibleColumns={['label', 'perDay', 'fits', 'pick']} density="compact" />
      <Text variant="body-sm-normal" color="subtle">
        Size is the raw data an engine takes in a day. A backfill or migration counts as ingest while it runs, so a fast run over a lot of data
        needs a bigger engine than the data alone suggests; fewer parallel searches at a time spreads it out. Engines are billed by size plus storage until
        deleted, and can be resized later in Cribl Search.
      </Text>
    </div>
  );
}
