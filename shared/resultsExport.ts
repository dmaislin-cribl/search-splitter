// Export search results from Cribl Search history as CSV: one file for every picked search, or one
// CSV per search in a .zip. Pure (CSV, ZIP, which jobs belong to a run) apart from fetchJobRows,
// which pages one job's stored results through the CriblApi. Nothing here writes to Cribl.

import type { CriblApi } from './api.js';
import { leafChunks } from './chunking.js';
import type { Run } from './types.js';

/** Rows read per results call. */
export const EXPORT_PAGE_ROWS = 5000;
/** The browser builds the file in memory, so an export stops at this many rows in total. */
export const MAX_EXPORT_ROWS = 1_000_000;

/** One search the user can pick: a chunk's job (from a run) or any job in history. */
export interface ExportCandidate {
  jobId: string;
  /** Chunk id when it comes from a run. */
  chunkId?: string;
  /** The search's own window, epoch seconds (a chunk's window). */
  earliest?: number;
  latest?: number;
  /** The run's view: completed chunks are picked by default. */
  chunkStatus?: string;
  /** Events the run counted for this chunk. */
  events?: number;
  /** The chunk hit the results limit, so its stored results may be cut off. */
  maybeCutOff?: boolean;
  /** An earlier attempt (failed or handed off), not the chunk's current job. */
  earlierAttempt?: boolean;
}

/**
 * The searches a run ran, newest attempt per chunk first, in time order. Split chunks are left out
 * (their children cover the window), and so are chunks that never got a job.
 */
export function runExportCandidates(run: Pick<Run, 'chunks'>): ExportCandidate[] {
  const out: ExportCandidate[] = [];
  const leaves = [...leafChunks(run.chunks)].sort((a, b) => a.earliest - b.earliest);
  for (const c of leaves) {
    const base = { chunkId: c.id, earliest: c.earliest, latest: c.latest };
    if (c.jobId) out.push({ ...base, jobId: c.jobId, chunkStatus: c.status, events: c.eventCount, maybeCutOff: !!c.maybeTruncated });
    if (c.lastJobId && c.lastJobId !== c.jobId) out.push({ ...base, jobId: c.lastJobId, chunkStatus: 'earlier attempt', earlierAttempt: true });
  }
  return out;
}

/** Cribl's job earliest/latest as epoch seconds (it sends seconds; ms also read); relative times like "-1h" give undefined. */
export function epochSeconds(v: number | string | undefined): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n > 1e11 ? Math.floor(n / 1000) : n;
}

/** Picked by default: the current job of a completed chunk. */
export function pickedByDefault(c: ExportCandidate, historyStatus?: string): boolean {
  if (c.earlierAttempt) return false;
  if (historyStatus && historyStatus !== 'completed') return false;
  return c.chunkStatus === undefined || c.chunkStatus === 'completed';
}

const RISKY_START = /^[=+@\t\r]|^-(?![\d.])/;

/** One CSV cell: objects as JSON, quoted when needed. Text that a spreadsheet would run as a formula
 * (starting with =, +, @, or - not followed by a number) gets a leading ' so opening the file is safe. */
