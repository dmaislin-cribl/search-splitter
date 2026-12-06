import { Alert, IconButton, NumberField, SelectField, Text, TextField, ToggleButtonGroup, type Key } from '@capra/core';
import { Reload } from '@capra/icons';
import { useMemo } from 'react';
import type { LakehouseEngine, SearchDataset } from '../../shared/api';
import { ENGINE_ID } from '../../shared/query';
import { ENGINE_SIZES, ENGINE_SIZE_INFO, type EngineSize } from '../../shared/types';
import EngineSizingGuide from './EngineSizingGuide';

/** SelectField key for "create a new engine". */
export const NEW_ENGINE = '__new_engine__';
const ALL_ENGINES = '__all_engines__';

const STATUS: Record<string, string> = {
  ready: 'Ready',
  provisioning: 'Provisioning',
  delayed: 'Delayed',
  resizing: 'Resizing',
  blocked: 'Blocked',
  failed: 'Failed',
  terminated: 'Being deleted',
};

export const sizeLabel = (size?: string) =>
  size && size in ENGINE_SIZE_INFO ? ENGINE_SIZE_INFO[size as EngineSize].label : (size ?? 'Unknown size');

/**
 * Export to a Search dataset: pick an existing Lakehouse dataset (optionally narrowed by engine), or
 * create a new dataset on an existing engine or on a new engine of a chosen size.
 */
