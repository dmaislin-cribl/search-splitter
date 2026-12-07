// Engine health: what each server-side tick did and how the Cribl API answered it, kept in the KV
// store as one small document (health/engine) for the Health page. Written only by ticks that drove
// runs, so an idle minute still costs one call; the backend's GET probe says whether it is alive.

import type { FetchFn } from './api.js';
import { canDrive, NEWER_RUN_TEXT } from './migrate.js';
import type { Run } from './types.js';

export const HEALTH_KEY = 'health/engine';
/** Errors kept across ticks, newest first. */
export const HEALTH_ERRORS_KEPT = 20;

/** Endpoint classes, so the page can say which part of Cribl is failing. */
export type EndpointClass = 'search' | 'stream' | 'lake' | 'lakehouse' | 'kv' | 'alerts' | 'ai' | 'other';

export function classifyPath(path: string): EndpointClass {
  const p = path.replace(/^.*\/api\/v1/, '').split('?')[0];
  if (p.startsWith('/kvstore')) return 'kv';
  if (/^\/m\/default_search\/search\/(jobs|srr)/.test(p)) return 'search';
  if (/^\/m\/default_search\/(local_search|search\/datasets)/.test(p)) return 'lakehouse';
  if (/^\/m\/default_search\/search\/saved|^\/notification-targets/.test(p)) return 'alerts';
  if (p.startsWith('/products/lake')) return 'lake';
  if (p.startsWith('/ai/')) return 'ai';
  if (/^\/(products\/stream|master\/groups|version\/)/.test(p) || /^\/m\/(?!default_search)/.test(p)) return 'stream';
  return 'other';
}

export interface EndpointStats {
  calls: number;
  /** 4xx/5xx answers and network errors. */
  errors: number;
  /** 429 and 503: Cribl asked the app to slow down. */
  throttled: number;
  last?: { status: number; at: number; path: string };
  /** The most recent errors, newest first (at most API_ERRORS_KEPT), for Health's drill-down. */
  recent?: ApiError[];
}

/** One failed Cribl API call. */
export interface ApiError {
  at: number;
  status: number;
  method: string;
  path: string;
  /** Cribl's message, trimmed (no query string, at most 200 characters). */
  message?: string;
}

export const API_ERRORS_KEPT = 10;

/** What a failed call means, and whether it is expected (the app handles it and nothing is wrong). */
export function explainApiError(e: Pick<ApiError, 'status' | 'method' | 'path'>): { expected: boolean; meaning: string } {
  const { status, method, path } = e;
  if (status === 404 && path.startsWith('/kvstore')) return { expected: true, meaning: 'Nothing saved under this key yet. Normal the first time: the app uses its defaults.' };
  if (status === 409 && method === 'POST') return { expected: true, meaning: 'It already exists. Expected: the app reuses what is there.' };
  if (status === 404 && method === 'DELETE') return { expected: true, meaning: 'Already gone. Nothing to do.' };
  if (status === 429 || status === 503) return { expected: true, meaning: 'Cribl asked the app to slow down. It waits and tries again, with fewer searches at a time.' };
  if (status === 0) return { expected: false, meaning: 'No answer from Cribl (network error or timeout). The engine tries again next minute; if it keeps happening, check the Leader.' };
  if (status === 401) return { expected: false, meaning: 'Not signed in or the token expired. The engine gets a new token on its next run; if it repeats, reinstall or re-approve the app.' };
  if (status === 403) return { expected: false, meaning: "Cribl refused it for missing permission. An admin approves the app's policies (config/policies.yml); the run's log says which call." };
  if (status === 404) return { expected: false, meaning: 'Not found: the object was deleted or renamed, or the feature is not on this Cribl.' };
  if (status === 400) return { expected: false, meaning: 'Cribl rejected the request. Its message says why; see the run that made it in Logs.' };
  if (status >= 500) return { expected: false, meaning: 'Cribl had an internal error. Usually brief; the engine tries again next minute.' };
  return { expected: false, meaning: 'Cribl refused the call. Its message says why.' };
}

function note(s: EndpointStats, e: ApiError): void {
  s.recent = [e, ...(s.recent ?? [])].slice(0, API_ERRORS_KEPT);
}

