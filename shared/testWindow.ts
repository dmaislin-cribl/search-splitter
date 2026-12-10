// The window Test query (and the Fields sample of a built query) runs over: the run's own time range
// by default (picked in step 1, the same range step 2 shows), its first chunk, or a recent span.
// Pure, so New run and the tests share it.

export type TestOver = 'range' | 'first' | '15m' | '1h' | '24h' | '7d';

export const TEST_OVER_ITEMS: Array<{ id: TestOver; label: string }> = [
  { id: 'range', label: "The run's time range" },
  { id: 'first', label: "The first chunk's window" },
  { id: '15m', label: 'Last 15 minutes' },
  { id: '1h', label: 'Last hour' },
  { id: '24h', label: 'Last 24 hours' },
  { id: '7d', label: 'Last 7 days' },
];

const SPAN: Record<Exclude<TestOver, 'range' | 'first'>, number> = { '15m': 900, '1h': 3600, '24h': 86_400, '7d': 604_800 };

/** The window to test over, or an error to show. Times in epoch seconds. */
export function testWindow(
  over: TestOver,
  first: { earliest: number; latest: number } | undefined,
  nowSec: number,
  range?: { earliest?: number; latest?: number },
): { earliest: number; latest: number } | { error: string } {
  if (over === 'first') return first ?? { error: 'Set the time range first: the test uses its first chunk.' };
  if (over === 'range') {
    const e = range?.earliest;
    const l = range?.latest;
    if (e === undefined || l === undefined) return { error: 'Set the time range start and end.' };
    if (l <= e) return { error: 'The end must be after the start.' };
    return { earliest: e, latest: l };
  }
  return { earliest: nowSec - SPAN[over], latest: nowSec };
}
