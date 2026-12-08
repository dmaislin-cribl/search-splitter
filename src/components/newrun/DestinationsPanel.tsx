import { Button, Checkbox, IconButton, NumberField, SelectField, Text, TextField, type Key } from '@capra/core';
import { Plus, Trash } from '@capra/icons';
import { useState } from 'react';
import type { LakeDataset, LakehouseEngine, SearchDataset } from '../../../shared/api';
import LakehouseTarget, { NEW_ENGINE } from '../LakehouseTarget';
import { CUSTOM_URL_GROUP } from '../../../shared/query';
import { BATCH_MAX_CHUNKS, BATCH_MAX_EVENTS, DEST_KIND_LABEL, MAX_DESTINATIONS } from '../../../shared/deliver';
import { CACHE_DATASET_PREFIX, type CacheDestKind, type CacheDestination, type ExportCreate, type LakeSearchVersion } from '../../../shared/types';
import { LakeVersionField } from './parts';
import LakeLayoutFields from './LakeLayoutFields';
import StreamTargetPanel, { DEFAULT_ROUTING, loadedRouting } from './StreamTargetPanel';

interface Props {
  value: CacheDestination[];
  onChange: (v: CacheDestination[]) => void;
  groupItems: Array<{ id: string; label: string }>;
  /** The run id New run will use, for each Stream destination's sc_route marker. */
  runId: string;
  lakeId: string;
  lakeDatasets?: LakeDataset[];
  searchDatasets?: SearchDataset[];
  datasetsError?: string;
  engines?: LakehouseEngine[];
  enginesError?: string;
  onReloadLakehouse: () => void;
  /** The run's estimate, for the engine sizing guide. */
  sizing?: { runBytes?: number; runSeconds?: number; rangeSeconds?: number };
  showErr: (bad: boolean) => boolean;
}

/**
 * LakehouseTarget's controls, mapped onto one Lakehouse destination. Its handlers call several
 * setters in a row (switching mode also clears the dataset and the engine), so each setter builds
 * on the previous one's result instead of on the destination as rendered.
 */
function lakehouseProps(d: CacheDestination, set: (d: CacheDestination) => void, filter: string, setFilter: (v: string) => void) {
  let cur = d;
  const put = (patch: (x: NonNullable<CacheDestination['export']>) => NonNullable<CacheDestination['export']>) => {
    cur = { ...cur, export: patch(cur.export!) };
    set(cur);
  };
  const withCreate = (patch: Partial<ExportCreate>) => put((x) => ({ ...x, create: { retentionDays: 30, ...x.create, ...patch } }));
  const c = d.export!.create;
  return {
    mode: (c ? 'new' : 'existing') as 'new' | 'existing',
    setMode: (m: 'new' | 'existing') => put((x) => ({ ...x, datasetId: '', create: m === 'new' ? { retentionDays: x.create?.retentionDays ?? 30, engineId: '' } : undefined })),
    // Existing dataset: the engine only narrows the dataset list (kept in the panel, not the run).
    engineChoice: c ? (c.newEngine ? NEW_ENGINE : c.engineId ?? '') : filter,
    setEngineChoice: (v: string) => {
      if (!cur.export?.create) return setFilter(v === NEW_ENGINE ? '' : v);
      withCreate(v === NEW_ENGINE ? { engineId: '', newEngine: { tierSize: cur.export.create.newEngine?.tierSize ?? '3xsmall' } } : { engineId: v, newEngine: undefined });
    },
    newEngineId: c?.newEngine ? c.engineId ?? '' : '',
    setNewEngineId: (v: string) => withCreate({ engineId: v.trim() }),
    newEngineSize: c?.newEngine?.tierSize ?? '3xsmall',
    setNewEngineSize: (v: NonNullable<ExportCreate['newEngine']>['tierSize']) => withCreate({ newEngine: { tierSize: v } }),
    dataset: d.export!.datasetId,
    setDataset: (v: string) => put((x) => ({ ...x, datasetId: v.trim() })),
    retention: c?.retentionDays ?? 30,
    setRetention: (v: number) => withCreate({ retentionDays: v }),
  };
}

const KIND_ITEMS = (Object.keys(DEST_KIND_LABEL) as CacheDestKind[]).map((k) => ({ id: k, label: DEST_KIND_LABEL[k] }));

