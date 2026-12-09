// Generic HTTP API datasets in a query and their provider's arguments, for plan_run, check_http_dataset and run_search.
import { datasetsInQuery, HTTP_DATASET_TYPE } from '../query.js';
import { providerAdvice } from '../httpProvider.js';
import { isSplunkUrl } from '../splunk.js';
import type { SearchDataset } from '../api.js';
import type { ToolContext } from './tools.js';

/** Generic HTTP API datasets the query reads (empty when Cribl can't list datasets). */
export async function httpDatasets(ctx: ToolContext, query: string): Promise<SearchDataset[]> {
  const ids = datasetsInQuery(query);
  if (!ids.length) return [];
  const all = await ctx.api.searchDatasets().catch(() => [] as SearchDataset[]);
  return ids.map((id) => all.find((d) => d.id === id)).filter((d): d is SearchDataset => d?.type === HTTP_DATASET_TYPE);
}

/** The provider's arguments checked against the query (shared/httpProvider.ts), or undefined when it can't be read. */
export async function httpDatasetCheck(ctx: ToolContext, d: SearchDataset, query: string) {
  if (!d.provider) return undefined;
  const pv = await ctx.api.httpProvider(d.provider).catch(() => undefined);
  if (!pv) return undefined;
  const a = providerAdvice(query, d, pv);
  // A provider that calls Splunk's search API: the Migrate from Splunk goal builds the query.
  return a ? { ...a, splunk: pv.endpoints.some((e) => isSplunkUrl(e.url)) } : undefined;
}
