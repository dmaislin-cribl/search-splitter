import { Button, Modal, Progress, Spinner, Text } from '@capra/core';
import { useEffect, useState } from 'react';
import { configFiles, lakeStagingText, routedTargets, lakeDestinationsOf, shortFiles, touchesOutputs } from '../../shared/streamRouting';
import { waitProgress } from '../../shared/progress';
import { ARRIVAL_SETTLE_MS, LAKE_ARRIVAL_MIN_SECONDS, waitText } from '../../shared/arrival';
import type { Run } from '../../shared/types';
import StreamSteps from './StreamSteps';

const FINISHED = new Set<Run['status']>(['completed', 'completed_with_errors', 'failed', 'canceled']);

export interface ProgressStep {
  /** Unique per run and step, so each dialog opens once per page load. */
  key: string;
  title: string;
  text: string;
  /** Shown under the text, for example the Lake staging delay. */
  note?: string;
  /** Waiting for the user to act in Stream (no spinner; the app can't do this step). */
  action?: boolean;
  /** The numbered Stream steps to show, one block per Worker Group. */
  streamSteps?: Array<{ group: string; files: string[]; variant: 'hold' | 'cleanup'; others?: string[] }>;
}

/** After the run ends, the finish-the-cleanup dialog shows for this long. */
export const CLEANUP_NOTICE_MS = 60 * 60_000;

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * The step the run is in right now that needs a dialog, if any: Stream setup, the hold until the
 * user commits and deploys in Stream, Stream cleanup and its commit and deploy, or a count check.
 * Pure, for tests.
 */
