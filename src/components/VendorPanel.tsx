// Migrate from another tool (New run, Data step): Exabeam, Grafana, Elastic, Datadog, Databricks, Cortex
// XSIAM and "any API" (New Relic, Sentinel, LogScale, OpenSearch, Graylog, Jaeger, Custom). Same three
// steps as Splunk: what to copy, Connect (the app creates its own Generic HTTP provider and datasets,
// you confirm first) and the query in the tool's own language. The catalog is shared/vendors.ts.
import { Alert, Button, Collapse, NumberField, PasswordField, Radio, RadioGroup, SelectField, Text, TextArea, TextField, type Key } from '@capra/core';
import { useEffect, useMemo, useState } from 'react';
import type { SearchDataset } from '../../shared/api';
import {
  CUSTOM_ID, GENERIC, SIGNAL_LABEL, authProblems, backendEndpoints, datasetIdFor, describeVendorConnect, providerId, resolve, vendorById,
  vendorDatasetBodies, vendorProviderBody, vendorRunParts, type CustomEndpoint, type Field, type VendorConfig,
} from '../../shared/vendors';
import type { SplunkConfig } from '../../shared/splunk';
import { api } from '../lib/clients';
import { confirmWarning } from '../lib/confirm';
import { SaveSignInOption, SavedSignInPicker, useSavedSignIns, type SaveChoice } from './SavedSignIns';
import { HelpHeading } from './HelpTip';

export interface VendorDraft {
  vendor: string;
  backend: string;
  stream: string;
  query: string;
  params: Record<string, string>;
  custom: CustomEndpoint;
  customName: string;
}

export const DEFAULT_CUSTOM: CustomEndpoint = {
  url: '/v1/events?from=${startTime}&to=${endTime}&q=${query}', method: 'GET', dataField: 'data', time: 'iso', timeField: 'timestamp', timeUnit: 'auto',
};

export function vendorDraftFrom(c: VendorConfig | undefined, vendor?: string): VendorDraft {
  const v = vendorById(c?.vendor ?? vendor) ?? vendorById(vendor === 'api' ? GENERIC[0].id : vendor);
  const b = v?.backends.find((x) => x.id === c?.backend) ?? v?.backends[0];
  return {
    vendor: v?.id ?? GENERIC[0].id,
    backend: b?.id ?? '',
    stream: c?.stream ?? b?.streams[0]?.id ?? 'events',
    query: c?.query ?? '',
    params: c?.params ?? {},
    custom: c?.custom ?? DEFAULT_CUSTOM,
    customName: c?.provider?.replace(/^search_splitter_api_/, '') || 'custom',
  };
}

/** The run's vendor settings and what they build, given the datasets Cribl has. */
export function vendorDraftParts(d: VendorDraft, datasetIds: string[]): { config: VendorConfig; query: string; sourceLimit?: number; splunk?: SplunkConfig; connected: boolean } {
  const { vendor, backend, stream } = resolve({ vendor: d.vendor, backend: d.backend, stream: d.stream, custom: d.vendor === CUSTOM_ID ? d.custom : undefined });
  const pid = vendor && backend ? providerId(vendor, backend, d.customName) : '';
  const connected = !!stream && datasetIds.includes(datasetIdFor(pid, stream.id));
  const config: VendorConfig = {
    vendor: d.vendor, backend: d.backend, stream: stream?.id ?? d.stream, query: d.query,
    ...(stream?.params?.length ? { params: Object.fromEntries(stream.params.map((p) => [p.key, d.params[p.key] ?? p.default ?? ''])) } : {}),
    provider: connected ? pid : '',
    ...(d.vendor === CUSTOM_ID ? { custom: d.custom } : {}),
  };
  if (!connected || !stream) return { config, query: '', connected };
  return { config, ...vendorRunParts(config), connected };
}

interface Props {
  /** The goal's tool, or 'api' for "Migrate from another tool (any API)". */
  goal: string;
  draft: VendorDraft;
  onChange: (d: VendorDraft) => void;
  datasets?: SearchDataset[];
  showErrors?: boolean;
  onDatasetsChanged?: () => Promise<unknown> | void;
}

