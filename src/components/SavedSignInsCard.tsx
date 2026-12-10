// Settings › Saved sign-ins: the current user's saved sign-ins for Connect, by name and tool. Values are
// never shown; Delete removes one (connections already made keep working: Cribl holds their key).
import { Button, Table, Text, Toast, defineColumns } from '@capra/core';
import { useEffect, useState } from 'react';
import { describeCredential, type SavedCredential } from '../../shared/credentials';
import { vendorById } from '../../shared/vendors';
import { store } from '../lib/clients';
import { confirmWarning } from '../lib/confirm';
import { currentUserKey } from '../lib/env';
import { fmtAgo } from '../lib/format';
import { HelpHeading } from './HelpTip';
import { SAVED_SIGNIN_NOTE } from './SavedSignIns';

type Row = { id: string; name: string; tool_name: string; holds: string; saved: string };

const toolName = (t: string) => (t === 'splunk' ? 'Splunk' : t.startsWith('custom:') ? `Custom API (${t.slice(7)})` : (vendorById(t)?.name ?? t));

export default function SavedSignInsCard() {
  const columns = defineColumns<Row>([
    { id: 'name', label: 'Name', allowsHiding: false },
    { id: 'tool_name', label: 'Tool' },
    { id: 'holds', label: 'Holds' },
    { id: 'saved', label: 'Saved' },
  ]);
  const [list, setList] = useState<SavedCredential[]>();
  useEffect(() => {
    void currentUserKey().then((u) => store.credentials(u)).then(setList, () => setList([]));
  }, []);

  function remove(c: SavedCredential) {
    confirmWarning({
      title: `Delete ${c.name}`,
      confirmButtonText: 'Delete',
      content: <Text variant="body-sm-normal">Connect won&apos;t offer it any more. Connections already made keep working, since Cribl holds their key.</Text>,
      onConfirm: async () => {
        const u = await currentUserKey();
        const next = (await store.credentials(u)).filter((x) => x.id !== c.id);
        await store.saveCredentials(u, next);
        setList(next);
        Toast.success(`Deleted ${c.name}.`);
      },
    });
  }


  const rows: Row[] = (list ?? []).map((c) => ({ id: c.id, name: c.name, tool_name: toolName(c.tool), holds: describeCredential(c), saved: fmtAgo(c.updatedAt) }));

  return (
    <div className="span-12 panel stack-md">
      <HelpHeading help="Sign-ins you saved when you pressed Connect (Migrate from Splunk or another tool), so you can pick one instead of pasting the key again. Only yours are listed.">Saved sign-ins</HelpHeading>
      <Text variant="body-sm-normal" color="subtle">{SAVED_SIGNIN_NOTE.replace(' Delete it in Settings › Saved sign-ins.', '')}</Text>
      {list === undefined ? <Text color="subtle">Loading…</Text> : list.length ? (
        <div className="table-scroll"><Table aria-label="Saved sign-ins" columns={columns} items={rows} density="compact" visibleColumns={['name', 'tool_name', 'holds', 'saved']}
          renderActionColumn={(r) => <Button variant="tertiary" size="sm" onClick={() => { const c = list.find((x) => x.id === r.id); if (c) remove(c); }} aria-label={`Delete ${r.name}`}>Delete</Button>} /></div>
      ) : (
        <Text color="subtle">None yet. In New run, Connect offers &quot;Save this sign-in for next time&quot;.</Text>
      )}
    </div>
  );
}
