import { Alert, Checkbox, Text } from '@capra/core';
import type { Overlap } from '../../../shared/runs';
import type { Finding } from '../../../shared/secrets';
import type { TimeZoneMode } from '../../../shared/types';
import { fmtTime } from '../../lib/format';

/** Secrets or personal data found in what the run adds to every event. Secrets block Start until acknowledged. */
export function SecretFindings({ findings, ack, setAck }: { findings: Finding[]; ack: boolean; setAck: (v: boolean) => void }) {
  if (!findings.length) return null;
  const secrets = findings.some((f) => f.severity === 'secret');
  return (
    <Alert appearance={secrets ? 'danger' : 'warning'} layout="inline" title={secrets ? 'This looks like a secret' : 'This looks like personal data'}>
      <div className="stack-sm">
        <Text variant="body-sm-normal">It would be copied into every event the run delivers. Check it, and use a lookup or a reference instead of the value where you can.</Text>
        <ul className="tight-list">{findings.map((f) => <li key={`${f.where}${f.kind}`}>{`${f.where}: ${f.kind} (${f.sample})`}</li>)}</ul>
        <Checkbox checked={ack} onChange={(e) => setAck(e.target.checked)}>{secrets ? 'I checked; it is not a secret, or it is meant to be there' : 'I checked; it is meant to be there'}</Checkbox>
      </div>
    </Alert>
  );
}

/** Earlier runs that already sent or wrote the same time range to the same destination. */
export function OverlapWarning({ overlaps, tz, ack, setAck }: { overlaps: Overlap[]; tz: TimeZoneMode; ack: boolean; setAck: (v: boolean) => void }) {
  if (!overlaps.length) return null;
  const same = overlaps.some((o) => o.sameQuery);
  return (
    <Alert appearance="warning" layout="inline" title={same ? 'This would deliver the same events again' : 'Earlier runs delivered this time range to the same destination'}>
      <div className="stack-sm">
        <ul className="tight-list">
          {overlaps.slice(0, 5).map((o) => (
            <li key={o.id}>{`"${o.name}" (${o.status.replaceAll('_', ' ')}${o.sameQuery ? ', same query' : ', different query'}): ${fmtTime(o.earliest, tz).slice(0, 16)} → ${fmtTime(o.latest, tz).slice(0, 16)}`}</li>
          ))}
        </ul>
        <Text variant="body-sm-normal">Destinations don't remove duplicates. Start after the end of the earlier run, or confirm that sending these events twice is what you want.</Text>
        <Checkbox checked={ack} onChange={(e) => setAck(e.target.checked)}>Deliver them anyway</Checkbox>
      </div>
    </Alert>
  );
}
