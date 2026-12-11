// Live checks for job control and provisioning (1.3.42) against a real Cribl.Cloud workspace.
// Skipped unless LIVE=1 (same variables as cribl.live.test.ts). Starts small search-only jobs on
// LIVE_DATASET and deletes them; nothing is written anywhere else.
import { describe, expect, it } from 'vitest';
import { ApiError, CriblApi, isTerminalJobStatus } from '../../shared/api.ts';

const env: Record<string, string | undefined> = (globalThis as { process?: { env: Record<string, string> } }).process?.env ?? {};
const live = env.LIVE === '1';
const DATASET = env.LIVE_DATASET ?? 'cribl_search_sample';
const log = (...a: unknown[]) => console.log('[live]', ...a);

async function connect(): Promise<CriblApi> {
  const tok = await fetch('https://login.cribl.cloud/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: 'client_credentials', client_id: env.CRIBL_CLIENT_ID, client_secret: env.CRIBL_CLIENT_SECRET, audience: 'https://api.cribl.cloud' }),
  });
  if (!tok.ok) throw new Error(`OAuth token request failed: HTTP ${tok.status}`);
  const token = (await tok.json()).access_token as string;
  const base = `https://${env.CRIBL_WORKSPACE ?? 'main'}-${env.CRIBL_ORG}.cribl.cloud/api/v1`;
  const f = (url: string, init?: RequestInit) => fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${token}` } });
  return new CriblApi(f as never, base);
}

describe.skipIf(!live)(`live Cribl.Cloud job control: ${DATASET}`, () => {
  it('reads job state (with provisioning when Cribl reports it), cancels a running job and deletes it', async () => {
    const api = await connect();
    const now = Math.floor(Date.now() / 1000);
    // A search that runs for a while: 30 days of the sample dataset.
    const id = await api.createJob(`dataset="${DATASET}" | summarize count() by bin(_time, 1m)`, now - 30 * 86_400, now);
    try {
      const seen: string[] = [];
      for (let i = 0; i < 6; i++) {
        const st = await api.jobState(id);
        seen.push(`${st.status}${st.provisioning ? `/${st.provisioning}` : ''}`);
        if (isTerminalJobStatus(st.status)) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      log('job states', seen.join(' → '));
      expect(seen.length).toBeGreaterThan(0);
      // Deleting a job that is still running: Cribl refuses until it is canceled (409), or it already finished.
      const st = await api.jobState(id);
      if (!isTerminalJobStatus(st.status)) {
        const refused = await api.deleteJob(id).then(() => undefined, (e: unknown) => e);
        log('delete while running ->', refused instanceof ApiError ? refused.status : refused === undefined ? 'deleted' : String(refused));
      }
      const final = await api.cancelAndWait(id, 15_000, 1000);
      log('cancelAndWait ->', final);
      expect(final === 'gone' || isTerminalJobStatus(final)).toBe(true);
      // Canceling a job that already ended counts as done.
      if (final !== 'gone') expect(await api.cancelJob(id)).toBe(true);
      const failure = await api.jobFailure(id).catch(() => ({ provisioning: false }));
      expect(failure.provisioning).toBe(false);
    } finally {
      await api.deleteJob(id).catch(() => undefined);
    }
    // And the job is really gone: a cancel of an unknown job counts as done too.
    // Cribl answers a deleted job's details with HTTP 500; getJob reads its status and says 404.
    await expect(api.getJob(id)).rejects.toMatchObject({ status: 404 });
    await expect(api.jobState(id)).rejects.toMatchObject({ status: 404 });
    expect(await api.cancelJob(id)).toBe(true);
    expect(await api.cancelAndWait(id, 3000, 1000)).toBe('gone');
  }, 120_000);
});
