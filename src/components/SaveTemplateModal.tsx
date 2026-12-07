import { Button, Modal, Text, TextArea, TextField, Toast } from '@capra/core';
import { useEffect, useState } from 'react';
import { templateFromConfig } from '../../shared/templates';
import type { RunConfig } from '../../shared/types';
import { store } from '../lib/clients';
import { currentUser } from '../lib/env';
import { fmtEstimate } from '../../shared/suggest';

/** Save as template: a run's settings under a name, listed on the Templates page and in New run. */
export default function SaveTemplateModal({ isOpen, config, onClose }: { isOpen: boolean; config: RunConfig; onClose: () => void }) {
  const [name, setName] = useState(config.name);
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setName(config.name.replace(/ \((again|late data)(?: \d+)?\)$/, ''));
    setDescription('');
    setSubmitted(false);
  }, [isOpen, config.name]);

  const range = Math.max(0, config.latest - config.earliest);
  async function save() {
    setSubmitted(true);
    if (!name.trim()) return;
    setSaving(true);
    try {
      const t = templateFromConfig(config, { name, description, now: Date.now(), createdBy: await currentUser() });
      await store.saveTemplate(t);
      Toast.success(`Saved template "${t.name}". Find it under Templates and in New run.`);
      onClose();
    } catch (e) {
      Toast.error(`Could not save the template: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      size="md"
      title="Save as template"
      onIsOpenChange={(o) => !o && onClose()}
      onClose={onClose}
      footer={
        <Modal.FooterActions>
          <Button variant="tertiary" onClick={onClose}>Cancel</Button>
          <Button variant="primary" pending={saving} onClick={() => void save()}>Save template</Button>
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        <TextField label="Template name" required value={name} onChange={setName} appearance={submitted && !name.trim() ? 'danger' : 'default'} helperText={submitted && !name.trim() ? 'Give the template a name.' : undefined} />
        <TextArea label="Description (optional)" autoSize={{ minRows: 2, maxRows: 5 }} value={description} onChange={setDescription} />
        <Text variant="body-sm-normal" color="subtle">
          {`Keeps every setting: the query, chunk size, delivery and destinations, Stream routing, checks and alerts. A run started from it covers ${range ? `the same length of time (${fmtEstimate(range)}), ending now` : 'a range you choose'}, and you can change anything before it starts. Templates are shared with everyone who uses the app in this Cribl.Cloud organization.`}
        </Text>
      </div>
    </Modal>
  );
}
