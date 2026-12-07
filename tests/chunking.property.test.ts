// Property tests: whatever the range, size, splits and re-plans, the chunks a run searches cover the
// range exactly once. Each window is [earliest, latest) in whole seconds.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { countChunks, leafChunks, planChunks, replanUnstarted, splitChunk } from '../shared/chunking.ts';
import type { Chunk } from '../shared/types.ts';

const RUNS = 300;
const start = fc.integer({ min: 1_500_000_000, max: 1_900_000_000 });
const span = fc.integer({ min: 1, max: 400 * 86_400 });
/** A chunk count, turned into a size for the span: keeps each case to at most ~1,500 chunks. */
const pieces = fc.integer({ min: 1, max: 1_500 });
const sizeFor = (spanSeconds: number, n: number) => Math.max(1, Math.ceil(spanSeconds / n));

/** Leaves are half-open, non-empty, back to back from `earliest` to `latest`, with unique ids. */
function coversExactly(chunks: Chunk[], earliest: number, latest: number): void {
  const leaves = leafChunks(chunks);
  expect(leaves.length).toBeGreaterThan(0);
  expect(leaves[0].earliest).toBe(earliest);
  expect(leaves.at(-1)!.latest).toBe(latest);
  for (const c of leaves) {
    expect(Number.isInteger(c.earliest) && Number.isInteger(c.latest)).toBe(true);
    expect(c.latest).toBeGreaterThan(c.earliest);
  }
  for (let i = 1; i < leaves.length; i++) expect(leaves[i].earliest).toBe(leaves[i - 1].latest);
  expect(new Set(chunks.map((c) => c.id)).size).toBe(chunks.length);
}

describe('chunk boundaries (property-based)', () => {
  it('planChunks covers [earliest, latest) with no gap or overlap, in the predicted count', () => {
    fc.assert(
      fc.property(start, span, pieces, (e, s, n) => {
        const z = sizeFor(s, n);
        const chunks = planChunks(e, e + s, z);
        expect(chunks).toHaveLength(countChunks(e, e + s, z));
        coversExactly(chunks, e, e + s);
        // Every window is the full size except, possibly, the last.
        for (const c of chunks.slice(0, -1)) expect(c.latest - c.earliest).toBe(z);
      }),
      { numRuns: RUNS },
    );
  });

  it('splitting any chunks, any number of times, keeps the coverage exact', () => {
    fc.assert(
      fc.property(start, span, pieces, fc.array(fc.nat(), { maxLength: 25 }), fc.integer({ min: 1, max: 3600 }), (e, s, n, picks, min) => {
        let chunks = planChunks(e, e + s, sizeFor(s, n));
        const end = e + s;
        for (const p of picks) {
          const leaves = leafChunks(chunks);
          const c = leaves[p % leaves.length];
          const halves = splitChunk(c, min);
          if (!halves) {
            expect(c.latest - c.earliest).toBeLessThan(2 * min);
            continue;
          }
          expect(halves[0].latest).toBe(halves[1].earliest);
          chunks = chunks.map((x) => (x.id === c.id ? { ...x, status: 'split' as const } : x)).concat(halves);
        }
        coversExactly(chunks, e, end);
      }),
      { numRuns: RUNS },
    );
  });

  it('re-planning unstarted chunks at any size keeps the coverage and never touches started ones', () => {
    fc.assert(
      fc.property(start, span, fc.integer({ min: 1, max: 60 }), pieces, fc.array(fc.boolean(), { maxLength: 60 }), (e, s, n1, n2, started) => {
        const chunks = planChunks(e, e + s, sizeFor(s, n1));
        const z2 = sizeFor(s, n2);
        chunks.forEach((c, i) => {
          if (started[i]) Object.assign(c, { status: 'completed', attempts: 1, jobId: `j${i}` });
        });
        const before = chunks.filter((c) => c.status === 'completed').map((c) => JSON.stringify(c));
        const out = replanUnstarted(chunks, z2, 'p');
        coversExactly(out.chunks, e, e + s);
        expect(out.chunks.filter((c) => c.status === 'completed').map((c) => JSON.stringify(c))).toEqual(before);
      }),
      { numRuns: RUNS },
    );
  });
});
