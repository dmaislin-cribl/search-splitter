import { describe, expect, it } from 'vitest';
import { costPreview, SEND_OVERHEAD_BYTES, streamBytesFor, streamCopies } from '../shared/cost';

describe('bytes sent to Stream', () => {
  it('counts one copy for Direct, one per Stream destination for Lake delivery, none otherwise', () => {
    expect(streamCopies({ delivery: 'direct', send: { group: 'default' } } as never)).toBe(1);
    expect(streamCopies({ delivery: 'lake', lake: { destinations: [{ kind: 'stream' }, { kind: 'stream' }, { kind: 'lake' }] } } as never)).toBe(2);
    expect(streamCopies({ delivery: 'search' } as never)).toBe(0);
  });
  it('adds per-event overhead and extra fields, per copy, and is undefined without Stream or bytes', () => {
    const one = streamBytesFor({ bytes: 1_000_000, events: 1000, copies: 1 })!;
    expect(one).toBe(1_000_000 + 1000 * SEND_OVERHEAD_BYTES);
    const extra = streamBytesFor({ bytes: 1_000_000, events: 1000, copies: 2, extraFields: [{ name: 'env', value: 'prod' }] })!;
    expect(extra).toBe(2 * (1_000_000 + 1000 * (SEND_OVERHEAD_BYTES + 3 + 4 + 6)));
    expect(streamBytesFor({ bytes: 1, events: 1, copies: 0 })).toBeUndefined();
    expect(streamBytesFor({ events: 1, copies: 1 })).toBeUndefined();
    expect(costPreview({ earliest: 0, latest: 3600 }, { bytes: 10, events: 0, chunks: 2, streamCopies: 1 }).streamBytes).toBe(10);
  });
});
