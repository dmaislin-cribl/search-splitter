// Connect to Splunk (New run, Migrate from Splunk): the Generic HTTP API provider and datasets the app
// creates for a search head, so nobody builds them by hand. Pure: the UI calls CriblApi with these.
//
// Shapes from Cribl's source and real providers (checked 2026-12-09): POST
// /m/default_search/search/dataset-providers {id, type: 'api_http', authenticationMethod: 'none',
// paginationMethod: 'none', availableEndpoints: [{name, method: GET|POST|POST_BODY, url, body?,
// dataField?, headers: [{name, value}]}]}; PATCH /dataset-providers/:id takes a partial provider;
// a dataset is POST /m/default_search/search/datasets {id, type: 'api_http', provider,
// enabledEndpoints: [name]}. Secrets are masked when read back, so a change asks for the token again.
// Header values are JS expressions (Cribl source: "should evaluate headers as js expressions").

import { DDAA_ROLES } from './ddaa.js';
import { splunkEndpoints, type SplunkConfig, type SplunkEndpointRole } from './splunk.js';
import { jsString } from './vendors.js';

export const SPLUNK_PROVIDER_ID = 'search_splitter_splunk';
export const SPLUNK_DATASET_PREFIX = 'search_splitter_splunk_';

export const splunkDatasetId = (role: SplunkEndpointRole) => `${SPLUNK_DATASET_PREFIX}${role}`;

export type SplunkAuth = { kind: 'token'; token: string } | { kind: 'basic'; user: string; password: string };

/** The search head as https://host:port (8089 when no port is given), or an error to show. */
export function normalizeHost(input: string): { host?: string; error?: string } {
  let t = input.trim();
  if (!t) return { error: 'Enter your Splunk search head, for example splunk.example.com.' };
  if (/^http:\/\//i.test(t)) return { error: 'Use https: Splunk\'s REST API (port 8089) is served over https.' };
  if (!/^https:\/\//i.test(t)) t = `https://${t}`;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return { error: 'That isn\'t a host name. Enter it like splunk.example.com or https://splunk.example.com:8089.' };
  }
  if (!u.hostname.includes('.')) return { error: 'Enter the full host name (Cribl Cloud reaches Splunk over the internet), for example splunk.example.com.' };
  return { host: `https://${u.hostname}:${u.port || '8089'}` };
}

function base64(s: string): string {
  let bin = '';
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function authHeader(a: SplunkAuth): string {
  return a.kind === 'token' ? `Bearer ${a.token.trim()}` : `Basic ${base64(`${a.user}:${a.password}`)}`;
}

/** What's missing before Connect can run. */
export function authProblem(a: SplunkAuth): string | undefined {
  if (a.kind === 'token') return a.token.trim() ? undefined : 'Paste a Splunk authentication token (Settings › Tokens in Splunk).';
  return a.user.trim() && a.password ? undefined : 'Enter the Splunk user and password.';
}

/** The provider the app creates (or updates). Splunk Cloud (ddaa) also gets the DDAA restore calls. */
export function splunkProviderBody(host: string, auth: SplunkAuth, ddaa = false) {
  // Cribl evaluates header values as JavaScript (a real provider's key header is 'abc…', quoted), so
  // each value is written as a string literal. 1.3.33 wrote them bare, which Cribl can't evaluate.
  const authorization = { name: 'Authorization', value: jsString(authHeader(auth)) };
  return {
    id: SPLUNK_PROVIDER_ID,
    type: 'api_http',
    description: `Splunk search head ${host}, created by Search Splitter (Migrate from Splunk).`,
    authenticationMethod: 'none',
    paginationMethod: 'none',
    availableEndpoints: splunkEndpoints(host, ddaa).map((e) => ({
      name: e.name,
      method: e.method,
      url: e.url,
      ...(e.body ? { body: e.body } : {}),
      ...(e.dataField ? { dataField: e.dataField } : {}),
      headers: e.method === 'POST_BODY' ? [{ name: 'Content-Type', value: jsString('application/x-www-form-urlencoded') }, authorization] : [authorization],
    })),
  };
}

export function splunkDatasetBody(role: SplunkEndpointRole, host: string) {
  return { id: splunkDatasetId(role), type: 'api_http', provider: SPLUNK_PROVIDER_ID, enabledEndpoints: [role], description: `Splunk ${role} on ${host} (Search Splitter, Migrate from Splunk).` };
}

export const SPLUNK_ROLES: SplunkEndpointRole[] = ['oneshot', 'job', 'status', 'results', 'indexes'];

/** The datasets a connection has: Splunk Cloud adds the DDAA restore ones. */
export const connectionRoles = (ddaa: boolean): SplunkEndpointRole[] => (ddaa ? [...SPLUNK_ROLES, ...DDAA_ROLES] : SPLUNK_ROLES);

/** The provider has the DDAA restore calls (connected as Splunk Cloud on 1.3.40 or later). */
export const providerHasDdaa = (p: { endpoints: Array<{ name?: string }> } | undefined): boolean => !!p?.endpoints.some((e) => e.name === 'ddaa_restore');

/** The search head an app-made provider points at (from its first endpoint's URL). */
export function connectionHost(p: { endpoints: Array<{ url?: string }> } | undefined): string | undefined {
  const url = p?.endpoints.find((e) => e.url)?.url;
  const m = url?.match(/^(https:\/\/[^/]+)\//i);
  return m?.[1];
}

/** Lines for the Connect confirmation: exactly what will be created or changed in Cribl. */
export function describeConnect(host: string, providerExists: boolean, datasetIds: string[], ddaa = false): string[] {
  const missing = connectionRoles(ddaa).map(splunkDatasetId).filter((id) => !datasetIds.includes(id));
  return [
    providerExists
      ? `Update the Generic HTTP API provider ${SPLUNK_PROVIDER_ID} to call ${host} with the sign-in you gave.`
      : `Create a Generic HTTP API provider, ${SPLUNK_PROVIDER_ID}, that calls Splunk's REST API on ${host} (${ddaa ? '9 endpoints: oneshot search, search job, job status, job results, index list, and the DDAA restore calls: check size, restore, restore status, clear' : '5 endpoints: oneshot search, search job, job status, job results, index list'}).`,
    missing.length ? `Create ${missing.length === 1 ? 'the dataset' : `${missing.length} datasets`} on it: ${missing.join(', ')}.` : 'Its datasets already exist.',
    'The token or password is stored in the provider\'s Authorization header, in Cribl, like any provider\'s key. The app keeps no copy.',
    ddaa
      ? 'Nothing is read from Splunk until you list indexes, test or start a run. Splunk changes only when you press Restore or Clear restore, after a confirmation.'
      : 'Nothing is read from Splunk until you list indexes, test or start a run. Nothing of yours is changed or deleted.',
  ];
}

/** The run's Splunk datasets once connected. */
export function connectedConfig(mode: 'oneshot' | 'paged', spl: string, pageSize?: number): SplunkConfig {
  return mode === 'oneshot'
    ? { mode, spl, dataset: splunkDatasetId('oneshot') }
    : { mode, spl, dataset: splunkDatasetId('job'), statusDataset: splunkDatasetId('status'), resultsDataset: splunkDatasetId('results'), ...(pageSize ? { pageSize } : {}) };
}

export const INDEXES_QUERY = `dataset="${splunkDatasetId('indexes')}"`;

export interface SplunkIndex {
  name: string;
  events?: number;
  /** Epoch seconds of the oldest and newest event, when Splunk reports them. */
  earliest?: number;
  latest?: number;
  internal: boolean;
  disabled: boolean;
}

const toEpoch = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v))) return Number(v);
  const ms = Date.parse(String(v));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
};

