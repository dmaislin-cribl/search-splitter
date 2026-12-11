// App KV store layout. Each run gets its own keys so the browser and the backend never rewrite one
// shared array (the original app kept every run in a single `runs/history` value).
//
//   settings                         Settings
//   runs/doc/<runId>                 Run (full document; written only by whoever holds the lease)
//   runs/sum/<runId>                 RunSummary (small; for the Runs list)
//   active/<engine>/<runId>          marker: run still needs an engine (removed when it finishes)
//   cmd/<runId>/<commandId>          Command queued by the UI, consumed by the engine
//   lease/<name>                     { holder, until } — one engine pass at a time; lease/stream/<group> for Routing table writes
//   health/engine                    EngineHealth (shared/health.ts), written by ticks that drove a run
//   jobs/<jobId>                     TrackedJob: a search started from a query panel or the job viewer
//   prefs/<user>                     UserPrefs
//   diag/<runId>                     Diagnosis: the latest Diagnose slowness result for the run
//   schedules/doc/<id>               Schedule
//   schedules/next/<id>/<epoch s>    marker: the schedule's next start (listed by every engine tick)
//   templates/<id>                   RunTemplate (shared/templates.ts)

import type { Diagnosis } from './flow.js';
import { ApiError, type CallBudget, type FetchFn } from './api.js';
import { leafChunks } from './chunking.js';
import { runStats } from './runStats.js';
import { destinationKey } from './deliver.js';
import type { AuditEntry } from './audit.js';
import { migrateRun } from './migrate.js';
import { alertEvents } from './notify.js';
import type { RunTemplate } from './templates.js';
import { nextKey, parseNextKey, type Schedule } from './schedules.js';
import {
  DEFAULT_SETTINGS,
  type Command,
  type EngineKind,
  type Run,
  type RunConfig,
  type RunSummary,
  type Settings,
} from './types.js';


export class KvStore {
  private readonly fetchFn: FetchFn;
  private readonly base: string;
  private readonly budget?: CallBudget;

  constructor(fetchFn: FetchFn, base: string, budget?: CallBudget) {
    this.fetchFn = fetchFn;
    this.base = base.replace(/\/$/, '');
    this.budget = budget;
  }

  private url(key: string): string {
    return `${this.base}/kvstore/${key.split('/').map(encodeURIComponent).join('/')}`;
  }

