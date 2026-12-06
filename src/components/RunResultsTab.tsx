import { Alert, Card, Spinner, Text } from '@capra/core';
import { useEffect, useMemo, useState } from 'react';
import { exampleSearches, runDestination, runExamples } from '../../shared/examples';
import { profileFields, projectedFields, sampleQuery, type FieldProfile } from '../../shared/schema';
import type { Run } from '../../shared/types';
import { api } from '../lib/clients';
import QueryPanel, { type QueryRange } from './QueryPanel';

const profiles = new Map<string, FieldProfile[]>();

/** Time ranges for searching what a run wrote. */
export function runRanges(run: Run, now = Math.floor(Date.now() / 1000)): { ranges: QueryRange[]; defaultRange: string } {
  const kept = projectedFields(run.config.query);
  const keepsTime = !kept || kept.includes('_time');
  const started = Math.floor((run.startedAt ?? run.createdAt) / 1000);
  const ranges: QueryRange[] = [
    { id: 'run', label: "The run's time range", earliest: run.config.earliest, latest: run.config.latest },
    { id: 'since', label: 'Since the run started', earliest: started - 60, latest: now + 60 },
    { id: '24h', label: 'Last 24 hours', earliest: now - 86_400, latest: now + 60 },
    { id: '7d', label: 'Last 7 days', earliest: now - 7 * 86_400, latest: now + 60 },
  ];
  return { ranges, defaultRange: keepsTime ? 'run' : 'since' };
}

/** Run detail "Results" tab: search the dataset the run wrote to, with examples built from the run. */
export default function RunResultsTab({ run }: { run: Run }) {
  const dest = runDestination(run);
  const { ranges, defaultRange } = useMemo(() => runRanges(run), [run.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const [profile, setProfile] = useState<FieldProfile[] | undefined>(profiles.get(run.id));
  const [sampling, setSampling] = useState(false);
  const kept = projectedFields(run.config.query);

  // Without | project the run's fields are unknown, so sample the destination once to suggest them.
  useEffect(() => {
    if (!dest || kept || profiles.has(run.id)) return;
    const r = ranges.find((x) => x.id === defaultRange)!;
    let live = true;
    setSampling(true);
    api
      .runAndWait(sampleQuery(dest.datasetId, 200), r.earliest, r.latest, 200, 60_000)
      .then((res) => {
        const p = profileFields(res.rows);
        profiles.set(run.id, p);
        if (live) setProfile(p);
      })
      .catch(() => undefined)
      .finally(() => live && setSampling(false));
    return () => {
      live = false;
    };
  }, [run.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const examples = useMemo(() => runExamples(run, profile), [run, profile]);

  if (!dest) {
    const generic = run.config.delivery === 'search' || run.config.delivery === 'direct';
    return (
      <div className="span-12 stack-md">
        <Alert appearance="info" layout="inline">
          {generic
            ? 'This run did not write its events to a dataset, so there is nothing of its own to search. Use the query below to search any dataset, or open a chunk\'s search job from the Chunks tab to see its results.'
            : 'The Lake cache for this run has been deleted, so its events can only be searched where Stream sent them.'}
        </Alert>
        <Card>
          <QueryPanel source={`Run ${run.config.name} · Results`} initialQuery={run.config.query.replace(/\|\s*(export|send)\b[\s\S]*$/i, '').trim()} ranges={ranges} defaultRange={defaultRange} examples={[]} />
        </Card>
      </div>
    );
  }

  return (
    <div className="span-12 stack-md">
      <Text color="subtle">
        {`Search ${dest.label}.${dest.tagged ? ` The examples keep to this run's events with sc_run == "${run.id}".` : ''}${kept ? ` The run kept ${kept.length} ${kept.length === 1 ? 'field' : 'fields'}, so the examples use those.` : ''}`}
      </Text>
      {kept && !kept.includes('_time') && (
        <Alert appearance="warning" layout="inline">
          The run did not keep _time, so its events carry the time they were written. Search "Since the run started" to find them.
        </Alert>
      )}
      {run.status === 'running' && <Alert appearance="info" layout="inline">The run is still writing. Results grow as chunks finish.</Alert>}
      {sampling && <Spinner title="Sampling the dataset to suggest examples" />}
      <Card>
        <QueryPanel
          source={`Run ${run.config.name} · Results`}
          key={examples.length}
          initialQuery={examples[0]?.query ?? exampleSearches({ datasetId: dest.datasetId })[0].query}
          ranges={ranges}
          defaultRange={defaultRange}
          examples={examples}
        />
      </Card>
    </div>
  );
}
