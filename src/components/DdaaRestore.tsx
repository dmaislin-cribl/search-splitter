// Restore from DDAA, then copy (Migrate from Splunk, Splunk Cloud only). Walks Splunk Web's seven
// restore steps (sign in, Settings › Indexes, the index, Restore › date range, Check size, email,
// Restore) through the app's Splunk connection, or lets the user restore in Splunk Web. The run then
// waits for the data (shared/engine/restore.ts). The Splunk calls are unverified: shared/ddaa.ts.
import { Alert, Button, Checkbox, NumberField, Radio, RadioGroup, Text, TextField } from '@capra/core';
import { useEffect, useState } from 'react';
import {
  RESTORE_KEEP_DAYS, RESTORE_TYPICAL_HOURS, ddaaQuery, formatBytes, isSplunkCloudHost, overlappingRestores, readRestoreSize, readRestores, restoreCountQuery,
  splunkWebIndexesUrl, type RestoreOverlap, type RestoreSize, type RestoreStatus,
} from '../../shared/ddaa';
import { splunkDatasetId } from '../../shared/splunkSetup';
import { api, store } from '../lib/clients';
import { confirmWarning } from '../lib/confirm';

export interface RestoreDraft {
  via: 'app' | 'splunk';
  /** Epoch ms the restore was asked for (Restore pressed, or "I requested it" ticked). */
  requestedAt?: number;
  baseline?: number;
  email: string;
  pollMinutes: number;
  maxWaitHours: number;
  ids?: Record<string, string>;
}

interface Props {
  draft: RestoreDraft;
  onChange: (d: RestoreDraft) => void;
  /** The archived indexes (What to copy). */
  indexes: string[];
  /** The run's time range, epoch seconds (step 1's Time range). */
  range: { earliest?: number; latest?: number };
  host?: string;
  connected: boolean;
  /** The connection has the DDAA datasets; false: Update connection (or add the datasets) first. */
  ddaaConnected: boolean;
  /** The provider already has the DDAA calls, so only the datasets are missing. */
  canAddDatasets: boolean;
  onAddDatasets: () => void;
  showErrors?: boolean;
}

