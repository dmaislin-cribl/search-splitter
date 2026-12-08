// Export search results from Cribl Search history as CSV: one file for every picked search, or one
// CSV per search in a .zip. Pure (CSV, ZIP, which jobs belong to a run) apart from fetchJobRows,
// which pages one job's stored results through the CriblApi. Nothing here writes to Cribl.

import type { CriblApi } from './api.js';
import { leafChunks } from './chunking.js';
import type { Run } from './types.js';

/** Rows read per results call. */
export const EXPORT_PAGE_ROWS = 5000;
/** A plain .zip (no ZIP64) can't hold a file, or an archive, over this many bytes. */
export const ZIP_MAX_BYTES = 0xffffffff;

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

/**
 * One CSV file written as its rows arrive, so an export has no row limit: each page of rows becomes
 * encoded text in a Blob straight away (Chrome and Edge keep large Blobs on disk) and the row
 * objects are dropped. Columns are the ones seen so far, `_time` first; a field first seen in a later
 * page is added at the end, so earlier rows simply have fewer fields (read as empty). The header,
 * written last, lists every column.
 */
export class CsvStream {
  private fields: string[] = [];
  private seen = new Set<string>();
  private parts: Blob[] = [];
  private enc = new TextEncoder();
  rows = 0;
  bytes = 0;

  private opts: CsvOptions;

  constructor(opts: CsvOptions = {}) {
    this.opts = opts;
  }

  /** Adds one page of a search's rows. */
  add(candidate: ExportCandidate, rows: Record<string, unknown>[]): void {
    if (!rows.length) return;
    const fresh: string[] = [];
    for (const r of rows) for (const k of Object.keys(r)) if (!this.seen.has(k)) { this.seen.add(k); fresh.push(k); }
    if (!this.fields.length && fresh.includes('_time')) {
      fresh.splice(fresh.indexOf('_time'), 1);
      fresh.unshift('_time');
    }
    this.fields.push(...fresh);
    const src = this.opts.sourceColumns ? [candidate.jobId, isoTime(candidate.earliest), isoTime(candidate.latest)] : [];
    const readable = this.opts.readableTime;
    let text = '';
    for (const r of rows) {
      const vals: unknown[] = [...src];
      for (const f of this.fields) {
        vals.push(r[f]);
        if (readable && f === '_time') vals.push(isoTime(r._time));
      }
      text += vals.map(csvCell).join(',') + '\r\n';
    }
    const data = this.enc.encode(text);
    this.bytes += data.length;
    this.rows += rows.length;
    this.parts.push(new Blob([data]));
  }

  /** The header line for every column seen. */
  header(): string {
    const extra = this.opts.sourceColumns ? ['job_id', 'chunk_start', 'chunk_end'] : [];
    const cols = this.fields.flatMap((f) => (this.opts.readableTime && f === '_time' ? ['_time', 'time_utc'] : [f]));
    return [...extra, ...cols].map(csvCell).join(',') + '\r\n';
  }

  /** The finished file. */
  blob(): Blob {
    return new Blob([this.enc.encode(this.header()), ...this.parts], { type: 'text/csv;charset=utf-8' });
  }
}

/** NDJSON (1.3.21): one JSON object per line, every field as Cribl returned it (objects stay objects).
 * Same options as CSV: job_id, chunk_start and chunk_end first, time_utc after _time. */
export class NdjsonStream {
  private parts: Blob[] = [];
  private enc = new TextEncoder();
  rows = 0;
  bytes = 0;

  private opts: CsvOptions;

  constructor(opts: CsvOptions = {}) {
    this.opts = opts;
  }

  add(candidate: ExportCandidate, rows: Record<string, unknown>[]): void {
    if (!rows.length) return;
    const src = this.opts.sourceColumns ? { job_id: candidate.jobId, chunk_start: isoTime(candidate.earliest), chunk_end: isoTime(candidate.latest) } : {};
    let text = '';
    for (const r of rows) {
      const o: Record<string, unknown> = { ...src };
      if ('_time' in r) {
        o._time = r._time;
        if (this.opts.readableTime) o.time_utc = isoTime(r._time);
      }
      for (const [k, v] of Object.entries(r)) if (k !== '_time') o[k] = v;
      text += JSON.stringify(o, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)) + '\n';
    }
    const data = this.enc.encode(text);
    this.bytes += data.length;
    this.rows += rows.length;
    this.parts.push(new Blob([data]));
  }

  blob(): Blob {
    return new Blob(this.parts, { type: 'application/x-ndjson' });
  }
}