export default function VendorPanel({ goal, draft, onChange, datasets, showErrors, onDatasetsChanged }: Props) {
  const set = (p: Partial<VendorDraft>) => onChange({ ...draft, ...p });
  const custom = draft.vendor === CUSTOM_ID;
  const { vendor, backend, stream } = resolve({ vendor: draft.vendor, backend: draft.backend, stream: draft.stream, custom: custom ? draft.custom : undefined });
  const ids = useMemo(() => (datasets ?? []).map((d) => d.id), [datasets]);
  const pid = vendor && backend ? providerId(vendor, backend, draft.customName) : '';
  const hasConnection = !!stream && ids.includes(datasetIdFor(pid, stream.id));

  // ---- the connection ----------------------------------------------------------------------------
  const [host, setHost] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [hostText, setHostText] = useState('');
  const [authId, setAuthId] = useState(backend?.auth[0]?.id ?? 'none');
  const [values, setValues] = useState<Record<string, string>>({});
  const [connectError, setConnectError] = useState<string>();
  const [tried, setTried] = useState(false);
  const saved = useSavedSignIns(draft.vendor === CUSTOM_ID ? `custom:${draft.customName}` : draft.vendor);
  const [saveChoice, setSaveChoice] = useState<SaveChoice>({ save: false, name: '' });
  useEffect(() => {
    setHostText(backend?.host.default ?? '');
    setAuthId(backend?.auth[0]?.id ?? 'none');
    setValues({});
    setTried(false);
    setEditing(false);
  }, [draft.vendor, draft.backend]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!hasConnection) { setHost(undefined); return; }
    api.httpProvider(pid).then((p) => {
      const url = p?.endpoints.find((e) => e.url)?.url;
      try { setHost(url ? new URL(url.replace(/\$\{[^}]*\}/g, 'x')).host : undefined); } catch { setHost(undefined); }
    }, () => setHost(undefined));
  }, [hasConnection, pid]);

  if (!vendor || !backend) return null;
  const auth = backend.auth.find((a) => a.id === authId) ?? backend.auth[0];
  const hostCheck = backend.host.normalize(hostText);
  const authErrs = authProblems(auth, values);
  const customErr = custom && (!/\$\{startTime\}/.test(`${draft.custom.url}${draft.custom.body ?? ''}`) || !/\$\{endTime\}/.test(`${draft.custom.url}${draft.custom.body ?? ''}`))
    ? 'Put ${startTime} and ${endTime} in the endpoint or the body, so each chunk asks for its own window.' : undefined;

  async function connect() {
    setTried(true);
    setConnectError(undefined);
    if (!hostCheck.host || authErrs.length || customErr) return;
    const conn = { vendor: vendor!, backend: backend!, host: hostCheck.host, auth, values, ...(custom ? { custom: draft.custom, customName: draft.customName } : {}) };
    const providerExists = !!(await api.httpProvider(pid).catch(() => undefined));
    confirmWarning({
      title: providerExists ? `Update the ${vendor!.name} connection` : `Connect to ${vendor!.name}`,
      confirmButtonText: providerExists ? 'Update' : 'Connect',
      content: (
        <div className="stack-sm">
          <Text variant="body-sm-normal">The app will make these changes in Cribl Search:</Text>
          <ul>{describeVendorConnect(conn, providerExists, ids).map((l) => <li key={l}><Text variant="body-sm-normal">{l}</Text></li>)}</ul>
        </div>
      ),
      onConfirm: async () => {
        try {
          await api.saveHttpProvider(vendorProviderBody(conn), providerExists);
          for (const d of vendorDatasetBodies(conn)) if (!ids.includes(d.id)) await api.createHttpDataset(d);
          if (saveChoice.save) {
            const keep = Object.fromEntries(auth.fields.filter((f) => values[f.key]).map((f) => [f.key, values[f.key]]));
            await saved.save({ name: saveChoice.name.trim() || `${vendor!.name} ${new URL(hostCheck.host!).host}`, tool: custom ? `custom:${draft.customName}` : vendor!.id, method: auth.id, values: keep, host: new URL(hostCheck.host!).host })
              .catch((e: unknown) => setConnectError(`Connected, but the sign-in wasn't saved: ${e instanceof Error ? e.message : String(e)}`));
            setSaveChoice({ save: false, name: '' });
          }
          setHost(new URL(hostCheck.host!).host);
          setEditing(false);
          setValues({});
          await onDatasetsChanged?.();
        } catch (e) {
          setConnectError(`Cribl didn't accept the connection: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    });
  }

  const field = (f: Field, value: string, onSet: (v: string) => void, err?: string) => {
    const help = err ?? f.help;
    if (f.options) {
      return <SelectField key={f.key} label={f.label} required items={f.options} value={value || null} onChange={(k: Key | null) => onSet(k ? String(k) : '')} {...(help ? { helperText: help } : {})} />;
    }
    const common = { label: f.label, value, onChange: onSet, ...(help ? { helperText: help } : {}), ...(err ? { appearance: 'danger' as const } : {}) };
    return f.secret ? <PasswordField key={f.key} {...common} /> : <TextField key={f.key} {...common} {...(f.placeholder ? { placeholder: f.placeholder } : {})} />;
  };

  // ---- what to copy ------------------------------------------------------------------------------
  const streamItems = vendor.backends.flatMap((b) => b.streams.map((s) => ({ id: `${b.id}:${s.id}`, label: vendor.backends.length > 1 ? `${b.label}: ${s.label}` : s.label, description: SIGNAL_LABEL[s.signal] })));
  const endpoints = hostCheck.host || host ? backendEndpoints(backend, hostCheck.host ?? `https://${host}`, custom ? draft.custom : undefined) : [];

  const connectForm = (
    <div className="stack-sm">
      {field(backend.host, hostText, setHostText, tried ? hostCheck.error : undefined)}
      <SavedSignInPicker list={saved.list} methodLabel={(m) => backend.auth.find((a) => a.id === m)?.label ?? m}
        onPick={(c) => { if (backend.auth.some((a) => a.id === c.method)) setAuthId(c.method); setValues({ ...c.values }); }} />
      {backend.auth.length > 1 && (
        <>
          <Text variant="body-sm-semibold">Sign in with</Text>
          <RadioGroup name={`${vendor.id}-auth`} aria-label="Sign in with" value={auth.id} onChange={(e) => { setAuthId(e.target.value); setValues({}); }}>
            {backend.auth.map((a) => <Radio key={a.id} value={a.id}>{a.label}</Radio>)}
          </RadioGroup>
        </>
      )}
      {auth.fields.map((f) => field(f, values[f.key] ?? '', (v) => setValues((o) => ({ ...o, [f.key]: v })), tried && f.check && !(f.optional && !values[f.key]) ? f.check(values[f.key] ?? '') : undefined))}
      {auth.fields.length > 0 && <SaveSignInOption value={saveChoice} onChange={(v) => setSaveChoice(v.save && !v.name ? { ...v, name: `${vendor.name}${hostCheck.host ? ` ${new URL(hostCheck.host).host}` : ''}` } : v)} />}
      <div className="row">
        <Button variant="primary" onClick={() => void connect()}>{hasConnection ? 'Update connection' : 'Connect'}</Button>
        {hasConnection && <Button variant="secondary" onClick={() => setEditing(false)}>Cancel</Button>}
      </div>
      {tried && customErr && <Alert layout="inline" appearance="danger">{customErr}</Alert>}
      {connectError && <Alert layout="inline" appearance="danger">{connectError}</Alert>}
    </div>
  );

  const customForm = custom && (
    <div className="stack-sm">
      <TextField label="Connection name" value={draft.customName} onChange={(v) => set({ customName: v })} helperText={`The provider is ${providerId(vendor, backend, draft.customName)}. One per API.`} />
      <div className="field-pair">
        <SelectField label="Method" items={[{ id: 'GET', label: 'GET' }, { id: 'POST_JSON', label: 'POST with a JSON body' }, { id: 'POST_FORM', label: 'POST with a form body' }]} value={draft.custom.method}
          onChange={(k: Key | null) => set({ custom: { ...draft.custom, method: (k ?? 'GET') as CustomEndpoint['method'] } })} />
        <TextField label="Endpoint path" value={draft.custom.url} onChange={(v) => set({ custom: { ...draft.custom, url: v } })} placeholder="/v1/events?from=${startTime}&to=${endTime}" helperText="After the base URL. ${startTime}, ${endTime} and ${query} are filled per chunk." />
      </div>
      {draft.custom.method !== 'GET' && (
        <TextArea label="Body" autoSize={{ minRows: 3, maxRows: 10 }} value={draft.custom.body ?? ''} onChange={(v) => set({ custom: { ...draft.custom, body: v } })}
          placeholder={draft.custom.method === 'POST_JSON' ? '{"query": "${query}", "from": "${startTime}", "to": "${endTime}", "limit": 1000}' : 'q=${query}&from=${startTime}&to=${endTime}'}
          helperText={draft.custom.method === 'POST_JSON' ? 'JSON. Put text values in quotes: "${query}".' : 'name=value pairs joined with &.'} />
      )}
      <div className="field-pair">
        <TextField label="Where the events are (data field)" value={draft.custom.dataField} onChange={(v) => set({ custom: { ...draft.custom, dataField: v } })} placeholder="data.items" helperText="The JSON path of the array of events in the response. Empty: the whole response is one event." />
        <SelectField label="Time format the API takes" value={draft.custom.time} items={[{ id: 'iso', label: 'ISO 8601 (2026-12-01T10:00:00Z)' }, { id: 'ms', label: 'ISO with milliseconds' }, { id: 'epoch', label: 'Unix seconds' }, { id: 'epoch_ms', label: 'Unix milliseconds' }, { id: 'epoch_us', label: 'Unix microseconds' }]}
          onChange={(k: Key | null) => set({ custom: { ...draft.custom, time: (k ?? 'iso') as CustomEndpoint['time'] } })} />
      </div>
      <div className="field-pair">
        <TextField label="Event time field (optional)" value={draft.custom.timeField ?? ''} onChange={(v) => set({ custom: { ...draft.custom, timeField: v } })} placeholder="timestamp" helperText="Each event's own time (epoch in any unit, or ISO). Empty: events get their chunk's time." />
        <NumberField label="Most events per call (optional)" min={0} value={draft.custom.limit ?? 0} onChange={(v) => set({ custom: { ...draft.custom, limit: Number.isFinite(v) && v > 0 ? Math.round(v) : undefined } })} helperText="When the API caps a call and can't page: chunks that reach it are split." />
      </div>
    </div>
  );

  return (
    <div className="panel stack-md">
      <HelpHeading help={`Copy data out of ${goal === 'api' ? 'another tool' : vendor.name} chunk by chunk. The app reads it through its API with a Generic HTTP API provider it sets up for you, and writes each chunk to the destination you pick in step 4.`}>
        {`Migrate from ${goal === 'api' ? 'another tool' : vendor.name}`}
      </HelpHeading>

      {goal === 'api' && (
        <SelectField label="Tool" required items={GENERIC.map((v) => ({ id: v.id, label: v.name, description: v.description }))} value={draft.vendor}
          onChange={(k: Key | null) => { const v = vendorById(String(k)); if (v) set({ vendor: v.id, backend: v.backends[0].id, stream: v.backends[0].streams[0]?.id ?? 'events', query: '', params: {} }); }}
          helperText="Not listed? Choose Another API (custom) and describe the endpoint." />
      )}

      {streamItems.length > 1 && (
        <SelectField label="What to copy" required items={streamItems} value={`${backend.id}:${stream?.id}`}
          onChange={(k: Key | null) => { const [b, s] = String(k).split(':'); set({ backend: b, stream: s, query: '', params: {} }); }} />
      )}

      <div className="stack-sm">
        <Text variant="body-md-semibold">{`1. Connect to ${vendor.backends.length > 1 ? backend.label.replace(/ \(.*\)$/, '') : vendor.name}`}</Text>
        {customForm}
        {hasConnection && !editing ? (
          <Alert layout="inline" appearance="success">
            {`Connected to ${host ?? vendor.name} (${pid}). `}
            <Button variant="tertiary" size="sm" onClick={() => setEditing(true)}>Change</Button>
          </Alert>
        ) : (
          <>
            <Text variant="body-sm-normal" color="subtle">{`Give the address and a way to sign in. The app sets up the Cribl Search connection (you confirm first); you do this once${vendor.backends.length > 1 ? ' for each part' : ''}.`}</Text>
            {connectForm}
          </>
        )}
      </div>

      {stream && (
        <div className="stack-sm">
          <Text variant="body-md-semibold">2. What to copy</Text>
          {stream.query
            ? <Text variant="body-sm-normal" color="subtle">{`Type the ${stream.query.label.toLowerCase()} in the Search box below (Simple). ${stream.query.help}`}</Text>
            : <Text variant="body-sm-normal" color="subtle">This kind of data takes no query: each chunk copies everything in its window.</Text>}
          {(stream.params ?? []).map((p) => {
            const v = draft.params[p.key] ?? p.default ?? '';
            const err = showErrors ? (!v.trim() && !p.optional ? `Enter the ${p.label.toLowerCase()}.` : v.trim() && p.check ? p.check(v) : undefined) : undefined;
            return field(p, v, (x) => set({ params: { ...draft.params, [p.key]: x } }), err);
          })}
          <Text variant="body-sm-normal" color="subtle">{stream.note}{stream.limit && !stream.async ? ' Chunks are sized under that, and a chunk that reaches it is flagged and split where that is safe.' : ''}</Text>
        </div>
      )}

      <Text variant="body-sm-normal" color="subtle">Where the copy lands: you choose that in step 4, Delivery and checks (Export to a Lake dataset is selected for you).</Text>

      {endpoints.length > 0 && (
        <Collapse title={`Advanced: how the app reads ${vendor.name}`} headingLevel={3}>
          <div className="stack-sm">
            <Text variant="body-sm-normal">{`The provider ${pid} has these endpoints, one dataset each (${pid}_<name>):`}</Text>
            {endpoints.map((e) => (
              <div key={e.name} className="stack-xs">
                <Text variant="body-sm-semibold">{`${e.name}: ${e.method === 'GET' ? 'GET' : 'POST with Body'}`}</Text>
                <pre className="mono log-detail">{`URL: ${e.url}${e.body ? `\nBody: ${e.body}` : ''}\nData field: ${e.dataField || '(empty)'}`}</pre>
              </div>
            ))}
            <Text variant="body-sm-normal" color="subtle">The query passes your text and each chunk&apos;s window as arguments (query, startTime, endTime). Header values are JavaScript expressions in Cribl, so the app writes them quoted.</Text>
          </div>
        </Collapse>
      )}
    </div>
  );
}