/** Cribl's error body as one short line: its `message` field when it is JSON. */
export function errorText(body: string): string | undefined {
  let t = body.trim();
  try {
    const j = JSON.parse(t) as { message?: unknown; error?: unknown };
    if (typeof j.message === 'string') t = j.message;
    else if (typeof j.error === 'string') t = j.error;
  } catch {
    // not JSON: keep the text
  }
  t = t.replace(/\s+/g, ' ');
  return t ? (t.length > 200 ? `${t.slice(0, 197)}…` : t) : undefined;
}

/** Counts every call made through `wrap`, per endpoint class. */
export class ApiStats {
  readonly byClass: Partial<Record<EndpointClass, EndpointStats>> = {};

  wrap(fetchFn: FetchFn, now: () => number = Date.now): FetchFn {
    return async (input, init) => {
      const cls = classifyPath(input);
      const s = (this.byClass[cls] ??= { calls: 0, errors: 0, throttled: 0 });
      s.calls++;
      try {
        const res = await fetchFn(input, init);
        if (res.status >= 400) {
          s.errors++;
          if (res.status === 429 || res.status === 503) s.throttled++;
          const path = input.replace(/^.*\/api\/v1/, '').split('?')[0];
          s.last = { status: res.status, at: now(), path };
          const message = await res.clone().text().then(errorText, () => undefined);
          note(s, { at: now(), status: res.status, method: init?.method ?? 'GET', path, message });
        }
        return res;
      } catch (e) {
        s.errors++;
        const path = input.replace(/^.*\/api\/v1/, '').split('?')[0];
        s.last = { status: 0, at: now(), path };
        note(s, { at: now(), status: 0, method: init?.method ?? 'GET', path, message: e instanceof Error ? e.message.slice(0, 200) : undefined });
        throw e;
      }
    };
  }
}

/** A run that is waiting on something outside the app, for the Health page. */
export interface WaitingRun {
  id: string;
  name: string;
  why: string;
}

export interface EngineHealth {
  /** Epoch ms of the tick that wrote this. */
  at: number;
  tick: { passes: number; driven: number; calls: number; ms: number; scheduled: number };
  api: Partial<Record<EndpointClass, EndpointStats>>;
  /** Engine errors, newest first, across ticks. */
  errors: Array<{ at: number; message: string }>;
  waiting: WaitingRun[];
  engineVersion: number;
}

/** Why a driven run is waiting on someone or something, or undefined when it isn't. */
export function waitingReason(run: Run, now: number): string | undefined {
  if (!canDrive(run)) return NEWER_RUN_TEXT;
  for (const s of run.streamSetup ?? []) {
    if (s.state !== 'pending') continue;
    if (s.awaiting === 'commit') return `On hold: commit and deploy Worker Group ${s.group} in Stream to start sending.`;
    if (s.awaiting === 'deploy') return `On hold: deploy Worker Group ${s.group} in Stream to start sending.`;
    if (s.error) return s.error;
  }
  const cleanup = (run.streamSetup ?? []).find((s) => s.cleanupUncommitted && s.cleanup === 'completed');
  if (cleanup && run.status !== 'running' && run.status !== 'paused' && run.status !== 'waiting_to_send') return `Cleanup: commit and deploy Worker Group ${cleanup.group} in Stream to make the cleanup live.`;
  if (run.throttle && run.throttle.limit < run.config.concurrency) return `Cribl Search is throttling: running ${run.throttle.limit} of ${run.config.concurrency} parallel searches at a time.`;
  if (run.status === 'running' && run.heartbeat && now - run.heartbeat.at > 10 * 60_000) return 'No engine pass for over 10 minutes.';
  return undefined;
}

/** The new health document: this tick's numbers, plus the errors kept from the previous one. */
export function nextHealth(prev: EngineHealth | undefined, tick: Omit<EngineHealth, 'errors'> & { newErrors: string[] }): EngineHealth {
  const { newErrors, ...rest } = tick;
  const errors = [...newErrors.map((message) => ({ at: tick.at, message })), ...(prev?.errors ?? [])].slice(0, HEALTH_ERRORS_KEPT);
  return { ...rest, errors };
}
