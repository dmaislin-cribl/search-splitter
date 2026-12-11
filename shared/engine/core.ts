// Shared engine plumbing: EngineDeps, the run log, error helpers, transient-error waits.
import { ApiError, type CriblApi } from '../api.js';
import type { Chunk, EngineKind, LakeLayout, LakeSearchVersion, LogEntry, Run } from '../types.js';
import { retrySafe } from '../limits.js';

export interface EngineDeps {
  api: CriblApi;
  now: () => number;
  engine: EngineKind;
  /** Persists the run mid-step. Called after a launch intent is recorded and before the job is
   * created, so a crash in between can be detected instead of silently launching twice. */
  checkpoint?: (run: Run) => Promise<void>;
  /** Stop launching new work when the caller's API budget is nearly spent. */
  canSpend?: (calls: number) => boolean;
  /**
   * Takes a named lease (best effort: the KV store has no compare-and-set). Resolves to a release
   * function, or undefined when someone else holds it. Without it (tests, one-off callers) the engine
   * runs unlocked, which is safe for a single engine.
   */
  lock?: (name: string, ttlMs: number) => Promise<(() => Promise<void>) | undefined>;
  /** Names of other active runs whose Stream setup uses this Route (a reusable one), so cleanup
   * never disables or removes it under them. Without it, a reusable Route is only kept. */
  routeInUse?: (routeId: string, exceptRunId: string) => Promise<string[]>;
  /** Records that an alert was queued for these saved searches, so idle ones can be deleted later. */
  markAlertSearches?: (savedIds: string[], at: number) => Promise<void>;
}

/** A launch intent older than this with no job id means the engine died mid-launch. */
export const LAUNCH_GRACE_MS = 2 * 60_000;
/** Lake verify: re-count this often until two counts match. */
export const VERIFY_INTERVAL_MS = 30_000;
/** Lake verify: give up waiting for counts to settle after this long. */
export const VERIFY_DEADLINE_MS = 15 * 60_000;
const MAX_LOG = 300;
export const MAX_POLL_ERRORS = 5;

export type PollErrors = Chunk & { pollErrors?: number; throttles?: number };

/** Error text from Cribl can be long (stack traces, whole queries). Cap it so run documents stay
 * small in the KV store: 1,000 chunks x 300 log lines must not grow without bound. */
const MAX_TEXT = 600;
export const clip = (t: string): string => (t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t);

export function log(run: Run, at: number, level: LogEntry['level'], message: string, chunkId?: string): void {
  run.log.push({ at, level, message: clip(message), ...(chunkId ? { chunkId } : {}) });
  if (run.log.length > MAX_LOG) run.log.splice(0, run.log.length - MAX_LOG);
}

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function isChunkTerminal(c: Chunk): boolean {
  return c.status === 'completed' || c.status === 'failed' || c.status === 'canceled' || c.status === 'split';
}

export function backoffMs(attempt: number, base = 5_000, cap = 120_000): number {
  return Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
}

export function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function resetChunk(c: Chunk): void {
  // Keep counting launches across Retry, so a new attempt never reuses an old attempt's Lake tag.
  c.tries = Math.max(c.tries ?? 0, c.attempts);
  c.status = 'pending';
  c.attempts = 0;
  for (const k of [
    'notBefore', 'jobId', 'jobStatus', 'cacheTag', 'eventCount', 'sentCount', 'droppedCount',
    'maybeTruncated', 'sourceCapped', 'splunk', 'countIsMinimum', 'error', 'startedAt', 'completedAt', 'launchedAt', 'pollErrors', 'throttles', 'check', 'writtenCount', 'progress', 'bytesRead', 'eventsScanned', 'provisioning', 'provisionedMs', 'provisionCheckedAt',
  ] as const) {
    delete (c as PollErrors)[k];
  }
}

/** Records a failed attempt and schedules a retry if any are left. */
export function failAttempt(run: Run, c: Chunk, now: number, reason: string, retryable = true): void {
  const maxAttempts = run.config.retries + 1;
  if (c.jobId) c.lastJobId = c.jobId; // keep the failed attempt's job so it can still be opened
  delete c.jobId;
  delete (c as PollErrors).pollErrors;
  delete c.provisioning;
  delete c.provisionedMs;
  delete c.provisionCheckedAt;
  if (retryable && c.attempts < maxAttempts) {
    // Migrate from Splunk, paged: a retry starts a new Splunk job, except after pages a delivery
    // can't take back (Direct to Stream, untagged exports): then it reads the same page again.
    if (c.splunk) {
      if (c.splunk.phase === 'page' && (c.splunk.pages ?? 0) > 0 && !retrySafe(run)) c.splunk.retry = true;
      else delete c.splunk;
    }
    c.status = 'pending';
    c.notBefore = now + backoffMs(c.attempts, 2_000, 60_000);
    c.error = clip(`Attempt ${c.attempts} failed: ${reason} Retrying.`);
    log(run, now, 'warn', `Attempt ${c.attempts} failed: ${reason} Retrying.`, c.id);
  } else {
    c.status = 'failed';
    c.error = clip(reason);
    c.completedAt = now;
    log(run, now, 'error', `Failed: ${reason}`, c.id);
  }
}

