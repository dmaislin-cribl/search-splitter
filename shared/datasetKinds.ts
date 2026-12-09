// What a Search dataset reads from, named for people: its kind (from the dataset's `type`, which
// matches its provider's type) and, for Generic HTTP API datasets, the provider it calls. Pure, for
// tests (tests/datasetKinds.test.ts). Types seen on a live org 2026-12-09; unknown ones get a readable
// name from the type itself.

import type { SearchDataset } from './api.js';

const KIND_BY_TYPE: Record<string, string> = {
  cribl_search: 'Lakehouse',
  cribl_local: 'Lakehouse',
  cribl_lake: 'Cribl Lake',
  s3: 'Amazon S3',
  amazon_security_lake: 'Amazon Security Lake',
  azure_blob: 'Azure Blob Storage',
  gcs: 'Google Cloud Storage',
  api_http: 'Generic HTTP API',
  api_aws: 'AWS API',
  api_azure_data_explorer: 'Azure Data Explorer',
  api_msgraph: 'Microsoft Graph API',
  api_gcp: 'Google Cloud API',
  api_google_workspace: 'Google Workspace API',
  api_okta: 'Okta API',
  api_zoom: 'Zoom API',
  api_tailscale: 'Tailscale API',
  api_opensearch: 'OpenSearch',
  api_elasticsearch: 'Elasticsearch',
  snowflake: 'Snowflake',
  clickhouse: 'ClickHouse',
  prometheus: 'Prometheus',
  cribl_edge: 'Cribl Edge',
  cribl_leader: 'Cribl Leader',
  cribl_meta: 'Cribl metadata',
};

const WORDS: Record<string, string> = { api: 'API', aws: 'AWS', gcp: 'GCP', gcs: 'GCS', http: 'HTTP', s3: 'S3' };

/** A readable name for a type the app doesn't know, e.g. api_foo_bar → "Foo Bar API". */
function fromType(type: string): string {
  const parts = type.split(/[_-]+/).filter(Boolean);
  const api = parts[0]?.toLowerCase() === 'api';
  const words = (api ? parts.slice(1) : parts).map((w) => WORDS[w.toLowerCase()] ?? w.charAt(0).toUpperCase() + w.slice(1));
  return [...words, ...(api ? ['API'] : [])].join(' ') || type;
}

/** Where the dataset lives or what it calls: Lakehouse, Cribl Lake, Amazon S3, Generic HTTP API, Snowflake… */
export function datasetKind(d: Pick<SearchDataset, 'type' | 'lakehouse'>): string {
  if (d.lakehouse) return 'Lakehouse';
  const t = (d.type ?? '').trim().toLowerCase();
  if (!t) return 'Federated';
  return KIND_BY_TYPE[t] ?? fromType(t);
}

/** The kind plus the provider when it says which API is called: "Generic HTTP API · provider NIST". */
export function datasetSource(d: Pick<SearchDataset, 'type' | 'lakehouse' | 'provider'>): string {
  const kind = datasetKind(d);
  return d.type === 'api_http' && d.provider ? `${kind} · provider ${d.provider}` : kind;
}

/** Kinds present, most datasets first, for filter pills. */
export function kindCounts(datasets: Pick<SearchDataset, 'type' | 'lakehouse'>[]): { kind: string; count: number }[] {
  const m = new Map<string, number>();
  for (const d of datasets) m.set(datasetKind(d), (m.get(datasetKind(d)) ?? 0) + 1);
  return [...m].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
}
