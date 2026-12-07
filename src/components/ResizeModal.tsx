import { Alert, Button, Modal, NumberField, Radio, RadioGroup, SelectField, Text, type Key } from '@capra/core';
import { observedRate, sizeAdjective, sizeForEvents } from '../../shared/suggest';
import { useEffect, useMemo, useState } from 'react';
import { chunkLabel, isUnstarted, leafChunks, replanUnstarted, toSeconds, type ChunkUnit } from '../../shared/chunking';
import type { Run } from '../../shared/types';
import { fmtNum } from '../lib/format';

const UNITS = [
  { id: 'minutes', label: 'Minutes' },
  { id: 'hours', label: 'Hours' },
  { id: 'days', label: 'Days' },
];

function split(seconds: number): { amount: number; unit: ChunkUnit } {
  if (seconds % 86_400 === 0) return { amount: seconds / 86_400, unit: 'days' };
  if (seconds % 3600 === 0) return { amount: seconds / 3600, unit: 'hours' };
  return { amount: Math.max(1, Math.round(seconds / 60)), unit: 'minutes' };
}

interface Props {
  run: Run;
  isOpen: boolean;
  onClose: () => void;
  maxChunks: number;
  maxConcurrency: number;
  onApply: (c: { chunkSeconds?: number; chunkLabel?: string; concurrency?: number; targetEvents?: number }) => Promise<void>;
}

/** Paused run: change the size of the chunks that have not started, and how many run at a time. */
export default function ResizeModal({ run, isOpen, onClose, maxChunks, maxConcurrency, onApply }: Props) {
  const init = split(run.config.chunkSeconds);
  const [amount, setAmount] = useState(init.amount);
  const [unit, setUnit] = useState<ChunkUnit>(init.unit);
  const [concurrency, setConcurrency] = useState(run.config.concurrency);
  const [saving, setSaving] = useState(false);
  const [by, setBy] = useState<'time' | 'events'>(run.config.targetEvents ? 'events' : 'time');
  const [target, setTarget] = useState(run.config.targetEvents ?? 100_000);
  useEffect(() => {
    if (!isOpen) return;
    const s = split(run.config.chunkSeconds);
    setAmount(s.amount);
    setUnit(s.unit);
    setConcurrency(run.config.concurrency);
  }, [isOpen, run.config.chunkSeconds, run.config.concurrency]);

  const leaves = leafChunks(run.chunks);
  // Sizing by events uses what the finished chunks actually returned, else New run's estimate.
  const seen = useMemo(() => observedRate(leaves), [run.chunks]); // eslint-disable-line react-hooks/exhaustive-deps
  const rangeLeft = leaves.filter(isUnstarted).reduce((a, c) => a + (c.latest - c.earliest), 0);
  const estRate = run.estimate?.events && run.config.latest > run.config.earliest ? run.estimate.events / (run.config.latest - run.config.earliest) : undefined;
  const rate = seen?.rate ?? estRate;
  const fit = by === 'events' && rate ? sizeForEvents(target, rate, Math.max(60, rangeLeft), seen?.busiest) : undefined;
  const seconds = by === 'events' ? (fit?.seconds ?? 0) : toSeconds(amount || 0, unit);
  const label = by === 'events' && fit ? chunkLabel(fit.amount, fit.unit) : chunkLabel(amount, unit);
  const unstarted = leaves.filter(isUnstarted).length;
  const preview = useMemo(() => (seconds > 0 ? replanUnstarted(run.chunks, seconds, 'p') : undefined), [run.chunks, seconds]);
  const total = preview ? leaves.length - preview.removed + preview.added : leaves.length;
  const sizeChanged = seconds !== run.config.chunkSeconds;
  const tooMany = total > maxChunks;
  const canSize = run.status === 'paused';

  async function apply() {
    setSaving(true);
    try {
      await onApply({
        chunkSeconds: sizeChanged && canSize ? seconds : undefined,
        chunkLabel: sizeChanged && canSize ? label : undefined,
        targetEvents: sizeChanged && canSize && by === 'events' ? target : undefined,
        concurrency: concurrency !== run.config.concurrency ? concurrency : undefined,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      size="md"
      title="Change chunk size"
      onIsOpenChange={(o) => !o && onClose()}
      onClose={onClose}
      footer={
        <Modal.FooterActions>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant="primary" pending={saving} disabled={tooMany || !(seconds > 0) || (!sizeChanged && concurrency === run.config.concurrency)} onClick={() => void apply()}>Apply</Button>
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        <Text variant="body-sm-normal">
          {canSize
            ? `Only the ${fmtNum(unstarted)} ${unstarted === 1 ? 'chunk that has' : 'chunks that have'} not started are re-planned, over exactly the same time. Finished, running and retried chunks keep their size, so nothing is searched twice or skipped. Choose Resume afterwards to carry on.`
            : 'Pause the run to change the chunk size. You can change how many run at a time now.'}
        </Text>
        {canSize && (
          <RadioGroup name="resize-by" aria-label="Size chunks by" layout="horizontal" value={by} onChange={(e) => setBy(e.target.value as 'time' | 'events')}>
            <Radio value="time">By time</Radio>
            <Radio value="events">By events per search</Radio>
          </RadioGroup>
        )}
        {canSize && by === 'events' && (
          <div className="stack-sm">
            <NumberField label="Events per search, about" min={1} value={target} onChange={(v) => setTarget(Number.isFinite(v) ? Math.max(1, Math.round(v)) : 100_000)} />
            <Text variant="body-sm-normal" color="subtle">
              {fit
                ? `${seen ? `The finished chunks returned about ${fmtNum(Math.round(seen.rate * 60))} events a minute` : 'From the estimate New run made'}, so ${sizeAdjective(fit)} chunks hold about ${fmtNum(fit.perChunk)} events${fit.busiestPerChunk > fit.perChunk * 1.2 ? ` (up to about ${fmtNum(fit.busiestPerChunk)} in the busiest period)` : ''}.`
                : 'No chunk has reported a count yet and the run has no estimate, so size it by time for now.'}
            </Text>
          </div>
        )}
        <div className="field-triple">
          <NumberField label="Chunk size" min={1} value={by === 'events' && fit ? fit.amount : amount} disabled={!canSize || by === 'events'} onChange={(v) => setAmount(Number.isFinite(v) ? v : 1)} />
          <SelectField label="Unit" items={UNITS} value={by === 'events' && fit ? fit.unit : unit} disabled={!canSize || by === 'events'} onChange={(k: Key | null) => k && setUnit(k as ChunkUnit)} />
          <NumberField label="Parallel searches at a time" min={1} max={maxConcurrency} value={concurrency} onChange={(v) => setConcurrency(Number.isFinite(v) ? Math.max(1, Math.min(maxConcurrency, Math.round(v))) : 1)} />
        </div>
        {canSize && sizeChanged && preview && (
          <Alert appearance={tooMany ? 'danger' : 'info'} layout="inline" title={`${fmtNum(preview.removed)} unstarted chunks become ${fmtNum(preview.added)} of ${label}`}>
            {tooMany ? `That makes ${fmtNum(total)} chunks, more than the ${fmtNum(maxChunks)} allowed per run. Use a larger size.` : `The run will have ${fmtNum(total)} chunks in all.`}
          </Alert>
        )}
      </div>
    </Modal>
  );
}
