import {
  Alert,
  Breadcrumb,
  Breadcrumbs,
  Button,
  Card,
  Checkbox,
  EmptyState,
  NumberField,
  PageHeader,
  Pill,
  SelectField,
  TabNav,
  Table,
  Text,
  Toast,
  defineColumns,
  type Key,
} from '@capra/core';
import { Lakehouse, PartitionOutlined, Play, Plus, Reload, Robot, Search, Trash } from '@capra/icons';
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import type { DatasetIntelligence } from '../../shared/api';
import { kqlString } from '../../shared/query';
import { partitionAdvice } from '../../shared/partitions';
import { repartitionState } from '../lib/templates';
import { ADDITIVE, profileFields, sampleQuery, withSummarize, type AggFn, type Aggregation, type FieldProfile } from '../../shared/schema';
import { Metric } from '../components/common';
import { useDatasetDelete } from '../components/DeleteDatasetModal';
import QueryPanel, { type QueryRange } from '../components/QueryPanel';
import { exampleSearches } from '../../shared/examples';
import { api } from '../lib/clients';
import { fmtNum } from '../lib/format';
import { usePolled } from '../lib/hooks';
import { kindOf, migrateState } from './ExplorePage';
import HelpTip, { HelpHeading } from '../components/HelpTip';
import { confirmDanger } from '../lib/confirm';

const WINDOWS = [
  { id: '3600', label: 'Last hour' },
  { id: '86400', label: 'Last 24 hours' },
  { id: '604800', label: 'Last 7 days' },
];

const BINS = [
  { id: '0', label: 'No time grouping' },
  { id: '60', label: 'Per minute' },
  { id: '300', label: 'Per 5 minutes' },
  { id: '3600', label: 'Per hour' },
  { id: '86400', label: 'Per day' },
];

const FNS: { id: AggFn; label: string }[] = [
  { id: 'sum', label: 'Sum' },
  { id: 'avg', label: 'Average' },
  { id: 'min', label: 'Minimum' },
  { id: 'max', label: 'Maximum' },
  { id: 'dcount', label: 'Distinct count' },
];

const nowSec = () => Math.floor(Date.now() / 1000);

type FieldRow = { id: string; name: string; type: string; coverage: string; distinct: string; role: string; top: string };

const fieldColumns = defineColumns<FieldRow>([
  { id: 'name', label: 'Field', allowsHiding: false },
  { id: 'type', label: 'Type' },
  { id: 'coverage', label: 'Present in' },
  { id: 'distinct', label: 'Distinct values' },
  { id: 'role', label: 'Good for', render: (v) => (v === '—' ? '—' : <Pill variant="muted" appearance={v === 'Measure' ? 'info' : 'default'}>{String(v)}</Pill>) },
  { id: 'top', label: 'Top values' },
]);

interface Sample {
  fields: FieldProfile[];
  events: number;
  windowSec: number;
}