/** The file format the rows are written in. */
export type RowFormat = 'csv' | 'ndjson';
/** What CsvStream and NdjsonStream share. */
export type RowStream = Pick<CsvStream, 'rows' | 'bytes' | 'add' | 'blob'>;

export function rowStream(format: RowFormat, opts: CsvOptions = {}): RowStream {
  return format === 'ndjson' ? new NdjsonStream(opts) : new CsvStream(opts);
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
export function partFileName(c: ExportCandidate, index: number, format: RowFormat = 'csv'): string {
  const n = String(index + 1).padStart(4, '0');
  const when = c.earliest !== undefined ? `_${fileStamp(c.earliest)}` : '';
  return `${n}${when}_${safeFileName(c.jobId)}.${format}`;
}

// --- Archives, built from Blobs so they never sit in memory as one array ---------------------------

let crcTable: Uint32Array | undefined;
/** Continues a CRC-32 (start with 0) over more bytes. */
export function crc32Update(crc: number, data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c >>> 0;
    }
  }
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function crc32(data: Uint8Array): number {
  return crc32Update(0, data);
}

/** CRC-32 of a Blob, read as a stream. */
export async function crc32Blob(blob: Blob): Promise<number> {
  const reader = blob.stream().getReader();
  let crc = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return crc;
    crc = crc32Update(crc, value);
  }
}

function dosTime(d: Date): { time: number; date: number } {
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
    date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

export interface ZipEntry {
  name: string;
  /** The file. */
  blob: Blob;
  /** CRC-32 of the file (crc32Blob). */
  crc: number;
  /** The same bytes deflated (raw DEFLATE, no zlib header), when the caller compressed them. */
  deflated?: Blob;
}

/** Why a .zip can't be made: it needs ZIP64 (over 4 GB, or over 65,535 files). */
export function zipTooLarge(entries: Array<{ blob: Blob; deflated?: Blob }>): string | undefined {
  const body = (e: { blob: Blob; deflated?: Blob }) => (e.deflated && e.deflated.size < e.blob.size ? e.deflated.size : e.blob.size);
  const total = entries.reduce((n, e) => n + body(e) + 200, 0);
  if (entries.length > 0xffff || entries.some((e) => e.blob.size >= ZIP_MAX_BYTES) || total >= ZIP_MAX_BYTES) {
    return 'This export is over 4 GB, more than a .zip can hold. Choose the plain file (.csv or .ndjson) or .tgz instead.';
  }
  return undefined;
}

/** A .zip of the files: deflated where that is smaller, else stored. Throws when it needs ZIP64. */
export function zipBlob(files: ZipEntry[], now = new Date()): Blob {
  const tooLarge = zipTooLarge(files);
  if (tooLarge) throw new Error(tooLarge);
  const enc = new TextEncoder();
  const { time, date } = dosTime(now);
  const out: BlobPart[] = [];
  const central: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const useDeflate = !!f.deflated && f.deflated.size < f.blob.size;
    const body = useDeflate ? f.deflated! : f.blob;
    const method = useDeflate ? 8 : 0;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, method, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, f.crc, true);
    local.setUint32(18, body.size, true);
    local.setUint32(22, f.blob.size, true);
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
    cd.setUint32(16, f.crc, true);
    cd.setUint32(20, body.size, true);
    cd.setUint32(24, f.blob.size, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), name);
    offset += 30 + name.length + body.size;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...out, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}

/** Largest size ustar's 11 octal digits hold; bigger files use the GNU base-256 size field. */
const TAR_OCTAL_MAX = 8 ** 11 - 1;

/** One ustar header block; a size over 8 GB uses GNU base-256. */
export function tarHeader(name: string, size: number, mtime: number): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const field = (h: Uint8Array, at: number, len: number, text: string) => h.set(enc.encode(text).subarray(0, len), at);
  const octal = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0';
  const h = new Uint8Array(512);
  field(h, 0, 100, name);
  field(h, 100, 8, octal(0o644, 8));
  field(h, 108, 8, octal(0, 8));
  field(h, 116, 8, octal(0, 8));
  if (size <= TAR_OCTAL_MAX) field(h, 124, 12, octal(size, 12));
  else {
    // GNU base-256: high bit set, the size big-endian in the field's remaining bytes.
    h[124] = 0x80;
    let n = size;
    for (let i = 135; i > 124; i--) { h[i] = n % 256; n = Math.floor(n / 256); }
  }
  field(h, 136, 12, octal(mtime, 12));
  h.fill(0x20, 148, 156); // checksum counts as spaces
  h[156] = 0x30; // regular file
  field(h, 257, 6, 'ustar\0');
  field(h, 263, 2, '00');
  let sum = 0;
  for (const b of h) sum += b;
  field(h, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
  return h;
}

