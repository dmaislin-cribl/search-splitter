// The app-wide "Stream needs you" banner (src/components/StreamActionBanner.tsx): which Worker
// Groups the user must commit and deploy, and for which runs.
import type { RunSummary } from './types.js';

export interface StreamAction {
  group: string;
  hold: Array<{ id: string; name: string }>;
  cleanup: Array<{ id: string; name: string }>;
}

/** Per Worker Group: the runs on hold and the finished runs whose cleanup isn't live. Pure, for tests. */
export function streamActions(summaries: RunSummary[]): StreamAction[] {
  const by = new Map<string, StreamAction>();
  const of = (g: string) => by.get(g) ?? (by.set(g, { group: g, hold: [], cleanup: [] }), by.get(g)!);
  for (const s of summaries) {
    if (s.status === 'running') for (const g of new Set((s.streamHold ?? []).map((h) => h.group))) of(g).hold.push({ id: s.id, name: s.name });
    for (const g of s.streamCleanup ?? []) of(g).cleanup.push({ id: s.id, name: s.name });
  }
  return [...by.values()].sort((a, b) => a.group.localeCompare(b.group));
}
