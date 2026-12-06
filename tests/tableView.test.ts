import { describe, expect, it } from 'vitest';
import { compareValues, filterAndSort } from '../src/lib/tableView.ts';

const rows = [
  { id: 'chunk 10', kind: 'Lakehouse', n: 5 },
  { id: 'chunk 9', kind: 'Cribl Lake', n: 50 },
  { id: 'Alpha', kind: 'Federated', n: undefined as number | undefined },
];

describe('table filter and sort', () => {
  it('compares numbers numerically and text naturally', () => {
    expect(compareValues(5, 50)).toBeLessThan(0);
    expect(compareValues('chunk 9', 'chunk 10')).toBeLessThan(0);
    expect(compareValues('alpha', 'Beta')).toBeLessThan(0);
  });

  it('filters on every word, case-insensitive', () => {
    const t = (r: (typeof rows)[number]) => `${r.id} ${r.kind}`;
    expect(filterAndSort(rows, 'LAKE chunk', undefined, t).map((r) => r.id)).toEqual(['chunk 10', 'chunk 9']);
    expect(filterAndSort(rows, 'cribl 9', undefined, t).map((r) => r.id)).toEqual(['chunk 9']);
    expect(filterAndSort(rows, '', undefined, t)).toHaveLength(3);
  });

  it('sorts either way and keeps blanks last', () => {
    const t = () => '';
    expect(filterAndSort(rows, '', { column: 'id', direction: 'ascending' }, t).map((r) => r.id)).toEqual(['Alpha', 'chunk 9', 'chunk 10']);
    expect(filterAndSort(rows, '', { column: 'n', direction: 'ascending' }, t).map((r) => r.n)).toEqual([5, 50, undefined]);
    expect(filterAndSort(rows, '', { column: 'n', direction: 'descending' }, t).map((r) => r.n)).toEqual([50, 5, undefined]);
  });
});
