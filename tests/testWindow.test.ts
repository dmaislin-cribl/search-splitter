import { describe, expect, it } from 'vitest';
import { TEST_OVER_ITEMS, testWindow } from '../shared/testWindow';

describe('testWindow', () => {
  const first = { earliest: 100, latest: 160 };
  it('defaults to the first chunk and needs one', () => {
    expect(testWindow('first', first, 1000)).toEqual(first);
    expect(testWindow('first', undefined, 1000)).toHaveProperty('error');
  });
  it('gives recent spans ending now', () => {
    expect(testWindow('1h', first, 10_000)).toEqual({ earliest: 6400, latest: 10_000 });
    expect(testWindow('24h', first, 100_000)).toEqual({ earliest: 13_600, latest: 100_000 });
  });
  it("uses the run's time range and checks it", () => {
    expect(testWindow('range', first, 0, { earliest: 5, latest: 9 })).toEqual({ earliest: 5, latest: 9 });
    expect(testWindow('range', first, 0, { earliest: 9, latest: 5 })).toHaveProperty('error');
    expect(testWindow('range', first, 0, {})).toHaveProperty('error');
  });
  it('lists the run range first', () => {
    expect(TEST_OVER_ITEMS[0].id).toBe('range');
  });
});

import { isNowText, parseEnd } from '../src/lib/format';

describe('End field', () => {
  it('takes now in any case, at the current minute', () => {
    expect(isNowText('now')).toBe(true);
    expect(isNowText(' Now ')).toBe(true);
    expect(isNowText('NOW')).toBe(true);
    expect(isNowText('nowish')).toBe(false);
    expect(parseEnd('Now', 'utc', 1_000_059)).toBe(1_000_020);
  });
  it('takes a date and time with T or a space', () => {
    expect(parseEnd('2026-12-10 11:00', 'utc', 0)).toBe(Date.UTC(2026, 11, 10, 11, 0) / 1000);
    expect(parseEnd('2026-12-10T11:00', 'utc', 0)).toBe(Date.UTC(2026, 11, 10, 11, 0) / 1000);
    expect(parseEnd('yesterday', 'utc', 0)).toBeUndefined();
  });
});
