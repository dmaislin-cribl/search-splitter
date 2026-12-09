// Live end-to-end test against a real Cribl.Cloud workspace. Skipped unless LIVE=1.
//
//   LIVE=1 CRIBL_CLIENT_ID=… CRIBL_CLIENT_SECRET=… CRIBL_ORG=<org id> [CRIBL_WORKSPACE=main] \
//     [LIVE_DATASET=cribl_search_sample] npm run test:live
//
// Only reads data: a Search only run (no export, no send) and the job viewer's calls. It deletes
// the search jobs it created at the end. The app KV store is in memory.
import { describe, expect, it } from 'vitest';
import { CriblApi, isTerminalJobStatus } from '../../shared/api.ts';
import { driveRun } from '../../shared/driver.ts';
import { readOnlyQuery, vtResultsQuery } from '../../shared/jobs.ts';
import { createRun } from '../../shared/runs.ts';
import { KvStore, RunStore, type TrackedJob } from '../../shared/store.ts';
import { FakeCribl } from '../fakeCribl.ts';
import { config } from '../helpers.ts';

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
  const kv = new FakeCribl(); // in-memory app KV store
  const fetchFn = (url: string, init?: RequestInit) =>
    url.includes('/kvstore') ? kv.fetch(url.replace(base, '/api/v1'), init) : fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${token}` } });
  return { api: new CriblApi(fetchFn as never, base), store: new RunStore(new KvStore(fetchFn as never, base)) };
}

describe.skipIf(!live)(`live Cribl.Cloud: ${DATASET}`, () => {
  it('runs a chunked search, counts real events, and the job viewer reads the jobs', async () => {
    const { api, store } = await connect();
    const created: string[] = [];
    try {
      // 1. A Search only run over the last 4 hours in four 1-hour chunks, driven by the real engine.
      const now = Math.floor(Date.now() / 1000);
      const latest = now - (now % 60);
      const run = createRun(
        config({ name: 'live test', query: `dataset="${DATASET}" | limit 1000`, earliest: latest - 4 * 3600, latest, chunkSeconds: 3600, chunkLabel: '1 hour', concurrency: 4, delivery: 'search', rowLimit: 1000, retries: 1 }),
        'browser', `live${Date.now().toString(36)}`, Date.now(),
      );
      await store.saveRun(run);
      let r = run;
      const t0 = Date.now();
      while (r.status === 'running') {
        if (Date.now() - t0 > 240_000) throw new Error(`run still running after 4 minutes: ${JSON.stringify(r.chunks.map((c) => [c.id, c.status, c.jobStatus, c.error]))}`);
        await new Promise((res) => setTimeout(res, 2000));
        r = (await driveRun(run.id, { api, store, engine: 'browser' }))!;
      }
      for (const c of r.chunks) if (c.jobId) created.push(c.jobId);
      log('run', r.status, r.chunks.map((c) => `${c.id}:${c.status}:${c.eventCount}:${c.jobId}`).join(' '));
      for (const l of r.log.filter((x) => x.level !== 'info')) log('log', l.level, l.chunkId ?? '', l.message);
      expect(r.status).toBe('completed');
      expect(r.chunks.every((c) => c.status === 'completed' && !!c.jobId)).toBe(true);
      const events = r.chunks.reduce((n, c) => n + (c.eventCount ?? 0), 0);
      log('events counted', events);
      expect(events).toBeGreaterThan(0);

      // 2. The jobs exist in Cribl Search history and the viewer can read them.
      const listed = await api.listJobs({ ids: created, limit: 50 });
      log('history', listed.items.map((j) => `${j.id}:${j.status}:${j.raw.appId ?? '-'}:${j.raw.isPrivate}`).join(' '));
      expect(listed.items.map((j) => j.id).sort()).toEqual([...created].sort());
      const first = r.chunks.find((c) => (c.eventCount ?? 0) > 0)!;
      const info = await api.getJob(first.jobId!);
      expect(info.status).toBe('completed');
      expect(info.query).toContain(DATASET);
      const page = await api.resultsPage(first.jobId!, 0, 50);
      log('viewer page', page.rows.length, 'rows of', page.total, 'fields', Object.keys(page.rows[0] ?? {}).slice(0, 8).join(','));
      expect(page.rows.length).toBeGreaterThan(0);
      expect(page.total).toBe(first.eventCount);
      const page2 = await api.resultsPage(first.jobId!, 50, 50);
      if ((page.total ?? 0) > 50) expect(page2.rows[0]).not.toEqual(page.rows[0]);

      // 3. $vt_results reads the finished job without rerunning it; a read-only rerun works.
      const runSearch = async (q: string) => {
        const id = await api.createJob(q, info.earliest ?? '-1h', info.latest ?? 'now');
        created.push(id);
        const tracked: TrackedJob = { id, query: q, source: 'live test', at: Date.now() };
        await store.trackJob(tracked);
        for (let i = 0; i < 90; i++) {
          const st = await api.jobStatus(id);
          if (isTerminalJobStatus(st)) {
            expect(st, (await api.jobFailureReason(id)) ?? '').toBe('completed');
            return api.results(id, 100);
          }
          await new Promise((res) => setTimeout(res, 1000));
        }
        throw new Error(`search ${id} did not finish`);
      };
      const vt = await runSearch(vtResultsQuery(first.jobId!, 'summarize n=count()'));
      log('$vt_results count', vt.rows[0]);
      expect(Number(vt.rows[0]?.n)).toBe(first.eventCount);
      const rerun = await runSearch(readOnlyQuery(`dataset="${DATASET}" | limit 5 | export to lake nothing_here`).query);
      expect(rerun.rows.length).toBe(5);
      expect((await store.trackedJobs()).length).toBe(2);
    } finally {
      // 4. Delete every job this test created (the Search jobs page Delete action).
      for (const id of created) await api.deleteJob(id).catch((e) => log('could not delete', id, String(e)));
      const left = created.length ? (await api.listJobs({ ids: created, limit: 50 })).items.filter((j) => created.includes(j.id)) : [];
      log('deleted', created.length, 'jobs; still listed:', left.map((j) => j.id).join(',') || 'none');
    }
  }, 600_000);
});

describe.skipIf(!live)('live Cribl.Cloud: time tokens', () => {
  it('fills {{earliest}} and {{latest}} with the search window, as Test query and every chunk do', async () => {
    const { api } = await connect();
    const latest = Math.floor(Date.now() / 1000 / 3600) * 3600 - 3600;
    const earliest = latest - 600;
    const q = `print s='{{earliest}}', e='{{latest}}', es='{{earliest:epoch}}', d='{{latest:date}}'`;
    const { rows } = await api.runAndWait(q, earliest, latest, 5, 120_000, 1500);
    log('time tokens row', JSON.stringify(rows[0]));
    expect(rows[0]).toMatchObject({
      s: new Date(earliest * 1000).toISOString().replace('.000Z', 'Z'),
      e: new Date(latest * 1000).toISOString().replace('.000Z', 'Z'),
      es: String(earliest),
      d: new Date(latest * 1000).toISOString().slice(0, 10),
    });
  }, 180_000);
});
