import { Button, Checkbox, IconButton, NumberField, SelectField, Text, TextField, type Key } from '@capra/core';
import { Plus, Trash } from '@capra/icons';
import { useEffect, useState } from 'react';

import { DATASET_ID, lakeOutputId, MAX_ROUTED_OUTPUTS } from '../../../shared/query';
import { CACHE_DATASET_PREFIX, type LakeOutputPlan, type StreamRouting } from '../../../shared/types';
import { api } from '../../lib/clients';

let lakeList: Promise<string[] | string> | undefined;

/** Datasets in Lake `default`, read once per page load (or an error message). */
function loadLake(): Promise<string[] | string> {
  lakeList ??= api
    .listDatasets('default')
    .then((ds) => ds.filter((d) => !d.deletionStartedAt && !d.id.startsWith(CACHE_DATASET_PREFIX)).map((d) => d.id).sort())
    .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
  return lakeList;
}

/**
 * Route mode: send the events into Cribl Lake datasets through Stream. For each dataset the run
 * creates a Cribl Lake Destination (search_splitter_lake_<dataset>) and, if asked, the dataset
 * itself, then routes to it with the other Destinations. Lakehouse datasets are reached through an
 * existing Cribl Lakehouse (cribl_search_engine) Destination, picked in the list above.
 */
export default function LakeRouteTargets({ group, routing, onChange }: { group: string; routing: StreamRouting; onChange: (r: StreamRouting) => void }) {
  const [lake, setLake] = useState<string[] | string>();
  const [pick, setPick] = useState<string | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [name, setName] = useState('');
  const [days, setDays] = useState(30);

  useEffect(() => {
    let live = true;
    void loadLake().then((l) => live && setLake(l));
    return () => {
      live = false;
    };
  }, []);

  const plans = routing.lakeOutputs ?? [];
  const full = routing.outputs.length >= MAX_ROUTED_OUTPUTS;
  const id = isNew ? name.trim() : (pick ?? '');
  const taken = plans.some((p) => p.datasetId === id) || routing.outputs.includes(lakeOutputId(id));
  const badName = isNew && !!name.trim() && !DATASET_ID.test(name.trim());
  const exists = isNew && Array.isArray(lake) && lake.includes(name.trim());
  const canAdd = !!id && !taken && !badName && !full && (!isNew || (days >= 1 && days <= 3650));

  const add = () => {
    const plan: LakeOutputPlan = isNew && !exists ? { datasetId: id, create: { retentionDays: days } } : { datasetId: id };
    onChange({ ...routing, lakeOutputs: [...plans, plan], outputs: [...routing.outputs, lakeOutputId(id)] });
    setPick(null);
    setName('');
  };
  const remove = (p: LakeOutputPlan) => {
    const rest = plans.filter((x) => x !== p);
    onChange({ ...routing, lakeOutputs: rest.length ? rest : undefined, outputs: routing.outputs.filter((o) => o !== lakeOutputId(p.datasetId)) });
  };
  const items = (Array.isArray(lake) ? lake : []).map((d) => ({ id: d, label: d }));

  return (
    <div className="panel stack-sm">
      <Text variant="body-md-semibold">Cribl Lake datasets</Text>
      <Text variant="body-sm-normal" color="subtle">
        {`Write the events into a Lake dataset through ${group || 'default'}: the run adds a Cribl Lake Destination for it (creating the dataset first if it is new) and routes to it along with any Destinations above. The Lake Destination stays after the run, so later runs reuse it. For a Lakehouse dataset, pick the group's Cribl Lakehouse Destination above (type cribl_search_engine).`}
      </Text>
      {plans.map((p) => (
        <div key={p.datasetId} className="row-tight">
          <Text variant="body-sm-normal">
            {`${p.datasetId}${p.create ? ` (new, ${p.create.retentionDays} days retention)` : ''} through ${lakeOutputId(p.datasetId)}`}
          </Text>
          <IconButton icon={Trash} aria-label={`Stop routing to ${p.datasetId}`} size="sm" variant="tertiary" onClick={() => remove(p)} />
        </div>
      ))}
      <Checkbox checked={isNew} onChange={(e) => setIsNew(e.target.checked)}>New Lake dataset</Checkbox>
      <div className="field-pair">
        {isNew ? (
          <>
            <TextField
              label="New dataset ID"
              value={name}
              placeholder="firewall_replay"
              appearance={badName || taken ? 'danger' : exists ? 'warning' : 'default'}
              helperText={badName ? 'Use letters, digits, _ and -, starting with a letter or digit.' : taken ? 'Already on the list.' : exists ? 'That dataset already exists; the run writes into it.' : 'Created in Lake default when the run starts.'}
              onChange={(v) => setName(v)}
            />
            <NumberField label="Retention (days)" min={1} max={3650} value={days} onChange={(n) => setDays(Number.isFinite(n) ? Math.round(n) : 30)} />
          </>
        ) : (
          <SelectField
            label="Lake dataset (Lake default)"
            canSearch
            items={items}
            value={pick}
            placeholder={lake === undefined ? 'Loading datasets…' : typeof lake === 'string' ? 'Could not list datasets' : items.length ? 'Choose a dataset' : 'No datasets found'}
            appearance={typeof lake === 'string' ? 'warning' : taken ? 'danger' : 'default'}
            helperText={typeof lake === 'string' ? `Could not list Lake datasets (${lake}). Use New Lake dataset to type a name.` : taken ? 'Already on the list.' : undefined}
            onChange={(k: Key | null) => setPick(k ? String(k) : null)}
          />
        )}
      </div>
      <div className="row-tight">
        <Button size="sm" variant="secondary" leadingIcon={Plus} disabled={!canAdd} onClick={add}>Route to this dataset</Button>
        {full && <Text variant="body-sm-normal" color="subtle">{`At most ${MAX_ROUTED_OUTPUTS} Destinations in all.`}</Text>}
      </div>
    </div>
  );
}
