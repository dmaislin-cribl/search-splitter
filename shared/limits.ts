// Where Cribl's per-search results limit ("max results per search", the Usage Group results limit)
// can cut events off. Cribl applies it to the results a search job keeps, not to what export writes:
//  - Search only: the results are the output, so they are capped.
//  - export to lake: writes every event. With tee=true the job also keeps results, and those are
//    capped, but the dataset gets everything (Cribl's "Search: Set Max Results" e2e tests).
//  - export to search (Lakehouse) with tee=true: Cribl adds LIMIT maxResultsPerSearch to the query,
//    so the write itself is capped. With tee=false it is not.
//  - send: not confirmed either way, so it is treated as capped.

import type { RunConfig } from './types.js';

type LimitConfig = Pick<RunConfig, 'delivery' | 'export'>;

/** True when a chunk that reaches the row limit may have lost events. */
export function rowLimitApplies(config: LimitConfig): boolean {
  if (config.delivery === 'search' || config.delivery === 'direct') return true;
  if (config.delivery === 'export') return config.export?.kind === 'search' && !!config.export.tee;
  return false; // Lake cache: export to lake writes every event
}

/** True when the run counts chunks from the job's kept results, which stop at the row limit
 * although the write did not (export to lake with tee=true). The count is then a minimum. */
export function keptResultsCapCount(config: LimitConfig): boolean {
  return config.delivery === 'export' && config.export?.kind === 'lake' && !!config.export.tee;
}