export default function LakehouseTarget(p: {
  mode: 'existing' | 'new';
  setMode: (m: 'existing' | 'new') => void;
  engines?: LakehouseEngine[];
  enginesError?: string;
  datasets?: SearchDataset[];
  datasetsError?: string;
  engineChoice: string;
  setEngineChoice: (v: string) => void;
  newEngineId: string;
  setNewEngineId: (v: string) => void;
  newEngineSize: EngineSize;
  setNewEngineSize: (v: EngineSize) => void;
  dataset: string;
  /** The name a new dataset is created with (the typed name plus any date suffix). */
  createName?: string;
  setDataset: (v: string) => void;
  retention: number;
  setRetention: (v: number) => void;
  showErr: (cond: boolean) => boolean;
  onReload: () => void;
  /** The run's estimate, for the engine sizing guide. */
  sizing?: { runBytes?: number; runSeconds?: number; rangeSeconds?: number };
}) {
  const engines = useMemo(() => (p.engines ?? []).filter((e) => !e.deleting), [p.engines]);
  const lakehouse = useMemo(() => (p.datasets ?? []).filter((d) => d.lakehouse), [p.datasets]);
  const engineIds = new Set(engines.map((e) => e.id));
  const engine = engines.find((e) => e.id === p.engineChoice);
  const isNewEngine = p.mode === 'new' && p.engineChoice === NEW_ENGINE;

  const engineItems = [
    ...(p.mode === 'existing' ? [{ id: ALL_ENGINES, label: 'All engines', description: undefined as string | undefined }] : []),
    ...engines.map((e) => ({
      id: e.id,
      label: e.id,
      description: `${sizeLabel(e.tierSize)} · ${STATUS[e.status ?? ''] ?? e.status ?? 'Status unknown'} · ${lakehouse.filter((d) => d.engine === e.id).length} datasets`,
    })),
    ...(p.mode === 'new' ? [{ id: NEW_ENGINE, label: 'New engine…', description: 'Create a lakehouse engine for this dataset' }] : []),
  ];

  const datasetItems = lakehouse
    .filter((d) => !p.engineChoice || p.engineChoice === ALL_ENGINES || d.engine === p.engineChoice)
    .map((d) => ({ id: d.id, label: d.id, description: [d.engine && `Engine ${d.engine}`, d.description].filter(Boolean).join(' · ') || undefined }));
  if (p.mode === 'existing' && p.dataset && !datasetItems.some((i) => i.id === p.dataset)) {
    datasetItems.unshift({ id: p.dataset, label: p.dataset, description: undefined });
  }

  const datasetTaken = p.mode === 'new' && lakehouse.some((d) => d.id === (p.createName ?? p.dataset).trim());
  const engineIdBad = isNewEngine && !!p.newEngineId && (!ENGINE_ID.test(p.newEngineId) || p.newEngineId === 'main');
  const engineTaken = isNewEngine && engineIds.has(p.newEngineId.trim());

  const switchMode = (m: 'existing' | 'new') => {
    p.setMode(m);
    p.setDataset('');
    if (p.engineChoice === NEW_ENGINE || p.engineChoice === ALL_ENGINES) p.setEngineChoice('');
  };

  return (
    <div className="stack-md">
      <div className="row-between">
        <ToggleButtonGroup
          aria-label="Lakehouse dataset"
          size="sm"
          disallowEmptySelection
          selectedKeys={new Set([p.mode])}
          onSelectionChange={(k) => switchMode(([...k][0] as 'existing' | 'new') ?? p.mode)}
          items={[{ key: 'existing', text: 'Existing dataset' }, { key: 'new', text: 'New dataset' }]}
        />
        <IconButton icon={Reload} aria-label="Reload engines and datasets" variant="tertiary" size="sm" onClick={p.onReload} />
      </div>

      {p.enginesError && (
        <Alert appearance="warning" layout="inline">{`Could not list lakehouse engines: ${p.enginesError}`}</Alert>
      )}

      <SelectField
        label={p.mode === 'existing' ? 'Lakehouse engine' : 'Engine for the new dataset'}
        required={p.mode === 'new'}
        canSearch
        items={engineItems}
        value={p.engineChoice || (p.mode === 'existing' ? ALL_ENGINES : null)}
        onChange={(k: Key | null) => {
          const v = k ? String(k) : '';
          p.setEngineChoice(v === ALL_ENGINES ? '' : v);
          if (p.mode === 'existing' && v && v !== ALL_ENGINES) {
            const ds = lakehouse.find((d) => d.id === p.dataset);
            if (ds && ds.engine !== v) p.setDataset('');
          }
        }}
        placeholder={p.engines ? 'Choose an engine' : 'Loading engines…'}
        appearance={p.showErr(p.mode === 'new' && !p.engineChoice) ? 'danger' : 'default'}
        helperText={p.mode === 'existing' ? 'Narrows the dataset list.' : engines.length ? undefined : 'No engines yet. Choose New engine… to create one.'}
      />

      {engine && engine.status && engine.status !== 'ready' && (
        <Alert appearance="warning" layout="inline">
          {`Engine ${engine.id} is ${STATUS[engine.status]?.toLowerCase() ?? engine.status}. ${p.mode === 'new' ? 'The run waits up to an hour for it to be Ready before creating the dataset.' : 'Exports fail until it is Ready.'}`}
        </Alert>
      )}

      {isNewEngine && (
        <div className="stack-sm">
          <div className="field-pair">
            <TextField
              label="New engine ID"
              required
              value={p.newEngineId}
              onChange={p.setNewEngineId}
              placeholder="backfill_engine"
              appearance={p.showErr(!p.newEngineId.trim()) || engineIdBad || engineTaken ? 'danger' : 'default'}
              helperText={
                engineIdBad
                  ? 'Start with a letter; letters, digits and underscores only. main is reserved.'
                  : engineTaken
                    ? 'An engine with this ID already exists. Choose it from the list instead.'
                    : 'Unique in the Workspace. It cannot be changed later.'
              }
            />
            <SelectField
              label="Engine size"
              required
              items={ENGINE_SIZES.map((s) => ({ id: s, label: ENGINE_SIZE_INFO[s].label, description: `Up to ${ENGINE_SIZE_INFO[s].perDay} of raw data a day` }))}
              value={p.newEngineSize}
              onChange={(k: Key | null) => k && p.setNewEngineSize(String(k) as EngineSize)}
              helperText="Size covers daily ingest, including this run's exports. You can resize it later in Cribl Search."
            />
          </div>
          <EngineSizingGuide value={p.newEngineSize} onChange={p.setNewEngineSize} {...p.sizing} />
          <Alert appearance="info" layout="inline">
            Engines are billed by size, plus storage, until you delete them. The run creates the engine when it starts and waits for it to be Ready (usually a few minutes). The app never deletes or resizes engines.
          </Alert>
        </div>
      )}

      {p.mode === 'existing' ? (
        <SelectField
          label="Search dataset"
          required
          canSearch
          items={datasetItems}
          value={p.dataset || null}
          onChange={(k: Key | null) => p.setDataset(k ? String(k) : '')}
          placeholder={datasetItems.length ? 'Choose a dataset' : p.datasets ? 'No Lakehouse datasets' : 'Loading datasets…'}
          appearance={p.datasetsError ? 'warning' : p.showErr(!p.dataset) ? 'danger' : 'default'}
          helperText={p.datasetsError ? `Could not list datasets (${p.datasetsError}).` : 'Datasets on a lakehouse engine. Its engine must be Ready.'}
        />
      ) : (
        <div className="field-pair">
          <TextField
            label="New dataset ID"
            required
            value={p.dataset}
            onChange={p.setDataset}
            placeholder="firewall_lakehouse"
            appearance={p.showErr(!p.dataset.trim()) ? 'danger' : datasetTaken ? 'warning' : 'default'}
            helperText={datasetTaken ? `${(p.createName ?? p.dataset).trim()} already exists, so the run exports into it and keeps its retention.` : 'Created on the engine when the run starts.'}
          />
          <NumberField label="Retention (days)" min={1} max={3650} value={p.retention} onChange={(v) => p.setRetention(Number.isFinite(v) ? v : 30)}
            helperText="1 day to 10 years." />
        </div>
      )}
      {!p.engines && !p.enginesError && <Text variant="body-sm-normal" color="subtle">Loading lakehouse engines…</Text>}
    </div>
  );
}
