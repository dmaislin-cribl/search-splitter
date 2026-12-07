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
          s.last = { status: res.status, at: now(), path: input.replace(/^.*\/api\/v1/, '').split('?')[0] };
        }
        return res;
      } catch (e) {
        s.errors++;
        s.last = { status: 0, at: now(), path: input.replace(/^.*\/api\/v1/, '').split('?')[0] };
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
  if (run.throttle && run.throttle.limit < run.config.concurrency) return `Cribl Search is throttling: running ${run.throttle.limit} of ${run.config.concurrency} chunks at a time.`;
  if (run.status === 'running' && run.heartbeat && now - run.heartbeat.at > 10 * 60_000) return 'No engine pass for over 10 minutes.';
  return undefined;
}

/** The new health document: this tick's numbers, plus the errors kept from the previous one. */
export function nextHealth(prev: EngineHealth | undefined, tick: Omit<EngineHealth, 'errors'> & { newErrors: string[] }): EngineHealth {
  const { newErrors, ...rest } = tick;
  const errors = [...newErrors.map((message) => ({ at: tick.at, message })), ...(prev?.errors ?? [])].slice(0, HEALTH_ERRORS_KEPT);
  return { ...rest, errors };
}
