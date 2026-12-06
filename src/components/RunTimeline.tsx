import { Text } from '@capra/core';
import { useMemo } from 'react';
import { leafChunks } from '../../shared/chunking';
import { timeline, timelineStatus, type Segment, type TimelineStatus } from '../../shared/stats';
import type { Run } from '../../shared/types';
import { fmtNum, fmtTime } from '../lib/format';

const LABEL: Record<TimelineStatus, string> = {
  completed: 'Done',
  running: 'Running',
  pending: 'Waiting',
  failed: 'Failed',
  canceled: 'Stopped',
  truncated: 'Hit the row limit',
};

const ORDER: TimelineStatus[] = ['completed', 'running', 'pending', 'truncated', 'failed', 'canceled'];

/**
 * The run's time range as one strip: every chunk (or group of chunks, for big runs) is a segment
 * coloured by status, sized by its share of the range. Selecting a segment filters the chunk table.
 */
export default function RunTimeline({
  run,
  selected,
  onSelect,
}: {
  run: Run;
  selected?: Segment;
  onSelect?: (segment: Segment | undefined) => void;
}) {
  const segments = useMemo(() => timeline(run), [run]);
  const counts = useMemo(() => {
    const m = new Map<TimelineStatus, number>();
    for (const c of leafChunks(run.chunks)) m.set(timelineStatus(c), (m.get(timelineStatus(c)) ?? 0) + 1);
    return m;
  }, [run]);
  const tz = run.config.timeZone;
  const grouped = segments.some((s) => s.chunks > 1);

  return (
    <div className="timeline-wrap">
      <div className="timeline" role="group" aria-label="Chunks across the time range">
        {segments.map((s) => {
          const label = `${fmtTime(s.from, tz)} → ${fmtTime(s.to, tz)} · ${s.chunks === 1 ? LABEL[s.status] : `${s.chunks} chunks, ${LABEL[s.status].toLowerCase()} at worst`}`;
          const isSel = selected && selected.from === s.from && selected.to === s.to;
          return (
            <button
              key={`${s.from}-${s.to}`}
              type="button"
              className={`seg seg-${s.status}${isSel ? ' seg-selected' : ''}`}
              style={{ flexGrow: Math.max(1, s.to - s.from) }}
              title={label}
              aria-label={label}
              aria-pressed={!!isSel}
              onClick={() => onSelect?.(isSel ? undefined : s)}
            />
          );
        })}
      </div>
      <div className="row-between">
        <Text variant="body-sm-normal" color="subtle">{fmtTime(run.config.earliest, tz)}</Text>
        <div className="legend">
          {ORDER.filter((st) => counts.get(st)).map((st) => (
            <span key={st} className="legend-item">
              <span className={`swatch seg-${st}`} aria-hidden="true" />
              <Text variant="body-sm-normal">{`${LABEL[st]} ${fmtNum(counts.get(st))}`}</Text>
            </span>
          ))}
          {grouped && <Text variant="body-sm-normal" color="subtle">Each segment groups several chunks.</Text>}
        </div>
        <Text variant="body-sm-normal" color="subtle">{fmtTime(run.config.latest, tz)}</Text>
      </div>
    </div>
  );
}
