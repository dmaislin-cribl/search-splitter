// Cribl Search Usage Groups and their Results limit, checked against a run's chunks.
//
// REST (confirmed in Cribl source and docs, not on a live org): GET /m/default_search/search/usage-groups
// lists groups (an admin sees all, with `users`; anyone else sees only their own group, its rules
// already capped by the system group). PATCH /m/default_search/search/usage-groups/:id takes the
// complete group (no partial updates). The Results limit is `rules.maxResultsPerSearch.limit`:
// default 50,000, at most 10,000,000. The `system` group caps every other group. A Search Admin can
// raise the limit for one search with `set max_results_per_search=N;`; others can only lower it.

export const SYSTEM_GROUP = 'system';
export const DEFAULT_GROUP = 'default';
export const DEFAULT_API_GROUP = 'default_api_credentials';
export const RESULTS_DEFAULT = 50_000;
export const RESULTS_MAX = 10_000_000;

export interface UsageGroup {
  id: string;
  description?: string;
  enabled?: boolean;
  rules: Record<string, { type?: string; limit?: number | string } | undefined>;
  /** Members by user or API Credential ID (admins only). */
  users?: Record<string, unknown>;
  usersCount?: number;
  [k: string]: unknown;
}

export function resultsLimitOf(g: UsageGroup | undefined): number | undefined {
  const v = g?.rules?.maxResultsPerSearch?.limit;
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * The group a member falls in: the group listing any of `ids` as a member; when the list has no
 * members (a non-admin's view), their only non-system group; otherwise `default`
 * (or `default_api_credentials` for API Credentials).
 */
export function groupFor(groups: UsageGroup[], ids: string[], apiCredential = false): UsageGroup | undefined {
  const keys = ids.filter(Boolean).map((k) => k.toLowerCase());
  const byMember = groups.find((g) => g.id !== SYSTEM_GROUP && g.users && Object.keys(g.users).some((u) => keys.includes(u.toLowerCase())));
  if (byMember) return byMember;
  const others = groups.filter((g) => g.id !== SYSTEM_GROUP);
  if (others.length === 1 && !others[0].users) return others[0];
  return groups.find((g) => g.id === (apiCredential ? DEFAULT_API_GROUP : DEFAULT_GROUP)) ?? groups.find((g) => g.id === DEFAULT_GROUP);
}

export interface ResultsLimit {
  /** What one search can return: the group's limit, capped by the system group's. */
  effective: number;
  group?: UsageGroup;
  groupLimit?: number;
  systemLimit?: number;
  /** Which one sets `effective`. */
  setBy: 'group' | 'system' | 'default';
}

export function effectiveResultsLimit(groups: UsageGroup[], group: UsageGroup | undefined): ResultsLimit {
  const system = groups.find((g) => g.id === SYSTEM_GROUP);
  const systemLimit = resultsLimitOf(system);
  const groupLimit = group && group.id !== SYSTEM_GROUP ? resultsLimitOf(group) : undefined;
  const base = groupLimit ?? systemLimit ?? RESULTS_DEFAULT;
  const effective = Math.min(base, systemLimit ?? RESULTS_MAX);
  const setBy = systemLimit !== undefined && systemLimit <= base && groupLimit !== undefined && systemLimit < groupLimit ? 'system' : groupLimit !== undefined ? 'group' : systemLimit !== undefined ? 'system' : 'default';
  return { effective, group, groupLimit, systemLimit, setBy };
}

/** A round limit with room for the busiest chunk (twice its events), never above 10,000,000. */
export function suggestedLimit(busiestChunkEvents: number): number {
  const want = Math.max(RESULTS_DEFAULT, busiestChunkEvents * 2);
  const steps = [100_000, 250_000, 500_000, 1_000_000, 2_000_000, 2_500_000, 5_000_000, RESULTS_MAX];
  return steps.find((s) => s >= want) ?? RESULTS_MAX;
}

/**
 * The complete group to PATCH with a new Results limit. Everything else Cribl returned (members,
 * description, other rules) is sent back unchanged, because the endpoint replaces the whole group.
 */
export function withResultsLimit(g: UsageGroup, limit: number): UsageGroup {
  if (!Number.isInteger(limit) || limit < 1 || limit > RESULTS_MAX) throw new Error(`The results limit must be a whole number from 1 to ${RESULTS_MAX.toLocaleString('en-US')}.`);
  const { usersCount: _count, ...rest } = g;
  return { ...rest, rules: { ...g.rules, maxResultsPerSearch: { type: 'maxResultsPerSearch', limit } } };
}

export interface LimitCheck {
  /** Events in the busiest chunk (average × peak factor). */
  busiest: number;
  limit: number;
  over: boolean;
  /** Chunks this close to the limit (half or more) are flagged as near. */
  near: boolean;
  /** Even 10,000,000 is not enough: only smaller chunks help. */
  beyondMax: boolean;
  suggested: number;
}

export function checkChunksAgainstLimit(perChunk: number, peak: number, limit: number): LimitCheck {
  const busiest = Math.ceil(perChunk * Math.max(1, peak));
  return {
    busiest,
    limit,
    over: busiest >= limit,
    near: busiest >= limit * 0.5,
    beyondMax: busiest >= RESULTS_MAX,
    suggested: suggestedLimit(busiest),
  };
}
