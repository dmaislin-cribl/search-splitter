import { describe, expect, it } from 'vitest';
import { floorToHour, toInputValue } from '../src/lib/format.ts';
import { initialFieldMaps, withTimeFirst, type FieldMap } from '../shared/schema.ts';

describe('New run defaults', () => {
  it('start and end sit on the hour in the chosen zone', () => {
    const t = Date.UTC(2026, 11, 5, 19, 28, 41) / 1000;
    expect(toInputValue(floorToHour(t, 'utc'), 'utc')).toBe('2026-12-05T19:00');
    expect(floorToHour(t, 'utc') - 86_400).toBe(Date.UTC(2026, 11, 4, 19) / 1000);
    expect(toInputValue(floorToHour(t, 'local'), 'local').endsWith(':00')).toBe(true);
    // Already on the hour: unchanged.
    expect(floorToHour(Date.UTC(2026, 0, 1, 3) / 1000, 'utc')).toBe(Date.UTC(2026, 0, 1, 3) / 1000);
  });

  it('choosing fields brings _time first; it can be removed afterwards', () => {
    const row = (n: string): FieldMap => ({ out: n, from: { fw: n } });
    expect(withTimeFirst([], [row('src_ip')], row).map((m) => m.out)).toEqual(['_time', 'src_ip']);
    // Already there, or nothing chosen: unchanged.
    expect(withTimeFirst([], [row('_time'), row('a')], row).map((m) => m.out)).toEqual(['_time', 'a']);
    expect(withTimeFirst([], [{ out: 'ts', from: { fw: '_time' } }], row).map((m) => m.out)).toEqual(['ts']);
    expect(withTimeFirst([], [], row)).toEqual([]);
    // Later additions after the user removed _time do not bring it back.
    expect(withTimeFirst([row('a')], [row('a'), row('b')], row).map((m) => m.out)).toEqual(['a', 'b']);
  });

  it('Fields opens with _time selected, unless the query already chooses fields', () => {
    const row = (n: string): FieldMap => ({ out: n, from: { fw: n } });
    expect(initialFieldMaps([], row).map((m) => m.out)).toEqual(['_time']);
    expect(initialFieldMaps([row('src_ip')], row).map((m) => m.out)).toEqual(['src_ip']);
  });
});
