// The window Test query (and the Fields sample of a built query) runs over: the first chunk's window by
// default, or a recent span, or one the user types. Pure, so New run and the tests share it.

export type TestOver = 'first' | '15m' | '1h' | '24h' | '7d' | 'custom';

export const TEST_OVER_ITEMS: Array<{ id: TestOver; label: string }> = [
  { id: 'first', label: "The first chunk's window" },
  { id: '15m', label: 'Last 15 minutes' },
  { id: '1h', label: 'Last hour' },
  { id: '24h', label: 'Last 24 hours' },
  { id: '7d', label: 'Last 7 days' },
  { id: 'custom', label: 'Custom…' },
];

const SPAN: Record<Exclude<TestOver, 'first' | 'custom'>, number> = { '15m': 900, '1h': 3600, '24h': 86_400, '7d': 604_800 };

/** The window to test over, or an error to show. Times in epoch seconds. */
export function testWindow(
  over: TestOver,
  first: { earliest: number; latest: number } | undefined,
  nowSec: number,
  custom?: { earliest?: number; latest?: number },
): { earliest: number; latest: number } | { error: string } {
  if (over === 'first') return first ?? { error: 'Set the time range first: the test uses its first chunk.' };
  if (over === 'custom') {
    const e = custom?.earliest;
    const l = custom?.latest;
    if (e === undefined || l === undefined) return { error: 'Enter the test start and end.' };
    if (l <= e) return { error: 'The test end must be after its start.' };
    return { earliest: e, latest: l };
  }
  return { earliest: nowSec - SPAN[over], latest: nowSec };
}