export function csvCell(v: unknown): string {
  if (v === undefined || v === null) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (typeof v === 'string' && RISKY_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The columns of several row sets: _time first, then every field in the order first seen. */
export function csvColumns(rowSets: Array<Record<string, unknown>[]>): string[] {
  const seen = new Set<string>();
  for (const rows of rowSets) for (const r of rows) for (const k of Object.keys(r)) seen.add(k);
  const cols = [...seen];
  return cols.includes('_time') ? ['_time', ...cols.filter((c) => c !== '_time')] : cols;
}

/** Epoch seconds or ms as ISO 8601 UTC, '' when it isn't a time. */
export function isoTime(v: unknown): string {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return '';
  const msVal = n > 1e11 ? n : n * 1000;
  const d = new Date(msVal);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

export interface CsvOptions {
  /** Add job_id, chunk_start and chunk_end (ISO UTC) before the fields. */
  sourceColumns?: boolean;
  /** Add time_utc (ISO) after _time. */
  readableTime?: boolean;
}

export interface CsvPart {
  candidate: ExportCandidate;
  rows: Record<string, unknown>[];
}

/** CSV text for one or more searches' rows, as string pieces (a Blob takes them without joining). */
export function toCsv(parts: CsvPart[], opts: CsvOptions = {}): string[] {
  const fields = csvColumns(parts.map((p) => p.rows));
  const extra = opts.sourceColumns ? ['job_id', 'chunk_start', 'chunk_end'] : [];
  const withTime = opts.readableTime && fields.includes('_time') ? ['_time', 'time_utc', ...fields.slice(1)] : fields;
  const header = [...extra, ...withTime];
  const out: string[] = [header.map(csvCell).join(',') + '\r\n'];
  for (const p of parts) {
    const src = opts.sourceColumns ? [p.candidate.jobId, isoTime(p.candidate.earliest), isoTime(p.candidate.latest)] : [];
    for (const r of p.rows) {
      const vals = withTime.map((c) => (c === 'time_utc' ? isoTime(r._time) : r[c]));
      out.push([...src, ...vals].map(csvCell).join(',') + '\r\n');
    }
  }
  return out;
}

/** A file name safe on every OS. */
export function safeFileName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 120) || 'results';
}

/** Compact UTC stamp for file names: 20261208T1400Z. */
export function fileStamp(sec?: number): string {
  if (sec === undefined) return '';
  return new Date(sec * 1000).toISOString().slice(0, 16).replace(/[-:]/g, '') + 'Z';
}

/** The file name for one search's CSV inside the zip. */
export function partFileName(c: ExportCandidate, index: number): string {
  const n = String(index + 1).padStart(4, '0');
  const when = c.earliest !== undefined ? `_${fileStamp(c.earliest)}` : '';
  return `${n}${when}_${safeFileName(c.jobId)}.csv`;
}

// --- ZIP (stored, no compression): enough for CSVs, no dependency ---------------------------------

let crcTable: Uint32Array | undefined;
export function crc32(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = crcTable[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosTime(d: Date): { time: number; date: number } {
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
    date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

export interface ZipEntry {
  name: string;
  /** The file's bytes. */
  data: Uint8Array<ArrayBuffer>;
  /** The same bytes deflated (raw DEFLATE, no zlib header), when the caller compressed them. */
  deflated?: Uint8Array<ArrayBuffer>;
}

/** A .zip of the files: deflated when `deflated` is given (and smaller), else stored. Returns the pieces for a Blob. */
export function zipFiles(files: ZipEntry[], now = new Date()): Uint8Array<ArrayBuffer>[] {
  const enc = new TextEncoder();
  const { time, date } = dosTime(now);
  const out: Uint8Array<ArrayBuffer>[] = [];
  const central: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const useDeflate = !!f.deflated && f.deflated.length < f.data.length;
    const body = useDeflate ? f.deflated! : f.data;
    const method = useDeflate ? 8 : 0;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, method, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, body.length, true);
    local.setUint32(22, f.data.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    out.push(new Uint8Array(local.buffer), name, body);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, method, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, date, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, body.length, true);
    cd.setUint32(24, f.data.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), name);
    offset += 30 + name.length + body.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return [...out, ...central, new Uint8Array(end.buffer)];
}

/** Stored (uncompressed) zip. */
export function zipStore(files: Array<{ name: string; data: Uint8Array<ArrayBuffer> }>, now = new Date()): Uint8Array<ArrayBuffer>[] {
  return zipFiles(files, now);
}

/** A POSIX ustar archive of the files (gzip it for a .tgz). Names over 100 bytes are cut. */
export function tarFiles(files: Array<{ name: string; data: Uint8Array<ArrayBuffer> }>, now = new Date()): Uint8Array<ArrayBuffer>[] {
  const enc = new TextEncoder();
  const out: Uint8Array<ArrayBuffer>[] = [];
  const mtime = Math.floor(now.getTime() / 1000);
  const field = (h: Uint8Array, at: number, len: number, text: string) => h.set(enc.encode(text).subarray(0, len), at);
  const octal = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0';
  for (const f of files) {
    const h = new Uint8Array(512);
    field(h, 0, 100, f.name);
    field(h, 100, 8, octal(0o644, 8));
    field(h, 108, 8, octal(0, 8));
    field(h, 116, 8, octal(0, 8));
    field(h, 124, 12, octal(f.data.length, 12));
    field(h, 136, 12, octal(mtime, 12));
    h.fill(0x20, 148, 156); // checksum counts as spaces
    h[156] = 0x30; // regular file
    field(h, 257, 6, 'ustar\0');
    field(h, 263, 2, '00');
    let sum = 0;
    for (const b of h) sum += b;
    field(h, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
    out.push(h, f.data);
    const pad = (512 - (f.data.length % 512)) % 512;
    if (pad) out.push(new Uint8Array(pad));
  }
  out.push(new Uint8Array(1024));
  return out;
}

/** Download formats: a plain CSV (one file only), a .zip or a gzipped tar. */
export type ArchiveKind = 'csv' | 'zip' | 'tgz';

/** The downloaded file's name. */
export function archiveName(base: string, kind: ArchiveKind): string {
  return `${safeFileName(base)}.${kind}`;
}

// --- Reading a job's stored results ---------------------------------------------------------------

export interface FetchResult {
  rows: Record<string, unknown>[];
  /** Events the job kept (persistedEventCount): all that can be read back. */
  stored?: number;
  /** Events the search matched (totalEventCount). */
  matched?: number;
  /** The job hit its results limit: Cribl kept only part of what matched. */
  cutOff: boolean;
  /** Stopped at `maxRows` (the export's row cap), not at the end of the job's results. */
  capped: boolean;
}

/** Pages one job's stored results until the end, `maxRows` or `isCurrent()` turning false. */
export async function fetchJobRows(
  api: Pick<CriblApi, 'resultsPage'>,
  jobId: string,
  opts: { maxRows: number; pageRows?: number; onRows?: (n: number) => void; isCurrent?: () => boolean },
): Promise<FetchResult> {
  const page = opts.pageRows ?? EXPORT_PAGE_ROWS;
  const rows: Record<string, unknown>[] = [];
  let stored: number | undefined;
  let matched: number | undefined;
  let limited = false;
  let capped = false;
  for (;;) {
    if (opts.isCurrent && !opts.isCurrent()) break;
    const want = Math.min(page, opts.maxRows - rows.length);
    if (want <= 0) { capped = stored === undefined || rows.length < stored; break; }
    const res = await api.resultsPage(jobId, rows.length, want);
    stored = res.stored ?? stored ?? res.total;
    matched = res.matched ?? matched;
    limited ||= !!res.limited;
    rows.push(...res.rows);
    opts.onRows?.(rows.length);
    if (res.rows.length < want || (stored !== undefined && rows.length >= stored)) break;
  }
  const cutOff = limited || (stored !== undefined && matched !== undefined && matched > stored);
  return { rows, stored, matched, cutOff, capped };
}

/** What to tell the user about one search after the export. */
export function partNote(c: ExportCandidate, r: Pick<FetchResult, 'capped' | 'cutOff' | 'stored' | 'matched'> & { error?: string }): string | undefined {
  if (r.error) return r.error;
  if (r.capped) return `Stopped at the export's ${MAX_EXPORT_ROWS.toLocaleString()}-row limit.`;
  if (r.cutOff) {
    const counts = r.stored !== undefined && r.matched !== undefined && r.matched > r.stored ? ` Cribl kept ${r.stored.toLocaleString()} of ${r.matched.toLocaleString()} matching events.` : '';
    return `This search hit its results limit (max_results_per_search), so its results are incomplete.${counts} Rerun the window in smaller chunks, or export to a Lake dataset, to get every event.`;
  }
  if (c.maybeCutOff) return 'The run flagged this chunk as cut off at the results limit.';
  return undefined;
}

/** A history lookup's answer for a missing job: expired or deleted. */
export const EXPIRED_TEXT = 'Not in Search history any more (expired or deleted). Run the chunk again to get its results.';