/** A POSIX ustar archive of the files (gzip it for a .tgz). Names over 100 bytes are cut. */
export function tarBlob(files: Array<{ name: string; blob: Blob }>, now = new Date()): Blob {
  const out: BlobPart[] = [];
  const mtime = Math.floor(now.getTime() / 1000);
  for (const f of files) {
    out.push(tarHeader(f.name, f.blob.size, mtime), f.blob);
    const pad = (512 - (f.blob.size % 512)) % 512;
    if (pad) out.push(new Uint8Array(pad));
  }
  out.push(new Uint8Array(1024));
  return new Blob(out, { type: 'application/x-tar' });
}

/** Download formats: a plain CSV (one file only), a .zip or a gzipped tar. */
/** 'csv' is the plain, uncompressed file (named after the row format: .csv or .ndjson). */
export type ArchiveKind = 'csv' | 'zip' | 'tgz';

/** The downloaded file's name. */
export function archiveName(base: string, kind: ArchiveKind, format: RowFormat = 'csv'): string {
  return `${safeFileName(base)}.${kind === 'csv' ? format : kind}`;
}

// --- Reading a job's stored results ---------------------------------------------------------------

export interface FetchResult {
  /** Rows read (all of them unless `onPage` took them page by page). */
  rows: Record<string, unknown>[];
  /** How many rows were read. */
  read: number;
  /** Events the job kept (persistedEventCount): all that can be read back. */
  stored?: number;
  /** Events the search matched (totalEventCount). */
  matched?: number;
  /** The job hit its results limit: Cribl kept only part of what matched. */
  cutOff: boolean;
  /** Stopped at `maxRows`, not at the end of the job's results. */
  capped: boolean;
}

/**
 * Reads every row a job kept, a page at a time. With `onPage` each page goes to the caller and
 * isn't kept, so memory stays at one page whatever the job holds; `maxRows` is optional (no limit).
 */
export async function fetchJobRows(
  api: Pick<CriblApi, 'resultsPage'>,
  jobId: string,
  opts: { maxRows?: number; pageRows?: number; onRows?: (n: number) => void; onPage?: (rows: Record<string, unknown>[]) => void; isCurrent?: () => boolean } = {},
): Promise<FetchResult> {
  const page = opts.pageRows ?? EXPORT_PAGE_ROWS;
  const max = opts.maxRows ?? Infinity;
  const rows: Record<string, unknown>[] = [];
  let read = 0;
  let stored: number | undefined;
  let matched: number | undefined;
  let limited = false;
  let capped = false;
  for (;;) {
    if (opts.isCurrent && !opts.isCurrent()) break;
    const want = Math.min(page, max - read);
    if (want <= 0) { capped = stored === undefined || read < stored; break; }
    const res = await api.resultsPage(jobId, read, want);
    stored = res.stored ?? stored ?? res.total;
    matched = res.matched ?? matched;
    limited ||= !!res.limited;
    read += res.rows.length;
    if (opts.onPage) opts.onPage(res.rows);
    else rows.push(...res.rows);
    opts.onRows?.(read);
    if (res.rows.length < want || (stored !== undefined && read >= stored)) break;
  }
  const cutOff = limited || (stored !== undefined && matched !== undefined && matched > stored);
  return { rows, read, stored, matched, cutOff, capped };
}

/** What to tell the user about one search after the export. */
export function partNote(c: ExportCandidate, r: Pick<FetchResult, 'capped' | 'cutOff' | 'stored' | 'matched'> & { error?: string }): string | undefined {
  if (r.error) return r.error;
  if (r.capped) return 'The export stopped before the end of this search\'s results.';
  if (r.cutOff) {
    const counts = r.stored !== undefined && r.matched !== undefined && r.matched > r.stored ? ` Cribl kept ${r.stored.toLocaleString()} of ${r.matched.toLocaleString()} matching events.` : '';
    return `This search hit its results limit (max_results_per_search), so its results are incomplete.${counts} Rerun the window in smaller chunks, or export to a Lake dataset, to get every event.`;
  }
  if (c.maybeCutOff) return 'The run flagged this chunk as cut off at the results limit.';
  return undefined;
}

/** A history lookup's answer for a missing job: expired or deleted. */
export const EXPIRED_TEXT = 'Not in Search history any more (expired or deleted). Run the chunk again to get its results.';
