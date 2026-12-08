import { describe, expect, it } from 'vitest';
import { resultsHeader } from '../shared/api';
import {
  CsvStream, archiveName, crc32, crc32Blob, crc32Update, csvCell, epochSeconds, fetchJobRows, isoTime, partFileName, partNote, tarBlob, tarHeader, zipBlob, zipTooLarge, pickedByDefault, runExportCandidates,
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

  it('puts _time first and adds a field first seen in a later page at the end', async () => {
    const csv = new CsvStream();
    csv.add({ jobId: 'j' }, [{ host: 'a', _time: 1 }]);
    csv.add({ jobId: 'j' }, [{ user: 'u', host: 'b', _time: 2 }]);
    expect((await csv.blob().text()).split('\r\n')).toEqual(['_time,host,user', '1,a', '2,b,u', '']);
    expect(csv.rows).toBe(2);
  });

  it('writes one file with source columns and a readable time', async () => {
    const csv = new CsvStream({ sourceColumns: true, readableTime: true });
    csv.add({ jobId: 'j1', earliest: 1_700_000_000, latest: 1_700_003_600 }, [{ _time: 1_700_000_001, host: 'a' }]);
    csv.add({ jobId: 'j2', earliest: 1_700_003_600, latest: 1_700_007_200 }, [{ _time: 1_700_003_601, user: 'u' }]);
    expect((await csv.blob().text()).split('\r\n')).toEqual([
      'job_id,chunk_start,chunk_end,_time,time_utc,host,user',
      'j1,2023-11-14T22:13:20.000Z,2023-11-14T23:13:20.000Z,1700000001,2023-11-14T22:13:21.000Z,a',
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

describe('zip', () => {
  it('computes the standard CRC-32, in one go or in pieces, and over a Blob stream', async () => {
    const hello = new TextEncoder().encode('hello');
    expect(crc32(hello)).toBe(0x3610a686);
    expect(crc32Update(crc32Update(0, hello.subarray(0, 2)), hello.subarray(2))).toBe(0x3610a686);
    expect(await crc32Blob(new Blob([hello.subarray(0, 1), hello.subarray(1)]))).toBe(0x3610a686);
  });

  it('writes local headers, a central directory and the end record', async () => {
    const data = new TextEncoder().encode('a,b\r\n1,2\r\n');
    const blob = new Blob([data]);
    const zip = zipBlob([{ name: 'x.csv', blob, crc: crc32(data) }, { name: 'y.csv', blob, crc: crc32(data) }], new Date('2026-12-08T14:00:00Z'));
    const all = new Uint8Array(await zip.arrayBuffer());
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

  it('has no row limit by default and hands each page over without keeping it', async () => {
    const api = fake(2_500_000);
    let seen = 0;
    const r = await fetchJobRows(api, 'j', { pageRows: 100_000, onPage: (rows) => { seen += rows.length; } });
    expect(seen).toBe(2_500_000);
    expect(r).toMatchObject({ read: 2_500_000, capped: false });
    expect(r.rows).toHaveLength(0);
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
  it('marks deflated zip entries (method 8) and keeps stored ones when deflating does not help', async () => {
    const data = new TextEncoder().encode('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const small = new Uint8Array([1, 2, 3]);
    const all = new Uint8Array(await zipBlob([
      { name: 'a.csv', blob: new Blob([data]), crc: crc32(data), deflated: new Blob([new Uint8Array([9, 9])]) },
      { name: 'b.csv', blob: new Blob([small]), crc: crc32(small), deflated: new Blob([new Uint8Array([1, 2, 3, 4])]) },
    ]).arrayBuffer());
    const v = new DataView(all.buffer);
    expect(v.getUint16(8, true)).toBe(8);
    expect(v.getUint32(18, true)).toBe(2);
    expect(v.getUint32(22, true)).toBe(data.length);
    const second = 30 + 5 + 2;
    expect(v.getUint16(second + 8, true)).toBe(0);
  });

  it('refuses a .zip over 4 GB (no ZIP64) and says to use the plain file or .tgz', () => {
    const big = { size: 5 * 1024 ** 3 } as Blob;
    expect(zipTooLarge([{ blob: big }])).toMatch(/over 4 GB[^]*\.csv or \.ndjson\) or \.tgz/);
    expect(zipTooLarge([{ blob: new Blob(['x']) }])).toBeUndefined();
    expect(() => zipBlob([{ name: 'a', blob: big, crc: 0 }])).toThrow(/over 4 GB/);
  });

  it('writes a tar size over 8 GB in GNU base-256', () => {
    const size = 10 * 1024 ** 3;
    const h = tarHeader('big.csv', size, 0);
    expect(h[124]).toBe(0x80);
    let n = 0;
    for (let i = 125; i < 136; i++) n = n * 256 + h[i]!;
    expect(n).toBe(size);
    expect(new TextDecoder().decode(tarHeader('small.csv', 1234, 0).subarray(124, 135))).toBe((1234).toString(8).padStart(11, '0'));
  });

  it('writes ustar headers with a valid checksum, padding and the end blocks', async () => {
    const data = new TextEncoder().encode('x\r\n1\r\n');
    const all = new Uint8Array(await tarBlob([{ name: 'a.csv', blob: new Blob([data]) }], new Date('2026-12-08T14:00:00Z')).arrayBuffer());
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

describe('NDJSON export', () => {
  it('one JSON object per line, nested fields kept, the same source and time columns as CSV', async () => {
    const { NdjsonStream, archiveName, partFileName, rowStream } = await import('../shared/resultsExport');
    const s = new NdjsonStream({ sourceColumns: true, readableTime: true });
    s.add({ jobId: 'j1', earliest: 60, latest: 120 }, [{ host: 'a', _time: 1_767_225_600, tags: { k: [1, 2] } }]);
    s.add({ jobId: 'j1', earliest: 0, latest: 60 }, [{ msg: 'line "two"\nwrapped' }]);
    const lines = (await s.blob().text()).split('\n');
    expect(lines.at(-1)).toBe('');
    expect(JSON.parse(lines[0]!)).toEqual({ job_id: 'j1', chunk_start: '1970-01-01T00:01:00.000Z', chunk_end: '1970-01-01T00:02:00.000Z', _time: 1_767_225_600, time_utc: '2026-01-01T00:00:00.000Z', host: 'a', tags: { k: [1, 2] } });
    expect(Object.keys(JSON.parse(lines[0]!)).slice(0, 5)).toEqual(['job_id', 'chunk_start', 'chunk_end', '_time', 'time_utc']);
    expect(JSON.parse(lines[1]!).msg).toBe('line "two"\nwrapped');
    expect(s.rows).toBe(2);
    expect(s.blob().type).toBe('application/x-ndjson');
    expect(rowStream('csv')).not.toBeInstanceOf(NdjsonStream);
    expect(archiveName('fw run', 'csv', 'ndjson')).toBe('fw_run.ndjson');
    expect(archiveName('fw run', 'tgz', 'ndjson')).toBe('fw_run.tgz');
    expect(partFileName({ jobId: 'j1', earliest: 0 }, 0, 'ndjson')).toBe('0001_19700101T0000Z_j1.ndjson');
  });
});
