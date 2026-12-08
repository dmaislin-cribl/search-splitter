import { Card, RadioGroup, RadioTile, Text } from '@capra/core';
import { Database, Lakehouse, Search, Stream, Upload } from '@capra/icons';
import type { ReactNode } from 'react';
import { DELIVERY_GUIDE, DELIVERY_ORDER, type DeliveryKey } from '../../shared/deliveryGuide';

export const DELIVERY_ICON: Record<DeliveryKey, ReactNode> = {
  direct: <Stream />,
  lake: <Database />,
  'export-lake': <Upload />,
  'export-search': <Lakehouse />,
  search: <Search />,
};

interface Props {
  method: DeliveryKey;
  /** Shown first, when the method was picked through a goal ("Backfill to Stream"). */
  goal?: { title: string; description: string };
}

/** What the chosen delivery does, why you'd pick it, what to watch for and what it leaves. */
export default function DeliveryExplainer({ method, goal }: Props) {
  const g = DELIVERY_GUIDE[method];
  const rows: Array<[string, string]> = [
    ['What it does', g.what],
    ['Why choose it', g.why],
    ['Watch for', g.watch],
    ['Left afterwards', g.after],
  ];
  return (
    <Card>
      <Card.Header>
        <div className="row-tight">
          {DELIVERY_ICON[method]}
          <Text variant="body-md-semibold">{goal ? `${goal.title}: uses ${g.label}` : g.label}</Text>
        </div>
      </Card.Header>
      <Card.Content>
        <div className="delivery-explain" aria-live="polite">
          {goal && <Text variant="body-sm-normal">{goal.description}</Text>}
          <dl>
            {rows.map(([k, v]) => (
              <div key={k}>
                <dt><Text variant="body-sm-semibold">{k}</Text></dt>
                <dd><Text variant="body-sm-normal">{v}</Text></dd>
              </div>
            ))}
          </dl>
        </div>
      </Card.Content>
    </Card>
  );
}

/** The five delivery methods as tiles, each with what it's best for (Welcome's example run). */
export function DeliveryTiles({ value, onChange, name = 'delivery-method' }: { value: DeliveryKey; onChange: (m: DeliveryKey) => void; name?: string }) {
  return (
    <RadioGroup name={name} aria-label="Delivery method" layout="horizontal" FORCE__className="tile-grid" value={value} onChange={(e) => onChange(e.target.value as DeliveryKey)}>
      {DELIVERY_ORDER.map((m) => (
        <RadioTile key={m} value={m} FORCE__className="tile-even" icon={DELIVERY_ICON[m]} description={DELIVERY_GUIDE[m].bestFor}>{DELIVERY_GUIDE[m].label}</RadioTile>
      ))}
    </RadioGroup>
  );
}
