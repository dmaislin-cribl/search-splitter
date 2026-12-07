import { Alert, BooleanPillter, Button, SelectField, Table, Text, TextArea, Toast, defineColumns, type Key } from '@capra/core';
import { Copy, Play } from '@capra/icons';
import { useBackgroundSearch } from '../lib/backgroundSearch';
import { JobLink } from './JobViewer';
import { useMemo, useState } from 'react';
import type { ExampleSearch } from '../../shared/examples';
import { fmtDuration, fmtNum } from '../lib/format';

export interface QueryRange {
  id: string;
  label: string;
  earliest: number;
  latest: number;
}

const MAX_ROWS = 200;
const MAX_COLUMNS = 14;

/**
 * Runs a KQL query against Cribl Search and shows the rows. Example searches load into the editor
 * and run with one click. Read-only: the query cannot contain export or send (checked here).
 */
export default function QueryPanel({
  initialQuery,
  ranges,
  defaultRange,
  examples,
  note,
  source,
}: {
  /** Shown on the Search jobs page, e.g. "Dataset firewall · Search". */
  source: string;
  initialQuery: string;
  ranges: QueryRange[];
  defaultRange?: string;
  examples: ExampleSearch[];
  note?: string;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [rangeId, setRangeId] = useState(defaultRange ?? ranges[0]?.id);
  const [localError, setLocalError] = useState<string>();
  const [picked, setPicked] = useState<string>();
  const { state, start, background, cancel } = useBackgroundSearch(source, MAX_ROWS);
  const running = state.running;
  const error = localError ?? state.error;

  const range = ranges.find((r) => r.id === rangeId) ?? ranges[0];
  const writes = /\|\s*(export|send)\b/i.test(query);

  function run(q = query) {
    if (!q.trim() || !range) return;
    if (/\|\s*(export|send)\b/i.test(q)) {
      setLocalError('This panel only reads data. Remove export or send from the query.');
      return;
    }
    setLocalError(undefined);
    void start(q, range.earliest, range.latest);
  }

  const applyExample = (e: ExampleSearch) => {
    setPicked(e.title);
    setQuery(e.query);
    run(e.query);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(query);
      Toast.success('Query copied.');
    } catch {
      Toast.info('Select the query and copy it.');
    }
  };

  return (
    <div className="stack-md">
      {examples.length > 0 && (
        <div className="stack-sm">
          <Text variant="body-sm-semibold">Example searches</Text>
          <div className="row-tight">
            {examples.map((e) => (
              <BooleanPillter key={e.title} label={e.title} checked={picked === e.title} onPress={() => applyExample(e)} />
            ))}
          </div>
          {picked && <Text variant="body-sm-normal" color="subtle">{examples.find((e) => e.title === picked)?.description}</Text>}
        </div>
      )}
      <TextArea
        label="Query"
        autoSize={{ minRows: 3, maxRows: 10 }}
        value={query}
        onChange={(v) => { setQuery(v); setPicked(undefined); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            run();
          }
        }}
        appearance={writes ? 'danger' : 'default'}
        helperText={writes ? 'This panel only reads data. Remove export or send.' : (note ?? 'Ctrl+Enter (Cmd+Enter) runs the query. Results show up to 200 rows.')}
      />
      <div className="row align-end">
        <div className="grow">
          <SelectField label="Time range" items={ranges.map((r) => ({ id: r.id, label: r.label }))} value={range?.id ?? null}
            onChange={(k: Key | null) => k && setRangeId(String(k))} />
        </div>
        <Button variant="primary" leadingIcon={Play} onClick={() => run()} pending={running} disabled={!query.trim() || writes}>Run query</Button>
        {running && state.jobId && <Button variant="secondary" onClick={background}>Run in background</Button>}
        {running && state.jobId && <Button variant="tertiary" appearance="danger" onClick={() => void cancel()}>Cancel</Button>}
        <Button variant="secondary" leadingIcon={Copy} onClick={() => void copy()} disabled={!query.trim()}>Copy</Button>
      </div>
      {state.jobId && (running || state.backgrounded || state.rows) && (
        <Text variant="body-sm-normal" color="subtle">
          <span className="row-tight">
            {running ? `Running (${state.status ?? 'queued'}) as job` : state.backgrounded ? 'Running in the background as job' : 'Job'}
            <JobLink jobId={state.jobId} />
            {state.backgrounded && '· it keeps running if you leave. Find it under Search jobs.'}
          </span>
        </Text>
      )}
      {error && <Alert appearance={state.status === 'canceled' ? 'info' : 'danger'} title={state.status === 'canceled' ? 'Canceled' : 'The query failed'}>{error}</Alert>}
      {state.rows && !running && <ResultsTable rows={state.rows} total={state.total} ms={state.ms} />}
    </div>
  );
}

/** Field names in the rows: _time first, internal double-underscore fields hidden. */
export function resultKeys(rows: Record<string, unknown>[]): string[] {
  const all = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return all.filter((k) => !k.startsWith('__')).sort((a, b) => (a === '_time' ? -1 : b === '_time' ? 1 : 0));
}

export const cellText = (v: unknown) => (v === undefined || v === null ? '—' : typeof v === 'string' ? v : JSON.stringify(v));

export function ResultsTable({ rows, total, ms, columns, hideSummary }: { rows: Record<string, unknown>[]; total?: number; ms?: number; columns?: string[]; hideSummary?: boolean }) {
  const keys = useMemo(() => (columns?.length ? columns : resultKeys(rows).slice(0, MAX_COLUMNS)), [rows, columns]);
  type R = { id: string } & Record<string, string>;
  // Field names can be anything (including "id"), so columns get positional IDs.
  const cols = useMemo(() => defineColumns<R>(keys.map((k, i) => ({ id: `c${i}`, label: k })) as never), [keys]);
  const items: R[] = rows.map((r, n) => ({
    id: String(n),
    ...Object.fromEntries(keys.map((k, i) => [`c${i}`, cellText(r[k])])),
  }));
  const hiddenCols = new Set(rows.flatMap((r) => Object.keys(r))).size - keys.length;
  return (
    <div className="stack-sm">
      {!hideSummary && <Text variant="body-sm-normal" color="subtle">
        {`${fmtNum(rows.length)} ${rows.length === 1 ? 'row' : 'rows'}${total !== undefined && total > rows.length ? ` of ${fmtNum(total)}` : ''}${ms !== undefined ? ` · ${fmtDuration(ms)}` : ''}${hiddenCols > 0 ? ` · ${hiddenCols} more columns not shown` : ''}`}
      </Text>}
      {rows.length === 0 ? (
        <Text color="subtle">No rows. Try a wider time range.</Text>
      ) : (
        <Table aria-label="Query results" columns={cols} items={items} visibleColumns={keys.map((_, i) => `c${i}`) as never} density="compact" />
      )}
    </div>
  );
}
