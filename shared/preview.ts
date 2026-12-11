// Preview mode: a made-up Cribl, Splunk and every other tool, so people can try the whole app without
// running anything. Pure apart from the FakeCribl it drives (shared/fakeCribl.ts, also the tests'
// Cribl). The browser side (on/off, storage, the engine timer) is src/lib/preview.ts.
//
// Everything here pretends the setup is perfect: every connection exists, Splunk is Splunk Cloud with
// the DDAA restore calls, searches return believable events, and counts always add up, because a
// window's count is floor(rate x end) - floor(rate x start), so chunks sum to the whole range.

import { FakeCribl, newStreamGroup, type FakeJob, type JobPlan } from './fakeCribl.js';
import { SPLUNK_PROVIDER_ID, connectionRoles, splunkDatasetBody, splunkDatasetId, splunkProviderBody } from './splunkSetup.js';
import { VENDORS, providerId, vendorDatasetBodies, vendorProviderBody } from './vendors.js';

export const PREVIEW_SPLUNK_HOST = 'https://preview-acme.splunkcloud.com:8089';
export const PREVIEW_TEXT = 'Preview: nothing runs in Cribl or Splunk; results are made up.';

/** Made-up Splunk indexes, with their event counts and dates. */
export const PREVIEW_INDEXES = ['fw', 'pan_traffic', 'wineventlog', 'main', 'linux_secure', '_audit', '_internal'];

const hash = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
};