const fmtTime = (s?: number) => (s === undefined ? '?' : new Date(s * 1000).toISOString().replace('T', ' ').slice(0, 16));
const hostName = (h: string) => h.replace(/^https?:\/\//, '').replace(/:\d+$/, '');
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export default function DdaaRestore({ draft, onChange, indexes, range, host, connected, ddaaConnected, canAddDatasets, onAddDatasets, showErrors }: Props) {
  const set = (p: Partial<RestoreDraft>) => onChange({ ...draft, ...p });
  const { earliest, latest } = range;
  const rangeOk = earliest !== undefined && latest !== undefined && latest > earliest;
  const inPast = rangeOk && latest! * 1000 <= Date.now();
  const ready = connected && indexes.length > 0 && rangeOk && inPast;
  const webUrl = splunkWebIndexesUrl(host);

  const [size, setSize] = useState<{ loading?: boolean; byIndex?: Record<string, RestoreSize | string> }>({});
  const [result, setResult] = useState<{ loading?: boolean; byIndex?: Record<string, string> }>({});
  const [status, setStatus] = useState<{ loading?: boolean; byIndex?: Record<string, RestoreStatus | string> }>({});
  const [overlaps, setOverlaps] = useState<RestoreOverlap[]>([]);
  const [baselineNote, setBaselineNote] = useState<string>();

  useEffect(() => {
    if (!rangeOk || !indexes.length) { setOverlaps([]); return; }
    let live = true;
    store.summaries().then((all) => { if (live) setOverlaps(overlappingRestores(all, indexes, earliest!, latest!, Date.now())); }, () => undefined);
    return () => { live = false; };
  }, [indexes.join(','), earliest, latest]); // eslint-disable-line react-hooks/exhaustive-deps

  /** One call per index, through the DDAA dataset for the step. */
  async function perIndex<T>(role: 'ddaa_size' | 'ddaa_restore' | 'ddaa_status', read: (rows: Record<string, unknown>[]) => T): Promise<Record<string, T | string>> {
    const out: Record<string, T | string> = {};
    for (const idx of indexes) {
      try {
        const r = await api.runAndWait(ddaaQuery(splunkDatasetId(role), idx, { email: draft.email.trim() }), earliest!, latest!, 100, 120_000);
        out[idx] = read(r.rows);
      } catch (e) {
        out[idx] = `Splunk didn't take it: ${msg(e)}`;
      }
    }
    return out;
  }

  /** The tstats count now, so the run knows what "more than before" means. */
  async function baseline(): Promise<number | undefined> {
    try {
      const r = await api.runAndWait(restoreCountQuery(splunkDatasetId('oneshot'), indexes), earliest!, latest!, 5, 120_000);
      const n = Number(r.rows[0]?.n ?? 0);
      setBaselineNote(undefined);
      return Number.isFinite(n) ? n : 0;
    } catch (e) {
      setBaselineNote(`Couldn't count what is searchable now (${msg(e)}), so the run treats any events in the range as restored.`);
      return undefined;
    }
  }

  async function checkSize() {
    setSize({ loading: true });
    setSize({ byIndex: await perIndex('ddaa_size', (rows) => readRestoreSize(rows) ?? 'Splunk answered without a size.') });
  }

  function restore() {
    confirmWarning({
      title: 'Restore from DDAA',
      confirmButtonText: 'Restore',
      content: (
        <div className="stack-sm">
          <Text variant="body-sm-normal">{`The app asks Splunk Cloud to restore ${indexes.join(', ')} from ${fmtTime(earliest)} to ${fmtTime(latest)} UTC, as Restore does in Splunk Web.`}</Text>
          <ul>
            <li><Text variant="body-sm-normal">{`The restored data counts against your DDAA restore entitlement and stays searchable for exactly ${RESTORE_KEEP_DAYS} days.`}</Text></li>
            <li><Text variant="body-sm-normal">{`Splunk takes up to ${RESTORE_TYPICAL_HOURS} hours. It refuses a range that overlaps a restore already in place.`}</Text></li>
            <li><Text variant="body-sm-normal">The sign-in needs the indexes_edit capability.</Text></li>
          </ul>
        </div>
      ),
      onConfirm: async () => {
        setResult({ loading: true });
        const base = await baseline();
        const ids: Record<string, string> = {};
        const byIndex = await perIndex('ddaa_restore', (rows) => {
          const e = readRestores(rows)[0];
          return e?.id ? `Requested (Splunk's id ${e.id}${e.status ? `, ${e.status}` : ''}).` : `Requested${e?.status ? ` (${e.status})` : ''}.`;
        });
        for (const [idx, v] of Object.entries(byIndex)) { const m = v.match(/id ([^,)]+)/); if (m) ids[idx] = m[1]; }
        setResult({ byIndex });
        if (Object.values(byIndex).some((v) => v.startsWith('Requested'))) set({ requestedAt: Date.now(), baseline: base, ...(Object.keys(ids).length ? { ids } : {}) });
      },
    });
  }

  async function refreshStatus() {
    setStatus({ loading: true });
    setStatus({ byIndex: await perIndex('ddaa_status', (rows) => readRestores(rows).filter((e) => e.status).pop()?.status ?? 'No restore listed for this index.') });
  }

  async function iRequested(on: boolean) {
    if (!on) { set({ requestedAt: undefined, baseline: undefined }); return; }
    const base = await baseline();
    set({ requestedAt: Date.now(), baseline: base });
  }

  const step = (n: number, title: string, body: React.ReactNode, done?: boolean) => (
    <li className="stack-xs">
      <Text variant="body-sm-semibold">{`${done ? '✓ ' : ''}${n}. ${title}`}</Text>
      {body}
    </li>
  );

  return (
    <div className="stack-sm">
      <Text variant="body-md-semibold">3. Restore from DDAA</Text>
      <Text variant="body-sm-normal" color="subtle">{`Splunk Cloud restores archived data into the index itself for ${RESTORE_KEEP_DAYS} days. The run waits until it is searchable, sends a "restore ready" alert to the run's notification targets (step 4), then copies it with the delivery you pick in step 3.`}</Text>

      <Text variant="body-sm-semibold">Who starts the restore</Text>
      <RadioGroup name="ddaa-via" aria-label="Who starts the restore" value={draft.via} onChange={(e) => set({ via: e.target.value as RestoreDraft['via'], requestedAt: undefined, baseline: undefined })}>
        <Radio value="app">The app, through the Splunk connection (Splunk Web&apos;s steps, below)</Radio>
        <Radio value="splunk">Me, in Splunk Web</Radio>
      </RadioGroup>

      {overlaps.length > 0 && (
        <Alert layout="inline" appearance="warning">
          {`Already asked for: ${overlaps.map((o) => `"${o.runName}" restored ${o.indexes.join(', ')} on ${new Date(o.requestedAt).toISOString().slice(0, 10)}`).join('; ')}. Splunk refuses an overlapping restore, and data restored in the last ${RESTORE_KEEP_DAYS} days may still be there: tick "I requested the restore" instead of restoring again.`}
        </Alert>
      )}
      {rangeOk && !inPast && <Alert layout="inline" appearance="warning">Archived data is in the past: end the Time range (top of this step) before now.</Alert>}

      {draft.via === 'app' ? (
        <>
          {!ddaaConnected && connected && (
            <Alert layout="inline" appearance="warning">
              {canAddDatasets
                ? 'The Splunk connection has the restore calls, but Cribl doesn\'t have their datasets yet. '
                : host && !isSplunkCloudHost(host)
                  ? `You're connected to ${hostName(host)}, which isn't a Splunk Cloud address (those end in .splunkcloud.com). DDAA exists only in Splunk Cloud, so a Splunk Enterprise search head has nothing to restore from, and the app didn't add the restore calls to its connection. If this is Splunk Enterprise, choose Splunk Enterprise under Which Splunk?. If it really is Splunk Cloud under another name, press Change under Connect to Splunk and then Update connection to add the restore calls. `
                  : `The connection to ${host ? hostName(host) : 'Splunk'} was set up before the app could restore from DDAA, so it doesn't have the restore calls yet. Press Change under Connect to Splunk, then Update connection to add them. You'll paste the token again, because Cribl never shows it back. Or choose "Me, in Splunk Web". `}
              {canAddDatasets && <Button variant="tertiary" size="sm" onClick={onAddDatasets}>Add the restore datasets</Button>}
            </Alert>
          )}
          <ol className="stack-sm">
            {step(1, 'Sign in', <Text variant="body-sm-normal" color="subtle">The Splunk connection above. Its token or user needs the indexes_edit capability.</Text>, connected)}
            {step(2, 'Settings › Indexes', <Text variant="body-sm-normal" color="subtle">Splunk&apos;s index list, read for What to copy.</Text>, connected)}
            {step(3, 'The archived indexes', <Text variant="body-sm-normal" color="subtle">{indexes.length ? indexes.join(', ') : 'Pick them in What to copy.'}</Text>, indexes.length > 0)}
            {step(4, 'Restore › Date range', <Text variant="body-sm-normal" color="subtle">{rangeOk ? `${fmtTime(earliest)} to ${fmtTime(latest)} UTC: the run's Time range (top of this step).` : 'Set the Time range at the top of this step.'}</Text>, rangeOk && inPast)}
            {step(5, 'Check size', (
              <div className="stack-xs">
                <div className="row"><Button variant="secondary" size="sm" disabled={!ready || !ddaaConnected || size.loading} onClick={() => void checkSize()}>{size.loading ? 'Checking…' : 'Check size'}</Button></div>
                {Object.entries(size.byIndex ?? {}).map(([idx, v]) => (
                  <Alert key={idx} layout="inline" appearance={typeof v === 'string' ? 'warning' : v.tooLarge ? 'danger' : 'info'}>
                    {typeof v === 'string' ? `${idx}: ${v}` : `${idx}: ${v.bytes !== undefined ? formatBytes(v.bytes) : 'size not given'}${v.message ? `. Splunk: ${v.message}` : ''}${v.tooLarge ? ' Restore a shorter range (split the run by time).' : ''}`}
                  </Alert>
                ))}
              </div>
            ), !!size.byIndex)}
            {step(6, 'Email (optional)', <TextField label="Email when Splunk finishes" value={draft.email} onChange={(v) => set({ email: v })} placeholder="you@example.com" helperText="Splunk's own email. The app's restore-ready alert goes to the run's notification targets either way." />)}
            {step(7, 'Restore', (
              <div className="stack-xs">
                <div className="row">
                  <Button variant="primary" size="sm" disabled={!ready || !ddaaConnected || result.loading || !!draft.requestedAt} onClick={restore}>{result.loading ? 'Asking Splunk…' : draft.requestedAt ? 'Restore requested' : 'Restore'}</Button>
                  {draft.requestedAt && <Button variant="secondary" size="sm" disabled={status.loading} onClick={() => void refreshStatus()}>{status.loading ? 'Reading…' : 'Restore status'}</Button>}
                  {draft.requestedAt && <Button variant="tertiary" size="sm" onClick={() => set({ requestedAt: undefined, baseline: undefined, ids: undefined })}>Request again</Button>}
                </div>
                {Object.entries(result.byIndex ?? {}).map(([idx, v]) => <Alert key={idx} layout="inline" appearance={v.startsWith('Requested') ? 'success' : 'danger'}>{`${idx}: ${v}`}</Alert>)}
                {Object.entries(status.byIndex ?? {}).map(([idx, v]) => <Alert key={idx} layout="inline" appearance={v === 'Success' ? 'success' : v === 'Failed' || v === 'Expired' ? 'danger' : 'info'}>{`${idx}: ${v}`}</Alert>)}
              </div>
            ), !!draft.requestedAt)}
          </ol>
          <Text variant="body-sm-normal" color="subtle">Splunk doesn&apos;t document an API for restores. The app sends the calls Splunk Web makes, which are not yet tested against a live DDAA stack. If Splunk doesn&apos;t take them, restore in Splunk Web instead.</Text>
        </>
      ) : (
        <div className="stack-xs">
          <Text variant="body-sm-normal">
            {'In Splunk Web: Settings › Indexes › the index › Restore. Pick the run\'s range, Check size, add an email if you like, then Restore. Do it for each index. '}
            {webUrl && <a href={webUrl} target="_blank" rel="noreferrer">Open Settings › Indexes</a>}
          </Text>
          <Text variant="body-sm-normal" color="subtle">{rangeOk ? `The range: ${fmtTime(earliest)} to ${fmtTime(latest)} UTC. Indexes: ${indexes.join(', ') || 'pick them in What to copy'}.` : 'Set the Time range at the top of this step first.'}</Text>
          <Checkbox checked={!!draft.requestedAt} disabled={!ready} onChange={(e) => void iRequested(e.target.checked)}>I requested the restore in Splunk Web (or it is already restored)</Checkbox>
        </div>
      )}
      {baselineNote && <Alert layout="inline" appearance="warning">{baselineNote}</Alert>}
      {showErrors && !draft.requestedAt && <Alert layout="inline" appearance="danger">{draft.via === 'app' ? 'Press Restore (7), or restore in Splunk Web and tick "I requested the restore".' : 'Tick "I requested the restore" once you have.'}</Alert>}

      <Text variant="body-sm-semibold">While the run waits</Text>
      <div className="field-pair">
        <NumberField label="Check Splunk every (minutes)" min={1} max={240} value={draft.pollMinutes} onChange={(v) => set({ pollMinutes: Number.isFinite(v) ? Math.max(1, Math.round(v)) : 10 })}
          helperText="A tstats count over the range, plus the restore status when the app started it." />
        <NumberField label="Give up after (hours)" min={1} max={24 * 14} value={draft.maxWaitHours} onChange={(v) => set({ maxWaitHours: Number.isFinite(v) ? Math.max(1, Math.round(v)) : 48 })}
          helperText={`Splunk takes up to ${RESTORE_TYPICAL_HOURS} hours. Then the run fails; Retry waits again.`} />
      </div>
      <Text variant="body-sm-normal" color="subtle">{`Ready means the count rose above what was searchable when the restore was asked for, and held for two checks, or Splunk says Success. On the run page, Start copying now skips the wait and Restore failed ends it. Before the restore, Test query and Recommended chunks see only what is searchable now, so pick a chunk size yourself in step 2. The copy must finish within the ${RESTORE_KEEP_DAYS} days; the run warns at day 25 and reminds you to Clear the restore when it is done.`}</Text>
    </div>
  );
}