export function slowStep(run: Run, now = Date.now()): ProgressStep | undefined {
  const finished = FINISHED.has(run.status);
  const setups = run.streamSetup ?? [];
  const lakeNote = (keys: string[]) => {
    const lake = keys.flatMap((k) => {
      const r = routedTargets(run.config).find((t) => t.key === k)?.send.routing;
      return r ? lakeDestinationsOf(r) : [];
    });
    return lake.length ? lakeStagingText(lake) : undefined;
  };

  const setting = setups.filter((s) => s.state === 'pending' && !s.awaiting);
  if (!finished && setting.length) {
    const groups = [...new Set(setting.map((s) => s.group))];
    return {
      key: `${run.id}:stream-setup`,
      title: 'Setting up Stream',
      text: `The app is adding ${plural(setting.length, 'Route')} (${setting.map((s) => s.routeId).join(', ')}) in Worker Group ${groups.join(', ')}. Once the changes are in, the run waits for them to be committed and deployed: press Review, commit and deploy on the run page (you see the diff first), or do it in Stream.`,
      note: lakeNote(setting.map((s) => s.key)),
    };
  }

  const holding = setups.filter((s) => s.state === 'pending' && s.awaiting);
  if (!finished && holding.length) {
    const steps = holding.map((s) => {
      const files = shortFiles(s.commitFiles ?? configFiles(s.group, { router: touchesOutputs(s), input: !!s.enabledSource }), s.group);
      return s.awaiting === 'deploy' ? `deploy Worker Group ${s.group} (${files} already committed)` : `commit ${files} in Worker Group ${s.group}, then deploy ${s.group}`;
    });
    return {
      key: `${run.id}:stream-hold:${holding.map((s) => `${s.key}=${s.awaiting}`).join(',')}`,
      title: 'Commit and deploy to start sending',
      text: `The app added what the run needs in Stream (${holding.map((s) => `Route ${s.routeId}`).join(', ')}), but those changes aren't live until they are committed and deployed. Press Review, commit and deploy in the Stream routing card on the run page: it shows the exact files and diff and commits only the app's files. Or, in Stream: ${steps.join('; ')}. The run checks every 30 seconds and starts sending by itself once the group runs the new version. Stop ends the wait.`,
      note: lakeNote(holding.map((s) => s.key)),
      action: true,
      streamSteps: holding.map((s) => ({ group: s.group, variant: 'hold' as const, files: s.awaiting === 'deploy' ? [] : s.commitFiles ?? configFiles(s.group, { router: touchesOutputs(s), input: !!s.enabledSource }), others: s.othersUndeployed })),
    };
  }

  const ac = run.arrivalCheck;
  if (finished && ac && (ac.state === 'pending' || ac.state === 'running')) {
    const ids = [...new Set(ac.targets.map((t) => t.outputId))].join(', ');
    return {
      key: `${run.id}:lake-arrival`,
      title: 'Waiting for the events to land in Lake',
      text: `The run has sent everything. Stream stages events for ${ids} in files on its Workers and writes each file to Lake only when it closes, so the app waits ${waitText(ac.waitSeconds)} after the last send (Max file open time, ${LAKE_ARRIVAL_MIN_SECONDS} seconds by default), then counts the run's events in each Lake dataset once a minute until they are all there, for up to ${ARRIVAL_SETTLE_MS / 60_000} minutes. Until then the Validation verdict is Not fully verified and the Stream cleanup waits. You can close this and the app keeps going.`,
    };
  }

  const cleaning = setups.filter((s) => finished && !s.shared && s.written && (s.cleanup === 'pending' || s.cleanup === 'running'));
  if (cleaning.length) {
    const groups = [...new Set(cleaning.map((s) => s.group))];
    return {
      key: `${run.id}:stream-cleanup`,
      title: 'Cleaning up Stream',
      text: `The run has ended, so the app is taking out what it added in Stream (${cleaning.map((s) => `Route ${s.routeId}`).join(', ')}) in Worker Group ${groups.join(', ')}. You commit and deploy afterwards; the run page says what.`,
    };
  }

  const toFinish = setups.filter((s) => finished && s.cleanupUncommitted && s.cleanup === 'completed');
  if (toFinish.length && (run.finishedAt ?? now) >= now - CLEANUP_NOTICE_MS) {
    return {
      key: `${run.id}:stream-cleanup-commit`,
      title: 'Commit and deploy in Stream to finish the cleanup',
      text: `The app ${toFinish.some((s) => !s.written) ? 'removed' : 'disabled'} what the run added in Stream, but Stream keeps running the old version until you commit and deploy. In Stream: ${toFinish.map((s) => `commit ${shortFiles(s.commitFiles ?? configFiles(s.group, { router: !!s.routerId }), s.group)} in Worker Group ${s.group}, then deploy ${s.group}`).join('; ')}. The app checks every 30 seconds and marks the cleanup live by itself.`,
      action: true,
      streamSteps: toFinish.map((s) => ({ group: s.group, variant: 'cleanup' as const, files: s.commitFiles ?? configFiles(s.group, { router: !!s.routerId }) })),
    };
  }

  if (run.countCheck?.state === 'running') {
    const n = run.chunks.filter((c) => c.status === 'completed').length;
    return {
      key: `${run.id}:count-check`,
      title: 'Checking the counts',
      text: `The app is counting the source for each chunk (${plural(n, 'count search', 'count searches')}, ${run.config.concurrency} at a time) and comparing it with what was delivered. Each count is a search over that chunk's whole window, so it can take about as long as the chunk did, and the counts queue behind other searches. The bar shows how many are done and the time left at the rate so far. The run shows its final status when the check is done; you can close this and the app keeps going.`,
      note: lakeNote(setups.map((s) => s.key)),
    };
  }

  if (run.lateCheck?.state === 'running') {
    return {
      key: `${run.id}:late-check`,
      title: 'Recounting late data',
      text: `The app is counting each chunk again to find events that arrived after the chunk ran (${plural(run.chunks.length, 'count search', 'count searches')}). This can take a while; you can close this and the app keeps going.`,
    };
  }

  if (run.cache?.verify === 'running') {
    return {
      key: `${run.id}:cache-verify`,
      title: 'Checking the Lake cache',
      text: 'The app is waiting for every chunk\'s events to be searchable in the temporary Lake dataset and checking the totals. Lake makes new data searchable gradually, so the app counts every 30 seconds until two totals match: usually a few minutes, at most 15. You can close this and the app keeps going.',
    };
  }
  return undefined;
}

