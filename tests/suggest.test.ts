import { describe, expect, it } from 'vitest';
import { countQuery } from '../shared/query.ts';
import { chunkPresets, describeChunkSize, evaluateChunkSize, suggestChunking } from '../shared/suggest.ts';

const DAY = 86_400;
const base = { earliest: 0, rowLimit: 50_000, maxChunks: 1_000, maxConcurrency: 8 };

describe('chunk suggestion', () => {
  it('without a count, splits the range into about 24 recognizable chunks', () => {
    expect(suggestChunking({ ...base, latest: DAY })).toMatchObject({ amount: 1, unit: 'hours', chunks: 24 });
    expect(suggestChunking({ ...base, latest: 7 * DAY })).toMatchObject({ amount: 6, unit: 'hours', chunks: 28 });
    expect(suggestChunking({ ...base, latest: 30 * DAY })).toMatchObject({ amount: 1, unit: 'days', chunks: 30 });
  });

  it('with a count, keeps each chunk at or under half the row limit', () => {
    const s = suggestChunking({ ...base, latest: 7 * DAY, estimatedEvents: 10_000_000 })!;
    expect(s.perChunk!).toBeLessThanOrEqual(25_000);
    expect(s).toMatchObject({ amount: 15, unit: 'minutes', chunks: 672 });
  });

  it('stays within the maximum chunks, and never goes below one minute or above the range', () => {
    const big = suggestChunking({ ...base, latest: 30 * DAY, estimatedEvents: 1e12 })!;
    expect(big.chunks).toBeLessThanOrEqual(1_000);
    expect(big.reason).toMatch(/within 1,000 chunks/);
    expect(suggestChunking({ ...base, latest: 120 })).toMatchObject({ amount: 1, unit: 'minutes', chunks: 2 });
    expect(suggestChunking({ ...base, latest: 3 * 3600, estimatedEvents: 10 })).toMatchObject({ amount: 3, unit: 'hours', chunks: 1 });
  });

  it('suggests at most 4 at a time, and nothing for an empty range', () => {
    expect(suggestChunking({ ...base, latest: DAY })!.concurrency).toBe(4);
    expect(suggestChunking({ ...base, latest: 0 })).toBeUndefined();
  });

  it('builds a count query', () => {
    expect(countQuery('dataset="x" | where a > 1 |')).toBe('dataset="x" | where a > 1 | summarize events=count()');
  });
});

import { chunkOptions, estimateFromSamples, fmtBytes, sampleWindows, stepChunkSize } from '../shared/suggest.ts';

const YEAR = 365 * DAY;

describe('estimating from samples', () => {
  it('spreads short windows evenly across the range, inside it', () => {
    const w = sampleWindows(0, YEAR);
    expect(w).toHaveLength(6);
    for (const x of w) {
      expect(x.latest - x.earliest).toBe(600);
      expect(x.earliest).toBeGreaterThanOrEqual(0);
      expect(x.latest).toBeLessThanOrEqual(YEAR);
    }
    // One window per sixth of the year.
    w.forEach((x, i) => expect(Math.floor(x.earliest / (YEAR / 6))).toBe(i));
    // A short range gets shorter windows.
    expect(sampleWindows(0, 600, 6).every((x) => x.latest - x.earliest === 100)).toBe(true);
  });

  it('scales samples up: the worked example of a year at 100,000 events per second', () => {
    // Six 10-minute samples, 60M events each (one busy one at 90M), 400 bytes per event, 300 s of searching each.
    const counts = [60e6, 60e6, 90e6, 50e6, 50e6, 50e6];
    const e = estimateFromSamples(counts.map((n) => ({ seconds: 600, events: n, bytes: n * 400, searchSeconds: 300 })), YEAR)!;
    expect(e.rate).toBe(100_000);
    expect(e.events).toBe(100_000 * YEAR); // about 3.15 trillion
    expect(fmtBytes(e.bytes!)).toBe('1.1 PB');
    expect(e.peak).toBe(1.5);
    expect(e.cost).toBe(0.5);
    expect(e.coverage).toBeCloseTo(3600 / YEAR);
  });
});

