// Migrate from Splunk (New run, Data step). Three plain steps: where the data is, Connect to Splunk
// (the app creates its own Generic HTTP provider and datasets, shared/splunkSetup.ts) and what to copy
// (indexes from Splunk's own list). How Splunk is read and hand-made datasets are under Advanced.
// The page turns the draft into the run's query and RunConfig.splunk (shared/splunk.ts).
import { Alert, Button, Checkbox, Collapse, NumberField, PasswordField, Radio, RadioGroup, SelectField, Text, TextField, type Key } from '@capra/core';
import { useEffect, useMemo, useState } from 'react';
import type { SearchDataset } from '../../shared/api';
import { datasetSource } from '../../shared/datasetKinds';
import { HTTP_DATASET_TYPE, kqlString } from '../../shared/query';
import { SPLUNK_ONESHOT_LIMIT, SPLUNK_PAGE_DEFAULT, SPLUNK_PAGE_MAX, splunkRecipe, splunkRunQuery, type SplunkConfig } from '../../shared/splunk';
import {
  INDEXES_QUERY, SPLUNK_DATASET_PREFIX, SPLUNK_PROVIDER_ID, SPLUNK_ROLES, authProblem, connectedConfig, connectionHost, describeConnect, indexSpan,
  normalizeHost, parseIndexes, splFromPicks, splunkDatasetBody, splunkDatasetId, splunkProviderBody, type SplunkAuth, type SplunkIndex,
} from '../../shared/splunkSetup';
import { api } from '../lib/clients';
import { confirmWarning } from '../lib/confirm';
import { SaveSignInOption, SavedSignInPicker, useSavedSignIns, type SaveChoice } from './SavedSignIns';
import { HelpHeading } from './HelpTip';

export type SplunkSource = 'oneshot' | 'paged' | 'archive';

export interface SplunkDraft {
  source: SplunkSource;
  /** What to copy, picked: indexes, sourcetype, a filter. Or the SPL itself (ownSpl). */
  indexes: string[];
  sourcetype: string;
  filter: string;
  ownSpl: boolean;
  spl: string;
  /** The app's connection exists (its datasets are in Cribl). */
  connected: boolean;
  /** Advanced: the user's own Generic HTTP datasets instead of the app's connection. */
  ownDatasets: boolean;
  dataset: string;
  statusDataset: string;
  resultsDataset: string;
  pageSize: number;
  archiveDataset: string;
  archiveIndex: string;
}

export function draftFromConfig(c?: SplunkConfig): SplunkDraft {
  const own = !!c && !c.dataset.startsWith(SPLUNK_DATASET_PREFIX);
  return {
    source: c?.mode ?? 'oneshot',
    indexes: [],
    sourcetype: '',
    filter: '',
    ownSpl: !!c?.spl,
    spl: c?.spl ?? '',
    connected: false,
    ownDatasets: own,
    dataset: own ? c!.dataset : '',
    statusDataset: own ? c!.statusDataset ?? '' : '',
    resultsDataset: own ? c!.resultsDataset ?? '' : '',
    pageSize: c?.pageSize ?? SPLUNK_PAGE_DEFAULT,
    archiveDataset: '',
    archiveIndex: '',
  };
}

/** The SPL the run passes to Splunk. */
export const draftSpl = (d: SplunkDraft): string => (d.ownSpl ? d.spl : splFromPicks(d));

/** The run's Splunk settings (none for an archive: that is an ordinary dataset). */
export function draftToConfig(d: SplunkDraft): SplunkConfig | undefined {
  if (d.source === 'archive') return undefined;
  const spl = draftSpl(d);
  if (!d.ownDatasets) {
    const c = connectedConfig(d.source, spl, d.source === 'paged' ? d.pageSize || SPLUNK_PAGE_DEFAULT : undefined);
    // Not connected yet: no datasets, so setup says "Connect to Splunk".
    return d.connected ? c : { ...c, dataset: '', ...(d.source === 'paged' ? { resultsDataset: '', statusDataset: undefined } : {}) };
  }
  return {
    mode: d.source,
    spl,
    dataset: d.dataset,
    ...(d.source === 'paged'
      ? { resultsDataset: d.resultsDataset, ...(d.statusDataset ? { statusDataset: d.statusDataset } : {}), pageSize: d.pageSize || SPLUNK_PAGE_DEFAULT }
      : {}),
  };
}

