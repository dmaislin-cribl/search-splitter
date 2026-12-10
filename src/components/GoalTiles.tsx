// The goals of New run ("Start from a goal" and "Migrate from another tool"), as tiles. New run and
// the Welcome page's "How it works" show the same list (lib/templates.ts TEMPLATES).
import { RadioGroup, RadioTile, Text } from '@capra/core';
import { DELIVERY_GUIDE } from '../../shared/deliveryGuide';
import { TEMPLATES, type Template, type TemplateId } from '../lib/templates';
import { DELIVERY_ICON } from './DeliveryExplainer';
import { WithHelp } from './HelpTip';

export const MIGRATE_HELP = 'Copy data out of another tool through its API, chunk by chunk. The app sets up the Cribl connection for it (you confirm first). Not listed? Any API covers New Relic, Microsoft Sentinel, CrowdStrike LogScale, OpenSearch, Graylog, Jaeger and custom endpoints.';

interface Props {
  value: TemplateId | '';
  onChange: (t: Template) => void;
  /** Distinct radio names when two lists are on one page. */
  name?: string;
}

export default function GoalTiles({ value, onChange, name = 'goal' }: Props) {
  return (
    <>
      {[false, true].map((migrating) => (
        <div key={String(migrating)} className="stack-sm">
          {migrating && <WithHelp label="Migrate from another tool" help={MIGRATE_HELP}><Text variant="body-sm-semibold" color="subtle">Migrate from another tool</Text></WithHelp>}
          <RadioGroup name={migrating ? `${name}-migrate` : name} aria-label={migrating ? 'Migrate from another tool' : 'Start from a goal'} layout="horizontal" FORCE__className="tile-grid tile-grid-4" value={value}
            onChange={(e) => { const t = TEMPLATES.find((x) => x.id === e.target.value); if (t) onChange(t); }}>
            {TEMPLATES.filter((t) => !!t.migrate === migrating).map((t) => (
              <RadioTile key={t.id} value={t.id} FORCE__className="tile-even" icon={DELIVERY_ICON[t.delivery]} description={`Uses ${DELIVERY_GUIDE[t.delivery].label}`}>{t.title}</RadioTile>
            ))}
          </RadioGroup>
        </div>
      ))}
    </>
  );
}
