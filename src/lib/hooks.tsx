import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_SETTINGS, type EngineKind, type Run, type RunSummary, type Settings } from '../../shared/types';
import { probeBackend, type BackendState } from './backend';
import { browserEngine } from './browserEngine';
import { store } from './clients';

// ---- Settings + engine context -------------------------------------------------------------------

interface AppState {
  settings: Settings;
  settingsLoaded: boolean;
  settingsError?: string;
  saveSettings: (s: Settings) => Promise<void>;
  backend?: BackendState;
  recheckBackend: () => void;
  /** Engine a new run will use, given the setting and whether the backend is reachable. */
  defaultEngine: EngineKind;
}

const Ctx = createContext<AppState | null>(null);

export function AppStateProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [settingsLoaded, setLoaded] = useState(false);
  const [settingsError, setError] = useState<string>();
  const [backend, setBackend] = useState<BackendState>();

  useEffect(() => {
    store
      .settings()
      .then((s) => setSettings(s))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoaded(true));
    void probeBackend().then(setBackend);
  }, []);

  // The browser engine runs in every open tab; it only drives runs marked 'browser'.
  useEffect(() => {
    if (settingsLoaded) browserEngine.start(settings.pollIntervalSeconds);
  }, [settingsLoaded, settings.pollIntervalSeconds]);

  const saveSettings = useCallback(async (s: Settings) => {
    await store.saveSettings(s);
    setSettings(s);
  }, []);

  const recheckBackend = useCallback(() => {
    setBackend(undefined);
    void probeBackend(true).then(setBackend);
  }, []);

  const defaultEngine: EngineKind =
    settings.engine === 'browser' ? 'browser' : settings.engine === 'backend' ? 'backend' : backend?.available ? 'backend' : 'browser';

  return (
    <Ctx.Provider value={{ settings, settingsLoaded, settingsError, saveSettings, backend, recheckBackend, defaultEngine }}>
      {children}
    </Ctx.Provider>
  );
}

export function useAppState(): AppState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAppState outside AppStateProvider');
  return v;
}

// ---- Polling -------------------------------------------------------------------------------------

/** Calls `load` now and every `ms`, and whenever the browser engine finishes a pass. */
export function usePolled<T>(load: () => Promise<T>, ms: number, key: unknown[] = []) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const loadRef = useRef(load);
  loadRef.current = load;

  const refresh = useCallback(async () => {
    try {
      setData(await loadRef.current());
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    void refresh();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, ms);
    const unsub = browserEngine.subscribe(() => void refresh());
    return () => {
      clearInterval(t);
      unsub();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms, refresh, ...key]);

  return { data, error, loading, refresh, setData };
}

export const useRuns = (ms = 5000) => usePolled<RunSummary[]>(() => store.summaries(), ms);
export const useRun = (id: string) => usePolled<Run | undefined>(() => store.getRun(id), 2500, [id]);