/** The run's query for the draft, or undefined while there's nothing to read yet. */
export function draftQuery(d: SplunkDraft): string | undefined {
  if (d.source === 'archive') {
    if (!d.archiveDataset) return undefined;
    const idx = d.archiveIndex.trim();
    return `dataset=${kqlString(d.archiveDataset)}${idx ? ` | where index == ${kqlString(idx)}` : ''}`;
  }
  const c = draftToConfig(d)!;
  if (!(d.source === 'paged' ? c.resultsDataset : c.dataset)) return undefined;
  return splunkRunQuery(c);
}

interface Props {
  draft: SplunkDraft;
  onChange: (d: SplunkDraft) => void;
  datasets?: SearchDataset[];
  showErrors?: boolean;
  /** Reload the Search datasets after Connect created some. */
  onDatasetsChanged?: () => Promise<unknown> | void;
  /** Set the run's time range to the picked indexes' span (epoch seconds). */
  onUseRange?: (earliest: number, latest: number) => void;
}

const fmtCount = (n?: number) => (n === undefined ? '' : `${n.toLocaleString('en-US')} events`);
const fmtDay = (s?: number) => (s === undefined ? '?' : new Date(s * 1000).toISOString().slice(0, 10));

export default function SplunkPanel({ draft, onChange, datasets, showErrors, onDatasetsChanged, onUseRange }: Props) {
  const set = (p: Partial<SplunkDraft>) => onChange({ ...draft, ...p });
  const where = draft.source === 'archive' ? 'archive' : 'search-head';

  // ---- the connection ----------------------------------------------------------------------------
  const appDatasets = useMemo(() => (datasets ?? []).filter((d) => d.id.startsWith(SPLUNK_DATASET_PREFIX)).map((d) => d.id), [datasets]);
  const hasConnection = appDatasets.includes(splunkDatasetId('oneshot'));
  const [host, setHost] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [hostText, setHostText] = useState('');
  const [authKind, setAuthKind] = useState<'token' | 'basic'>('token');
  const [token, setToken] = useState('');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [connectError, setConnectError] = useState<string>();
  const [tried, setTried] = useState(false);
  const saved = useSavedSignIns('splunk');
  const [saveChoice, setSaveChoice] = useState<SaveChoice>({ save: false, name: '' });

  useEffect(() => {
    if (!hasConnection) return;
    if (!draft.connected) set({ connected: true });
    api.httpProvider(SPLUNK_PROVIDER_ID).then((p) => setHost(connectionHost(p)), () => setHost(undefined));
  }, [hasConnection]); // eslint-disable-line react-hooks/exhaustive-deps

  const auth: SplunkAuth = authKind === 'token' ? { kind: 'token', token } : { kind: 'basic', user, password };
  const hostCheck = normalizeHost(hostText);
  const authErr = authProblem(auth);

  async function connect() {
    setTried(true);
    setConnectError(undefined);
    if (!hostCheck.host || authErr) return;
    const h = hostCheck.host;
    const providerExists = !!(await api.httpProvider(SPLUNK_PROVIDER_ID).catch(() => undefined));
    confirmWarning({
      title: providerExists ? 'Update the Splunk connection' : 'Connect to Splunk',
      confirmButtonText: providerExists ? 'Update' : 'Connect',
      content: (
        <div className="stack-sm">
          <Text variant="body-sm-normal">The app will make these changes in Cribl Search:</Text>
          <ul>{describeConnect(h, providerExists, appDatasets).map((l) => <li key={l}><Text variant="body-sm-normal">{l}</Text></li>)}</ul>
        </div>
      ),
      onConfirm: async () => {
        try {
          await api.saveHttpProvider(splunkProviderBody(h, auth), providerExists);
          for (const role of SPLUNK_ROLES) if (!appDatasets.includes(splunkDatasetId(role))) await api.createHttpDataset(splunkDatasetBody(role, h));
          if (saveChoice.save) {
            await saved.save({ name: saveChoice.name.trim() || `Splunk ${new URL(h).host}`, tool: 'splunk', method: authKind, values: authKind === 'token' ? { token: token.trim() } : { user, password }, host: new URL(h).host })
              .catch((e: unknown) => setConnectError(`Connected, but the sign-in wasn't saved: ${e instanceof Error ? e.message : String(e)}`));
            setSaveChoice({ save: false, name: '' });
          }
          setHost(h);
          setEditing(false);
          setToken('');
          setPassword('');
          set({ connected: true, ownDatasets: false });
          await onDatasetsChanged?.();
          void loadIndexes();
        } catch (e) {
          setConnectError(`Cribl didn't accept the connection: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    });
  }

  // ---- the index list ----------------------------------------------------------------------------
  const [indexes, setIndexes] = useState<{ loading?: boolean; list?: SplunkIndex[]; error?: string }>({});
  async function loadIndexes() {
    setIndexes({ loading: true });
    const now = Math.floor(Date.now() / 1000);
    try {
      const r = await api.runAndWait(INDEXES_QUERY, now - 3600, now, 1000, 120_000);
      const list = parseIndexes(r.rows).filter((i) => !i.disabled);
      setIndexes({ list, ...(list.length ? {} : { error: 'Splunk answered, but listed no indexes this sign-in can search.' }) });
    } catch (e) {
      setIndexes({ error: e instanceof Error ? e.message : String(e) });
    }
  }
  useEffect(() => {
    if (draft.connected && !draft.ownDatasets && where === 'search-head' && !indexes.list && !indexes.loading && !indexes.error) void loadIndexes();
  }, [draft.connected, draft.ownDatasets, where]); // eslint-disable-line react-hooks/exhaustive-deps

  const [showInternal, setShowInternal] = useState(false);
  const indexItems = (indexes.list ?? [])
    .filter((i) => showInternal || !i.internal || draft.indexes.includes(i.name))
    .map((i) => ({ id: i.name, label: i.name, description: [fmtCount(i.events), i.earliest !== undefined ? `${fmtDay(i.earliest)} to ${fmtDay(i.latest)}` : ''].filter(Boolean).join(', ') }));
  // Indexes typed before the list loaded (or from Run again) stay pickable.
  for (const n of draft.indexes) if (!indexItems.some((i) => i.id === n)) indexItems.push({ id: n, label: n, description: '' });
  const span = indexes.list ? indexSpan(indexes.list, draft.indexes) : undefined;

  // ---- own datasets (Advanced) -------------------------------------------------------------------
  const http = useMemo(() => (datasets ?? []).filter((d) => d.type === HTTP_DATASET_TYPE).map((d) => ({ id: d.id, label: d.id, description: datasetSource(d) })), [datasets]);
  const others = useMemo(() => (datasets ?? []).filter((d) => d.type !== HTTP_DATASET_TYPE && !d.lakehouse).map((d) => ({ id: d.id, label: d.id, description: datasetSource(d) })), [datasets]);
  const pick = (label: string, value: string, key: keyof SplunkDraft, items: Array<{ id: string; label: string; description?: string }>, helperText: string, required = true) => (
    <SelectField
      label={label}
      required={required}
      canSearch
      items={required ? items : [{ id: '', label: 'None' }, ...items]}
      value={value || (required ? null : '')}
      onChange={(k: Key | null) => set({ [key]: k ? String(k) : '' } as Partial<SplunkDraft>)}
      placeholder={datasets ? (items.length ? 'Choose a dataset' : 'None yet') : 'Loading datasets…'}
      helperText={helperText}
      {...(showErrors && required && !value ? { appearance: 'danger' as const } : {})}
    />
  );
  const recipe = splunkRecipe(host).filter((r) => (draft.source === 'paged' ? r.mode !== 'oneshot' : r.mode === 'oneshot'));

  const connectForm = (
    <div className="stack-sm">
      <TextField
        label="Search head"
        required
        value={hostText}
        onChange={setHostText}
        placeholder="splunk.example.com"
        helperText={tried && hostCheck.error ? hostCheck.error : 'Its address as Cribl Cloud reaches it over the internet. Port 8089 (Splunk\'s REST API) unless you add another, like splunk.example.com:8090.'}
        appearance={tried && hostCheck.error ? 'danger' : 'default'}
      />
      <SavedSignInPicker list={saved.list} methodLabel={(m) => (m === 'token' ? 'Splunk token' : 'User and password')}
        onPick={(c) => { setAuthKind(c.method === 'basic' ? 'basic' : 'token'); setToken(c.values.token ?? ''); setUser(c.values.user ?? ''); setPassword(c.values.password ?? ''); }} />
      <Text variant="body-sm-semibold">Sign in with</Text>
      <RadioGroup name="splunk-auth" aria-label="Sign in with" value={authKind} onChange={(e) => setAuthKind(e.target.value as 'token' | 'basic')}>
        <Radio value="token">A Splunk token</Radio>
        <Radio value="basic">A user and password</Radio>
      </RadioGroup>
      {authKind === 'token' ? (
        <PasswordField label="Splunk token" value={token} onChange={setToken} helperText={tried && authErr ? authErr : 'In Splunk Web: Settings › Tokens › New Token. Its role must be able to search the indexes you copy.'} />
      ) : (
        <div className="field-pair">
          <TextField label="User" value={user} onChange={setUser} />
          <PasswordField label="Password" value={password} onChange={setPassword} helperText={tried && authErr ? authErr : undefined} />
        </div>
      )}
      <SaveSignInOption value={saveChoice} onChange={(v) => setSaveChoice(v.save && !v.name ? { ...v, name: hostCheck.host ? `Splunk ${new URL(hostCheck.host).host}` : 'Splunk' } : v)} />
      <div className="row">
        <Button variant="primary" onClick={() => void connect()}>{hasConnection ? 'Update connection' : 'Connect'}</Button>
        {hasConnection && <Button variant="secondary" onClick={() => setEditing(false)}>Cancel</Button>}
      </div>
      {connectError && <Alert layout="inline" appearance="danger">{connectError}</Alert>}
    </div>
  );

  return (
    <div className="panel stack-md">
      <HelpHeading help="Copy Splunk data chunk by chunk. The app reads Splunk through its REST API and writes each chunk to the destination you pick in step 4.">Migrate from Splunk</HelpHeading>

      <Text variant="body-sm-semibold">Where is the data?</Text>
      <RadioGroup
        name="splunk-where"
        aria-label="Where is the data?"
        value={where}
        onChange={(e) => set({ source: e.target.value === 'archive' ? 'archive' : draft.source === 'archive' ? 'oneshot' : draft.source })}
      >
        <Radio value="search-head">In Splunk: hot, warm or cold buckets, or DDAA (restored)</Radio>
        <Radio value="archive">Archived to S3: DDSS or SmartStore buckets</Radio>
      </RadioGroup>

      {where === 'archive' ? (
        <>
          <Text variant="body-sm-normal" color="subtle">Read straight from the buckets with an S3 dataset that uses the Splunk partitioning type. Splunk isn&apos;t involved.</Text>
          {pick('Archive dataset', draft.archiveDataset, 'archiveDataset', others, 'The S3 (or Azure Blob) dataset over the archived buckets, with the DDSS or SmartStore partitioning type.')}
          <TextField label="Index (optional)" value={draft.archiveIndex} onChange={(v) => set({ archiveIndex: v })} placeholder="fw" helperText="Only this Splunk index. Leave empty for every index in the dataset." />
        </>
      ) : (
        <>
          <div className="stack-sm">
            <Text variant="body-md-semibold">1. Connect to Splunk</Text>
            {draft.ownDatasets ? (
              <Text variant="body-sm-normal" color="subtle">Using your own Generic HTTP datasets (Advanced, below).</Text>
            ) : hasConnection && !editing ? (
              <Alert layout="inline" appearance="success">
                {`Connected to ${host ?? 'your Splunk search head'}. `}
                <Button variant="tertiary" size="sm" onClick={() => setEditing(true)}>Change</Button>
              </Alert>
            ) : (
              <>
                <Text variant="body-sm-normal" color="subtle">Give your search head and a way to sign in. The app sets up the Cribl Search connection for it (you confirm first); you do this once.</Text>
                {connectForm}
              </>
            )}
          </div>

          <div className="stack-sm">
            <Text variant="body-md-semibold">2. What to copy</Text>
            {!draft.ownSpl ? (
              <>
                <SelectField
                  label="Indexes"
                  required
                  selectionMode="multiple"
                  canSearch
                  showSelectAllButton={false}
                  items={indexItems}
                  value={draft.indexes}
                  onChange={(keys: Set<Key>) => set({ indexes: [...keys].map(String) })}
                  placeholder={!draft.connected && !draft.ownDatasets ? 'Connect to Splunk first' : indexes.loading ? 'Reading Splunk\'s indexes…' : indexItems.length ? 'Choose one or more indexes' : 'No indexes listed'}
                  helperText="From Splunk's own list, with how many events each holds and their dates."
                  {...(showErrors && !draft.indexes.length ? { appearance: 'danger' as const } : {})}
                />
                {indexes.error && (
                  <Alert layout="inline" appearance="warning">
                    {`Couldn't list Splunk's indexes: ${indexes.error} Check that Cribl Cloud can reach the search head on its port and the sign-in is right (Change, above). `}
                    <Button variant="tertiary" size="sm" onClick={() => void loadIndexes()}>Try again</Button>
                  </Alert>
                )}
                <div className="row">
                  {indexes.list && <Checkbox checked={showInternal} onChange={(e) => setShowInternal(e.target.checked)}>Show internal indexes (_internal, _audit…)</Checkbox>}
                  {draft.connected && !indexes.loading && <Button variant="secondary" size="sm" onClick={() => void loadIndexes()}>Reload indexes</Button>}
                  {span && onUseRange && (
                    <Button variant="secondary" size="sm" onClick={() => onUseRange(span.earliest, span.latest)}>{`Use their full range (${fmtDay(span.earliest)} to ${fmtDay(span.latest)})`}</Button>
                  )}
                </div>
                <div className="field-pair">
                  <TextField label="Sourcetype (optional)" value={draft.sourcetype} onChange={(v) => set({ sourcetype: v })} placeholder="pan:traffic" />
                  <TextField label="Narrow it down (optional)" value={draft.filter} onChange={(v) => set({ filter: v })} placeholder="host=fw01 action=blocked" helperText="More Splunk search terms." />
                </div>
                <Text variant="body-sm-normal" color="subtle">{draft.indexes.length > 0 ? `These fill the Splunk search in the Search box below: ${draftSpl(draft)}. Edit it there for any other SPL.` : 'Or type any Splunk search (SPL) in the Search box below.'}</Text>
              </>
            ) : (
              <>
                <Text variant="body-sm-normal" color="subtle">You are writing the Splunk search yourself, in the Search box below (Simple).</Text>
                <Button variant="tertiary" size="sm" onClick={() => set({ ownSpl: false })}>Pick indexes instead</Button>
              </>
            )}
          </div>

          <Text variant="body-sm-normal" color="subtle">Where the copy lands: you choose that in step 4, Delivery and checks (Export to a Lake dataset is selected for you).</Text>

          <Collapse title="Advanced: how the app reads Splunk" headingLevel={3}>
            <div className="stack-sm">
              <Text variant="body-sm-semibold">Read each chunk with</Text>
              <RadioGroup name="splunk-mode" aria-label="Read each chunk with" value={draft.source} onChange={(e) => set({ source: e.target.value as SplunkSource })}>
                <Radio value="oneshot">{`One search call (simplest; at most ${SPLUNK_ONESHOT_LIMIT.toLocaleString('en-US')} events per chunk)`}</Radio>
                <Radio value="paged">A Splunk search job read in pages (large volumes, checked against Splunk&apos;s count)</Radio>
              </RadioGroup>
              <Text variant="body-sm-normal" color="subtle">
                {draft.source === 'oneshot'
                  ? 'Chunks are sized from Splunk\'s own count so each stays under the limit, and a chunk that reaches it is flagged and split where that is safe.'
                  : 'Each chunk starts a Splunk search job for its window, waits for it, and reads its results a page at a time; it is checked against the job\'s result count. Pick the chunk size yourself in step 2 (Recommended chunks can\'t measure this way).'}
              </Text>
              {draft.source === 'paged' && (
                <div className="field-pair">
                  <NumberField label="Events per page" min={1} max={SPLUNK_PAGE_MAX} value={draft.pageSize}
                    onChange={(v) => set({ pageSize: Number.isFinite(v) ? Math.max(1, Math.min(SPLUNK_PAGE_MAX, Math.round(v))) : SPLUNK_PAGE_DEFAULT })}
                    helperText={`At most ${SPLUNK_PAGE_MAX.toLocaleString('en-US')} (Splunk's maxresultrows).`} />
                </div>
              )}
              <Text variant="body-sm-normal" color="subtle">Splunk limits searches per role (srchJobsQuota), so keep parallel searches at a time (step 3) at or under it. Splunk Cloud: turn on REST API access and allow Cribl Cloud&apos;s addresses on port 8089.</Text>
              <Checkbox checked={draft.ownDatasets} onChange={(e) => set({ ownDatasets: e.target.checked })}>Use Generic HTTP datasets I set up myself</Checkbox>
              {draft.ownDatasets && (
                <div className="stack-sm">
                  {draft.source === 'oneshot'
                    ? pick('Splunk dataset', draft.dataset, 'dataset', http, 'The Generic HTTP API dataset that calls POST /services/search/jobs with exec_mode=oneshot.')
                    : (
                      <>
                        {pick('Job dataset', draft.dataset, 'dataset', http, 'Starts the search job: POST /services/search/jobs, returns its sid.')}
                        {pick('Status dataset (recommended)', draft.statusDataset, 'statusDataset', http, 'Reads the job\'s status (isDone, resultCount). Without it, use exec_mode=blocking on the job dataset; Verify counts is then off.', false)}
                        {pick('Results dataset', draft.resultsDataset, 'resultsDataset', http, 'Reads one page: GET /services/search/v2/jobs/${sid}/results with offset and count.')}
                      </>
                    )}
                  <Text variant="body-sm-normal">Create these endpoints on a Generic HTTP API provider (Data › Dataset Providers), with an Authorization header, then one dataset per endpoint:</Text>
                  {recipe.map((r) => (
                    <div key={r.dataset} className="stack-xs">
                      <Text variant="body-sm-semibold">{`${r.dataset}: ${r.method}`}</Text>
                      <pre className="mono log-detail">{`URL: ${r.url}${r.body ? `\nPOST body: ${r.body}` : ''}\nData field: ${r.dataField || '(empty)'}`}</pre>
                      <Text variant="body-sm-normal" color="subtle">{r.note}</Text>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Collapse>
        </>
      )}
    </div>
  );
}
