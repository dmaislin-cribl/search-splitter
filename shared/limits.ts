// Where Cribl's per-search results limit ("max results per search", the Usage Group results limit)
// can cut events off. Cribl applies it to the results a search job keeps, not to what export writes:
//  - Search only: the results are the output, so they are capped.
//  - export to lake: writes every event. With tee=true the job also keeps results, and those are
//    capped, but the dataset gets everything (Cribl's "Search: Set Max Results" e2e tests).
//  - export to search (Lakehouse) with tee=true: Cribl adds LIMIT maxResultsPerSearch to the query,
//    so the write itself is capped. With tee=false it is not.
//  - send: not confirmed either way, so it is treated as capped.

import { writesAsItRuns } from './query.js';
import type { RunConfig } from './types.js';

type LimitConfig = Pick<RunConfig, 'delivery' | 'export'>;

/** True when a chunk that reaches the row limit may have lost events. */
export function rowLimitApplies(config: LimitConfig): boolean {
  if (config.delivery === 'search' || config.delivery === 'direct') return true;
  if (config.delivery === 'export') return config.export?.kind === 'search' && !!config.export.tee;
  return false; // Lake cache: export to lake writes every event
}

/**
 * The source's own limit per request (config.sourceLimit, for example Exabeam's Search API: 3,000
 * events by default, no paging). A chunk that returns that many was probably cut off by the API
 * before Cribl saw the rest, so it applies to every delivery. Only what the query kept is counted:
 * a filter after the dataset can hide a cut-off chunk, which is why chunks are sized well under it.
 */
export function sourceCapped(config: Pick<RunConfig, 'sourceLimit'>, count: number | undefined): boolean {
  const lim = config.sourceLimit;
  return !!lim && lim > 0 && count !== undefined && count >= lim;
}

/** True when the run counts chunks from the job's kept results, which stop at the row limit
 * although the write did not (export to lake with tee=true). The count is then a minimum. */
export function keptResultsCapCount(config: LimitConfig): boolean {
  return config.delivery === 'export' && config.export?.kind === 'lake' && !!config.export.tee;
}

/**
 * Whether a chunk whose last attempt may have written can be launched again without asking.
 * Search-only and Lake-cache runs: yes (Lake reads only the tag of the attempt that completes).
 * Tagged exports: yes, because every row carries its attempt's tag, so leftovers are counted and
 * can be filtered out. Direct to Stream and untagged exports: no, a retry could duplicate events.
 */
export function retrySafe(run: { config: Pick<RunConfig, 'delivery' | 'export'> }): boolean {
  if (!writesAsItRuns(run.config.delivery)) return true;
  return run.config.delivery === 'export' && !!run.config.export?.tag;
}
