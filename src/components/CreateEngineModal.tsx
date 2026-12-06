import { Alert, Button, Modal, SelectField, Text, TextField, Toast, type Key } from '@capra/core';
import { useEffect, useState } from 'react';
import type { LakehouseEngine } from '../../shared/api';
import { ENGINE_ID } from '../../shared/query';
import { ENGINE_SIZES, ENGINE_SIZE_INFO, type EngineSize } from '../../shared/types';
import { api } from '../lib/clients';
import EngineSizingGuide from './EngineSizingGuide';

/**
 * Creates a Lakehouse engine on its own (New run can also create one as part of a migration).
 * Engines are billed by size until deleted, so the button names the engine and size it creates.
 */
export default function CreateEngineModal({ isOpen, onClose, onCreated }: { isOpen: boolean; onClose: () => void; onCreated?: (id: string) => void }) {
  const [id, setId] = useState('');
  const [size, setSize] = useState<EngineSize>('3xsmall');
  const [engines, setEngines] = useState<LakehouseEngine[]>();
  const [saving, setSaving] = useState(false);
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setTried(false);
    api.listEngines().then(setEngines, () => setEngines([]));
  }, [isOpen]);

  const bad = !!id && (!ENGINE_ID.test(id) || id === 'main');
  const taken = (engines ?? []).some((e) => e.id === id.trim());
  const info = ENGINE_SIZE_INFO[size];

  async function create() {
    setTried(true);
    if (!id.trim() || bad || taken) return;
    setSaving(true);
    try {
      const created = await api.createEngine(id.trim(), size, 'Created from Search Splitter');
      if (!created) {
        Toast.error(`An engine named ${id.trim()} already exists.`);
        return;
      }
      Toast.success(`Engine ${id.trim()} (${info.label}) is provisioning. It is usually Ready in a few minutes.`);
      onCreated?.(id.trim());
      onClose();
    } catch (e) {
      Toast.error(`Could not create the engine: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      size="lg"
      title="New Lakehouse engine"
      onIsOpenChange={(o) => !o && onClose()}
      onClose={onClose}
      footer={
        <Modal.FooterActions>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant="primary" pending={saving} onClick={() => void create()}>{id.trim() ? `Create ${id.trim()} (${info.label})` : 'Create engine'}</Button>
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        <div className="field-pair">
          <TextField
            label="Engine ID"
            required
            value={id}
            onChange={setId}
            placeholder="migration_engine"
            appearance={(tried && !id.trim()) || bad || taken ? 'danger' : 'default'}
            helperText={bad ? 'Start with a letter; letters, digits and underscores only. main is reserved.' : taken ? 'An engine with this ID already exists.' : 'Unique in the Workspace. It cannot be changed later.'}
          />
          <SelectField
            label="Engine size"
            required
            items={ENGINE_SIZES.map((s) => ({ id: s, label: ENGINE_SIZE_INFO[s].label, description: `Up to ${ENGINE_SIZE_INFO[s].perDay} of raw data a day` }))}
            value={size}
            onChange={(k: Key | null) => k && setSize(String(k) as EngineSize)}
          />
        </div>
        <EngineSizingGuide value={size} onChange={setSize} standalone />
        <Alert appearance="warning" layout="inline" title="Billed until you delete it">
          <Text variant="body-sm-normal">
            {`A ${info.label} engine takes up to ${info.perDay} of raw data a day and is billed by size, plus storage, until you delete it in Cribl Search. The app never deletes or resizes engines.`}
          </Text>
        </Alert>
      </div>
    </Modal>
  );
}
