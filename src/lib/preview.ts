// Preview mode in the browser: on/off, the made-up Cribl (shared/preview.ts) and its engine.
//
// On, every call the app makes goes to the simulator instead of Cribl (src/lib/appFetch.ts), so
// nothing runs in Cribl or Splunk. Runs are driven here every 2 seconds, as the server-side engine
// would. The simulator's state lives in this tab's sessionStorage, so a reload keeps the preview runs
// and closing the tab forgets them; nothing is written to Cribl's KV store. The on/off flag is kept in
// localStorage (else the tab's window.name) because it has to be read before the app starts.
import { driveRun } from '../../shared/driver';
import { FakeCribl } from '../../shared/fakeCribl';
import { newMemory, previewRouter, restore, seedPreview, snapshot, type PreviewSnapshot, type Providers } from '../../shared/preview';
import { fireDueSchedules } from '../../shared/scheduler';
import { CriblApi } from '../../shared/api';
import { KvStore, RunStore } from '../../shared/store';

const FLAG = 'search-splitter-preview';
const STATE = 'search-splitter-preview-state';
const TICK_MS = 2000;

function readFlag(): boolean {
  try {
    return localStorage.getItem(FLAG) === '1';
  } catch {
    return window.name.includes(FLAG);
  }
}

let on: boolean | undefined;
/** Preview mode is on (read once per page load). */
export function previewOn(): boolean {
  return (on ??= readFlag());
}

/**
 * Datasets worth showing people in preview: the sample ones, not the app's own connection datasets
 * (search_splitter_splunk_oneshot and the like), which preview creates for every tool at once. They
 * still exist, so the Splunk and tool panels see a connection.
 */
export function shownInPreview(id: string): boolean {
  return !previewOn() || !id.startsWith('search_splitter_');
}

/** Turn preview mode on or off, forget the made-up runs, and reload the app. */
export function setPreview(next: boolean): void {
  try {
    if (next) localStorage.setItem(FLAG, '1');
    else localStorage.removeItem(FLAG);
  } catch {
    window.name = next ? `${window.name} ${FLAG}` : window.name.replace(new RegExp(` ?${FLAG}`, 'g'), '');
  }
  resetPreview(false);
  location.reload();
}

/** Start the preview again from its sample setup (drops the made-up runs). */
export function resetPreview(reload = true): void {
  try {
    sessionStorage.removeItem(STATE);
  } catch {
    // no session storage: the state was only in memory
  }
  if (reload) location.reload();
}

interface Sim {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
}

let sim: Sim | undefined;

function load(): PreviewSnapshot | undefined {
  try {
    const raw = sessionStorage.getItem(STATE);
    return raw ? (JSON.parse(raw) as PreviewSnapshot) : undefined;
  } catch {
    return undefined;
  }
}

/** The simulator, made on first use: seeded, restored from this tab's session, and driving runs. */
function simulator(): Sim {
  if (sim) return sim;
  const cribl = new FakeCribl();
  const providers: Providers = new Map();
  const mem = newMemory();
  seedPreview(cribl, providers, mem);
  const saved = load();
  if (saved) restore(cribl, providers, mem, saved);

  let dirty = false;
  const save = () => {
    if (!dirty) return;
    dirty = false;
    try {
      sessionStorage.setItem(STATE, JSON.stringify(snapshot(cribl, providers, mem)));
    } catch {
      // Too big or not allowed: the preview keeps going in memory.
    }
  };
  let kick = () => undefined as void;
  const route = previewRouter(cribl, providers, () => kick());
  const fetch = async (input: string, init?: RequestInit) => {
    const res = await route(input, init);
    if ((init?.method ?? 'GET').toUpperCase() !== 'GET' || /\/status$/.test(input)) dirty = true;
    return res;
  };
  sim = { fetch };

  // The made-up server-side engine: drives every active run, like backend/engine.ts once a minute.
  const f = (u: string, i?: RequestInit) => fetch(u, i);
  const api = new CriblApi(f, '/api/v1');
  const store = new RunStore(new KvStore(f, '/api/v1'));
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      await fireDueSchedules(store, { now, holder: 'preview', leaseMs: 60_000, canSpend: () => true }).catch(() => undefined);
      for (const id of await store.activeRunIds('backend')) {
        // A DDAA restore is checked every few seconds instead of every few minutes.
        const run = await store.getRun(id);
        if (run?.restore?.state === 'waiting' && (run.restore.nextAt ?? 0) > now) {
          run.restore.nextAt = now - 1;
          await store.saveRun(run);
        }
        await driveRun(id, { api, store, engine: 'backend' }).catch((e) => console.warn('Search Splitter preview: engine pass failed', e));
      }
    } finally {
      busy = false;
      save();
    }
  };
  kick = () => void tick();
  setInterval(() => void tick(), TICK_MS);
  window.addEventListener('pagehide', save);
  return sim;
}

/** Fetch through the simulator. */
export function previewFetch(input: string, init?: RequestInit): Promise<Response> {
  return simulator().fetch(input, init);
}
