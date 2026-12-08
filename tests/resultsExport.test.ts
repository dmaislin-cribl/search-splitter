import { describe, expect, it } from 'vitest';
import { resultsHeader } from '../shared/api';
import {
  archiveName, crc32, csvCell, csvColumns, epochSeconds, fetchJobRows, isoTime, partFileName, partNote, tarFiles, zipFiles, pickedByDefault, runExportCandidates, toCsv, zipStore,
} from '../shared/resultsExport';
import type { Chunk } from '../shared/types';

const chunk = (id: string, e: number, over: Partial<Chunk> = {}): Chunk => ({ id, earliest: e, latest: e + 3600, status: 'completed', attempts: 1, ...over });

describe('runExportCandidates', () => {
  it('lists each chunk job in time order, leaves split chunks out and marks earlier attempts', () => {
    const c = runExportCandidates({
      chunks: [
        chunk('c2', 7200, { jobId: 'j2', lastJobId: 'j2old', eventCount: 10 }),
        chunk('c1', 3600, { jobId: 'j1', maybeTruncated: true }),
        chunk('c0', 0, { status: 'split', jobId: 'jsplit' }),
        chunk('c3', 10800, { status: 'pending', attempts: 0 }),
      ],
    });
    expect(c.map((x) => x.jobId)).toEqual(['j1', 'j2', 'j2old']);
    expect(c[0]).toMatchObject({ chunkId: 'c1', maybeCutOff: true });
    expect(c[2]).toMatchObject({ earlierAttempt: true });
    expect(c.map((x) => pickedByDefault(x))).toEqual([true, true, false]);
    expect(pickedByDefault(c[0]!, 'expired')).toBe(false);
  });
});

describe('CSV', () => {
  it('quotes, escapes and neutralizes formulas', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('@cmd')).toBe("'@cmd");
    expect(csvCell('-5')).toBe('-5');
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell('-x')).toBe("'-x");
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
    expect(csvCell(null)).toBe('');
  });

  it('unions columns with _time first', () => {
    expect(csvColumns([[{ host: 'a', _time: 1 }], [{ user: 'u', host: 'b' }]])).toEqual(['_time', 'host', 'user']);
  });

  it('writes one file with source columns and a readable time', () => {
    const text = toCsv(
      [
        { candidate: { jobId: 'j1', earliest: 1_700_000_000, latest: 1_700_003_600 }, rows: [{ _time: 1_700_000_001, host: 'a' }] },
        { candidate: { jobId: 'j2', earliest: 1_700_003_600, latest: 1_700_007_200 }, rows: [{ _time: 1_700_003_601, user: 'u' }] },
      ],
      { sourceColumns: true, readableTime: true },
    ).join('');
    expect(text.split('\r\n')).toEqual([
      'job_id,chunk_start,chunk_end,_time,time_utc,host,user',
      'j1,2023-11-14T22:13:20.000Z,2023-11-14T23:13:20.000Z,1700000001,2023-11-14T22:13:21.000Z,a,',
      'j2,2023-11-14T23:13:20.000Z,2023-11-15T00:13:20.000Z,1700003601,2023-11-14T23:13:21.000Z,,u',
      '',
    ]);
  });

  it('reads epoch seconds or milliseconds', () => {
    expect(isoTime(1_700_000_000)).toBe('2023-11-14T22:13:20.000Z');
    expect(isoTime(1_700_000_000_000)).toBe('2023-11-14T22:13:20.000Z');
    expect(isoTime('x')).toBe('');
  });

  it('names part files by order, start and job', () => {
    expect(partFileName({ jobId: '1765.abc', earliest: 1_700_000_000 }, 0)).toBe('0001_20231114T2213Z_1765.abc.csv');
  });
});

describe('zipStore', () => {
  it('computes the standard CRC-32', () => {
    expect(crc32(new TextEncoder().encode('hello'))).toBe(0x3610a686);
  });

  it('writes local headers, a central directory and the end record', () => {
    const data = new TextEncoder().encode('a,b\r\n1,2\r\n');
    const parts = zipStore([{ name: 'x.csv', data }, { name: 'y.csv', data }], new Date('2026-12-08T14:00:00Z'));
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    const v = new DataView(all.buffer);
    expect(v.getUint32(0, true)).toBe(0x04034b50);
    const end = all.length - 22;
    expect(v.getUint32(end, true)).toBe(0x06054b50);
    expect(v.getUint16(end + 10, true)).toBe(2);
    const cdOffset = v.getUint32(end + 16, true);
    expect(v.getUint32(cdOffset, true)).toBe(0x02014b50);
    expect(v.getUint32(cdOffset + 16, true)).toBe(crc32(data));
    // Second file's local header sits where the central directory says.
    const second = v.getUint32(cdOffset + 46 + 5 + 42, true);
    expect(v.getUint32(second, true)).toBe(0x04034b50);
  });
});