export function permissionHint(message: string): string | undefined {
  const grant = runtimeGrant(message);
  if (grant) {
    return `${message} This needs the Search permission ${grant}: an admin can grant it to the app (GET on /m/default_search/search/srr/${grant}, included in the app's policies) or to your role.`;
  }
  if (/not allowed to (export|send)|permission denied|unauthori[sz]ed/i.test(message)) {
    return `${message} Exporting to Lake or sending to Stream needs that permission and access to the dataset.`;
  }
  if (/forbidden|HTTP 403/i.test(message)) {
    return `${message} The call was not allowed. Check that the app is shared with you, that its policies were approved, and your own role.`;
  }
  return undefined;
}

/** The Search runtime permission behind an operator refusal, e.g. exportToLake. */
export function runtimeGrant(message: string): string | undefined {
  if (/not allowed to export data to lake dataset/i.test(message)) return 'exportToLake';
  if (/not allowed to export data to lakehouse engine dataset/i.test(message)) return 'exportToSearchEngine';
  if (/not allowed to send .*(worker ?group|group)/i.test(message)) return 'sendToCustomWorkerGroup';
  if (/not allowed to send .*url/i.test(message)) return 'sendToUrl';
  return undefined;
}

/**
 * A permission failure is final: the attempt fails with a message naming the missing grant. Runs
 * execute on Cribl, where backend functions act with the app's approved policies alone, so the fix
 * is an admin approving them. (Older builds: a server-side refusal moved the run to the browser.)
 */
/**
 * Cribl Search refused the query itself (a KQL syntax error). Every chunk runs the same query, so a
 * retry can't succeed: the caller fails the run's unstarted chunks instead of retrying each one.
 */
export function isQueryError(e: unknown): boolean {
  if (!(e instanceof ApiError) || e.status !== 400) return false;
  return /KustoError|mismatched input|no viable alternative|extraneous input|missing .* at|syntax error|parse error/i.test(e.message);
}

/** Matches the words below, so the run can end as failed. */
export const QUERY_ERROR = /Cribl Search could not read the query/;

/** The words shown for a query Cribl can't parse. */
export function queryErrorText(msg: string): string {
  return `Cribl Search could not read the query: ${msg} Every chunk runs the same query, so the other chunks were not started. Fix the query (Test query on New run shows the error) and start the run again.`;
}

export function permissionFailure(run: Run, c: Chunk, now: number, hint: string): void {
  failAttempt(run, c, now, hint, false);
}

// ---- Commands ------------------------------------------------------------------------------------

/** Applies a user command. Returns the new run. Stop cancels in-flight jobs (best effort). */
export const CREATE_RETRY_MS = 15 * 60_000;

/** Throttling, a server error or a network error: worth trying again. */
export function isTransient(e: unknown): boolean {
  if (e instanceof ApiError) return e.status === 408 || e.status === 429 || e.status >= 500;
  // fetch() rejects with a TypeError on network failures; our own errors are plain Errors.
  return e instanceof TypeError || (e instanceof Error && /fetch failed|network|ECONNRESET|ETIMEDOUT|socket hang up|aborted/i.test(e.message));
}

/** A create step hit a transient error: wait and try again on a later step, up to CREATE_RETRY_MS. */
export function waitOnTransient(run: Run, now: number, e: unknown, what: string): boolean {
  const cache = run.cache!;
  if (!isTransient(e)) return false;
  cache.createErrorSince ??= now;
  if (now - cache.createErrorSince > CREATE_RETRY_MS) return false;
  const tries = (cache.createRetries = (cache.createRetries ?? 0) + 1);
  cache.createRetryAt = now + backoffMs(tries, 5_000, 120_000) + (e instanceof ApiError && e.retryAfterMs ? Math.min(e.retryAfterMs, 120_000) : 0);
  if (tries === 1) log(run, now, 'warn', `Could not create ${what} yet (${errMessage(e)}). Trying again for up to ${CREATE_RETRY_MS / 60_000} minutes.`);
  return true;
}

export function createDue(run: Run, now: number): boolean {
  return (run.cache?.createRetryAt ?? 0) <= now;
}

export function createDone(run: Run): void {
  delete run.cache!.createErrorSince;
  delete run.cache!.createRetries;
  delete run.cache!.createRetryAt;
}

/** What a new Lake dataset's layout adds, for the log: " as Parquet, Lake Partitions region, source". */
export function layoutText(l: LakeLayout | undefined): string {
  const parts: string[] = [];
  if (l?.format) parts.push(`as ${l.format === 'parquet' ? 'Parquet' : 'JSON'}`);
  if (l?.partitions?.length) parts.push(`Lake Partitions ${l.partitions.join(', ')}`);
  return parts.length ? ` (${parts.join(', ')}; hourly time partitions are automatic)` : '';
}

/**
 * Creates a Lake dataset with its layout (format, Lake Partitions). If Cribl refuses the layout, the
 * dataset is still created and the run log says so. Returns false when the dataset already existed.
 */
export async function createLakeDatasetLogged(
  run: Run,
  deps: EngineDeps,
  lakeId: string,
  id: string,
  create: { retentionDays: number; searchVersion?: LakeSearchVersion } & LakeLayout,
  description: string,
): Promise<boolean> {
  const layout = create.format || create.partitions?.length ? { format: create.format, partitions: create.partitions } : undefined;
  const r = await deps.api.createLakeDataset(lakeId, id, create.retentionDays, description, create.searchVersion, layout);
  if (r.layoutRefused) {
    log(run, deps.now(), 'warn', `Cribl did not take the format or Lake Partitions for ${id}, so it was created with Cribl's defaults (still partitioned by hour). Set them in Cribl Lake if you need them. ${r.layoutRefused}`);
  }
  return r.created;
}
