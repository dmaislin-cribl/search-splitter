// Saved sign-ins for Connect (Splunk and the other tools): pick one instead of pasting the key again, or
// save the one you just typed. Kept per user in the app's KV store (shared/credentials.ts). Values are
// never shown back; picking one fills Connect's fields, which stay masked.
import { Checkbox, SelectField, Text, TextField, type Key } from '@capra/core';
import { useCallback, useEffect, useState } from 'react';
import { credentialsFor, upsertCredential, type SavedCredential } from '../../shared/credentials';
import { store } from '../lib/clients';
import { currentUserKey } from '../lib/env';

export const SAVED_SIGNIN_NOTE = 'Saved in this app\'s store for you only, never shown again. The store isn\'t encrypted: anyone who can use the app can read it through its API, as they can the connection\'s own header. Delete it in Settings › Saved sign-ins.';

export function useSavedSignIns(tool: string) {
  const [all, setAll] = useState<SavedCredential[]>();
  useEffect(() => {
    void currentUserKey().then((u) => store.credentials(u)).then(setAll, () => setAll([]));
  }, []);
  const save = useCallback(async (c: Omit<SavedCredential, 'id' | 'createdAt' | 'updatedAt'>) => {
    const u = await currentUserKey();
    const next = upsertCredential(await store.credentials(u), c, Date.now());
    await store.saveCredentials(u, next);
    setAll(next);
  }, []);
  return { list: credentialsFor(all ?? [], tool), save };
}

export function SavedSignInPicker({ list, methodLabel, onPick }: { list: SavedCredential[]; methodLabel: (method: string) => string; onPick: (c: SavedCredential) => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  if (!list.length) return null;
  return (
    <SelectField label="Use a saved sign-in" value={picked} placeholder="Choose one, or type a new sign-in below"
      items={list.map((c) => ({ id: c.id, label: c.name, description: `${methodLabel(c.method)}${c.host ? ` · last used for ${c.host}` : ''}` }))}
      onChange={(k: Key | null) => { setPicked(k ? String(k) : null); const c = list.find((x) => x.id === k); if (c) onPick(c); }}
      helperText={picked ? 'Filled in below (hidden). Press Connect to use it.' : undefined} />
  );
}

export interface SaveChoice { save: boolean; name: string }

export function SaveSignInOption({ value, onChange }: { value: SaveChoice; onChange: (v: SaveChoice) => void }) {
  return (
    <div className="stack-xs">
      <Checkbox checked={value.save} onChange={(e) => onChange({ ...value, save: e.target.checked })}>Save this sign-in for next time</Checkbox>
      {value.save && (
        <>
          <TextField label="Name it" value={value.name} onChange={(name) => onChange({ ...value, name })} helperText="Same name replaces the saved one." />
          <Text variant="body-sm-normal" color="subtle">{SAVED_SIGNIN_NOTE}</Text>
        </>
      )}
    </div>
  );
}
