// Base path for Cribl API calls from a backend endpoint. The runtime's wrapped `fetch` sends product
// paths (`/api/v1/m/...`, `/api/v1/products/...`) to the Leader unprefixed and routes
// `/api/v1/kvstore/...` to this installation's own KV store, attaching the capability token
// (CRIBL-44255, app-backend-runtime sdk.ts).
export const API_BASE = '/api/v1';

/** Max Cribl API calls one tick makes. Backend callbacks are rate-limited per installation
 * (AppBackendCallbackLimiter: 30/min; 50-100/min in some deployments). Ticks fire every minute, so
 * staying at 25 leaves room for a manual kick and avoids 429s on the callbacks themselves. */
export const CALL_BUDGET_PER_TICK = 25;

/** How long one tick keeps working before returning. The cron fires every minute; the lease stops
 * overlapping ticks from both driving. Must stay below the endpoint timeout in config/backend.yml. */
export const TICK_WORK_MS = 50_000;
export const LEASE_TTL_MS = 90_000;

export const APP_ID = 'search-splitter';
export const ENGINE_VERSION = 2;
