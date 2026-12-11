// Live check of the alert confirm (1.3.43, shared/alertConfirm.ts) against a real Cribl.Cloud
// workspace. Skipped unless LIVE=1 (same variables as cribl.live.test.ts). Read-only apart from its
// own log searches, which it deletes: it finds the newest app alert notification in notifications.log
// (last 24 hours; a prefix is no search term, Cribl matches whole words) and runs the engine's checkAlertSent on it. Skips when there is none.
import { describe, expect, it } from 'vitest';
import { CriblApi } from '../../shared/api.ts';
import type { AlertConfirm } from '../../shared/alertConfirm.ts';
import { checkAlertSent } from '../../shared/engine/alerts.ts';
import type { Run } from '../../shared/types.ts';

const env: Record<string, string | undefined> = (globalThis as { process?: { env: Record<string, string> } }).process?.env ?? {};
const live = env.LIVE === '1';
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

describe.skipIf(!live)('live alert confirm', () => {
  it('finds a real alert notification in Cribl\'s notifications log through the engine', async () => {
    const api = await connect();
    const now = Math.floor(Date.now() / 1000);
    const latest = await api.runAndWait('dataset="cribl_internal_logs" | where source endswith "/notifications.log" and channel startswith "search_splitter_alert_" | summarize at=max(_time) by channel | sort by at desc | limit 1', now - 86_400, now, 1, 120_000);
    const row = latest.rows[0];
    if (!row) { log('no app alert notification in the last 24 hours; nothing to check'); return; }
    const channel = String(row.channel);
    const alert = channel.match(/^search_splitter_alert_([0-9a-z]+)__/)![1];
    const target = channel.replace(/^search_splitter_alert_[0-9a-z]+__/, '').replace(/_notify$/, '');
    const fireAt = Math.floor(Number(row.at)) * 1000 - 30_000;
    const confirm: AlertConfirm = { state: 'pending', alert, fireAt, targets: [{ id: target, channel }], checkAt: 0 };
    const run = { id: 'live', config: { name: 'live' }, log: [], alerted: { at: fireAt, confirm } } as unknown as Run;
    const jobs: string[] = [];
    const tracked = Object.create(api) as CriblApi;
    tracked.createJob = async (q, e, l) => { const id = await api.createJob(q, e, l); jobs.push(id); return id; };
    try {
      for (let i = 0; i < 60 && (confirm.state === 'pending' || confirm.state === 'running'); i++) {
        await checkAlertSent(run, { api: tracked, now: () => Date.now(), engine: 'backend' });
        if (confirm.state === 'running') await new Promise((r) => setTimeout(r, 1000));
      }
      log('confirm', confirm.state, JSON.stringify(confirm.sent), run.log.map((l) => l.message).join(' | '));
      expect(confirm.state).toBe('sent');
      expect(confirm.sent?.[0].id).toBe(target);
      expect(Math.abs(confirm.sent![0].at - Number(row.at) * 1000)).toBeLessThan(1000);
    } finally {
      for (const id of jobs) await api.deleteJob(id).catch(() => undefined);
    }
  }, 180_000);
});