describe('fetchJobRows', () => {
  const fake = (n: number) => ({
    calls: [] as Array<[number, number]>,
    async resultsPage(_id: string, offset: number, limit: number) {
      this.calls.push([offset, limit]);
      const rows = Array.from({ length: Math.max(0, Math.min(limit, n - offset)) }, (_, i) => ({ i: offset + i }));
      return { rows, total: n };
    },
  });

  it('pages to the end', async () => {
    const api = fake(12);
    const r = await fetchJobRows(api, 'j', { maxRows: 100, pageRows: 5 });
    expect(r.rows).toHaveLength(12);
    expect(r.capped).toBe(false);
    expect(api.calls).toEqual([[0, 5], [5, 5], [10, 5]]);
  });

  it('stops at the row cap and says so', async () => {
    const r = await fetchJobRows(fake(12), 'j', { maxRows: 7, pageRows: 5 });
    expect(r.rows).toHaveLength(7);
    expect(r.capped).toBe(true);
  });

  it('reports a search cut off at its results limit, from the header Cribl sends', async () => {
    const api = {
      async resultsPage(_id: string, offset: number, limit: number) {
        const rows = Array.from({ length: Math.max(0, Math.min(limit, 8 - offset)) }, () => ({}));
        return { rows, total: 11, stored: 8, matched: 11, limited: true };
      },
    };
    const r = await fetchJobRows(api, 'j', { maxRows: 100, pageRows: 5 });
    expect(r).toMatchObject({ stored: 8, matched: 11, cutOff: true, capped: false });
    expect(r.rows).toHaveLength(8);
    expect(partNote({ jobId: 'j' }, r)).toMatch(/kept 8 of 11/);
  });

  it('is not capped when the job has exactly the cap', async () => {
    const r = await fetchJobRows(fake(10), 'j', { maxRows: 10, pageRows: 5 });
    expect(r.capped).toBe(false);
  });
});

describe('resultsHeader', () => {
  it('reads the stored and matched counts and the results-limit warning (shape seen on a live workspace)', () => {
    const head = JSON.stringify({ isFinished: true, limit: 3, offset: 0, persistedEventCount: 500000, totalEventCount: 680590, job: { id: 'x', status: 'completed' },
      warnings: [{ type: 'MAX_RESULTS_PER_SEARCH', message: 'You have reached the Usage Group limit. Results may be limited.', usageGroupId: 'default' }] });
    expect(resultsHeader(`${head}\n{"_time":1}\n`)).toEqual({ finished: true, stored: 500000, matched: 680590, limited: true });
    expect(resultsHeader('{"_time":1}')).toEqual({});
  });
});

describe('archives', () => {
  const bytes = (parts: Uint8Array[]) => { const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; } return all; };

  it('marks deflated zip entries (method 8) and keeps stored ones when deflating does not help', () => {
    const data = new TextEncoder().encode('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const small = new Uint8Array([1, 2, 3]) as Uint8Array<ArrayBuffer>;
    const all = bytes(zipFiles([{ name: 'a.csv', data, deflated: new Uint8Array([9, 9]) }, { name: 'b.csv', data: small, deflated: new Uint8Array([1, 2, 3, 4]) }]));
    const v = new DataView(all.buffer);
    expect(v.getUint16(8, true)).toBe(8);
    expect(v.getUint32(18, true)).toBe(2);
    expect(v.getUint32(22, true)).toBe(data.length);
    const second = 30 + 5 + 2;
    expect(v.getUint16(second + 8, true)).toBe(0);
  });

  it('writes ustar headers with a valid checksum, padding and the end blocks', () => {
    const data = new TextEncoder().encode('x\r\n1\r\n');
    const all = bytes(tarFiles([{ name: 'a.csv', data }], new Date('2026-12-08T14:00:00Z')));
    expect(all.length).toBe(512 + 512 + 1024);
    const text = (a: number, n: number) => new TextDecoder().decode(all.subarray(a, a + n)).replace(/\0.*$/s, '');
    expect(text(0, 100)).toBe('a.csv');
    expect(parseInt(text(124, 12), 8)).toBe(data.length);
    expect(text(257, 6)).toBe('ustar');
    const header = all.slice(0, 512);
    header.fill(0x20, 148, 156);
    expect(parseInt(text(148, 8), 8)).toBe(header.reduce((n, b) => n + b, 0));
  });

  it('names downloads by kind and reads job bounds as epoch seconds', () => {
    expect(archiveName('FW run #1', 'tgz')).toBe('FW_run_1.tgz');
    expect(epochSeconds(1_796_472_000)).toBe(1_796_472_000);
    expect(epochSeconds(1_796_472_000_123)).toBe(1_796_472_000);
    expect(epochSeconds('-6h')).toBeUndefined();
  });
});