export default function DatasetDetailPage() {
  const id = decodeURIComponent(useParams().id ?? '');
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const tab = pathname.endsWith('/summarize') ? 'summarize' : pathname.endsWith('/intelligence') ? 'intelligence' : pathname.endsWith('/search') ? 'search' : 'fields';
  const base = `/explore/${encodeURIComponent(id)}`;

  const { data: datasets } = usePolled(() => api.searchDatasets(), 120_000);
  const ds = datasets?.find((d) => d.id === id);
  const parts = ds ? partitionAdvice(ds) : undefined;
  const del = useDatasetDelete(() => navigate('/explore'));
  const deletable = ds ? del.check(ds) : undefined;

  const [windowSec, setWindowSec] = useState(86_400);
  const [sampleSize, setSampleSize] = useState(1_000);
  const [sample, setSample] = useState<Sample>();
  const [sampling, setSampling] = useState(false);
  const [sampleError, setSampleError] = useState<string>();

  async function loadSample() {
    setSampling(true);
    setSampleError(undefined);
    try {
      const e = nowSec();
      const res = await api.runAndWait(sampleQuery(id, sampleSize), e - windowSec, e, sampleSize);
      setSample({ fields: profileFields(res.rows), events: res.rows.length, windowSec });
    } catch (err) {
      setSampleError(err instanceof Error ? err.message : String(err));
    } finally {
      setSampling(false);
    }
  }

  // Sample once on open so the Fields and Summarize tabs have something to show.
  useEffect(() => {
    if (id) void loadSample();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const tabs = [
    { key: 'fields', name: sample ? `Fields (${sample.fields.length})` : 'Fields', href: base },
    { key: 'search', name: 'Search', href: `${base}/search` },
    { key: 'summarize', name: 'Summarize', href: `${base}/summarize` },
    { key: 'intelligence', name: 'Dataset Intelligence', href: `${base}/intelligence` },
  ];

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb href="/explore">Datasets</Breadcrumb><Breadcrumb>{id}</Breadcrumb></Breadcrumbs>}
        actions={
          <div className="row">
            <HelpTip placement="bottom" label="this dataset" text="Fields are inferred from a sample of recent events. Summarize builds a summary, Search runs queries, and Dataset Intelligence has Cribl AI describe the dataset." />
            <Button variant="secondary" leadingIcon={Plus} onClick={() => navigate('/runs/new', { state: { query: `dataset=${kqlString(id)}`, name: `Search ${id}` } })}>
              New run on this dataset
            </Button>
            {ds && deletable?.ok && (
              <Button appearance="danger" variant="secondary" leadingIcon={Trash} onClick={() => del.ask(ds)}>Delete dataset</Button>
            )}
            {parts?.coarse && (
              <Button variant="primary" leadingIcon={PartitionOutlined} onClick={() => navigate('/runs/new', { state: repartitionState(id) })}>
                Re-partition by hour
              </Button>
            )}
            {ds?.migratable && (
              <Button variant={parts?.coarse ? 'secondary' : 'primary'} leadingIcon={Lakehouse} onClick={() => navigate('/runs/new', { state: migrateState(id) })}>
                Migrate to Lakehouse
              </Button>
            )}
          </div>
        }
        navigation={<TabNav aria-label="Dataset sections" activeKey={tab} items={tabs} />}
      />
      {del.modal}
      <div className="content">
        <div className="span-3"><Metric help="Where the dataset lives or what it calls: Lakehouse, Cribl Lake, Amazon S3, a Generic HTTP API, Snowflake and so on. Generic HTTP API datasets also name the provider they call." label="Kind" value={ds ? kindOf(ds) : '—'} hint={ds ? [ds.type, ds.type === 'api_http' && ds.provider ? `provider ${ds.provider}` : ''].filter(Boolean).join(' · ') : undefined} /></div>
        <div className="span-3"><Metric help="Fields seen in the sampled events. Change the sample window or size below." label="Fields found" value={sample ? fmtNum(sample.fields.length) : '—'} hint={sample ? `In ${fmtNum(sample.events)} sampled events` : undefined} /></div>
        <div className="span-3"><Metric help="A reference file Cribl AI writes so Search investigations can pick datasets and write queries." label="Dataset Intelligence" value={ds?.intelligenceEnabled === undefined ? 'Unknown' : ds.intelligenceEnabled ? 'On' : 'Off'} /></div>
        <div className="span-3"><Metric label="Description" value={ds?.description || '—'} /></div>
        {parts?.coarse && (
          <div className="span-12">
            <Alert appearance="warning" title={parts.summary}>
              {`A search over ${id} lists and reads a whole ${parts.layout?.timeUnit === 'none' ? 'path' : parts.layout?.timeUnit ?? 'day'} of objects, even for one hour. Re-partition by hour rewrites it into a Cribl Lake dataset partitioned by hour, with each event filed under its own time${parts.eventTime ? ` (from ${parts.eventTime.field})` : ''}. Later searches then read only the hours they ask for.`}
            </Alert>
          </div>
        )}
        {parts && !parts.coarse && parts.layout && (
          <div className="span-12"><Text variant="body-sm-normal" color="subtle">{parts.summary}</Text></div>
        )}

        {(tab === 'fields' || tab === 'summarize') && (
          <div className="span-12 panel row">
            <div className="grow">
              <SelectField label="Sample from" items={WINDOWS} value={String(windowSec)} onChange={(k: Key | null) => k && setWindowSec(Number(k))} />
            </div>
            <div className="grow">
              <NumberField label="Events to sample" min={10} max={10_000} value={sampleSize} onChange={(v) => setSampleSize(Number.isFinite(v) ? Math.min(10_000, Math.max(10, v)) : 1_000)} />
            </div>
            <Button leadingIcon={Reload} pending={sampling} onClick={() => void loadSample()}>Sample again</Button>
          </div>
        )}
        {(tab === 'fields' || tab === 'summarize') && sampleError && (
          <div className="span-12"><Alert appearance="danger" title="Could not sample the dataset">{sampleError}</Alert></div>
        )}

        {tab === 'fields' && <FieldsTab sample={sample} loading={sampling} />}
        {tab === 'summarize' && <SummarizeTab datasetId={id} sample={sample} />}
        {tab === 'intelligence' && <IntelligenceTab datasetId={id} />}
        {tab === 'search' && <SearchTab datasetId={id} sample={sample} sampling={sampling} />}
      </div>
    </>
  );
}

