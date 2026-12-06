// Fallback engine for when backend functions are unavailable. Drives runs whose engine is
// 'browser' while any tab has the app open. Unlike the original app, a reload or a second visit
// resumes the run from its saved state instead of marking it Interrupted.
//
// Timers come from a dedicated worker where the sandbox allows it, because browsers throttle
// main-thread timers in hidden tabs to about once a minute.

import { driveRun } from '../../shared/driver';
import { api, store } from './clients';

const TAB_ID = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

type Listener = () => void;

function makeTicker(): { every: (ms: number, fn: () => void) => void; stop: () => void } {
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    every(ms, fn) {
      this.stop();
      try {
        const src = `let t;onmessage=e=>{clearInterval(t);if(e.data>0)t=setInterval(()=>postMessage(0),e.data)}`;
        worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
        worker.onmessage = fn;
        worker.postMessage(ms);
      } catch {
        worker = undefined;
        timer = setInterval(fn, ms);
      }
    },
    stop() {
      worker?.terminate();
      worker = undefined;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

class BrowserEngine {
  private ticker = makeTicker();
  private busy = false;
  private listeners = new Set<Listener>();
  private intervalMs = 3000;
  /** Run ids this tab drove on its last pass, for the UI. */
  driving = new Set<string>();

  start(intervalSeconds: number): void {
    this.intervalMs = Math.max(1, intervalSeconds) * 1000;
    this.ticker.every(this.intervalMs, () => void this.pass());
    void this.pass();
  }

  /** Run a pass now (after the user starts a run or queues a command). */
  wake(): void {
    void this.pass();
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private async pass(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const ids = await store.activeRunIds('browser');
      const driving = new Set<string>();
      for (const id of ids) {
        // One tab drives a run at a time; others just watch.
        const ok = await store.acquireLease(`run-${id}`, TAB_ID, this.intervalMs * 3 + 10_000);
        if (!ok) continue;
        driving.add(id);
        await driveRun(id, { api, store, engine: 'browser' });
      }
      this.driving = driving;
      if (ids.length) this.listeners.forEach((l) => l());
    } catch (e) {
      console.warn('Search Splitter: browser engine pass failed', e);
    } finally {
      this.busy = false;
    }
  }
}

export const browserEngine = new BrowserEngine();