/** Seconds before a progress dialog closes itself (not ones asking you to act in Stream). */
export const AUTO_CLOSE_S = 15;

/** Each step's dialog opens once per page load (no browser storage). */
const shown = new Set<string>();
/** Runs whose wait dialog was already shown: later waits update the page, not a new dialog. */
const waitsShown = new Set<string>();

/**
 * Run detail: a dialog while a slow step runs (Stream setup, count checks), so the wait is
 * explained, and when the user must commit and deploy in Stream (to start sending, and to finish the
 * cleanup). It says Done when the step ends and can be closed at any time. One wait follows another
 * in the same dialog (Verify counts then the late recount), and a closed wait dialog doesn't come
 * back for the run's next wait: the stage tiles and the diagram show its progress.
 */
export default function RunProgressDialog({ run }: { run: Run }) {
  const step = slowStep(run);
  const [open, setOpen] = useState<ProgressStep>();
  const [done, setDone] = useState(false);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (step && !shown.has(step.key)) {
      shown.add(step.key);
      if (!step.action) {
        // A wait right after another one, while its dialog is open, takes its place.
        if (!(open && !open.action) && waitsShown.has(run.id)) return;
        waitsShown.add(run.id);
      }
      setOpen(step);
      setDone(false);
    } else if (open && step?.key !== open.key) {
      setDone(true);
    }
  }, [step?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  // A one-second clock for the countdowns while the dialog is open.
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [open]);
  const wait = open && !done && !open.action ? waitProgress(run, now) : undefined;

  // Waits (not steps you must act on) close themselves after AUTO_CLOSE_S; the run carries on.
  const auto = !!open && (!open.action || done);
  const [left, setLeft] = useState(AUTO_CLOSE_S);
  useEffect(() => {
    if (!auto) return;
    setLeft(AUTO_CLOSE_S);
    const t = setInterval(() => setLeft((n) => n - 1), 1000);
    return () => clearInterval(t);
  }, [auto, open?.key, done]);
  useEffect(() => {
    if (auto && left <= 0) setOpen(undefined);
  }, [auto, left]);

  if (!open) return null;
  const close = () => setOpen(undefined);
  return (
    <Modal
      isOpen
      size="md"
      title={done ? `${open.title}: done` : open.title}
      onIsOpenChange={(o) => !o && close()}
      onClose={close}
      footer={
        <Modal.FooterActions>
          {auto && <Text variant="body-sm-normal" color="subtle" aria-live="off">{`Closes in ${Math.max(0, left)} s; the run keeps going`}</Text>}
          <Button variant={done || open.action ? 'primary' : 'secondary'} onClick={close}>{done || open.action ? (done ? 'Close' : 'OK') : 'Keep it running in the background'}</Button>
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        {done ? <Text variant="body-md-semibold">{open.action ? 'Done. The run page shows the outcome.' : 'Finished. The run page shows the outcome.'}</Text> : !open.action && !wait?.percent && <Spinner size="sm" title="Working on it…" />}
        {wait && (
          <div className="stack-xs" aria-live="off">
            {wait.percent !== undefined && <Progress aria-label={`${open.title} progress`} value={wait.percent} aria-valuetext={wait.text} />}
            <Text variant="body-sm-semibold">{wait.text}</Text>
          </div>
        )}
        <Text variant="body-md-normal">{open.text}</Text>
        {open.streamSteps?.map((x) => (
          <div key={x.group} className="stack-xs">
            {open.streamSteps!.length > 1 && <Text variant="body-sm-semibold">{`Worker Group ${x.group}`}</Text>}
            <StreamSteps group={x.group} files={x.files} variant={x.variant} runName={run.config.name} others={x.others} />
          </div>
        ))}
        {open.note && <Text variant="body-sm-normal" color="subtle">{open.note}</Text>}
      </div>
    </Modal>
  );
}