function FieldsTab({ sample, loading }: { sample?: Sample; loading: boolean }) {
  const rows: FieldRow[] = useMemo(
    () =>
      (sample?.fields ?? []).map((f) => ({
        id: f.name,
        name: f.name,
        type: f.types.join(', '),
        coverage: `${Math.round(f.coverage * 100)}%`,
        distinct: `${fmtNum(f.distinct)}${f.distinctCapped ? '+' : ''}`,
        role: f.role === 'measure' ? 'Measure' : f.role === 'dimension' ? 'Group by' : '—',
        top: f.top.length ? f.top.slice(0, 3).map((t) => `${t.value} (${fmtNum(t.count)})`).join(', ') : '—',
      })),
    [sample],
  );
  return (
    <>
      <div className="span-12">
        <Text variant="body-sm-normal" color="subtle">
          The schema is inferred from a sample of recent events, so rare fields may be missing. Fields marked Measure are numeric; Group by fields have few distinct values.
        </Text>
      </div>
      <div className="span-12">
        {!loading && sample && rows.length === 0 ? (
          <EmptyState illustration="EmptyFolder" title="No events in this window" description="Choose a longer window and sample again." />
        ) : (
          <Table aria-label="Fields" columns={fieldColumns} items={rows} isLoading={loading && !sample} visibleColumns={['name', 'type', 'coverage', 'distinct', 'role', 'top']} density="compact" />
        )}
      </div>
    </>
  );
}