/** The source a query reads: its dataset plus any Splunk indexes, so a chunk and its counts agree. */
export function sourceKey(query: string): string {
  const ds = query.match(/dataset="([^"]+)"/)?.[1] ?? 'data';
  const idx = [...new Set([...query.matchAll(/\bindex\s*=\s*\\?["']?([\w*.-]+)/g)].map((m) => m[1]))].sort().join(',');
  return `${ds}|${idx}`;
}

/** Events per second the made-up source holds: 0.5 to 3.5. */
export function rateFor(key: string): number {
  return 0.5 + (hash(key) % 3000) / 1000;
}

/** Events a query matches between two epoch seconds. Additive: chunks sum to the whole range. */
export function eventsIn(query: string, earliest: number, latest: number): number {
  const r = rateFor(sourceKey(query));
  return Math.max(0, Math.floor(r * latest) - Math.floor(r * earliest));
}

const HOSTS = ['fw01', 'fw02', 'web-01', 'web-02', 'dc01', 'db-03'];
const ACTIONS = ['allowed', 'blocked', 'allowed', 'allowed', 'reset'];
const USERS = ['alice', 'bob', 'svc_backup', 'carol', 'dave'];

/** Believable events in a window, oldest first (newest first for `sort by _time desc`). */
export function sampleRows(query: string, earliest: number, latest: number, n: number): Record<string, unknown>[] {
  const desc = /sort by _time desc/.test(query);
  const splunk = /splunk/.test(query);
  const index = query.match(/\bindex\s*=\s*\\?["']?([\w*.-]+)/)?.[1] ?? 'main';
  const span = Math.max(1, latest - earliest);
  return Array.from({ length: n }, (_, i) => {
    const t = desc ? latest - 1 - Math.floor((i * span) / Math.max(n, 1)) : earliest + Math.floor((i * span) / Math.max(n, 1));
    const h = hash(`${query}${i}`);
    const host = HOSTS[h % HOSTS.length];
    const src = `10.0.${h % 20}.${(h >>> 5) % 250}`;
    const dst = `172.16.${(h >>> 9) % 10}.${(h >>> 13) % 250}`;
    const action = ACTIONS[h % ACTIONS.length];
    const user = USERS[(h >>> 3) % USERS.length];
    if (splunk) {
      const time = new Date(t * 1000).toISOString();
      return { _time: t, index, host, source: index === 'wineventlog' ? 'WinEventLog:Security' : `/var/log/${index}.log`, sourcetype: index === 'pan_traffic' ? 'pan:traffic' : index, _raw: `${time} ${host} action=${action} src=${src} dst=${dst} user=${user}` };
    }
    return { _time: t, host, action, src_ip: src, dest_ip: dst, user, bytes: 200 + (h % 9000), dataset: query.match(/dataset="([^"]+)"/)?.[1] };
  });
}

/** One summary row: each `name=` in the summarize gets a value that fits its name. */
function summaryRow(query: string, events: number): Record<string, unknown> {
  const clause = query.slice(query.lastIndexOf('| summarize') + 11).split(/\bby\b/)[0];
  const names = [...clause.matchAll(/(\w+)\s*=/g)].map((m) => m[1]);
  const row: Record<string, unknown> = {};
  for (const name of names.length ? names : ['count_']) {
    row[name] = /byte|size/i.test(name) ? events * 380 : /largest/i.test(name) ? 48_000_000 : /objects/i.test(name) ? Math.max(1, Math.round(events / 20_000)) : /failed/i.test(name) ? 0 : /earliest|min/i.test(name) ? undefined : events;
  }
  return row;
}

/** Per-preview state the planner keeps between searches (DDAA checks, restore status reads). */
export interface PreviewMemory {
  /** tstats checks seen per source key: the first (Restore's baseline) finds nothing restored yet. */
  restoreChecks: Record<string, number>;
  statusReads: Record<string, number>;
}

export const newMemory = (): PreviewMemory => ({ restoreChecks: {}, statusReads: {} });

/** How a made-up search behaves: how long it runs and what it returns. */
export function previewPlan(job: Pick<FakeJob, 'query' | 'earliest' | 'latest'>, mem: PreviewMemory, cribl?: FakeCribl): JobPlan {
  const q = job.query;
  const e = Number(job.earliest) || 0;
  const l = Number(job.latest) || 0;
  const events = eventsIn(q, e, l);
  const idx = q.match(/\bindex='([^']+)'/)?.[1] ?? q.match(/\bindex\s*=\s*\\?["']?([\w*.-]+)/)?.[1] ?? 'main';
  const quick = (rows: Record<string, unknown>[]): JobPlan => ({ polls: 1, final: 'completed', rows });

  if (q.includes(`dataset="${splunkDatasetId('indexes')}"`)) {
    const now = Math.floor(Date.now() / 1000);
    return quick(PREVIEW_INDEXES.map((name, i) => ({
      name,
      content: { totalEventCount: Math.round(rateFor(`x|${name}`) * 86_400 * (30 + i * 11)), minTime: new Date((now - (30 + i * 11) * 86_400) * 1000).toISOString(), maxTime: new Date(now * 1000).toISOString(), disabled: false },
    })));
  }
  if (q.includes('ddaa_size')) return quick([{ size_bytes: Math.max(1, events) * 420 }]);
  if (q.includes('ddaa_restore')) return quick([{ entry: [{ name: `preview_restore_${idx}`, content: { status: 'Pending', earliest_time: e, latest_time: l } }] }]);
  if (q.includes('ddaa_status')) {
    const n = (mem.statusReads[idx] = (mem.statusReads[idx] ?? 0) + 1);
    return quick([{ entry: [{ name: `preview_restore_${idx}`, content: { status: n < 2 ? 'In progress' : 'Success', earliest_time: e, latest_time: l } }] }]);
  }
  if (q.includes('ddaa_clear')) return quick([]);
  if (q.includes('| tstats count')) {
    const key = sourceKey(q);
    const n = (mem.restoreChecks[key] = (mem.restoreChecks[key] ?? 0) + 1);
    return quick([{ n: n <= 1 ? 0 : events }]);
  }
  if (/^\s*print\b/.test(q) || /\| export to lake search_splitter_alerts/.test(q)) return { polls: 0, final: 'completed', count: 1 };
  if (/^\s*\.show objects/.test(q)) {
    return quick([...q.matchAll(/'([^']+)'|"([^"]+)"/g)].slice(0, 5).map((m) => ({ dataset: m[1] ?? m[2], datasetType: 'cribl_lake', objects: Math.max(1, Math.round(events / 20_000)), bytes: events * 380, largest: 48_000_000, failed: 0 })));
  }
  // An export into a dataset the preview doesn't hold yet: hold it now, so the written events count.
  const exp = q.match(/\| export to (?:lake|search) (\S+)/);
  if (exp && cribl && !cribl.datasets.has(exp[1])) cribl.datasets.set(exp[1], { id: exp[1], rows: new Map() });

  const writes = /\| (send|export to)\b/.test(q);
  const limit = q.match(/\| (?:limit|head|take) (\d+)\s*$/) ?? (!writes ? q.match(/\| (?:limit|head|take) (\d+)/) : null);
  if (limit && !/\| summarize/.test(q)) return { polls: 1, final: 'completed', rows: sampleRows(q, e, l, Math.min(Number(limit[1]), events)) };
  if (/\| summarize/.test(q) && !writes) return { polls: 1, final: 'completed', rows: [summaryRow(q, events)], count: events };
  // A chunk: runs a few polls, then reports what it moved.
  const polls = 2 + (hash(`${q}${e}`) % 4);
  return { polls, final: 'completed', count: events, ...(/\| send\b/.test(q) ? { sent: events, dropped: 0 } : {}) };
}

/** Generic HTTP providers by id, for /dataset-providers (FakeCribl has none). */
export type Providers = Map<string, Record<string, unknown>>;

/** A FakeCribl with every connection made, sample datasets, targets and history. */
export function seedPreview(cribl: FakeCribl, providers: Providers, mem: PreviewMemory): void {
  cribl.userApproved = true; // the run page's Commit and deploy is a person's press
  cribl.planner = (job) => previewPlan(job, mem, cribl);
  cribl.stream.set('prod', newStreamGroup());

  // Splunk Cloud, with the DDAA restore calls.
  providers.set(SPLUNK_PROVIDER_ID, splunkProviderBody(PREVIEW_SPLUNK_HOST, { kind: 'token', token: 'preview' }, true));
  const http: Record<string, unknown>[] = connectionRoles(true).map((r) => splunkDatasetBody(r, PREVIEW_SPLUNK_HOST));
  // Every other tool, each with its first backend and sign-in.
  for (const vendor of VENDORS) {
    for (const backend of vendor.backends) {
      try {
        const c = { vendor, backend, host: `https://preview.${vendor.id}.example.com`, auth: backend.auth[0], values: Object.fromEntries((backend.auth[0]?.fields ?? []).map((f) => [f.key, 'preview'])) as Record<string, string>, customName: 'preview' };
        providers.set(providerId(vendor, backend, c.customName), vendorProviderBody(c));
        http.push(...vendorDatasetBodies(c));
      } catch {
        // A tool whose catalog entry needs more than defaults: leave it unconnected.
      }
    }
  }
  cribl.searchDatasetList = [
    { id: 'firewall_logs', type: 'cribl_lake', provider: 'cribl_lake', description: 'Firewall traffic (made up for the preview)' },
    { id: 'web_access', type: 'cribl_lake', provider: 'cribl_lake', description: 'Web server access logs (made up)' },
    { id: 'security_lake_cloudtrail', type: 's3', provider: 's3', bucket: 'aws-security-data-lake-us-east-1-preview', path: '/ext/AWS/CloudTrail/2.0/region=${region}/accountId=${accountId}/eventDay=${eventDay}', description: 'Amazon Security Lake, partitioned by day (made up)' },
    { id: 'app_events', type: 'cribl_search', provider: 'lakehouse', engine: 'preview_engine', description: 'A Lakehouse dataset (made up)' },
    { id: 'dns_logs', type: 'cribl_lake', provider: 'cribl_lake', description: 'DNS queries (made up)' },
    { id: 'windows_security', type: 'cribl_lake', provider: 'cribl_lake', description: 'Windows Security event log (made up)' },
    { id: 'okta_auth', type: 'cribl_lake', provider: 'cribl_lake', description: 'Sign-in events (made up)' },
    { id: 'cloudtrail_archive', type: 's3', provider: 's3', bucket: 'acme-cloudtrail-archive', path: '/AWSLogs/${accountId}/CloudTrail/${region}/${year}/${month}/${day}', description: 'CloudTrail archive in S3 (made up)' },
    ...http,
  ];
  for (const id of ['firewall_logs', 'web_access', 'dns_logs', 'windows_security', 'okta_auth', 'archive_2025']) cribl.datasets.set(id, { id, rows: new Map() });
  cribl.engines.set('preview_engine', { id: 'preview_engine', tierSize: 'small', status: 'ready', polls: 0 });
  cribl.notificationTargetList = [
    { id: 'system_email', type: 'smtp' },
    { id: 'system_notifications', type: 'bulletin_message' },
    { id: 'ops_slack', type: 'slack' },
  ];
  cribl.otherJobs = [
    { id: 'preview_other_1', query: 'dataset="firewall_logs" | summarize count() by action', status: 'completed', user: 'alice', displayUsername: 'alice' },
    { id: 'preview_other_2', query: 'dataset="web_access" | where status >= 500', status: 'running', user: 'bob', displayUsername: 'bob' },
  ];
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

/**
 * The preview's fetch: what FakeCribl doesn't know (the engine probe, dataset providers, Usage Groups,
 * runtime permissions, AI), then FakeCribl. `kick` runs an engine pass now.
 */
export function previewRouter(cribl: FakeCribl, providers: Providers, kick: () => void) {
  return async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input, 'https://preview.local');
    const path = url.pathname.replace(/^.*?\/api\/v1/, '');
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? init.body : undefined;

    if (/\/endpoints\/engine$/.test(path)) {
      const b = method === 'POST' && body ? (JSON.parse(body) as { jobAction?: string; jobIds?: unknown }) : undefined;
      if (b?.jobAction === 'cancel' || b?.jobAction === 'delete') {
        // The app's job actions, as backend/engine.ts does them: cancel, then delete when asked.
        const results = [];
        for (const id of Array.isArray(b.jobIds) ? b.jobIds.filter((x): x is string => typeof x === 'string') : []) {
          const job = `/api/v1/m/default_search/search/jobs/${encodeURIComponent(id)}`;
          await cribl.fetch(`${job}/cancel`, { method: 'POST' });
          if (b.jobAction === 'delete') {
            const r = await cribl.fetch(job, { method: 'DELETE' });
            results.push({ id, done: r.ok || r.status === 404, status: 'deleted' });
          } else results.push({ id, done: true, status: 'canceled' });
        }
        return json({ ok: true, results });
      }
      if (method === 'POST') kick();
      return json({ ok: true, preview: true });
    }
    if (/\/endpoints\/agent$/.test(path)) return json({ message: 'Not in preview mode.' }, 404);
    const pv = path.match(/^\/m\/default_search\/search\/dataset-providers(?:\/([^/]+))?$/);
    if (pv) {
      const id = pv[1] && decodeURIComponent(pv[1]);
      if (!id && method === 'GET') return json({ items: [...providers.values()], count: providers.size });
      if (id && method === 'GET') return providers.has(id) ? json({ items: [providers.get(id)] }) : json({ message: 'not found' }, 404);
      const b = JSON.parse(body ?? '{}');
      if (!id && method === 'POST') { providers.set(b.id, b); return json({ items: [b] }); }
      if (id && method === 'PATCH') { providers.set(id, { ...providers.get(id), ...b }); return json({ items: [providers.get(id)] }); }
    }
    if (/^\/m\/default_search\/search\/usage-groups/.test(path)) {
      if (method === 'GET') return json({ items: [{ id: 'default', description: 'Everyone (preview)', enabled: true, rules: { maxResultsPerSearch: { type: 'maxResultsPerSearch', limit: 50_000 } } }] });
      return json({ items: [JSON.parse(body ?? '{}')] });
    }
    if (/^\/m\/default_search\/search\/srr\//.test(path)) return json({ items: [{ allowed: true }] });
    if (/^\/ai\//.test(path)) return json({ message: 'Billy isn\'t available in preview mode.' }, 404);
    if (path === '/system/info') return json({ items: [{ version: 'preview', BUILD: 'preview' }] });
    const res = await cribl.fetch(input, init);
    // A new Search dataset can be exported into, like a Lake dataset.
    if (path === '/m/default_search/search/datasets' && method === 'POST' && res.ok) {
      const b = JSON.parse(body ?? '{}');
      if (b.id && !cribl.datasets.has(b.id)) cribl.datasets.set(b.id, { id: b.id, rows: new Map() });
    }
    return res;
  };
}

/** What a preview keeps across reloads in one browser session. */
export interface PreviewSnapshot {
  v: 1;
  seq: number;
  kv: Array<[string, string]>;
  jobs: FakeJob[];
  datasets: Array<[string, Array<[string, number]>]>;
  searchDatasets: Record<string, unknown>[];
  providers: Array<[string, Record<string, unknown>]>;
  saved: Array<[string, Record<string, any>]>;
  notifications: Array<[string, Record<string, any>]>;
  targets: Array<{ id: string; type: string }>;
  memory: PreviewMemory;
  /** Other people's searches (Jobs and logs, All Search jobs I can see), so a deleted one stays deleted. */
  otherJobs?: Record<string, unknown>[];
}

/** Jobs older than this many are dropped from the snapshot (oldest first). */
const KEEP_JOBS = 1500;

export function snapshot(cribl: FakeCribl, providers: Providers, mem: PreviewMemory): PreviewSnapshot {
  return {
    v: 1,
    seq: cribl.seq,
    kv: [...cribl.kv],
    jobs: [...cribl.jobs.values()].slice(-KEEP_JOBS),
    datasets: [...cribl.datasets].map(([id, d]) => [id, [...d.rows]]),
    searchDatasets: cribl.searchDatasetList,
    providers: [...providers],
    saved: [...cribl.saved],
    notifications: [...cribl.notifications],
    targets: cribl.notificationTargetList,
    memory: mem,
    otherJobs: cribl.otherJobs,
  };
}

export function restore(cribl: FakeCribl, providers: Providers, mem: PreviewMemory, s: PreviewSnapshot): void {
  if (s?.v !== 1) return;
  cribl.seq = s.seq;
  cribl.kv = new Map(s.kv);
  cribl.jobs = new Map(s.jobs.map((j) => [j.id, j]));
  cribl.datasets = new Map(s.datasets.map(([id, rows]) => [id, { id, rows: new Map(rows) }]));
  cribl.searchDatasetList = s.searchDatasets;
  providers.clear();
  for (const [k, v] of s.providers) providers.set(k, v);
  cribl.saved = new Map(s.saved);
  cribl.notifications = new Map(s.notifications);
  cribl.notificationTargetList = s.targets;
  Object.assign(mem, s.memory);
  if (Array.isArray(s.otherJobs)) cribl.otherJobs = s.otherJobs;
}
