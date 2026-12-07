import { Alert, Button, Checkbox, SelectField, Text, TextField, type Key } from '@capra/core';
import { useState } from 'react';
import { eventTimeCheckQuery, explainEventTimeCheck, type EventTimeCheck, type PartitionAdvice } from '../../../shared/partitions';
import { eventTimeStage, validateEventTime } from '../../../shared/query';
import type { EventTimeUnit } from '../../../shared/types';
import { api } from '../../lib/clients';
import { HelpHeading } from '../HelpTip';

const UNITS: { id: EventTimeUnit; label: string }[] = [
  { id: 'auto', label: 'Work it out from each value' },
  { id: 's', label: 'Seconds since 1970' },
  { id: 'ms', label: 'Milliseconds since 1970' },
  { id: 'us', label: 'Microseconds since 1970' },
  { id: 'ns', label: 'Nanoseconds since 1970' },
];

interface Props {
  on: boolean;
  setOn: (v: boolean) => void;
  field: string;
  setField: (v: string) => void;
  unit: EventTimeUnit;
  setUnit: (u: EventTimeUnit) => void;
  /** How the query's dataset is partitioned (shared/partitions.ts), when known. */
  advice?: PartitionAdvice;
  /** Whether this run writes its events somewhere (not Search only). */
  writes: boolean;
  query: string;
  earliest?: number;
  latest?: number;
}

/** Re-partition by hour: set each event's _time from its own time field before it is written. */
export default function EventTimePanel({ on, setOn, field, setField, unit, setUnit, advice, writes, query, earliest, latest }: Props) {
  const [check, setCheck] = useState<EventTimeCheck & { key: string }>();
  const [checking, setChecking] = useState(false);
  const et = { field: field.trim(), unit };
  const err = on ? validateEventTime(et) : undefined;
  const key = `${query}|${et.field}|${unit}|${earliest}|${latest}`;
  const coarse = !!advice?.coarse;
  const runCheck = async () => {
    if (earliest === undefined || latest === undefined) return;
    setChecking(true);
    // The source's first partition (a day) from the start of the range.
    const end = Math.min(latest, earliest + 86_400);
    try {
      const id = await api.createJob(eventTimeCheckQuery(query, et), earliest, end);
      try {
        await api.waitForJob(id, { timeoutMs: 120_000, timeoutMessage: 'The check took longer than 2 minutes.', isCurrent: () => true });
        const res = await api.results(id, 1);
        setCheck({ ...explainEventTimeCheck(res.rows[0], et, earliest, latest), key });
      } catch (e) {
        await api.cancelJob(id).catch(() => undefined);
        throw e;
      }
    } catch (e) {
      setCheck({ level: 'danger', text: `Could not check: ${e instanceof Error ? e.message : String(e)}`, key });
    } finally {
      setChecking(false);
    }
  };
  if (!writes && !on) return null;
  return (
    <div className="panel stack-md">
      <HelpHeading help={'Cribl Lake partitions every dataset by _time down to the hour. Events read from a source partitioned only by day (Amazon Security Lake writes .../eventDay=20230428/...) can all carry the same _time, so they would land in one hour. Event time sets each event\'s _time from its own field as it is written, so later searches on the destination read only the hours they ask for.'}>
        Event time (re-partition by hour)
      </HelpHeading>
      {coarse && !on && (
        <Alert appearance="info" title={advice!.summary}>
          {`A search over this source lists a whole day of objects even for one hour. Set each event's time from ${advice!.eventTime ? `${advice!.eventTime.field}` : 'its own time field'} so the destination is partitioned by the hour.`}
        </Alert>
      )}
      <Checkbox checked={on} onChange={(e) => setOn(e.target.checked)}>Set each event's _time from one of its fields</Checkbox>
      {on && (
        <div className="stack-md">
          <div className="field-pair">
            <TextField label="Event time field" required value={field} onChange={setField} placeholder="time"
              appearance={err && /field/i.test(err) ? 'danger' : 'default'}
              helperText={err ?? (advice?.securityLake ? 'Amazon Security Lake (OCSF) keeps each event\'s time in time, in milliseconds.' : 'An epoch number in each event, such as time or timestamp. Events without it keep their _time.')} />
            <SelectField label="Unit" items={UNITS} value={unit} onChange={(k: Key | null) => k && setUnit(String(k) as EventTimeUnit)} />
          </div>
          {!err && <Text variant="body-sm-normal" color="subtle"><code>{`| ${eventTimeStage(et)}`}</code></Text>}
          <div className="row-tight">
            <Button size="sm" variant="secondary" pending={checking} disabled={!!err || earliest === undefined || latest === undefined || !query.trim()} onClick={() => void runCheck()}>
              Check event time
            </Button>
            <Text variant="body-sm-normal" color="subtle">Reads up to 10,000 events from the first day of the range.</Text>
          </div>
          {check && check.key === key && <Alert appearance={check.level} title="Event time">{check.text}</Alert>}
        </div>
      )}
    </div>
  );
}
