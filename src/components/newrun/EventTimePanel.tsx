import { Alert, Button, Radio, RadioGroup, SelectField, Text, type Key } from '@capra/core';
import { useState } from 'react';
import {
  dayPath, eventTimeCheckQuery, exampleEventQuery, exampleFields, explainEventTimeCheck, hourPath,
  type EventTimeCheck, type ExampleField, type PartitionAdvice,
} from '../../../shared/partitions';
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

const UNIT_DIV: Record<Exclude<EventTimeUnit, 'auto'>, number> = { s: 1, ms: 1e3, us: 1e6, ns: 1e9 };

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

/** The hour folder a sample value lands in, for the worked example. */
function sampleSeconds(f: ExampleField | undefined, unit: EventTimeUnit): number | undefined {
  if (!f) return undefined;
  if (unit === 'auto') return f.epochSeconds;
  const n = Number(f.value);
  return Number.isFinite(n) ? n / UNIT_DIV[unit] : undefined;
}

/**
 * Partition time (re-partition by hour). Cribl Lake files each event under the hour of its _time.
 * Default: _time as the source gives it. Or pick a field from an example event; the copy that is
 * written gets that time, so its hour folder matches the event (the source is never changed).
 */
export default function EventTimePanel({ on, setOn, field, setField, unit, setUnit, advice, writes, query, earliest, latest }: Props) {
  const [check, setCheck] = useState<EventTimeCheck & { key: string }>();
  const [checking, setChecking] = useState(false);
  const [example, setExample] = useState<{ key: string; fields: ExampleField[]; time?: number; error?: string }>();
  const [loading, setLoading] = useState(false);
  const et = { field: field.trim(), unit };
  const err = on ? validateEventTime(et) : undefined;
  const key = `${query}|${et.field}|${unit}|${earliest}|${latest}`;
  const exampleKey = `${query}|${earliest}`;
  const coarse = !!advice?.coarse;
  const ready = earliest !== undefined && latest !== undefined && !!query.trim();
  const ex = example?.key === exampleKey ? example : undefined;

  const loadExample = async () => {
    if (!ready) return;
    setLoading(true);
    try {
      const id = await api.createJob(exampleEventQuery(query), earliest!, Math.min(latest!, earliest! + 86_400));
      try {
        await api.waitForJob(id, { timeoutMs: 120_000, timeoutMessage: 'Reading an example event took longer than 2 minutes.', isCurrent: () => true });
        const res = await api.results(id, 1);
        const row = res.rows[0];
        setExample({ key: exampleKey, fields: exampleFields(row), time: typeof row?._time === 'number' ? row._time : undefined, error: row ? undefined : 'No events in the first day of the range. Try a range that has data.' });
      } catch (e) {
        await api.cancelJob(id).catch(() => undefined);
        throw e;
      }
    } catch (e) {
      setExample({ key: exampleKey, fields: [], error: `Could not read an example event: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setLoading(false);
    }
  };

  const runCheck = async () => {
    if (!ready) return;
    setChecking(true);
    // The source's first partition (a day) from the start of the range.
    const end = Math.min(latest!, earliest! + 86_400);
    try {
      const id = await api.createJob(eventTimeCheckQuery(query, et), earliest!, end);
      try {
        await api.waitForJob(id, { timeoutMs: 120_000, timeoutMessage: 'The check took longer than 2 minutes.', isCurrent: () => true });
        const res = await api.results(id, 1);
        setCheck({ ...explainEventTimeCheck(res.rows[0], et, earliest!, latest!), key });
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
  const chosen = ex?.fields.find((f) => f.name === et.field);
  const fieldSec = on ? sampleSeconds(chosen, unit) : undefined;
  const srcSec = ex?.time;
  const exampleSec = on ? fieldSec : srcSec;
  const fieldItems = (ex?.fields ?? []).map((f) => ({
    id: f.name,
    label: f.epochSeconds !== undefined ? `${f.name} = ${f.value}  (${new Date(f.epochSeconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC)` : `${f.name} = ${f.value}  (not an epoch number)`,
  }));
  const usable = (ex?.fields ?? []).filter((f) => f.epochSeconds !== undefined);

  return (
    <div className="panel stack-md">
      <HelpHeading help={'Cribl Lake files every event under the hour of its _time: <dataset>/%Y/%m/%d/%H, for example 2023/04/28/14. A search for one hour then reads only that folder. A source partitioned only by day (%Y/%m/%d, or eventDay=%Y%m%d in Amazon Security Lake) often gives every event of a day the same _time, so they would all land in one hour folder. Choose a field from the event and the written copy is filed by that time instead. The source is never changed.'}>
        Partition time (re-partition by hour)
      </HelpHeading>
      {coarse && !on && (
        <Alert appearance="info" title={advice!.summary}>
          {`A search over this source lists a whole day of objects even for one hour. If its events share the day's _time, choose ${advice!.eventTime ? advice!.eventTime.field : 'the field that holds each event\'s time'} below so each event is filed in its own hour.`}
        </Alert>
      )}
      <div className="partition-example">
        <Text variant="body-sm-semibold">How the folders change</Text>
        <table className="kv-table">
          <tbody>
            <tr>
              <th>Source, by day</th>
              <td><code>%Y/%m/%d</code></td>
              <td><code>{exampleSec !== undefined ? dayPath(exampleSec) : '2023/04/28'}/…</code></td>
              <td><Text variant="body-xs-normal" color="subtle">A one-hour search lists the whole day.</Text></td>
            </tr>
            <tr>
              <th>Lake, by hour</th>
              <td><code>%Y/%m/%d/%H</code></td>
              <td><code>{exampleSec !== undefined ? hourPath(exampleSec) : '2023/04/28/14'}/…</code></td>
              <td><Text variant="body-xs-normal" color="subtle">A one-hour search reads one folder.</Text></td>
            </tr>
          </tbody>
        </table>
        <Text variant="body-xs-normal" color="subtle">
          {exampleSec !== undefined
            ? `From the example event${on && et.field ? ` (${et.field})` : ' (_time)'}.`
            : 'Times are UTC. Load an example event to see the folder your events land in.'}
        </Text>
      </div>
      <RadioGroup name="partition-time" aria-label="Partition time" layout="vertical" value={on ? 'field' : 'time'} onChange={(e) => setOn(e.target.value === 'field')}>
        <Radio value="time">{advice?.criblLake ? '_time (recommended: in a Cribl Lake dataset it is already each event\'s own time)' : '_time, as the source gives it (default)'}</Radio>
        <Radio value="field">A time field from the event</Radio>
      </RadioGroup>
      <div className="row-tight">
        <Button size="sm" variant="primary" pending={loading} disabled={!ready} onClick={() => void loadExample()}>
          {ex ? 'Load another example event' : 'Load an example event'}
        </Button>
        <Text variant="body-sm-normal" color="subtle">Runs your query with | limit 1 over the first day of the range and lists the event's fields.</Text>
      </div>
      {ex?.error && <Alert appearance="warning" layout="inline">{ex.error}</Alert>}
      {ex && !ex.error && !on && srcSec !== undefined && (
        <Text variant="body-sm-normal" color="subtle">{`Its _time is ${new Date(srcSec * 1000).toISOString().replace('.000Z', 'Z').replace('T', ' ')}.${usable.length ? ` Time fields in the event: ${usable.map((f) => f.name).join(', ')}.` : ''}`}</Text>
      )}
      {on && (
        <div className="stack-md">
          <div className="field-pair">
            <SelectField
              label="Event time field"
              required
              items={fieldItems.length ? fieldItems : et.field ? [{ id: et.field, label: et.field }] : []}
              value={et.field || null}
              onChange={(k: Key | null) => k && setField(String(k))}
              placeholder={ex ? 'Choose a field' : 'Load an example event first'}
              helperText={err ?? (advice?.securityLake ? 'Amazon Security Lake (OCSF) keeps each event\'s time in time, in milliseconds.' : 'An epoch number (seconds, ms, µs or ns since 1970). Events without it keep their _time.')}
            />
            <SelectField label="Unit" items={UNITS} value={unit} onChange={(k: Key | null) => k && setUnit(String(k) as EventTimeUnit)} />
          </div>
          {chosen && chosen.epochSeconds === undefined && (
            <Alert appearance="warning" layout="inline">{`${chosen.name} is not an epoch number in the example event (${chosen.value}). Choose a field that holds seconds, milliseconds, microseconds or nanoseconds since 1970.`}</Alert>
          )}
          {!err && (
            <Text variant="body-sm-normal" color="subtle">
              {'The written copy is filed by this field. Added to each chunk\'s query: '}<code>{`| ${eventTimeStage(et)}`}</code>
            </Text>
          )}
          <div className="row-tight">
            <Button size="sm" variant="primary" pending={checking} disabled={!!err || !ready} onClick={() => void runCheck()}>
              Check event time
            </Button>
            <Text variant="body-sm-normal" color="subtle">Reads up to 10,000 events from the first day of the range and counts the hours they land in.</Text>
          </div>
          {check && check.key === key && <Alert appearance={check.level} title="Event time">{check.text}</Alert>}
        </div>
      )}
    </div>
  );
}
