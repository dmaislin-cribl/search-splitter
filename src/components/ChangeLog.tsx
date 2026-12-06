import { Button, Pill, Table, Text, defineColumns } from '@capra/core';
import { useCallback, useEffect, useState } from 'react';
import type { AuditEntry } from '../../shared/audit';
import { undoUsageGroupChange } from '../lib/audit';
import { store } from '../lib/clients';
import { fmtStamp } from '../lib/format';
import { HelpHeading } from './HelpTip';

type Row = { id: string; when: string; who: string; summary: string; state: string; entry: AuditEntry };

const columns = defineColumns<Row>([
  { id: 'when', label: 'When', allowsHiding: false },
  { id: 'who', label: 'By' },
  { id: 'summary', label: 'Change', render: (v) => <Text variant="body-sm-normal">{String(v)}</Text> },
  { id: 'state', label: 'State', render: (v) => <Pill variant="muted" appearance={v === 'Undone' ? 'default' : v === 'Undo' ? 'info' : 'success'}>{String(v)}</Pill> },
]);

/** Changes the app made outside itself (Usage Group results limits), newest first, with Undo. */
export default function ChangeLog() {
  const [rows, setRows] = useState<Row[]>();
  const [error, setError] = useState<string>();
  const load = useCallback(() => {
    store.audit().then(
      (all) => setRows(all.map((e) => ({ id: e.id, summary: e.summary, entry: e, when: fmtStamp(e.at), who: e.by ?? '—', state: e.undoes ? 'Undo' : e.undoneAt ? 'Undone' : 'Applied' }))),
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);
  useEffect(load, [load]);
  return (
    <div className="span-12 panel stack-md">
      <HelpHeading help="Every Usage Group change made from this app, who made it and when, with the group as it was before. Undo restores the old Results limit only, after checking nobody changed it since.">Change log</HelpHeading>
      {error ? (
        <Text variant="body-sm-normal" color="subtle">{`Could not read the change log: ${error}`}</Text>
      ) : !rows ? (
        <Text variant="body-sm-normal" color="subtle">Loading…</Text>
      ) : rows.length === 0 ? (
        <Text variant="body-sm-normal" color="subtle">No changes yet. Raising a Usage Group&apos;s Results limit from New run is recorded here.</Text>
      ) : (
        <Table
          aria-label="Change log"
          columns={columns}
          items={rows}
          visibleColumns={['when', 'who', 'summary', 'state']}
          density="compact"
          renderActionColumn={(r) => (r.state === 'Applied' ? <Button size="sm" variant="tertiary" onClick={() => undoUsageGroupChange(r.entry, load)}>Undo</Button> : <Text variant="body-sm-normal" color="subtle">—</Text>)}
        />
      )}
    </div>
  );
}
