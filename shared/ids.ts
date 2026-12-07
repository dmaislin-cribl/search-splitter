// Ids of the objects the app creates in Cribl, in one place. Every Stream write checks its target
// with assertAppId, so the app can only ever change or delete what it created itself: Cribl's
// policies can't express a prefix (a grant covers /m/*/system/outputs/* whole), so this is the guard.

/** Everything the app creates in Stream and Search (Routes, Output Routers, Destinations, alerts). */
export const APP_PREFIX = 'search_splitter_';
/** Routes and Output Routers. */
export const ROUTE_PREFIX = APP_PREFIX;
/** Cribl Lake Destinations the app creates for a Lake dataset (kept after runs; offered in pickers). */
export const LAKE_OUTPUT_PREFIX = `${APP_PREFIX}lake_`;
/** The Lake dataset run alerts are written to, and the saved searches that read it. */
export const ALERTS_DATASET = `${APP_PREFIX}alerts`;
export const ALERT_SEARCH_PREFIX = `${APP_PREFIX}alert_`;
/** Temporary Lake cache datasets (the name predates the app's rename; kept so old caches are found). */
export const CACHE_DATASET_PREFIX = 'SearchChunker2_Cache_';
/** The only Source the app may change (turn on), and only when asked. */
export const CRIBL_HTTP_ID = 'in_cribl_http';

/** The id of the Cribl Lake Destination the app creates for a Lake dataset. */
export function lakeOutputId(datasetId: string): string {
  return `${LAKE_OUTPUT_PREFIX}${datasetId.replace(/[^A-Za-z0-9_]/g, '_')}`.slice(0, 120);
}

export function isAppId(id: unknown): id is string {
  return typeof id === 'string' && id.startsWith(APP_PREFIX) && id.length > APP_PREFIX.length;
}

/** Throws unless `id` is one of the app's own objects. `what` names it in the error ("Route", "Destination"). */
export function assertAppId(id: unknown, what: string, action = 'change'): asserts id is string {
  if (!isAppId(id)) throw new Error(`Refusing to ${action} ${what} ${String(id)}: the app only ${action}s its own (${APP_PREFIX}*).`);
}