/** A fresh destination of a kind, with an id not used by the others. */
export function newDestination(kind: CacheDestKind, taken: CacheDestination[], lakeId: string, group = 'default'): CacheDestination {
  let n = taken.length + 1;
  while (taken.some((d) => d.id === `d${n}`)) n++;
  const id = `d${n}`;
  if (kind === 'stream') return { id, kind, send: { group, tee: false, routing: { ...DEFAULT_ROUTING } } };
  return { id, kind, export: { kind, datasetId: '', lakeId: kind === 'lake' ? lakeId : undefined, tag: true } };
}

export default function DestinationsPanel({ value, onChange, groupItems, runId, lakeId, lakeDatasets, searchDatasets, datasetsError, engines, enginesError, onReloadLakehouse, sizing, showErr }: Props) {
  const set = (i: number, d: CacheDestination) => onChange(value.map((x, j) => (j === i ? d : x)));
  const [engineFilter, setEngineFilter] = useState<Record<string, string>>({});
  const lakeItems = (lakeDatasets ?? []).filter((d) => !d.id.startsWith(CACHE_DATASET_PREFIX)).map((d) => ({ id: d.id, label: d.id }));

  return (
    <div className="stack-md">
      <Text variant="body-sm-normal" color="subtle">
        {`The source is read once into the cache. After the totals are checked, the cache is delivered to every destination below, in batches of up to ${BATCH_MAX_CHUNKS} chunks or about ${(BATCH_MAX_EVENTS / 1e6).toLocaleString()} million events, so no single search carries the whole cache. A failed batch is not retried on its own: Deliver again reruns only the failed batches, and the cache is kept until every destination has its data.`}
      </Text>
      {value.map((d, i) => (
        <div key={d.id} className="panel stack-sm">
          <div className="row-tight">
            <Text variant="body-md-semibold">{`Destination ${i + 1}`}</Text>
            {value.length > 1 && (
              <IconButton icon={Trash} aria-label={`Remove destination ${i + 1}`} size="sm" variant="tertiary" onClick={() => onChange(value.filter((_, j) => j !== i))} />
            )}
          </div>
          <div className="field-pair">
            <SelectField
              label="Type"
              items={KIND_ITEMS}
              value={d.kind}
              onChange={(k: Key | null) => k && String(k) !== d.kind && set(i, { ...newDestination(String(k) as CacheDestKind, value, lakeId), id: d.id })}
            />
            {d.kind === 'stream' && (
              <SelectField
                label="Worker Group"
                items={groupItems}
                canSearch
                value={d.send?.group ?? 'default'}
                onChange={(k: Key | null) => k && set(i, { ...d, send: { group: String(k), url: String(k) === CUSTOM_URL_GROUP ? d.send?.url ?? '' : undefined, tee: false, routing: { ...loadedRouting(d.send?.routing), outputs: String(k) === d.send?.group ? d.send?.routing?.outputs ?? [] : [] } } })}
              />
            )}
            {d.kind === 'lake' && !d.export?.create && (
              <SelectField
                label={`Lake dataset (Lake ${lakeId})`}
                required
                canSearch
                items={lakeItems}
                value={d.export?.datasetId || null}
                placeholder={lakeDatasets ? (lakeItems.length ? 'Choose a dataset' : 'No datasets found') : 'Loading datasets…'}
                appearance={datasetsError ? 'warning' : showErr(!d.export?.datasetId) ? 'danger' : 'default'}
                helperText={datasetsError ? `Could not list datasets (${datasetsError}).` : undefined}
                onChange={(k: Key | null) => set(i, { ...d, export: { ...d.export!, datasetId: k ? String(k) : '' } })}
              />
            )}
            {d.kind === 'lake' && d.export?.create && (
              <TextField
                label="New Lake dataset ID"
                required
                value={d.export.datasetId}
                placeholder="firewall_archive"
                appearance={showErr(!d.export.datasetId.trim()) ? 'danger' : 'default'}
                helperText={`Created in Lake ${lakeId} before the first batch. If it already exists, the run delivers into it.`}
                onChange={(v) => set(i, { ...d, export: { ...d.export!, datasetId: v.trim() } })}
              />
            )}
          </div>
          {d.kind === 'search' && d.export && (
            <LakehouseTarget
              {...lakehouseProps(d, (x) => set(i, x), engineFilter[d.id] ?? '', (v) => setEngineFilter((f) => ({ ...f, [d.id]: v })))}
              engines={engines}
              enginesError={enginesError}
              datasets={searchDatasets}
              datasetsError={datasetsError}
              showErr={showErr}
              onReload={onReloadLakehouse}
              sizing={sizing}
            />
          )}
          {d.kind === 'search' && d.export?.create && (
            <Text variant="body-sm-normal" color="subtle">
              {d.export.create.newEngine
                ? 'The run asks for the new engine as soon as it starts, so it provisions while the chunks fill the cache. Delivery to this destination waits until the engine is Ready (up to an hour); the dataset is created just before its first batch. Engines are billed by size until you delete them.'
                : 'The dataset is created on this engine just before its first batch. The engine must be Ready by then.'}
            </Text>
          )}
          {d.kind === 'stream' && d.send?.group === CUSTOM_URL_GROUP && (
            <TextField
              label="Ingest URL"
              required
              value={d.send.url ?? ''}
              placeholder="https://stream.example.com:10200"
              appearance={showErr(!d.send.url?.trim()) ? 'danger' : 'default'}
              helperText="The URL of a Cribl HTTP Source reachable from Cribl Search. Custom URLs need the Search Admin role."
              onChange={(v) => set(i, { ...d, send: { ...d.send!, url: v } })}
            />
          )}
          {d.kind === 'stream' && d.send && (
            <StreamTargetPanel
              group={d.send.group}
              routing={d.send.routing ?? DEFAULT_ROUTING}
              onChange={(r) => set(i, { ...d, send: { ...d.send!, routing: r } })}
              runId={runId}
              targetKey={d.id}
              showErr={showErr}
            />
          )}
          {d.kind === 'lake' && (
            <>
              <Checkbox
                checked={!!d.export?.create}
                onChange={(e) => set(i, { ...d, export: { ...d.export!, datasetId: '', create: e.target.checked ? { retentionDays: 30, searchVersion: 'v2' } : undefined } })}
              >
                Create a new Lake dataset
              </Checkbox>
              {d.export?.create && (
                <div className="field-pair">
                  <NumberField
                    label="Retention (days)"
                    min={1}
                    max={3650}
                    value={d.export.create.retentionDays}
                    onChange={(v) => set(i, { ...d, export: { ...d.export!, create: { ...d.export!.create!, retentionDays: Number.isFinite(v) ? v : 30 } } })}
                  />
                  <LakeVersionField
                    value={d.export.create.searchVersion ?? 'v2'}
                    onChange={(v: LakeSearchVersion) => set(i, { ...d, export: { ...d.export!, create: { ...d.export!.create!, searchVersion: v } } })}
                  />
                </div>
              )}
              {d.export?.create && (
                <LakeLayoutFields
                  name={`dest-format-${d.id}`}
                  format={d.export.create.format}
                  setFormat={(f) => set(i, { ...d, export: { ...d.export!, create: { ...d.export!.create!, format: f } } })}
                  partitions={d.export.create.partitions ?? []}
                  setPartitions={(p) => set(i, { ...d, export: { ...d.export!, create: { ...d.export!.create!, partitions: p.length ? p : undefined } } })}
                  pathFields={[]}
                />
              )}
            </>
          )}
          {d.kind !== 'stream' && (
            <Checkbox checked={!!d.export?.tag} onChange={(e) => set(i, { ...d, export: { ...d.export!, tag: e.target.checked } })}>
              Tag events with sc_run and sc_try (recommended: a batch that failed part-way can be found and excluded)
            </Checkbox>
          )}
        </div>
      ))}
      {value.length < MAX_DESTINATIONS && (
        <div className="row-tight">
          <Button size="sm" variant="secondary" leadingIcon={Plus} onClick={() => onChange([...value, newDestination('lake', value, lakeId)])}>
            Add destination
          </Button>
          <Text variant="body-sm-normal" color="subtle">{`Up to ${MAX_DESTINATIONS}: Stream groups or URLs, Lake datasets and Lakehouse datasets, in any mix.`}</Text>
        </div>
      )}
    </div>
  );
}
