// A run's query on its page. Migration runs (Splunk or another tool) show the tool's own query in Basic
// and the full KQL the app built around it in Advanced; plain KQL runs show the query as before.
import { Text, ToggleButtonGroup } from '@capra/core';
import { useState } from 'react';
import type { RunConfig } from '../../shared/types';
import { sourceQueryOf } from '../../shared/vendors';

export default function RunQuery({ config }: { config: RunConfig }) {
  const source = sourceQueryOf(config);
  const [view, setView] = useState<'basic' | 'advanced'>('basic');
  if (!source) return <div className="mono">{config.query}</div>;
  return (
    <div className="stack-sm">
      <ToggleButtonGroup aria-label="Query view" size="sm" disallowEmptySelection selectedKeys={new Set([view])}
        onSelectionChange={(k) => setView(([...k][0] as 'basic' | 'advanced') ?? view)}
        items={[{ key: 'basic', text: 'Basic' }, { key: 'advanced', text: 'Advanced (full KQL)' }]} />
      {view === 'basic' ? (
        <>
          <Text variant="body-sm-semibold">{source.label}</Text>
          <div className="mono">{source.text}</div>
          <Text variant="body-sm-normal" color="subtle">Each chunk sends this with its own time window. Advanced shows the full query the app built around it.</Text>
        </>
      ) : (
        <div className="mono">{config.query}</div>
      )}
    </div>
  );
}