describe('sizing large runs', () => {
  const big = { earliest: 0, latest: YEAR, rowLimit: 50_000, maxChunks: 1_000, maxConcurrency: 8, estimatedEvents: 100_000 * YEAR, peakFactor: 1.5, searchCost: 0.5, writeFactor: 2, timeoutSeconds: 3600 };

  it('Search only over far too many events: says it cannot work', () => {
    const s = suggestChunking({ ...big, rowBound: true })!;
    expect(s.limitedBy).toBe('rows');
    expect(s.problem).toMatch(/Summarize the data, or export it/);
  });

  it('an export is sized by search time, never past half the chunk timeout, and reports the runs needed', () => {
    const unlimited = suggestChunking({ ...big, rowBound: false, maxChunks: 1e9 })!;
    // 100,000 events/s: the retry cap (1,000,000 events at the busiest) wins over the 10-minute search target.
    expect(unlimited).toMatchObject({ amount: 1, unit: 'minutes', limitedBy: 'retry', chunks: 525_600, chunkSearchSeconds: 60 });
    expect(unlimited.concurrency).toBe(8); // a long run uses every slot
    expect(unlimited.totalSeconds).toBe((525_600 / 8) * 60); // still about 46 days
    const timeBound = suggestChunking({ ...big, rowBound: false, maxChunks: 1e9, retryEvents: 1e12 })!;
    expect(timeBound).toMatchObject({ amount: 10, unit: 'minutes', limitedBy: 'time', chunks: 52_560, chunkSearchSeconds: 600 });
    expect(unlimited.replaySpeed).toBe(8);

    const capped = suggestChunking({ ...big, rowBound: false })!;
    expect(capped.seconds).toBe(1800); // grew to 30 minutes, which takes half the 60-minute timeout
    expect(capped.neededChunks).toBe(17_520);
    expect(capped.reason).toMatch(/Split it into several runs \(for example 18 runs/);
  });

  it('small runs keep the old behaviour', () => {
    expect(suggestChunking({ ...base, latest: 7 * DAY, estimatedEvents: 10_000_000 })).toMatchObject({ amount: 15, unit: 'minutes', limitedBy: 'rows' });
  });

  it('offers sizes around the recommendation with what to expect from each', () => {
    const input = { ...big, rowBound: false, maxChunks: 100_000 };
    const rec = suggestChunking(input)!;
    const opts = chunkOptions(input, rec.concurrency, rec);
    expect(opts.map((o) => o.label)).toEqual(['1 minute', '5 minutes', '10 minutes', '15 minutes', '30 minutes']);
    expect(opts.find((o) => o.verdict === 'recommended')?.label).toBe('10 minutes');
    expect(opts[0]).toMatchObject({ verdict: 'blocked', chunks: 525_600 });
    expect(opts[4]).toMatchObject({ chunkSearchSeconds: 1800, verdict: 'slow' });
    expect(opts[2].perChunk).toBe(60_000_000);
  });

  it('steps through recognizable sizes', () => {
    expect(stepChunkSize(600, 1)).toMatchObject({ amount: 15, unit: 'minutes' });
    expect(stepChunkSize(600, -1)).toMatchObject({ amount: 5, unit: 'minutes' });
    expect(stepChunkSize(60, -1)).toMatchObject({ amount: 1, unit: 'minutes' });
    expect(stepChunkSize(7 * DAY, 1)).toMatchObject({ amount: 7, unit: 'days' });
  });
});

describe('estimate box for the selected chunk size', () => {
  // The screenshot case: 24 h, 2,730,592 events, 50,000-row limit, very cheap search.
  const day = { earliest: 0, latest: 86_400 };
  const input = { ...day, rowLimit: 50_000, maxChunks: 1000, maxConcurrency: 8, estimatedEvents: 2_730_592, searchCost: 0.000_01, rowBound: true };
  const rec = suggestChunking(input)!;

  it('the recommendation is 10-minute chunks and reads naturally', () => {
    expect(rec.seconds).toBe(600);
    expect(rec.reason).toMatch(/10-minute chunks average 18,963 events/);
    expect(rec.reason).toMatch(/about 1 second\./);
  });

  it('describes a larger, risky choice against the recommendation', () => {
    const o = evaluateChunkSize(input, { amount: 30, unit: 'minutes', seconds: 1800 }, 4, rec);
    expect(o.verdict).toBe('risky');
    const lines = describeChunkSize(input, o, 4, rec).join(' ');
    expect(lines).toMatch(/30-minute chunks average 56,888 events each, more than the 50,000-row limit/);
    expect(lines).toMatch(/144 searches with the recommended 10-minute chunks, against 48 now/);
  });

  it('describes a smaller choice and any size, not only the listed ones', () => {
    const o = evaluateChunkSize(input, { amount: 7, unit: 'minutes', seconds: 420 }, 4, rec);
    expect(o.verdict).toBe('ok');
    expect(o.chunks).toBe(206);
    const lines = describeChunkSize(input, o, 4, rec).join(' ');
    expect(lines).toMatch(/7-minute chunks average 13,274 events each \(27% of the 50,000-row limit\)/);
    expect(lines).toMatch(/1\.4× as many searches as the recommended 10-minute chunks \(144\)/);
  });

  it('says a size with too many chunks cannot start', () => {
    const o = evaluateChunkSize(input, { amount: 1, unit: 'minutes', seconds: 60 }, 4, rec);
    expect(o.verdict).toBe('blocked');
    expect(describeChunkSize(input, o, 4, rec).join(' ')).toMatch(/1,440 chunks, more than the 1,000 allowed per run, so the run can't start/);
  });
});

describe('retry cap and presets', () => {
  // A 10,000,000 results limit, 1,000 events/s for a week, cheap searches.
  const week = { earliest: 0, latest: 7 * 86_400, rowLimit: 10_000_000, maxChunks: 20_000, maxConcurrency: 8, estimatedEvents: 1000 * 7 * 86_400, peakFactor: 2, searchCost: 0.0001, rowBound: true };

  it('a huge results limit no longer means huge chunks', () => {
    const s = suggestChunking(week)!;
    // Rows alone would allow 5,000,000 / 2,000 = 2,500 s; retry allows 1,000,000 / 2,000 = 500 s -> 5 minutes.
    expect(s).toMatchObject({ amount: 5, unit: 'minutes', limitedBy: 'retry', perChunk: 300_000 });
    expect(s.reason).toMatch(/under about 1,000,000 events, so a failed chunk redoes at most that much, even though the 10,000,000 results limit would allow bigger chunks/);
  });

  it('offers Safer, Balanced and Faster, smallest first, each saying what a failure redoes', () => {
    const p = chunkPresets(week);
    expect(p.map((x) => x.id)).toEqual(['safer', 'balanced', 'faster']);
    const [safer, balanced, faster] = p.map((x) => x.suggestion.seconds);
    expect(safer).toBeLessThan(balanced);
    expect(faster).toBeGreaterThan(balanced);
    expect(p[1].suggestion.seconds).toBe(300);
    expect(p[0].blurb).toMatch(/A failed chunk redoes about [\d,]+ events/);
    // Faster still stays inside the row limit at its busiest.
    expect(p[2].suggestion.perChunk! * 2).toBeLessThan(10_000_000);
  });

  it('leaves out a preset that can only match Balanced', () => {
    const tiny = { ...week, latest: 600, estimatedEvents: 600 };
    const ids = chunkPresets(tiny).map((x) => x.id);
    expect(ids).toContain('balanced');
    expect(new Set(chunkPresets(tiny).map((x) => x.suggestion.seconds)).size).toBe(ids.length);
  });
});
