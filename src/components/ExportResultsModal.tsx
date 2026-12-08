import { Alert, Button, Checkbox, Modal, Pill, Progress, Radio, RadioGroup, Spinner, Table, Text, defineColumns, type Key } from '@capra/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, type SearchJobInfo } from '../../shared/api';
import {
  EXPIRED_TEXT, MAX_EXPORT_ROWS, archiveName, fetchJobRows, partFileName, partNote, pickedByDefault, safeFileName, tarFiles, toCsv, zipFiles,
  type ArchiveKind, type CsvPart, type ExportCandidate,
} from '../../shared/resultsExport';
import type { TimeZoneMode } from '../../shared/types';
import { api } from '../lib/clients';
import { deflateRaw, gzip } from '../lib/compress';
import { fmtTime } from '../lib/format';
import { JobLink } from './JobViewer';
import { jobOwner, type JobRunInfo } from '../../shared/jobs';
import { runsForJobs } from '../lib/jobRuns';

type Selection = 'all' | Set<Key>;
type Layout = 'single' | 'zip';

interface Props {
  title: string;
  /** Base of the downloaded file's name (the run name, say). */
  fileBase: string;
  candidates: ExportCandidate[];
  timeZone?: TimeZoneMode;
  onClose: () => void;
}

type Row = {
  id: string;
  window: string;
  owner: string;
  history: string;
  events: string;
  note: string;
};

const HISTORY_APPEARANCE: Record<string, 'success' | 'danger' | 'info' | 'warning' | 'default'> = {
  completed: 'success', failed: 'danger', canceled: 'warning', expired: 'warning', running: 'info', queued: 'info',
};

const columns = defineColumns<Row>([
  { id: 'window', label: 'Window' },
  { id: 'id', label: 'Search job', render: (v) => <JobLink jobId={String(v)} /> },
  { id: 'owner', label: 'Owner' },
  { id: 'history', label: 'In Search history', render: (v) => <Pill appearance={HISTORY_APPEARANCE[String(v)] ?? 'default'}>{String(v)}</Pill> },
  { id: 'events', label: 'Events' },
  { id: 'note', label: 'Note' },
]);

interface Outcome {
  jobId: string;
  rows: number;
  note?: string;
}