  async get<T>(key: string): Promise<T | undefined> {
    this.budget?.take();
    const res = await this.fetchFn(this.url(key));
    if (res.status === 404) return undefined;
    if (!res.ok) throw new ApiError(res.status, `Could not read "${key}" from the app store (HTTP ${res.status}).`);
    const text = await res.text();
    if (!text) return undefined;
    let value: unknown = JSON.parse(text);
    // Some KV front ends return the stored string JSON-encoded a second time.
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        /* a genuine string value */
      }
    }
    return value as T;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.budget?.take();
    const res = await this.fetchFn(this.url(key), {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify(value),
    });
    if (!res.ok) throw new ApiError(res.status, `Could not save "${key}" to the app store (HTTP ${res.status}).`);
  }

  async delete(key: string): Promise<void> {
    this.budget?.take();
    const res = await this.fetchFn(this.url(key), { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw new ApiError(res.status, `Could not delete "${key}" (HTTP ${res.status}).`);
  }

  async keys(prefix: string): Promise<string[]> {
    this.budget?.take();
    const res = await this.fetchFn(`${this.base}/kvstore/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prefix }),
    });
    if (!res.ok) throw new ApiError(res.status, `Could not list app store keys (HTTP ${res.status}).`);
    return normalizeKeyList(await res.json()).filter((k) => k.startsWith(prefix));
  }
}

/** The key-list response has been seen as a bare array, `{items}`, or `{keys}`, of strings or `{key}`. */
export function normalizeKeyList(body: unknown): string[] {
  const list = Array.isArray(body)
    ? body
    : ((body as { items?: unknown[]; keys?: unknown[] })?.items ?? (body as { keys?: unknown[] })?.keys ?? []);
  return list
    .map((k) => (typeof k === 'string' ? k : ((k as { key?: string; id?: string })?.key ?? (k as { id?: string })?.id)))
    .filter((k): k is string => typeof k === 'string');
}

/** Where a run's events go, as one comparable string, e.g. `send:group:default` or `export:lake:web`. */
/** Joins the keys of a run with several destinations. */
export const TARGET_SEP = '\n';

export function deliveryTarget(c: RunConfig): string | undefined {
  if (c.delivery === 'lake' && c.lake?.destinations?.length) {
    const keys = c.lake.destinations.map(destinationKey).filter((k): k is string => !!k);
    return keys.length ? keys.join(TARGET_SEP) : undefined;
  }
  if ((c.delivery === 'direct' || c.delivery === 'lake') && c.send) return `send:${c.send.url ? `url:${c.send.url}` : `group:${c.send.group}`}`;
  if (c.delivery === 'export' && c.export) return `export:${c.export.kind}:${c.export.create?.baseId ?? c.export.datasetId}`;
  return undefined;
}

export function summarize(run: Run): RunSummary {
  let done = 0;
  let failed = 0;
  let events = 0;
  let hasEvents = false;
  const leaves = leafChunks(run.chunks);
  let running = 0;
  for (const c of leaves) {
    if (c.status === 'running' || c.status === 'launching') running++;
    if (c.status === 'completed') done++;
    if (c.status === 'failed') failed++;
    const n = c.sentCount ?? c.eventCount;
    if (n !== undefined) {
      events += n;
      hasEvents = true;
    }
  }
  return {
    id: run.id,
    name: run.config.name,
    status: run.status,
    engine: run.engine,
    delivery: run.config.delivery,
    earliest: run.config.earliest,
    latest: run.config.latest,
    timeZone: run.config.timeZone,
    chunkLabel: run.config.chunkLabel,
    running,
    total: leaves.length,
    done,
    failed,
    events: run.cache?.sendEvents ?? run.cache?.verifyCount ?? (hasEvents ? events : undefined),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    datasetId: run.config.lake?.datasetId ?? run.config.export?.datasetId,
    target: deliveryTarget(run.config),
    ...(run.config.splunk?.restore ? { restore: { indexes: run.config.splunk.restore.indexes, requestedAt: run.config.splunk.restore.requestedAt, ...(run.restore ? { state: run.restore.state } : {}) } } : {}),
    query: run.config.query.slice(0, 2000),
    finishedAt: run.finishedAt,
    alertOn: run.config.alert ? alertEvents(run.config.alert) : undefined,
    alertTargets: run.config.alert?.notify?.length ? run.config.alert.notify.map((t) => t.id) : undefined,
    after: run.after,
    part: run.part,
    concurrency: run.throttle?.limit ?? run.config.concurrency,
    startAt: run.startAt,
    stats: runStats(run),
    ...streamHoldOf(run),
  };
}

function streamHoldOf(run: Run): Pick<RunSummary, 'streamHold' | 'streamCleanup'> {
  const hold = (run.streamSetup ?? []).flatMap((s) => (s.state === 'pending' && s.awaiting && run.status === 'running' ? [{ group: s.group, awaiting: s.awaiting }] : []));
  const FIN = new Set<Run['status']>(['completed', 'completed_with_errors', 'failed', 'canceled']);
  const cleanup = FIN.has(run.status) ? [...new Set((run.streamSetup ?? []).filter((s) => s.cleanupUncommitted && s.cleanup === 'completed').map((s) => s.group))] : [];
  return { ...(hold.length ? { streamHold: hold } : {}), ...(cleanup.length ? { streamCleanup: cleanup } : {}) };
}

/** Run states that still need an engine to do something without user input. */
/**
 * Wake-up markers share the schedules' `schedules/next/<id>/<epoch>` keys, so the backend's one
 * list call per tick finds them; this prefix (never a schedule id) tells them apart.
 */
export const LATE_WAKE_PREFIX = 'late~';
export const lateWakeId = (runId: string): string => `${LATE_WAKE_PREFIX}${runId}`;

export function needsEngine(run: Run): boolean {
  if (run.status === 'running') return true;
  // Searches whose cancel failed: the engine keeps trying, whatever the run's status.
  if (run.pendingCancels?.length) return true;
  // A paused run needs the engine only until the chunks that were running finish.
  if (run.status === 'paused') return run.chunks.some((c) => c.status === 'running' || c.status === 'launching');
  // A finished run still owes the cleanup of the Stream Routes it added (shared/streamRouting.ts).
  if (run.streamSetup?.some((s) => s.cleanup === 'pending' || s.cleanup === 'running') && FINISHED.has(run.status)) return true;
  // ...and checks, for up to a day, for the commit and deploy that make that cleanup live.
  if (run.streamSetup?.some((s) => s.cleanupUncommitted && s.cleanup === 'completed' && s.cleanupWatchUntil !== undefined) && FINISHED.has(run.status)) return true;
  // The Lake arrival check: minutes, not days, so the run stays active until it is done.
  if ((run.arrivalCheck?.state === 'pending' || run.arrivalCheck?.state === 'running') && FINISHED.has(run.status)) return true;
  // Send the alert again: the engine sends it (as the app, so the app can delete its alert search later).
  if (run.alertResend && FINISHED.has(run.status)) return true;
  // Checking Cribl's logs for the finish alert's notifications: minutes after the send time.
  if ((run.alerted?.confirm?.state === 'pending' || run.alerted?.confirm?.state === 'running') && FINISHED.has(run.status)) return true;
  // A late recount in progress. A pending one waits idle: the backend wakes it from its marker
  // (lateWakeKey), so a long wait costs nothing per tick; the browser engine has no markers.
  if (run.lateCheck?.state === 'running' && FINISHED.has(run.status)) return true;
  if (run.lateCheck?.state === 'pending' && FINISHED.has(run.status) && run.engine === 'browser') return true;
  // A Lake run waiting for the user only needs the engine once Send is requested.
  return run.status === 'waiting_to_send' && !!run.cache?.sendRequested;
}

const FINISHED = new Set<Run['status']>(['completed', 'completed_with_errors', 'failed', 'canceled']);

/** A search started from the app outside a run (query panels, job viewer reruns). */
export interface TrackedJob {
  id: string;
  query: string;
  /** Where it was started, e.g. "Run Weekly summary · Results" or "Dataset firewall · Search". */
  source: string;
  at: number;
  earliest?: number | string;
  latest?: number | string;
}

/** Preferences kept per Cribl user, under prefs/<user id>. */
export interface UserPrefs {
  /** Older builds: the user chose "Don't show this again" on the tour (no longer read). */
  tourDismissed?: boolean;
  /** The welcome page has been shown to this user (it opens by itself only the first time). */
  welcomeSeen?: boolean;
  /** The user ticked "Show this page when the app starts". */
  welcomeAtStart?: boolean;
  /** Run alerts this user dismissed on the Runs page (run ids, newest last, at most 200). */
  dismissedAlerts?: string[];
  /** Panels this user minimized, by place (for example the flow diagram on New run: "flow:newrun"). */
  collapsed?: Record<string, boolean>;
  /** Diagram sizes this user picked, by place: "small", "medium", "large", "full", or a slider width in pixels ("1080"). */
  sizes?: Record<string, string>;
  /** When this user last opened Ask Billy (epoch ms), for "What happened since". */
  billySeenAt?: number;
  /** Easy (the default) picks chunk sizes and run settings for you; Expert shows every control. */
  mode?: 'easy' | 'expert';
}

/** Whether the welcome page opens by itself: the first time, then only if the user asked for it. */
export function showWelcomeOnStart(prefs: UserPrefs, path: string): boolean {
  return path === '/' && (!prefs.welcomeSeen || !!prefs.welcomeAtStart);
}

/**
 * Where the app opens: Welcome the first time (or every time, if the user ticked it), New run after
 * that. Only when the app opened on its default page (/) and the user is still there, so a link
 * straight into a page, or a click made before the preferences arrived, is never undone.
 */
export function startRedirect(prefs: UserPrefs | undefined, startPath: string, currentPath: string): '/welcome' | '/runs/new' | undefined {
  if (startPath !== '/' || currentPath !== startPath) return undefined;
  return prefs && showWelcomeOnStart(prefs, startPath) ? '/welcome' : '/runs/new';
}

export class RunStore {
  readonly kv: KvStore;
  constructor(kv: KvStore) {
    this.kv = kv;
  }

  // Reads within a few seconds share one request (start-up, StrictMode, the assistant's tool calls).
  private settingsRead?: { at: number; value: Promise<Settings> };
  static readonly SETTINGS_TTL_MS = 5000;

  settings(): Promise<Settings> {
    const now = Date.now();
    if (this.settingsRead && now - this.settingsRead.at < RunStore.SETTINGS_TTL_MS) return this.settingsRead.value.then((s) => ({ ...s }));
    const value = this.kv.get<Partial<Settings>>('settings').then((v) => ({ ...DEFAULT_SETTINGS, ...v }));
    const read = { at: now, value };
    this.settingsRead = read;
    value.catch(() => { if (this.settingsRead === read) this.settingsRead = undefined; });
    return value.then((s) => ({ ...s }));
  }

  async saveSettings(s: Settings): Promise<void> {
    this.settingsRead = undefined;
    await this.kv.put('settings', s);
    this.settingsRead = undefined;
  }

  /** One user's own preferences (for example, whether the tour has been dismissed). */
  // One read of a user's prefs is shared for PREFS_TTL_MS (a page asks from several places at once);
  // a failed read is never cached, and a save replaces it. Throws when the prefs can't be read, so
  // callers never save over prefs they couldn't read.
  static readonly PREFS_TTL_MS = 5000;
  private prefsRead = new Map<string, { at: number; value: Promise<UserPrefs> }>();

  userPrefs(user: string): Promise<UserPrefs> {
    const now = Date.now();
    const hit = this.prefsRead.get(user);
    if (hit && now - hit.at < RunStore.PREFS_TTL_MS) return hit.value.then((p) => structuredClone(p));
    const value = this.kv.get<UserPrefs>(`prefs/${user}`).then((p) => p ?? {});
    const read = { at: now, value };
    this.prefsRead.set(user, read);
    value.catch(() => { if (this.prefsRead.get(user) === read) this.prefsRead.delete(user); });
    return value.then((p) => structuredClone(p));
  }

  async saveUserPrefs(user: string, prefs: UserPrefs): Promise<void> {
    this.prefsRead.delete(user);
    await this.kv.put(`prefs/${user}`, prefs);
    this.prefsRead.set(user, { at: Date.now(), value: Promise.resolve(structuredClone(prefs)) });
  }

  /** The run, migrated to the current schema (shared/migrate.ts). */
  async getRun(id: string): Promise<Run | undefined> {
    const raw = await this.kv.get<Run>(`runs/doc/${id}`);
    return raw && migrateRun(raw).doc;
  }

  /**
   * Writes the run, its summary, and its active marker. The marker is only rewritten when it
   * changes (`wasActive`), which keeps a backend tick's API calls down.
   * Pass `engineChanged` when a run moves between engines, to clear the old engine's marker.
   */
  async saveRun(run: Run, opts: { wasActive?: boolean; engineChanged?: boolean } = {}): Promise<void> {
    // Order matters if a write fails part-way: a run that needs the engine gets its marker first,
    // so it is never left active with no marker (stuck); an idle run loses its marker last, so a
    // leftover marker only costs a check (driveRun removes it).
    const active = needsEngine(run);
    const markerChange = opts.wasActive === undefined || opts.wasActive !== active || !!opts.engineChanged;
    if (markerChange && active) await this.kv.put(`active/${run.engine}/${run.id}`, run.updatedAt);
    await this.kv.put(`runs/doc/${run.id}`, run);
    await this.kv.put(`runs/sum/${run.id}`, summarize(run));
    if (markerChange && !active) await this.kv.delete(`active/${run.engine}/${run.id}`);
    // A pending late recount: a wake-up marker the backend's schedule check already lists.
    if (run.lateCheck?.state === 'pending' && run.engine === 'backend' && !active) {
      await this.kv.put(nextKey(lateWakeId(run.id), Math.ceil(run.lateCheck.dueAt / 1000)), run.lateCheck.dueAt);
    }
    if (opts.engineChanged) {
      const other: EngineKind = run.engine === 'backend' ? 'browser' : 'backend';
      await this.kv.delete(`active/${other}/${run.id}`);
    }
  }

  async activeRunIds(engine: EngineKind): Promise<string[]> {
    const prefix = `active/${engine}/`;
    return (await this.kv.keys(prefix)).map((k) => k.slice(prefix.length)).filter(Boolean);
  }

  /** Names of active runs (either engine) other than `exceptRunId` whose Stream setup uses this Route. */
  async runsUsingRoute(routeId: string, exceptRunId: string): Promise<string[]> {
    const ids = [...new Set([...(await this.activeRunIds('browser')), ...(await this.activeRunIds('backend'))])].filter((id) => id !== exceptRunId);
    const names: string[] = [];
    for (const id of ids) {
      const r = await this.getRun(id);
      if (r && needsEngine(r) && (r.streamSetup ?? []).some((s) => s.routeId === routeId)) names.push(r.config.name);
    }
    return names;
  }

  async summaries(): Promise<RunSummary[]> {
    const keys = await this.kv.keys('runs/sum/');
    const out: RunSummary[] = [];
    const queue = [...keys];
    await Promise.all(
      Array.from({ length: Math.min(8, queue.length) }, async () => {
        for (let k = queue.shift(); k; k = queue.shift()) {
          const s = await this.kv.get<RunSummary>(k).catch(() => undefined);
          if (s) out.push(s);
        }
      }),
    );
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  async deleteRun(id: string): Promise<void> {
    for (const c of await this.kv.keys(`cmd/${id}/`)) await this.kv.delete(c);
    await this.kv.delete(`active/backend/${id}`);
    await this.kv.delete(`active/browser/${id}`);
    await this.kv.delete(`runs/sum/${id}`);
    await this.kv.delete(`runs/doc/${id}`);
    await this.kv.delete(`diag/${id}`);
  }

  /** The latest Diagnose slowness result for a run (shared/flow.ts). */
  async diagnosis(runId: string): Promise<Diagnosis | undefined> {
    return this.kv.get<Diagnosis>(`diag/${runId}`);
  }

  saveDiagnosis(d: Diagnosis): Promise<void> {
    return this.kv.put(`diag/${d.runId}`, d);
  }

  /** Remembers a search the user started in the app, so it can be found again after leaving. */
  async trackJob(job: TrackedJob): Promise<void> {
    await this.kv.put(`jobs/${job.id}`, job);
  }

  async trackedJobs(): Promise<TrackedJob[]> {
    const keys = await this.kv.keys('jobs/');
    const jobs = await Promise.all(keys.map((k) => this.kv.get<TrackedJob>(k).catch(() => undefined)));
    return jobs.filter((j): j is TrackedJob => !!j?.id).sort((a, b) => b.at - a.at);
  }

  async untrackJob(id: string): Promise<void> {
    await this.kv.delete(`jobs/${id}`);
  }

  async queueCommand(cmd: Command): Promise<void> {
    await this.kv.put(`cmd/${cmd.runId}/${cmd.id}`, cmd);
  }

  /**
   * Reads queued commands, oldest first, without removing them. Remove them with `ackCommands`
   * once the run they changed is saved; `appliedCommands` stops one being applied twice.
   * A command that could not be read stays queued for the next pass.
   */
  async peekCommands(runId: string): Promise<{ commands: Command[]; keys: string[] }> {
    const keys = await this.kv.keys(`cmd/${runId}/`);
    const read: { c: Command; k: string }[] = [];
    for (const k of keys) {
      try {
        const c = await this.kv.get<Command>(k);
        if (c) read.push({ c, k });
        else read.push({ c: undefined as never, k }); // gone or empty: safe to remove
      } catch {
        /* read failed: leave it for the next pass */
      }
    }
    const ok = read.filter((r) => r.c);
    return { commands: ok.map((r) => r.c).sort((a, b) => a.at - b.at), keys: read.map((r) => r.k) };
  }

  async ackCommands(keys: string[]): Promise<void> {
    for (const k of keys) await this.kv.delete(k).catch(() => undefined);
  }

  /** Reads and removes queued commands, oldest first. */
  async takeCommands(runId: string): Promise<Command[]> {
    const { commands, keys } = await this.peekCommands(runId);
    await this.ackCommands(keys);
    return commands;
  }

  // ---- Audit log (shared/audit.ts) ----

  saveAudit(e: AuditEntry): Promise<void> {
    return this.kv.put(`audit/${e.id}`, e);
  }

  async audit(): Promise<AuditEntry[]> {
    const keys = await this.kv.keys('audit/');
    const all = await Promise.all(keys.map((k) => this.kv.get<AuditEntry>(k).catch(() => undefined)));
    return all.filter((e): e is AuditEntry => !!e?.id).sort((a, b) => b.at - a.at);
  }

  // ---- Schedules (see shared/schedules.ts) ----

  getSchedule(id: string): Promise<Schedule | undefined> {
    return this.kv.get<Schedule>(`schedules/doc/${id}`);
  }

  async schedules(): Promise<Schedule[]> {
    const keys = await this.kv.keys('schedules/doc/');
    const all = await Promise.all(keys.map((k) => this.kv.get<Schedule>(k).catch(() => undefined)));
    return all.filter((s): s is Schedule => !!s?.id).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Saves a schedule and moves its "next" marker, which is what the engine tick lists. */
  async saveSchedule(s: Schedule, previous?: Pick<Schedule, 'nextAt' | 'enabled'>): Promise<void> {
    // New marker first, old one last: a failure part-way leaves an extra marker (the tick sees it
    // is stale and drops it), never a schedule with no marker that silently stops firing.
    const was = previous?.enabled && previous.nextAt !== undefined ? nextKey(s.id, previous.nextAt) : undefined;
    const now = s.enabled && s.nextAt !== undefined ? nextKey(s.id, s.nextAt) : undefined;
    if (now && now !== was) await this.kv.put(now, s.nextAt);
    await this.kv.put(`schedules/doc/${s.id}`, s);
    if (was && was !== now) await this.kv.delete(was);
  }

  /** Makes sure an enabled schedule has the marker for its next start (repairs a lost marker). */
  async ensureScheduleMarker(s: Schedule): Promise<void> {
    if (s.enabled && s.nextAt !== undefined) await this.kv.put(nextKey(s.id, s.nextAt), s.nextAt);
  }

  async templates(): Promise<RunTemplate[]> {
    const keys = await this.kv.keys('templates/');
    const all = await Promise.all(keys.map((k) => this.kv.get<RunTemplate>(k).catch(() => undefined)));
    return all.filter((t): t is RunTemplate => !!t?.id).sort((a, b) => a.name.localeCompare(b.name));
  }

  getTemplate(id: string): Promise<RunTemplate | undefined> {
    return this.kv.get<RunTemplate>(`templates/${id}`);
  }

  async saveTemplate(t: RunTemplate): Promise<void> {
    await this.kv.put(`templates/${t.id}`, t);
  }

  async deleteTemplate(id: string): Promise<void> {
    await this.kv.delete(`templates/${id}`);
  }

  async deleteSchedule(id: string): Promise<void> {
    for (const k of await this.kv.keys(`schedules/next/${id}/`)) await this.kv.delete(k);
    await this.kv.delete(`schedules/doc/${id}`);
  }

  /** Schedules whose next start is at or before `now` (epoch seconds), oldest first. One KV call. */
  async dueSchedules(now: number): Promise<{ id: string; at: number; key: string }[]> {
    return (await this.kv.keys('schedules/next/'))
      .map((key) => ({ key, ...parseNextKey(key) }))
      .filter((d): d is { key: string; id: string; at: number } => d.id !== undefined && d.at !== undefined && d.at <= now)
      .sort((a, b) => a.at - b.at);
  }

  /**
   * Best-effort lease. The KV store has no compare-and-set, so this writes, then reads back to
   * confirm. Two engines racing in the same ~100 ms can both win; the engine step is written to
   * tolerate that (idempotent state transitions, launch intents) rather than relying on the lease.
   */
  async acquireLease(name: string, holder: string, ttlMs: number, now = Date.now()): Promise<boolean> {
    const key = `lease/${name}`;
    const cur = await this.kv.get<{ holder: string; until: number }>(key).catch(() => undefined);
    if (cur && cur.until > now && cur.holder !== holder) return false;
    await this.kv.put(key, { holder, until: now + ttlMs });
    const check = await this.kv.get<{ holder: string }>(key).catch(() => undefined);
    return check?.holder === holder;
  }

  async releaseLease(name: string, holder: string): Promise<void> {
    const key = `lease/${name}`;
    const cur = await this.kv.get<{ holder: string }>(key).catch(() => undefined);
    if (cur?.holder === holder) await this.kv.delete(key);
  }
}
