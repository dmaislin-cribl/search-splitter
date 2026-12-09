// Migrate from Splunk (New run, Data step): where the data is in Splunk and which Generic HTTP datasets
// read it. The page turns the draft into the run's query and RunConfig.splunk (shared/splunk.ts).
import { Alert, Collapse, NumberField, Radio, RadioGroup, SelectField, Text, TextField, type Key } from '@capra/core';
import { useMemo } from 'react';
import type { SearchDataset } from '../../shared/api';
import { datasetSource } from '../../shared/datasetKinds';
import { HTTP_DATASET_TYPE, kqlString } from '../../shared/query';
import { SPLUNK_ONESHOT_LIMIT, SPLUNK_PAGE_DEFAULT, SPLUNK_PAGE_MAX, splunkRecipe, splunkRunQuery, type SplunkConfig } from '../../shared/splunk';
import { HelpHeading } from './HelpTip';

export type SplunkSource = 'oneshot' | 'paged' | 'archive';

export interface SplunkDraft {
  source: SplunkSource;
  spl: string;
  dataset: string;
  statusDataset: string;
  resultsDataset: string;
  pageSize: number;
  archiveDataset: string;
  archiveIndex: string;
  host: string;
}

export function draftFromConfig(c?: SplunkConfig): SplunkDraft {
  return {
    source: c?.mode ?? 'oneshot',
    spl: c?.spl ?? '',
    dataset: c?.dataset ?? '',
    statusDataset: c?.statusDataset ?? '',
    resultsDataset: c?.resultsDataset ?? '',
    pageSize: c?.pageSize ?? SPLUNK_PAGE_DEFAULT,
    archiveDataset: '',
    archiveIndex: '',
    host: '',
  };
}

/** The run's Splunk settings (none for an archive: that is an ordinary dataset). */
export function draftToConfig(d: SplunkDraft): SplunkConfig | undefined {
  if (d.source === 'archive') return undefined;
  return {
    mode: d.source,
    spl: d.spl,
    dataset: d.dataset,
    ...(d.source === 'paged'
      ? { resultsDataset: d.resultsDataset, ...(d.statusDataset ? { statusDataset: d.statusDataset } : {}), pageSize: d.pageSize || SPLUNK_PAGE_DEFAULT }
      : {}),
  };
}

/** The run's query for the draft, or undefined while the dataset isn't chosen yet. */
export function draftQuery(d: SplunkDraft): string | undefined {
  if (d.source === 'archive') {
    if (!d.archiveDataset) return undefined;
    const idx = d.archiveIndex.trim();
    return `dataset=${kqlString(d.archiveDataset)}${idx ? ` | where index == ${kqlString(idx)}` : ''}`;
  }
  const c = draftToConfig(d)!;
  if (!(d.source === 'paged' ? d.resultsDataset : d.dataset)) return undefined;
  return splunkRunQuery(c);
}

interface Props {
  draft: SplunkDraft;
  onChange: (d: SplunkDraft) => void;
  datasets?: SearchDataset[];
  showErrors?: boolean;
}

const SOURCES: Array<{ id: SplunkSource; label: string; help: string }> = [
  { id: 'oneshot', label: 'Splunk search head, one call per chunk', help: 'One Generic HTTP dataset calls Splunk\'s search API in oneshot mode. Each call returns at most 50,000 events (maxresultrows), so chunks are sized under that and a chunk that hits it is split.' },
  { id: 'paged', label: 'Splunk search head, job and pages', help: 'For large volumes: each chunk starts a Splunk search job, waits for it, and reads its results a page at a time. No limit per chunk, and each chunk is checked against Splunk\'s own count.' },
  { id: 'archive', label: 'DDSS or SmartStore archive on S3', help: 'Splunk buckets archived to S3 (Dynamic Data Self Storage or SmartStore), read through an S3 dataset with the Splunk partitioning type. No Splunk search head involved.' },
];

