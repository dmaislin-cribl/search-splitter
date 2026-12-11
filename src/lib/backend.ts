// Talks to the app's own backend endpoint (backend/engine.ts).
import { appFetch } from './appFetch';
import { apiUrl } from './env';

export type BackendState = { available: true } | { available: false; reason: string };

let probe: Promise<BackendState> | undefined;

/** Is the server-side engine deployed and reachable? Cached for the session. */
export function probeBackend(force = false): Promise<BackendState> {
  if (force) probe = undefined;
  probe ??= (async (): Promise<BackendState> => {
    try {
      const res = await appFetch(`${apiUrl()}/endpoints/engine`);
      if (!res.ok) return { available: false, reason: `The server-side engine answered HTTP ${res.status}.` };
      const body = await res.json().catch(() => undefined);
      return body?.ok ? { available: true } : { available: false, reason: 'The server-side engine gave an unexpected answer.' };
    } catch (e) {
      return { available: false, reason: `The server-side engine is not reachable (${e instanceof Error ? e.message : String(e)}).` };
    }
  })();
  return probe;
}

/** Asks the backend to run a tick now instead of waiting for the next minute. Fire and forget. */
export function kickBackend(): void {
  void appFetch(`${apiUrl()}/endpoints/engine`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Prefer: 'respond-async' },
    body: JSON.stringify({ kick: true }),
  }).catch(() => undefined);
}

export interface JobActionResult { id: string; done: boolean; status?: string; error?: string }

/** Cancel or delete the app's own searches as the app (the server-side engine's jobs are owned by the app). */
export async function backendJobAction(jobAction: 'cancel' | 'delete', jobIds: string[]): Promise<JobActionResult[]> {
  const res = await appFetch(`${apiUrl()}/endpoints/engine`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jobAction, jobIds }),
  });
  if (!res.ok) throw new Error(`The server-side engine answered HTTP ${res.status}.`);
  const body = await res.json().catch(() => undefined);
  return Array.isArray(body?.results) ? body.results : [];
}