/** Saves bytes or text as a file through a temporary link, as Templates' export does. */
function download(parts: BlobPart[], name: string, type: string): string {
  const url = URL.createObjectURL(new Blob(parts, { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  return url;
}

/**
 * Export results: pick searches from Cribl Search history (any owner the caller can read, the
 * app's own server-side jobs included), then download their stored results as one CSV or as one
 * CSV per search in a .zip. Read-only: it only reads job results.
 */
export default function ExportResultsModal({ title, fileBase, candidates, timeZone = 'utc', onClose }: Props) {
  const [history, setHistory] = useState<Map<string, SearchJobInfo>>();
  const [runs, setRuns] = useState<Map<string, JobRunInfo>>(new Map());
  const [historyError, setHistoryError] = useState<string>();
  const [selected, setSelected] = useState<Selection>(new Set());
  const [layout, setLayout] = useState<Layout>('single');
  const [kind, setKind] = useState<ArchiveKind>('csv');
  // A plain CSV holds one file only: one CSV per search needs an archive.
  const fileKind: ArchiveKind = layout === 'zip' && kind === 'csv' ? 'zip' : kind;
  const [sourceColumns, setSourceColumns] = useState(true);
  const [readableTime, setReadableTime] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; rows: number; current?: string }>();
  const [outcomes, setOutcomes] = useState<Outcome[]>();
  const [file, setFile] = useState<{ url: string; name: string; rows: number; note?: string }>();
  const [error, setError] = useState<string>();
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    const ids = [...new Set(candidates.map((c) => c.jobId))];
    (async () => {
      const found = new Map<string, SearchJobInfo>();
      for (let i = 0; i < ids.length; i += 50) {
        const batch = ids.slice(i, i + 50);
        const res = await api.listJobs({ ids: batch, limit: batch.length });
        for (const j of res.items) found.set(j.id, j);
      }
      const owners = await runsForJobs(ids).catch(() => new Map<string, JobRunInfo>());
      if (!live.current) return;
      setRuns(owners);
      setHistory(found);
      setSelected(new Set(candidates.filter((c) => pickedByDefault(c, found.get(c.jobId)?.status ?? 'expired')).map((c) => c.jobId)));
    })().catch((e: unknown) => live.current && setHistoryError(e instanceof Error ? e.message : String(e)));
    return () => { live.current = false; };
  }, [candidates]);

  useEffect(() => () => { if (file) URL.revokeObjectURL(file.url); }, [file]);

  const rows: Row[] = useMemo(() => candidates.map((c) => {
    const j = history?.get(c.jobId);
    const status = history ? j?.status ?? 'expired' : '…';
    const notes = [
      c.earlierAttempt ? 'Earlier attempt' : '',
      c.maybeCutOff ? 'Hit the results limit: only part kept' : '',
      history && !j ? 'Expired or deleted' : '',
    ].filter(Boolean);
    return {
      id: c.jobId,
      window: c.earliest !== undefined && c.latest !== undefined ? `${fmtTime(c.earliest, timeZone)} to ${fmtTime(c.latest, timeZone).slice(11)}` : '—',
      owner: !j ? runs.get(c.jobId)?.owner ?? '—' : jobOwner(j, runs.get(c.jobId)),
      history: status,
      events: c.events !== undefined ? c.events.toLocaleString() : '—',
      note: notes.join('. ') || '—',
    };
  }), [candidates, history, runs, timeZone]);

  const picked = candidates.filter((c) => selected === 'all' || selected.has(c.jobId));
  const readable = picked.filter((c) => history?.get(c.jobId));
  const expectedRows = picked.reduce((n, c) => n + (c.events ?? 0), 0);

  const run = async () => {
    setBusy(true);
    setError(undefined);
    setOutcomes(undefined);
    if (file) { URL.revokeObjectURL(file.url); setFile(undefined); }
    const parts: CsvPart[] = [];
    const out: Outcome[] = [];
    let total = 0;
    try {
      for (const [i, c] of picked.entries()) {
        if (!live.current) return;
        setProgress({ done: i, rows: total, current: c.jobId });
        if (!history?.get(c.jobId)) { out.push({ jobId: c.jobId, rows: 0, note: EXPIRED_TEXT }); continue; }
        try {
          const r = await fetchJobRows(api, c.jobId, {
            maxRows: MAX_EXPORT_ROWS - total,
            isCurrent: () => live.current,
            onRows: (n) => setProgress({ done: i, rows: total + n, current: c.jobId }),
          });
          total += r.rows.length;
          parts.push({ candidate: c, rows: r.rows });
          out.push({ jobId: c.jobId, rows: r.rows.length, note: partNote(c, r) });
          if (r.capped) break;
        } catch (e) {
          const gone = e instanceof ApiError && e.status === 404;
          out.push({ jobId: c.jobId, rows: 0, note: gone ? EXPIRED_TEXT : `Could not read: ${e instanceof Error ? e.message : String(e)}` });
        }
      }
      setProgress({ done: picked.length, rows: total });
      if (!parts.length) { setOutcomes(out); setError('Nothing to export: none of the picked searches had results Cribl still keeps.'); return; }
      const opts = { sourceColumns, readableTime };
      const enc = new TextEncoder();
      const base = safeFileName(fileBase);
      const files = layout === 'single'
        ? [{ name: `${base}.csv`, data: enc.encode(toCsv(parts, opts).join('')) }]
        : parts.map((p, i) => ({ name: partFileName(p.candidate, i), data: enc.encode(toCsv([p], opts).join('')) }));
      const name = archiveName(fileBase, fileKind);
      let note: string | undefined;
      if (fileKind === 'csv') {
        setFile({ url: download([files[0]!.data], name, 'text/csv;charset=utf-8'), name, rows: total });
      } else if (fileKind === 'zip') {
        setProgress({ done: picked.length, rows: total, current: 'compressing' });
        const entries = await Promise.all(files.map(async (f) => ({ ...f, deflated: await deflateRaw(f.data) })));
        if (entries.some((e) => !e.deflated)) note = 'This browser can\'t compress, so the .zip is stored without compression.';
        setFile({ url: download(zipFiles(entries), name, 'application/zip'), name, rows: total, note });
      } else {
        setProgress({ done: picked.length, rows: total, current: 'compressing' });
        const tar = tarFiles(files);
        const gz = await gzip(tar);
        if (!gz) {
          const tarName = archiveName(fileBase, 'csv').replace(/\.csv$/, '.tar');
          setFile({ url: download(tar, tarName, 'application/x-tar'), name: tarName, rows: total, note: 'This browser can\'t gzip, so you got an uncompressed .tar.' });
        } else {
          setFile({ url: download([gz], name, 'application/gzip'), name, rows: total });
        }
      }
      setOutcomes(out);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const problems = outcomes?.filter((o) => o.note) ?? [];
  const percent = progress && picked.length ? Math.round((progress.done / picked.length) * 100) : 0;
  return (
    <Modal
      isOpen
      size="lg"
      title={title}
      onIsOpenChange={(v) => { if (!v) { live.current = false; onClose(); } }}
      footer={
        <Modal.FooterActions>
          <Button variant="secondary" onClick={() => { live.current = false; onClose(); }}>{file ? 'Close' : 'Cancel'}</Button>
          {file && <Button variant="secondary" onClick={() => { const a = document.createElement('a'); a.href = file.url; a.download = file.name; a.click(); }}>Download again</Button>}
          <Button variant="primary" pending={busy} disabled={!history || !readable.length} onClick={() => void run()}>
            {`Export ${readable.length} ${readable.length === 1 ? 'search' : 'searches'}`}
          </Button>
        </Modal.FooterActions>
      }
    >
      <div className="stack-md">
        <Text variant="body-sm-normal">
          Pick the searches, then download the results Cribl Search keeps for them: one CSV, or one CSV per search, as a .csv, .zip or .tgz. Searches
          the server-side engine ran are owned by the app and show under All History in Cribl Search; they are listed here too.
        </Text>
        <Alert appearance="info" layout="inline" title="What history keeps">
          {`Each search keeps at most its Results limit (max_results_per_search; Cribl's default is 50,000), and Cribl Search history deletes jobs after its TTL (7 days by default). Expired searches can't be exported: run the chunk again. The file is built in your browser and stops at ${MAX_EXPORT_ROWS.toLocaleString()} rows.`}
        </Alert>
        {historyError && <Alert appearance="danger" layout="inline" title="Could not read Search history">{historyError}</Alert>}
        {!history && !historyError ? (
          <Spinner title="Looking up the searches in Search history" />
        ) : (
          <div className="table-scroll">
            <Table
              aria-label="Searches to export"
              columns={columns}
              items={rows}
              visibleColumns={['window', 'id', 'owner', 'history', 'events', 'note']}
              density="compact"
              selectionMode="multiple"
              selectedKeys={selected}
              onSelectionChange={(k) => setSelected(k as Selection)}
            />
          </div>
        )}
        <Text variant="body-sm-normal" color="subtle">
          {`${picked.length} of ${candidates.length} picked${expectedRows ? `, about ${expectedRows.toLocaleString()} events` : ''}.`}
        </Text>
        <div className="field-pair">
          <RadioGroup name="export-layout" aria-label="Files" layout="vertical" FORCE__className="tile-stack" value={layout} onChange={(e) => setLayout(e.target.value as Layout)}>
            <Text variant="body-sm-semibold">Files</Text>
            <Radio value="single">One CSV with every picked search</Radio>
            <Radio value="zip" disabled={picked.length < 2 && candidates.length < 2}>One CSV per search</Radio>
          </RadioGroup>
          <RadioGroup name="export-kind" aria-label="Download as" layout="vertical" FORCE__className="tile-stack" value={fileKind} onChange={(e) => setKind(e.target.value as ArchiveKind)}>
            <Text variant="body-sm-semibold">Download as</Text>
            <Radio value="csv" disabled={layout === 'zip'}>.csv (not compressed)</Radio>
            <Radio value="zip">.zip (compressed)</Radio>
            <Radio value="tgz">.tgz (tar, gzip-compressed)</Radio>
          </RadioGroup>
        </div>
        <div className="stack-xs">
          <Checkbox checked={sourceColumns} onChange={(e) => setSourceColumns(e.target.checked)}>Add job_id, chunk_start and chunk_end columns</Checkbox>
          <Checkbox checked={readableTime} onChange={(e) => setReadableTime(e.target.checked)}>Add time_utc, a readable copy of _time</Checkbox>
        </div>
        {busy && progress && (
          <div className="stack-xs">
            <Progress aria-label="Export progress" value={percent} aria-valuetext={`${progress.done} of ${picked.length} searches`} />
            <Text variant="body-sm-normal" color="subtle">{`${progress.done} of ${picked.length} searches read, ${progress.rows.toLocaleString()} rows${progress.current === 'compressing' ? '; compressing' : progress.current ? `; reading ${progress.current}` : ''}.`}</Text>
          </div>
        )}
        {error && <Alert appearance="warning" layout="inline" title="Not exported">{error}</Alert>}
        {file && (
          <Alert appearance="success" layout="inline" title={`Downloaded ${file.name}`}>
            {`${file.rows.toLocaleString()} rows from ${outcomes?.filter((o) => o.rows > 0).length ?? 0} ${outcomes?.filter((o) => o.rows > 0).length === 1 ? 'search' : 'searches'}.${file.note ? ` ${file.note}` : ''} If no download started, your browser or Cribl blocked it: choose Download again.`}
          </Alert>
        )}
        {problems.length > 0 && (
          <Alert appearance="warning" layout="inline" title={`${problems.length} ${problems.length === 1 ? 'search needs' : 'searches need'} a look`}>
            <ul className="plain-list">
              {problems.map((o) => <li key={o.jobId}><code>{o.jobId}</code>{`: ${o.note}`}</li>)}
            </ul>
          </Alert>
        )}
      </div>
    </Modal>
  );
}