function SummarizeTab({ datasetId, sample }: { datasetId: string; sample?: Sample }) {
  const navigate = useNavigate();
  const fields = sample?.fields ?? [];
  const dims = fields.filter((f) => f.role === 'dimension');
  const measures = fields.filter((f) => f.types[0] === 'number' && !f.name.startsWith('_'));

  const [count, setCount] = useState(true);
  const [aggs, setAggs] = useState<Aggregation[]>([]);
  const [by, setBy] = useState<string[]>([]);
  const [bin, setBin] = useState(0);
  const [preview, setPreview] = useState<{ rows: Record<string, unknown>[]; error?: string }>();
  const [running, setRunning] = useState(false);

  const allAggs: Aggregation[] = [...(count ? [{ fn: 'count' as AggFn }] : []), ...aggs.filter((a) => a.field)];
  let query = '';
  let buildError: string | undefined;
  try {
    query = allAggs.length ? withSummarize(`dataset=${kqlString(datasetId)}`, { aggregations: allAggs, by, timeBinSeconds: bin || undefined }) : '';
  } catch (e) {
    buildError = e instanceof Error ? e.message : String(e);
  }
  const nonAdditive = allAggs.filter((a) => !ADDITIVE.includes(a.fn));

  async function runPreview() {
    if (!query || !sample) return;
    setRunning(true);
    try {
      const e = nowSec();
      const res = await api.runAndWait(`${query} | limit 50`, e - sample.windowSec, e, 50);
      setPreview({ rows: res.rows });
    } catch (err) {
      setPreview({ rows: [], error: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(false);
    }
  }

  const toggleBy = (name: string, on: boolean) => setBy((p) => (on ? [...p, name] : p.filter((x) => x !== name)));

  return (
    <>
      <div className="span-6 panel stack-md">
        <HelpHeading help="The values to compute. Count, sum, minimum and maximum can be added up across chunks; averages and distinct counts can't.">Calculate</HelpHeading>
        <Checkbox checked={count} onChange={(e) => setCount(e.target.checked)}>Count of events</Checkbox>
        {aggs.map((a, i) => (
          <div className="row" key={i}>
            <div className="grow">
              <SelectField label="Function" items={FNS} value={a.fn} onChange={(k: Key | null) => k && setAggs(aggs.map((x, j) => (j === i ? { ...x, fn: k as AggFn } : x)))} />
            </div>
            <div className="grow">
              <SelectField label="Field" canSearch items={(a.fn === 'dcount' ? fields : measures).map((f) => ({ id: f.name, label: f.name }))} value={a.field ?? null}
                onChange={(k: Key | null) => setAggs(aggs.map((x, j) => (j === i ? { ...x, field: k ? String(k) : undefined } : x)))} placeholder="Choose a field" />
            </div>
            <Button variant="tertiary" leadingIcon={Trash} aria-label="Remove" onClick={() => setAggs(aggs.filter((_, j) => j !== i))}>Remove</Button>
          </div>
        ))}
        <div><Button size="sm" leadingIcon={Plus} disabled={!fields.length} onClick={() => setAggs([...aggs, { fn: measures.length ? 'sum' : 'dcount' }])}>Add a calculation</Button></div>
        <SelectField label="Group by time" items={BINS} value={String(bin)} onChange={(k: Key | null) => k !== null && setBin(Number(k))} />
      </div>

      <div className="span-6 panel stack-md">
        <HelpHeading help="Fields to split the summary by.">Group by</HelpHeading>
        {!dims.length && <Text variant="body-sm-normal" color="subtle">{sample ? 'No low-cardinality fields were found in the sample.' : 'Sampling the dataset…'}</Text>}
        <div className="stack-sm">
          {dims.map((f) => (
            <Checkbox key={f.name} checked={by.includes(f.name)} onChange={(e) => toggleBy(f.name, e.target.checked)}>
              {`${f.name} · ${fmtNum(f.distinct)} values${f.top[0] ? `, e.g. ${f.top[0].value}` : ''}`}
            </Checkbox>
          ))}
        </div>
      </div>

      <div className="span-12 panel stack-md">
        <HelpHeading help="The summarize query built from your choices. Preview it on the sample, or run it over a long range as a chunked run.">Query</HelpHeading>
        {buildError ? <Alert layout="inline" appearance="danger">{buildError}</Alert> : <div className="mono">{query || 'Choose at least one calculation.'}</div>}
        {nonAdditive.length > 0 && (
          <Alert layout="inline" appearance="warning">
            {`A chunked run summarizes each chunk separately. ${nonAdditive.map((a) => FNS.find((f) => f.id === a.fn)?.label).join(' and ')} can't be added up across chunks, so group by time no coarser than the chunk size, or use Sum and Count.`}
          </Alert>
        )}
        <div className="row">
          <Button leadingIcon={Search} disabled={!query || !sample} pending={running} onClick={runPreview}>Preview on the sample window</Button>
          <Button variant="primary" leadingIcon={Play} disabled={!query}
            onClick={() => navigate('/runs/new', { state: { query, name: `Summary of ${datasetId}` } })}>
            Run over a long range
          </Button>
        </div>
        {preview?.error && <Alert appearance="danger" title="Preview failed">{preview.error}</Alert>}
        {preview && !preview.error && (
          preview.rows.length ? <PreviewTable rows={preview.rows} /> : <Text variant="body-sm-normal" color="subtle">No rows.</Text>
        )}
      </div>
    </>
  );
}

function PreviewTable({ rows }: { rows: Record<string, unknown>[] }) {
  const keys = useMemo(() => [...new Set(rows.flatMap((r) => Object.keys(r)))].slice(0, 12), [rows]);
  type R = { id: string } & Record<string, string>;
  // Columns come from the result, so they can't be typed statically.
  const cols = useMemo(() => defineColumns<R>(keys.map((k) => ({ id: k, label: k })) as never), [keys]);
  const items: R[] = rows.map((r, i) => ({ id: String(i), ...Object.fromEntries(keys.map((k) => [k, r[k] === undefined ? '—' : typeof r[k] === 'string' ? (r[k] as string) : JSON.stringify(r[k])])) }));
  return <Table aria-label="Summary preview" columns={cols} items={items} visibleColumns={keys as never} density="compact" />;
}

function IntelligenceTab({ datasetId }: { datasetId: string }) {
  const [busy, setBusy] = useState(false);
  const { data, error, loading, refresh } = usePolled<DatasetIntelligence | null>(
    async () => (await api.getIntelligence(datasetId)) ?? null,
    10_000,
    [datasetId],
  );

  async function enable() {
    setBusy(true);
    try {
      const started = await api.enableIntelligence(datasetId);
      Toast.success(started ? 'Dataset Intelligence is running. It usually takes 2 to 3 minutes.' : 'Dataset Intelligence is already running for this dataset.');
      await refresh();
    } catch (e) {
      Toast.error(`Could not start Dataset Intelligence: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const disable = () =>
    confirmDanger({
      title: 'Turn off Dataset Intelligence?',
      content: `The reference file for "${datasetId}" is deleted. Investigations will sample the dataset again instead. You can turn it back on at any time.`,
      confirmButtonText: 'Turn off',
      onConfirm: async () => {
        try {
          await api.disableIntelligence(datasetId);
          Toast.success('Dataset Intelligence turned off.');
          await refresh();
        } catch (e) {
          Toast.error(`Could not turn it off: ${e instanceof Error ? e.message : String(e)}`);
        }
      },
    });

  const status = data?.status;
  return (
    <>
      <div className="span-12">
        <Text variant="body-sm-normal" color="subtle">
          Dataset Intelligence has Cribl AI analyze the dataset's logs, fields and event patterns and write a reference file. Cribl Search investigations use it to pick datasets and write queries. It needs Cribl AI enabled for your organization, works on log datasets only, and you need to be allowed to manage the dataset.
        </Text>
      </div>
      {error && <div className="span-12"><Alert appearance="danger" title="Could not read Dataset Intelligence">{`${error} If Cribl AI is off or its terms haven't been accepted, an admin can turn it on in Cribl AI settings.`}</Alert></div>}
      <div className="span-12">
        <Card>
          <Card.Header>
            <Card.Title>
              {loading && data === undefined ? 'Checking…' : !data ? 'Not enabled' : status === 'processing' ? 'Generating…' : status === 'failed' ? 'Generation failed' : status === 'partial' ? 'Enabled (partial)' : 'Enabled'}
            </Card.Title>
            <Card.Description>
              {status === 'processing' ? 'This page refreshes every 10 seconds.' : data?.failureReason ?? ''}
            </Card.Description>
          </Card.Header>
          <Card.Content>
            <div className="stack-md">
              <div className="row">
                {!data || status === 'failed' ? (
                  <Button variant="primary" leadingIcon={Robot} pending={busy} onClick={enable}>Enable Dataset Intelligence</Button>
                ) : (
                  <>
                    <Button leadingIcon={Reload} pending={busy} disabled={status === 'processing'} onClick={enable}>Regenerate</Button>
                    <Button appearance="danger" variant="secondary" leadingIcon={Trash} disabled={status === 'processing'} onClick={disable}>Turn off</Button>
                  </>
                )}
              </div>
              {data?.content && <div className="mono intel">{data.content}</div>}
            </div>
          </Card.Content>
        </Card>
      </div>
    </>
  );
}

function SearchTab({ datasetId, sample, sampling }: { datasetId: string; sample?: Sample; sampling: boolean }) {
  const ranges = useMemo<QueryRange[]>(() => {
    const e = nowSec() + 60;
    return [
      { id: '1h', label: 'Last hour', earliest: e - 3_660, latest: e },
      { id: '24h', label: 'Last 24 hours', earliest: e - 86_460, latest: e },
      { id: '7d', label: 'Last 7 days', earliest: e - 7 * 86_400 - 60, latest: e },
      { id: '30d', label: 'Last 30 days', earliest: e - 30 * 86_400 - 60, latest: e },
    ];
  }, []);
  const examples = useMemo(
    () => exampleSearches({ datasetId, fields: sample?.fields.map((f) => f.name), profile: sample?.fields }),
    [datasetId, sample],
  );
  return (
    <div className="span-12 stack-md">
      <Text color="subtle">
        {sampling && !sample ? 'Sampling the dataset to suggest example searches…' : 'Run any search against this dataset. The examples use the fields found in the sample.'}
      </Text>
      <Card>
        <QueryPanel source={`Dataset ${datasetId} · Search`} key={examples.length} initialQuery={examples[0].query} ranges={ranges} defaultRange="24h" examples={examples} />
      </Card>
    </div>
  );
}
