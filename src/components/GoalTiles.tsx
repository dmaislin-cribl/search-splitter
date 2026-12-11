// The goals of New run ("Start from a goal" and "Migrate from another tool"), as tiles. New run and
// the Welcome page's "How it works" show the same list (lib/templates.ts TEMPLATES).
import { RadioGroup, RadioTile, Text } from '@capra/core';
import { useEffect, useState } from 'react';
import { DELIVERY_GUIDE } from '../../shared/deliveryGuide';
import { TEMPLATES, type Template, type TemplateId } from '../lib/templates';
import { DELIVERY_ICON } from './DeliveryExplainer';
import { WithHelp } from './HelpTip';

export const MIGRATE_HELP = 'Copy data out of another tool through its API, chunk by chunk. The app sets up the Cribl connection for it (you confirm first). You choose where the data goes in step 3: a Lake dataset, Lakehouse, Stream, a Lake cache, or Search only. Not listed? Any API covers New Relic, Microsoft Sentinel, CrowdStrike LogScale, OpenSearch, Graylog, Jaeger and custom endpoints.';

interface Props {
  value: TemplateId | '';
  onChange: (t: Template) => void;
  /** Distinct radio names when two lists are on one page. */
  name?: string;
  /** Start with "Migrate from another tool" picked (the Runs page's Migrate button). */
  startMigrating?: boolean;
}

const MIGRATE = 'migrate-tool';

/** A tool's short name for its tile ("Splunk", "Any API"). */
/** A migration doesn't fix the destination: step 3 offers every delivery. */
export const MIGRATE_TO = 'To Lake, Lakehouse, Stream or more: you choose in step 3';
const toolName = (t: Template) => (t.id === 'api' ? 'Any API' : t.title.replace(/^Migrate from /, ''));

/**
 * The six goals plus one "Migrate from another tool" tile. Picking that tile shows the tools as a
 * second choice (Splunk, Exabeam, …); the goal is set only once a tool is picked.
 */
export default function GoalTiles({ value, onChange, name = 'goal', startMigrating = false }: Props) {
  const picked = TEMPLATES.find((t) => t.id === value);
  const [migrating, setMigrating] = useState(!!picked?.migrate || startMigrating);
  useEffect(() => { if (picked) setMigrating(!!picked.migrate); }, [picked]);
  const tools = TEMPLATES.filter((t) => t.migrate);
  return (
    <>
      <div className="stack-sm">
        <RadioGroup name={name} aria-label="Start from a goal" layout="horizontal" FORCE__className="tile-grid tile-grid-4" value={migrating ? MIGRATE : picked && !picked.migrate ? picked.id : ''}
          onChange={(e) => {
            if (e.target.value === MIGRATE) return setMigrating(true);
            setMigrating(false);
            const t = TEMPLATES.find((x) => x.id === e.target.value);
            if (t) onChange(t);
          }}>
          {TEMPLATES.filter((t) => !t.migrate).map((t) => (
            <RadioTile key={t.id} value={t.id} FORCE__className="tile-even" icon={DELIVERY_ICON[t.delivery]} description={`Uses ${DELIVERY_GUIDE[t.delivery].label}`}>{t.title}</RadioTile>
          ))}
          <RadioTile value={MIGRATE} FORCE__className="tile-even" icon={DELIVERY_ICON['export-lake']} description={`From ${tools.length} tools: ${tools.map(toolName).slice(0, 4).join(', ')} and more`}>Migrate from another tool</RadioTile>
        </RadioGroup>
      </div>
      {migrating && (
        <div className="stack-sm">
          <WithHelp label="Which tool?" help={MIGRATE_HELP}><Text variant="body-sm-semibold">Which tool are you migrating from?</Text></WithHelp>
          <RadioGroup name={`${name}-migrate`} aria-label="Which tool are you migrating from?" layout="horizontal" FORCE__className="tile-grid tile-grid-4" value={picked?.migrate ? picked.id : ''}
            onChange={(e) => { const t = TEMPLATES.find((x) => x.id === e.target.value); if (t) onChange(t); }}>
            {tools.map((t) => (
              <RadioTile key={t.id} value={t.id} FORCE__className="tile-even" icon={DELIVERY_ICON[t.delivery]} description={MIGRATE_TO}>{toolName(t)}</RadioTile>
            ))}
          </RadioGroup>
        </div>
      )}
    </>
  );
}
