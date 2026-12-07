import { describe, expect, it } from 'vitest';
import { quickRange } from '../src/lib/format.ts';

describe('quick ranges', () => {
  const now = Date.UTC(2026, 11, 7, 14, 37, 42) / 1000;

  it('ranges under a day end at the current minute', () => {
    const end = Date.UTC(2026, 11, 7, 14, 37) / 1000;
    expect(quickRange(300, now, 'utc')).toEqual({ earliest: end - 300, latest: end });
    expect(quickRange(900, now, 'utc')).toEqual({ earliest: end - 900, latest: end });
    expect(quickRange(3600, now, 'utc')).toEqual({ earliest: end - 3600, latest: end });
  });

  it('a day or more ends at the start of the hour', () => {
    const end = Date.UTC(2026, 11, 7, 14) / 1000;
    expect(quickRange(86_400, now, 'utc')).toEqual({ earliest: end - 86_400, latest: end });
    expect(quickRange(7 * 86_400, now, 'utc').latest).toBe(end);
  });
});
