import type { SortDescriptor } from 'react-aria-components';
import { useMemo, useState } from 'react';

/** Compares two cell values: numbers numerically, text naturally (so "chunk 10" sorts after "chunk 9"), blanks last. */
export function compareValues(a: unknown, b: unknown): number {
  const blank = (v: unknown) => v === undefined || v === null || v === '' || v === '—';
  if (blank(a) || blank(b)) return blank(a) === blank(b) ? 0 : blank(a) ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

/** Rows whose text contains every word of `filter` (case-insensitive), sorted by the descriptor. */
export function filterAndSort<T extends Record<string, unknown>>(
  rows: T[],
  filter: string,
  sort: SortDescriptor | undefined,
  text: (r: T) => string,
  sortValue: (r: T, column: string) => unknown = (r, c) => r[c],
): T[] {
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const kept = words.length ? rows.filter((r) => { const t = text(r).toLowerCase(); return words.every((w) => t.includes(w)); }) : rows;
  if (!sort?.column) return kept;
  const col = String(sort.column);
  const dir = sort.direction === 'descending' ? -1 : 1;
  // Blanks stay last whichever way you sort.
  return [...kept].sort((x, y) => {
    const a = sortValue(x, col);
    const b = sortValue(y, col);
    const c = compareValues(a, b);
    const blankA = a === undefined || a === null || a === '' || a === '—';
    const blankB = b === undefined || b === null || b === '' || b === '—';
    return blankA || blankB ? c : c * dir;
  });
}

/** Filter text and header sorting for a Capra Table. */
export function useTableView<T extends Record<string, unknown>>(
  rows: T[],
  opts: { text: (r: T) => string; sortValue?: (r: T, column: string) => unknown; initialSort?: SortDescriptor; initialFilter?: string },
) {
  const [filter, setFilter] = useState(opts.initialFilter ?? '');
  const [sortDescriptor, setSortDescriptor] = useState<SortDescriptor | undefined>(opts.initialSort);
  const items = useMemo(
    () => filterAndSort(rows, filter, sortDescriptor, opts.text, opts.sortValue),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, filter, sortDescriptor],
  );
  return { items, filter, setFilter, sortDescriptor, onSortChange: setSortDescriptor };
}
