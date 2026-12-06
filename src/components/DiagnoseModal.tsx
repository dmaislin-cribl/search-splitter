import { Alert, Button, Modal, Spinner, Text } from '@capra/core';
import { useEffect, useRef, useState } from 'react';
import { isTerminalJobStatus } from '../../shared/api';
import { diagnose, diagnosisQuery, slowestChunk, type Diagnosis } from '../../shared/flow';
import type { Run } from '../../shared/types';
import { api, store } from '../lib/clients';
import { fmtDuration, fmtNum, fmtTime } from '../lib/format';

interface Props {
  run: Run;
  isOpen: boolean;
  onClose: () => void;
  onDone: (d: Diagnosis) => void;
}

type State = { step: 'confirm' } | { step: 'running'; jobId?: string; startedAt: number } | { step: 'done'; d: Diagnosis } | { step: 'error'; message: string };

/**
 * The rerun experiment: run the slowest finished chunk's window again as a count-only search (no
 * export or send, so nothing is written), then compare its time with the chunk's. Runs in the
 * browser while the dialog is open; the result is kept for the run (KV diag/<runId>).
 */
export default function DiagnoseModal({ run, isOpen, onClose, onDone }: Props) {
  const [state, setState] = useState<State>({ step: 'confirm' });
  const [now, setNow] = useState(Date.now());
  const live = useRef(true);
  const chunk = slowestChunk(run);
  const chunkMsObserved = chunk ? chunk.completedAt! - chunk.startedAt! : 0;
  const query = diagnosisQuery(run.config, run.id);
  const timeoutMs = run.config.jobTimeoutMinutes * 60_000;

  useEffect(() => {
    if (isOpen) setState((s) => (s.step === 'running' ? s : { step: 'confirm' }));
    live.current = true;
    return () => {
      live.current = false;
    };
  }, [isOpen]);
  useEffect(() => {
    if (state.step !== 'running') return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [state.step]);

  async function start() {
    if (!chunk) return;
    const t0 = Date.now();
    setState({ step: 'running', startedAt: t0 });
    let jobId: string | undefined;
    try {
      jobId = await api.createJob(query, chunk.earliest, chunk.latest);
      setState({ step: 'running', jobId, startedAt: t0 });
      for (;;) {
        await new Promise((r) => setTimeout(r, 3000));
        if (!live.current) {
          await api.cancelJob(jobId);
          return;
        }
        const st = await api.jobStatus(jobId);
        if (isTerminalJobStatus(st)) {
          if (st !== 'completed') throw new Error((await api.jobFailureReason(jobId)) ?? `The search ${st}.`);
          break;
        }
        if (Date.now() - t0 > timeoutMs) {
          await api.cancelJob(jobId);
          throw new Error(`Reading the window alone took longer than the ${run.config.jobTimeoutMinutes}-minute chunk timeout, so the source itself is slow.`);
        }
      }
      // Compare Cribl's own start and end times for both jobs when it reports them.
      const ids = [jobId, ...(chunk.jobId ? [chunk.jobId] : [])];
      const jobs = await api.listJobs({ ids }).then((r) => r.items).catch(() => []);
      const span = (id?: string) => {
        const j = jobs.find((x) => x.id === id);
        return j?.started && j.completed ? j.completed - j.started : undefined;
      };
      const readMs = span(jobId) ?? Date.now() - t0;
      const chunkMs = span(chunk.jobId) ?? chunkMsObserved;
      const res = await api.results(jobId, 1).catch(() => ({ rows: [] as Record<string, unknown>[] }));
      const events = Number(res.rows[0]?.events);
      const d = diagnose({ runId: run.id, chunkId: chunk.id, jobId, at: Date.now(), chunkMs, readMs, events: Number.isFinite(events) ? events : undefined, delivery: run.config.delivery, query: run.config.query });
      await store.saveDiagnosis(d).catch(() => undefined);
      if (!live.current) return;
      setState({ step: 'done', d });
      onDone(d);
    } catch (e) {
      if (live.current) setState({ step: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  const cancel = async () => {
    if (state.step === 'running' && state.jobId) await api.cancelJob(state.jobId).catch(() => undefined);
    live.current = false;
    onClose();
  };

  const elapsed = state.step === 'running' ? now - state.startedAt : 0;
  return (
    <Modal
      isOpen={isOpen}
      size="md"
      title="Diagnose slowness"
      onIsOpenChange={(o) => !o && void cancel()}
      onClose={() => void cancel()}
      footer={
        <Modal.FooterActions>
          {state.step === 'confirm' && (
            <>
              <Button variant="secondary" onClick={onClose}>Cancel</Button>
              <Button variant="primary" disabled={!chunk} onClick={() => void start()}>Run the test</Button>
            </>
          )}
          {state.step === 'running' && <Button variant="secondary" onClick={() => void cancel()}>Stop the test</Button>}
          {(state.step === 'done' || state.step === 'error') && <Button variant="primary" onClick={onClose}>Close</Button>}
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        {!chunk && <Alert appearance="info" layout="inline">A chunk has to finish before it can be compared. Try again once one has.</Alert>}
        {chunk && state.step === 'confirm' && (
          <>
            <Text>
              {`Runs the window of the slowest finished chunk, ${chunk.id} (${fmtTime(chunk.earliest, run.config.timeZone)} to ${fmtTime(chunk.latest, run.config.timeZone)}, ${fmtDuration(chunkMsObserved)} in this run), again as a count-only search, without its ${run.config.delivery === 'search' ? 'results' : 'export or send'}. It writes nothing.`}
            </Text>
            <Text variant="body-sm-normal" color="subtle">
              If reading alone is much faster than the chunk was, the time goes to delivering the events, which for exports happens on the Search coordinator. If it takes about as long, the source is the slow part. One search, about as long as reading that window. Keep this dialog open while it runs.
            </Text>
            <pre className="billy-code">{query}</pre>
          </>
        )}
        {state.step === 'running' && (
          <>
            <div className="row-tight">
              <Spinner title="Reading the window" />
              <Text>{`Reading the window… ${fmtDuration(elapsed)} so far (the chunk took ${fmtDuration(chunkMsObserved)}).`}</Text>
            </div>
          </>
        )}
        {state.step === 'error' && <Alert appearance="warning" title="The test did not finish">{state.message}</Alert>}
        {state.step === 'done' && <DiagnosisView d={state.d} />}
      </div>
    </Modal>
  );
}

const TITLES = { delivery: 'Delivery is the slow part', source: 'Reading the data is the slow part', both: 'Reading and delivery both take time' } as const;

/**
 * A diagnosis. When delivery is the slow part of an export, `onTryStream` offers the same run as
 * Direct to Stream in New run (prefilled, nothing starts until the user chooses Start).
 */
export function DiagnosisView({ d, onTryStream }: { d: Diagnosis; onTryStream?: () => void }) {
  return (
    <Alert appearance={d.verdict === 'source' ? 'info' : 'warning'} title={TITLES[d.verdict]}>
      <div className="stack-sm">
        <Text>{`${d.summary}${d.events !== undefined ? ` The window holds ${fmtNum(d.events)} matching events.` : ''}`}</Text>
        <ul className="tight-list">
          {d.advice.map((a) => <li key={a}>{a}</li>)}
        </ul>
        {onTryStream && d.verdict !== 'source' && (
          <div className="row">
            <Button size="sm" variant="secondary" onClick={onTryStream}>Open in New run with Direct to Stream</Button>
            <Text variant="body-sm-normal" color="subtle">Copies this run&apos;s settings with send instead of export. Nothing starts until you choose Start; cover only the time this run has not delivered, so no events arrive twice.</Text>
          </div>
        )}
        <Text variant="body-sm-normal" color="subtle">{`Chunk ${d.chunkId}, tested ${new Date(d.at).toLocaleString()}. One test can be skewed by other searches running at the same time.`}</Text>
      </div>
    </Alert>
  );
}