/** Splunk's /services/data/indexes entries (nested `content` or flattened `content.x`), sorted, internal last. */
export function parseIndexes(rows: Record<string, unknown>[]): SplunkIndex[] {
  const out = new Map<string, SplunkIndex>();
  for (const r of rows) {
    const name = typeof r.name === 'string' ? r.name : undefined;
    if (!name) continue;
    const c = (r.content as Record<string, unknown> | undefined) ?? {};
    const get = (k: string) => c[k] ?? r[`content.${k}`];
    const events = Number(get('totalEventCount'));
    out.set(name, {
      name,
      ...(Number.isFinite(events) ? { events } : {}),
      ...(toEpoch(get('minTime')) !== undefined ? { earliest: toEpoch(get('minTime')) } : {}),
      ...(toEpoch(get('maxTime')) !== undefined ? { latest: toEpoch(get('maxTime')) } : {}),
      internal: name.startsWith('_') || get('isInternal') === true || get('isInternal') === '1',
      disabled: get('disabled') === true || get('disabled') === '1' || get('disabled') === 'true',
    });
  }
  return [...out.values()].sort((a, b) => Number(a.internal) - Number(b.internal) || a.name.localeCompare(b.name));
}

export const splValue = (v: string) => (/^[\w.:*-]+$/.test(v) ? v : JSON.stringify(v));

/** SPL from the wizard's picks: the indexes, an optional sourcetype and an optional filter. */
export function splFromPicks(p: { indexes: string[]; sourcetype?: string; filter?: string }): string {
  const idx = p.indexes.map((i) => `index=${splValue(i)}`);
  const parts = [idx.length > 1 ? `(${idx.join(' OR ')})` : idx[0] ?? ''];
  if (p.sourcetype?.trim()) parts.push(`sourcetype=${splValue(p.sourcetype.trim())}`);
  if (p.filter?.trim()) parts.push(p.filter.trim());
  return parts.filter(Boolean).join(' ');
}

/** The picked indexes' time span, for "Use the indexes' full range". */
export function indexSpan(all: SplunkIndex[], picked: string[]): { earliest: number; latest: number } | undefined {
  const sel = all.filter((i) => picked.includes(i.name) && i.earliest !== undefined && i.latest !== undefined);
  if (!sel.length) return undefined;
  return { earliest: Math.min(...sel.map((i) => i.earliest!)), latest: Math.max(...sel.map((i) => i.latest!)) + 1 };
}
