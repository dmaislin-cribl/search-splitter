import type { CriblApi } from '../../shared/api';
import { countQuery, sizeQuery } from '../../shared/query';
import type { Sample } from '../../shared/suggest';

/**
 * Runs one count search over [earliest, latest) and measures it: events, bytes of _raw, and how long
 * Cribl spent searching. Falls back to a plain count when adding up _raw lengths fails (some sources
 * have no _raw). Throws when the search fails, times out, or `isCurrent` turns false (superseded).
 */
export async function measureWindow(api: CriblApi, query: string, earliest: number, latest: number, isCurrent: () => boolean, exact?: string): Promise<Sample> {
  // `exact`: a count query that already returns `events` (Migrate from Splunk counts with Splunk).
  let q = exact ?? sizeQuery(query);
  for (let attempt = 0; ; attempt++) {
    const t0 = Date.now();
    const id = await api.createJob(q, earliest, latest);
    try {
      if (!(await api.waitForJob(id, { timeoutMs: 90_000, timeoutMessage: 'Counting took longer than 90 seconds.', isCurrent }))) {
        throw new Error('superseded');
      }
      const res = await api.results(id, 1);
      const info = (await api.listJobs({ ids: [id], limit: 1 }).catch(() => undefined))?.items[0];
      const ran = info?.started && info.completed ? info.completed - info.started : Date.now() - t0;
      const events = Number(res.rows[0]?.events ?? 0);
      const bytes = Number(res.rows[0]?.bytes);
      return {
        seconds: latest - earliest,
        events: Number.isFinite(events) ? events : 0,
        bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : undefined,
        searchSeconds: ran / 1000,
      };
    } catch (err) {
      await api.cancelJob(id).catch(() => undefined);
      if (attempt === 0 && !exact && isCurrent() && q !== countQuery(query) && !/longer than/.test(String(err))) {
        q = countQuery(query);
        continue;
      }
      throw err;
    }
  }
}
