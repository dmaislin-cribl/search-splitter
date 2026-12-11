// Which searches the app is waiting on while Cribl Search provisions compute for them (v2 datasets
// start compute on demand). Fed by CriblApi.onProvisioning (src/lib/clients.ts); read by ProvisioningNotice.
import { useSyncExternalStore } from 'react';
import type { Provisioning } from '../../shared/api';

const jobs = new Map<string, Provisioning>();
const listeners = new Set<() => void>();
let snapshot: Provisioning | undefined;

/** Record a job's provisioning state (undefined when it stops). */
export function noteProvisioning(jobId: string, state: Provisioning | undefined): void {
  if (state) jobs.set(jobId, state);
  else jobs.delete(jobId);
  // 'cold' (instances being provisioned) wins over 'warm' (getting them ready).
  const next = jobs.size ? ([...jobs.values()].includes('cold') ? 'cold' : 'warm') : undefined;
  if (next === snapshot) return;
  snapshot = next;
  for (const l of listeners) l();
}

/** Whether any search the page waits on is provisioning, and how far along. */
export function useProvisioning(): Provisioning | undefined {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => listeners.delete(l); },
    () => snapshot,
  );
}
