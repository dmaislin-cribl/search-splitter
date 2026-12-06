import { Toast } from '@capra/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isTerminalJobStatus } from '../../shared/api';
import { api, store } from './clients';

/** Stop waiting in the page after this long; the job keeps running in Cribl Search. */
const WAIT_MS = 120_000;

export interface SearchState {
  jobId?: string;
  status?: string;
  running: boolean;
  /** The page stopped waiting; the job continues in Cribl Search and is listed under Search jobs. */
  backgrounded: boolean;
  rows?: Record<string, unknown>[];
  total?: number;
  error?: string;
  ms?: number;
}

/**
 * Runs a search as a Cribl Search background job: it is recorded under Search jobs as soon as it
 * starts, and nothing here ever cancels it except the user's Cancel. Leaving the page (or the app)
 * only stops this page from waiting for it.
 */
export function useBackgroundSearch(source: string, rowLimit = 200) {
  const [state, setState] = useState<SearchState>({ running: false, backgrounded: false });
  const gen = useRef(0);
  useEffect(() => () => {
    gen.current++; // stop polling on unmount; the job itself keeps running
  }, []);

  const start = useCallback(
    async (query: string, earliest: number | string, latest: number | string) => {
      const my = ++gen.current;
      const t0 = Date.now();
      setState({ running: true, backgrounded: false });
      let jobId: string | undefined;
      try {
        jobId = await api.createJob(query, earliest, latest);
        await store.trackJob({ id: jobId, query, source, at: Date.now(), earliest, latest }).catch(() => undefined);
        if (my !== gen.current) return;
        setState((s) => ({ ...s, jobId, status: 'running' }));
        for (;;) {
          await new Promise((r) => setTimeout(r, 1000));
          if (my !== gen.current) return;
          const status = await api.jobStatus(jobId);
          if (my !== gen.current) return;
          if (isTerminalJobStatus(status)) {
            if (status !== 'completed') {
              const reason = (await api.jobFailureReason(jobId)) ?? `The search ${status}.`;
              setState({ jobId, status, running: false, backgrounded: false, error: reason });
              return;
            }
            const res = await api.results(jobId, rowLimit);
            if (my !== gen.current) return;
            setState({ jobId, status, running: false, backgrounded: false, rows: res.rows, total: res.total, ms: Date.now() - t0 });
            return;
          }
          setState((s) => ({ ...s, status }));
          if (Date.now() - t0 > WAIT_MS) {
            gen.current++;
            setState({ jobId, status, running: false, backgrounded: true });
            Toast.info('The search is taking a while, so it continues in the background. Open it from Search jobs.');
            return;
          }
        }
      } catch (e) {
        if (my !== gen.current) return;
        setState({ jobId, running: false, backgrounded: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    [source, rowLimit],
  );

  /** Stop waiting here; the job continues. */
  const background = useCallback(() => {
    gen.current++;
    setState((s) => ({ ...s, running: false, backgrounded: true }));
    Toast.success('The search continues in the background. Open it from Search jobs.');
  }, []);

  const cancel = useCallback(async () => {
    const id = state.jobId;
    gen.current++;
    if (id) await api.cancelJob(id);
    setState((s) => ({ ...s, running: false, backgrounded: false, status: 'canceled', error: 'You canceled the search.' }));
  }, [state.jobId]);

  return { state, start, background, cancel };
}