export default function SplunkPanel({ draft, onChange, datasets, showErrors }: Props) {
  const set = (p: Partial<SplunkDraft>) => onChange({ ...draft, ...p });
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
      placeholder={datasets ? (items.length ? 'Choose a dataset' : 'No Generic HTTP API datasets yet: create them first (see below)') : 'Loading datasets…'}
      helperText={helperText}
      {...(showErrors && required && !value ? { appearance: 'danger' as const } : {})}
    />
  );
  const recipe = splunkRecipe(draft.host.trim() || undefined).filter((r) => (draft.source === 'paged' ? r.mode !== 'oneshot' : r.mode === 'oneshot'));
  const source = SOURCES.find((s) => s.id === draft.source)!;
  return (
    <div className="panel stack-md">
      <HelpHeading help="Where the data is in Splunk. A search head is read through Generic HTTP API datasets that pass your SPL to Splunk's search API; an archive is an S3 dataset.">Migrate from Splunk</HelpHeading>
      <RadioGroup name="splunk-source" aria-label="Where the data is" value={draft.source} onChange={(e) => set({ source: e.target.value as SplunkSource })}>
        {SOURCES.map((s) => <Radio key={s.id} value={s.id}>{s.label}</Radio>)}
      </RadioGroup>
      <Text variant="body-sm-normal" color="subtle">{source.help}</Text>

      {draft.source === 'archive' ? (
        <>
          {pick('Archive dataset', draft.archiveDataset, 'archiveDataset', others, 'The S3 (or Azure Blob) dataset over the archived buckets, with the DDSS or SmartStore partitioning type.')}
          <TextField label="Index (optional)" value={draft.archiveIndex} onChange={(v) => set({ archiveIndex: v })} placeholder="fw" helperText="Only this Splunk index. Leave empty for every index in the dataset." />
        </>
      ) : (
        <>
          <TextField
            label="SPL"
            required
            value={draft.spl}
            onChange={(v) => set({ spl: v })}
            placeholder="index=fw sourcetype=pan:traffic"
            appearance={showErrors && !draft.spl.trim() ? 'danger' : 'default'}
            helperText="What to copy, without earliest= or latest= (each chunk passes its own window). The app adds search, keeps each event's own time, and drops Splunk's internal fields (_bkt, _cd, _si…)."
          />
          {draft.source === 'oneshot'
            ? pick('Splunk dataset', draft.dataset, 'dataset', http, `Calls POST /services/search/jobs with exec_mode=oneshot. Chunks are sized under ${SPLUNK_ONESHOT_LIMIT.toLocaleString('en-US')} events (API limit per request, below).`)
            : (
              <>
                {pick('Job dataset', draft.dataset, 'dataset', http, 'Starts the search job: POST /services/search/jobs, returns its sid.')}
                {pick('Status dataset (recommended)', draft.statusDataset, 'statusDataset', http, 'Reads the job\'s status (isDone, resultCount), so each chunk waits for Splunk and is checked against its count. Without it, use exec_mode=blocking on the job dataset.', false)}
                {pick('Results dataset', draft.resultsDataset, 'resultsDataset', http, 'Reads one page of the job\'s results: GET /services/search/v2/jobs/${sid}/results with offset and count.')}
                <div className="field-pair">
                  <NumberField label="Events per page" min={1} max={SPLUNK_PAGE_MAX} value={draft.pageSize}
                    onChange={(v) => set({ pageSize: Number.isFinite(v) ? Math.max(1, Math.min(SPLUNK_PAGE_MAX, Math.round(v))) : SPLUNK_PAGE_DEFAULT })}
                    helperText={`At most ${SPLUNK_PAGE_MAX.toLocaleString('en-US')} (Splunk's maxresultrows). Smaller pages are lighter calls; Search only pages also stay under the row limit.`} />
                </div>
              </>
            )}
          {!draft.statusDataset && draft.source === 'paged' && (
            <Alert layout="inline" appearance="info">Without a status dataset the app can't check each chunk against Splunk's count, and Verify counts is off. It reads pages until one comes back short.</Alert>
          )}
          <Collapse title="Set up the Splunk datasets in Cribl" headingLevel={3}>
            <div className="stack-sm">
              <Text variant="body-sm-normal">In Cribl Search, add a Generic HTTP API Dataset Provider for your search head (Data › Dataset Providers), with Splunk authentication (a Bearer token header, or Basic). Add {recipe.length === 1 ? 'this endpoint' : 'these endpoints'}, then one dataset per endpoint (each with only that endpoint enabled).</Text>
              <TextField label="Search head (fills in the URLs)" value={draft.host} onChange={(v) => set({ host: v })} placeholder="https://splunk.example.com:8089" />
              {recipe.map((r) => (
                <div key={r.dataset} className="stack-xs">
                  <Text variant="body-sm-semibold">{`${r.dataset}: ${r.method}`}</Text>
                  <pre className="mono log-detail">{`URL: ${r.url}${r.body ? `\nPOST body: ${r.body}` : ''}\nData field: ${r.dataField || '(empty)'}`}</pre>
                  <Text variant="body-sm-normal" color="subtle">{r.note}</Text>
                </div>
              ))}
              <Text variant="body-sm-normal" color="subtle">Splunk Cloud: enable REST API access and allow Cribl Cloud&apos;s addresses on port 8089. Splunk limits searches per role (srchJobsQuota), so keep parallel searches at a time at or under it.</Text>
            </div>
          </Collapse>
        </>
      )}
    </div>
  );
}
