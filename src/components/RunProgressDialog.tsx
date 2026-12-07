import { Button, Modal, Spinner, Text } from '@capra/core';
import { useEffect, useState } from 'react';
import { lakeStagingText, routedTargets, lakeDestinationsOf } from '../../shared/streamRouting';
import type { Run } from '../../shared/types';

const FINISHED = new Set<Run['status']>(['completed', 'completed_with_errors', 'failed', 'canceled']);

export interface ProgressStep {
  /** Unique per run and step, so each dialog opens once per page load. */
  key: string;
  title: string;
  text: string;
  /** Shown under the text, for example the Lake staging delay. */
  note?: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * The slow step the run is in right now, if any: Stream setup (add the Route, commit, deploy),
 * Stream cleanup (remove the Route, commit, deploy), or a count check. Pure, for tests.
 */
export function slowStep(run: Run): ProgressStep | undefined {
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
      text: `The app is adding ${plural(setting.length, 'Route')} (${setting.map((s) => s.routeId).join(', ')}) in Worker Group ${groups.join(', ')}, committing only its own files and deploying the group. A commit and deploy can take a few moments. The first chunk starts once the Route is live; you can close this and the app keeps going.`,
      note: lakeNote(setting.map((s) => s.key)),
    };
  }

  const cleaning = setups.filter((s) => finished && !s.shared && s.written && (s.cleanup === 'pending' || s.cleanup === 'running'));
  if (cleaning.length) {
    const groups = [...new Set(cleaning.map((s) => s.group))];
    return {
      key: `${run.id}:stream-cleanup`,
      title: 'Cleaning up Stream',
      text: `The run has ended, so the app is taking out ${plural(cleaning.length, 'Route')} (${cleaning.map((s) => s.routeId).join(', ')}) in Worker Group ${groups.join(', ')}, committing only its own files and deploying the group. A commit and deploy can take a few moments; you can close this and the app keeps going.`,
    };
  }

  if (run.countCheck?.state === 'running') {
    const n = run.chunks.filter((c) => c.status === 'completed').length;
    return {
      key: `${run.id}:count-check`,
      title: 'Checking the counts',
      text: `The app is counting the source for each chunk (${plural(n, 'count search', 'count searches')}, ${run.config.concurrency} at a time) and comparing it with what was delivered. Each count is a search on Cribl, so this can take a while. The run shows its final status when the check is done; you can close this and the app keeps going.`,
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
      text: 'The app is waiting for every chunk\'s events to be searchable in the temporary Lake dataset and checking the totals. Lake makes new data searchable gradually, so this can take a few minutes; you can close this and the app keeps going.',
    };
  }
  return undefined;
}

/** Each step's dialog opens once per page load (no browser storage). */
const shown = new Set<string>();

/**
 * Run detail: a dialog while a slow step runs (Stream commit and deploy, count checks), so the wait
 * is explained. It says Done when the step ends and can be closed at any time.
 */
export default function RunProgressDialog({ run }: { run: Run }) {
  const step = slowStep(run);
  const [open, setOpen] = useState<ProgressStep>();
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (step && !shown.has(step.key)) {
      shown.add(step.key);
      setOpen(step);
      setDone(false);
    } else if (open && step?.key !== open.key) {
      setDone(true);
    }
  }, [step?.key]); // eslint-disable-line react-hooks/exhaustive-deps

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
          <Button variant={done ? 'primary' : 'secondary'} onClick={close}>{done ? 'Close' : 'Keep it running in the background'}</Button>
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        {done ? <Text variant="body-md-semibold">Finished. The run page shows the outcome.</Text> : <Spinner size="sm" title="Working on it…" />}
        <Text variant="body-md-normal">{open.text}</Text>
        {open.note && <Text variant="body-sm-normal" color="subtle">{open.note}</Text>}
      </div>
    </Modal>
  );
}
