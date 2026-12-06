import { Alert, Button, Modal, Text, TextField, Toast } from '@capra/core';
import { useCallback, useEffect, useState } from 'react';
import type { SearchDataset } from '../../shared/api';
import { deletability, type Deletability } from '../../shared/datasets';
import { api, store } from '../lib/clients';
import { useAppState } from '../lib/hooks';

/**
 * Works out which datasets can be deleted (Lake membership, runs writing to them) and owns the
 * type-the-name confirmation. Nothing is deleted until the user types the dataset ID and confirms.
 */
export function useDatasetDelete(onDeleted: (id: string) => void) {
  const { settings } = useAppState();
  const [lakeIds, setLakeIds] = useState<Set<string>>();
  const [inUse, setInUse] = useState<Map<string, string>>(new Map());
  const [target, setTarget] = useState<{ ds: SearchDataset; d: Extract<Deletability, { ok: true }> }>();

  const reload = useCallback(async () => {
    const [lake, runs] = await Promise.all([
      api.listDatasets(settings.lakeId).then((l) => new Set(l.map((d) => d.id))).catch(() => undefined),
      store.summaries().catch(() => []),
    ]);
    setLakeIds(lake);
    const m = new Map<string, string>();
    // Running runs write to their dataset; a Lake run waiting to send still reads its cache.
    for (const r of runs) if (r.datasetId && (r.status === 'running' || r.status === 'waiting_to_send')) m.set(r.datasetId, r.name);
    setInUse(m);
  }, [settings.lakeId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const check = (ds: SearchDataset) => deletability(ds, { lakeDatasetIds: lakeIds, inUseBy: inUse.get(ds.id) });

  const ask = (ds: SearchDataset) => {
    const d = check(ds);
    if (d.ok) setTarget({ ds, d });
    else Toast.info(d.reason);
  };

  const modal = target ? (
    <DeleteDatasetModal
      ds={target.ds}
      what={target.d.what}
      lakeId={target.d.via === 'lake' ? settings.lakeId : undefined}
      onClose={() => setTarget(undefined)}
      onDelete={async () => {
        if (target.d.via === 'lake') await api.deleteDataset(settings.lakeId, target.ds.id);
        else await api.deleteSearchDataset(target.ds.id);
        onDeleted(target.ds.id);
      }}
    />
  ) : null;

  return { check, ask, modal, reload };
}

function DeleteDatasetModal({ ds, what, lakeId, onClose, onDelete }: { ds: SearchDataset; what: string; lakeId?: string; onClose: () => void; onDelete: () => Promise<void> }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Either the dataset's name or the word DELETE confirms; both are deliberate and name nothing else.
  const match = typed.trim() === ds.id || typed.trim() === 'DELETE';

  const go = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await onDelete();
      Toast.success(lakeId ? `Deleted ${ds.id}. Cribl Lake removes its data in the background, so it can take a few minutes to disappear everywhere.` : `Deleted ${ds.id}.`);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      isOpen
      size="md"
      title={`Delete dataset ${ds.id}?`}
      onClose={onClose}
      onIsOpenChange={(o) => !o && !busy && onClose()}
      footer={
        <Modal.FooterActions>
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button appearance="danger" onClick={() => void go()} disabled={!match} pending={busy}>Delete dataset</Button>
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        <Text>
          {`${ds.id} is a ${what}${lakeId ? ` in Lake "${lakeId}"` : ''}. Deleting it removes the dataset and every event stored in it. Searches, dashboards and Stream destinations that use it will stop working. This can't be undone.`}
        </Text>
        {lakeId && (
          <Text variant="body-sm-normal" color="subtle">
            {'Cribl Search\'s own Datasets page never deletes Lake datasets (it labels them "system"), because they belong to Cribl Lake. This deletes it in Cribl Lake, which also removes it from Search. Cribl refuses if a Stream destination still writes to it, and says which.'}
          </Text>
        )}
        <TextField
          label={`Type ${ds.id} or DELETE to confirm`}
          value={typed}
          onChange={setTyped}
          autoFocus
          onKeyDown={(e) => {
            if (e.key === 'Enter' && match && !busy) void go();
          }}
        />
        {error && <Alert appearance="danger" title="Could not delete the dataset">{error}</Alert>}
      </div>
    </Modal>
  );
}
