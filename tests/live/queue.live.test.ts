// Live: what Cribl Search reports while searches wait for a slot, and whether Search history shows
// unfinished searches (shared/searchLoad.ts). Skipped unless LIVE=1. Read-only: starts a few tiny
// searches (one past the concurrent-search limit when the app can read it), watches their status,
// then cancels and deletes every one of them.
import { describe, expect, it } from 'vitest';
import { CriblApi, isTerminalJobStatus } from '../../shared/api.ts';
import { otherSearches } from '../../shared/searchLoad.ts';
import { capacityOf } from '../../shared/stagger.ts';

const env: Record<string, string | undefined> = (globalThis as { process?: { env: Record<string, string> } }).process?.env ?? {};
const live = env.LIVE === '1';
const DATASET = env.LIVE_DATASET ?? 'cribl_search_sample';
const log = (...a: unknown[]) => console.log('[live]', ...a);

async function connect() {
  const tokRes = await fetch('https://login.cribl.cloud/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: 'client_credentials', client_id: env.CRIBL_CLIENT_ID, client_secret: env.CRIBL_CLIENT_SECRET, audience: 'https://api.cribl.cloud' }),
  });
  if (!tokRes.ok) throw new Error(`OAuth token request failed: HTTP ${tokRes.status}`);
  const token = (await tokRes.json()).access_token as string;
  const base = `https://${env.CRIBL_WORKSPACE ?? 'main'}-${env.CRIBL_ORG}.cribl.cloud/api/v1`;
  const fetchFn = (url: string, init?: RequestInit) => fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${token}` } });
  return new CriblApi(fetchFn as never, base);
}

describe.skipIf(!live)('live Cribl.Cloud: search queue', () => {
  it('reports each search\'s status while several start at once, and Search history lists the unfinished ones', async () => {
    const api = await connect();
    const groups = await api.listUsageGroups().catch(() => []);
    const limits = groups.map((g) => ({ id: g.id, rules: g.rules }));
    log('usage groups', JSON.stringify(limits).slice(0, 800));
    const cap = capacityOf(groups, []);
    const n = Math.min(12, (cap ?? 4) + 2);
    log('capacity read', cap, '→ starting', n, 'searches');
    const now = Math.floor(Date.now() / 1000);
    const ids: string[] = [];
    try {
      for (let i = 0; i < n; i++) ids.push(await api.createJob(`dataset="${DATASET}" | limit 1000 | summarize n=count()`, now - 3600 - i * 60, now - 3540 - i * 60));
      const seen = new Map<string, Set<string>>();
      let listed = 0;
      for (let round = 0; round < 40; round++) {
        const sts = await Promise.all(ids.map((id) => api.jobStatus(id)));
        sts.forEach((s, i) => (seen.get(ids[i]) ?? seen.set(ids[i], new Set()).get(ids[i])!).add(s));
        if (round === 0) {
          const { items } = await api.listJobs({ limit: 100 });
          const mineSeen = items.filter((j) => ids.includes(j.id));
          listed = mineSeen.length;
          log('history right after start:', mineSeen.map((j) => `${j.status}${j.started ? '' : '(not started)'}`).join(', '));
          log('unfinished others:', JSON.stringify(otherSearches(items, new Set(ids))));
        }
        if (sts.every(isTerminalJobStatus)) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
      const statuses = new Set([...seen.values()].flatMap((s) => [...s]));
      log('statuses seen:', [...statuses].join(', '));
      log('per search:', [...seen.values()].map((s) => [...s].join('>')).join(' | '));
      expect(listed).toBeGreaterThan(0);
      expect(statuses.has('completed')).toBe(true);
    } finally {
      for (const id of ids) {
        await api.cancelJob(id).catch(() => undefined);
        await api.deleteJob(id).catch(() => undefined);
      }
      log('deleted', ids.length, 'searches');
    }
  }, 180_000);
});
