import { describe, expect, it } from 'vitest';
import { testWindow } from '../shared/testWindow';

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
  it('checks a custom window', () => {
    expect(testWindow('custom', first, 0, { earliest: 5, latest: 9 })).toEqual({ earliest: 5, latest: 9 });
    expect(testWindow('custom', first, 0, { earliest: 9, latest: 5 })).toHaveProperty('error');
    expect(testWindow('custom', first, 0, {})).toHaveProperty('error');
  });
});
