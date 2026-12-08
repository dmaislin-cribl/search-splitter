import { describe, expect, it } from 'vitest';
import { latestActivity } from '../src/lib/activity.ts';

describe('Latest activity', () => {
  it('shows a repeated line once with its count, so a retry loop stays one line', () => {
    const log = [
      { at: 1, level: 'info' as const, message: 'Started.' },
      ...Array.from({ length: 40 }, (_, i) => ({ at: 10 + i, level: 'warn' as const, message: 'Attempt 1 failed: boom Retrying.' })),
    ];
    const out = latestActivity(log);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ message: 'Attempt 1 failed: boom Retrying.', times: 40, at: 49 });
    expect(out[1].message).toBe('Started.');
  });
});
