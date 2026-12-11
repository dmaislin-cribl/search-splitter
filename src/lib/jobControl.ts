// Stopping and removing search jobs from the UI, with a truthful answer. A search the server-side
// engine started is owned by the app, so the user's browser may not be allowed to cancel or delete
// it; then the app's own endpoint does it (backend/engine.ts, jobAction), for this app's jobs only.
import { isTerminalJobStatus } from '../../shared/api';
import { api, store } from './clients';
import { backendJobAction, type JobActionResult } from './backend';

export interface StopOutcome {
  stopped: boolean;
  /** Cribl's last status ('gone' when Cribl no longer has the job). */
  status: string;
  error?: string;
}

const ended = (s: string | undefined) => !!s && (s === 'gone' || isTerminalJobStatus(s));

/** Cancel a job and wait until Cribl reports it ended; falls back to the app's endpoint. */
export async function stopJob(id: string): Promise<StopOutcome> {
  const status = await api.cancelAndWait(id);
  if (ended(status)) return { stopped: true, status };
  const r: JobActionResult | undefined = (await backendJobAction('cancel', [id]).catch((e): JobActionResult[] => [{ id, done: false, error: e instanceof Error ? e.message : String(e) }]))[0];
  if (r?.done) return { stopped: true, status: r.status ?? 'canceled' };
  return { stopped: false, status: r?.status ?? status, ...(r?.error ? { error: r.error } : {}) };
}

/** Stop a job if needed, then delete it from Search history and forget the app's record of it. */
export async function removeJob(id: string): Promise<StopOutcome> {
  const stop = await stopJob(id);
  if (stop.status !== 'gone') {
    try {
      await api.deleteJob(id);
    } catch (e) {
      const r = (await backendJobAction('delete', [id]).catch(() => []))[0];
      if (!r?.done) {
        await store.untrackJob(id).catch(() => undefined);
        return { stopped: stop.stopped, status: stop.status, error: r?.error ?? (e instanceof Error ? e.message : String(e)) };
      }
    }
  }
  await store.untrackJob(id).catch(() => undefined);
  return { stopped: true, status: 'deleted' };
}
