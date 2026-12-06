// Audit log of changes the app makes outside itself (today: Usage Group results limits), with the
// group as it was before, so a change can be undone. KV: audit/<id>.

import { resultsLimitOf, type UsageGroup } from './usageGroups.js';

export interface AuditEntry {
  id: string;
  at: number;
  by?: string;
  kind: 'usage-group';
  /** Usage Group id. */
  target: string;
  summary: string;
  before: UsageGroup;
  after: UsageGroup;
  /** Set when this change was undone, with the entry that undid it. */
  undoneAt?: number;
  undoneBy?: string;
  undoId?: string;
  /** This entry undid another. */
  undoes?: string;
}

export function newAuditId(now = Date.now()): string {
  return `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** A group with only what PATCH accepts back (no read-only counts). */
export function restorable(g: UsageGroup): UsageGroup {
  const { usersCount: _drop, ...rest } = g;
  return rest as UsageGroup;
}

export function usageGroupChange(before: UsageGroup, after: UsageGroup, by: string | undefined, now: number, undoes?: string): AuditEntry {
  const from = resultsLimitOf(before);
  const to = resultsLimitOf(after);
  const fmt = (n?: number) => (n === undefined ? 'no rule' : n.toLocaleString());
  return {
    id: newAuditId(now),
    at: now,
    by,
    kind: 'usage-group',
    target: before.id,
    summary: `${undoes ? 'Undid: ' : ''}Results limit of Usage Group "${before.id}" from ${fmt(from)} to ${fmt(to)}`,
    before: restorable(before),
    after: restorable(after),
    undoes,
  };
}

/**
 * Whether undoing `entry` is safe now: it hasn't been undone, and the group's limit is still what
 * this change set (otherwise someone changed it since, and undoing would overwrite their change).
 */
export function undoCheck(entry: AuditEntry, current: UsageGroup | undefined): { ok: boolean; reason?: string } {
  if (entry.undoneAt) return { ok: false, reason: 'Already undone.' };
  if (!current) return { ok: false, reason: `Usage Group "${entry.target}" no longer exists.` };
  if (resultsLimitOf(current) !== resultsLimitOf(entry.after)) {
    return { ok: false, reason: `The limit is now ${resultsLimitOf(current)?.toLocaleString() ?? 'unset'}, not ${resultsLimitOf(entry.after)?.toLocaleString() ?? 'unset'}: it changed since. Undoing would overwrite that change.` };
  }
  return { ok: true };
}

/** The group to PATCH to undo `entry`: the current group with the old results limit rule only,
 * so membership and other rules changed since are kept. */
export function undoGroup(entry: AuditEntry, current: UsageGroup): UsageGroup {
  const rules = { ...current.rules };
  const old = entry.before.rules?.maxResultsPerSearch;
  if (old) rules.maxResultsPerSearch = old;
  else delete rules.maxResultsPerSearch;
  return restorable({ ...current, rules });
}
