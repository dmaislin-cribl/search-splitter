// Easy mode's "How the app chose this": the explanation must say what the sizing actually did.
import { describe, expect, it } from 'vitest';
import { explainChunking } from '../shared/chunkExplain.ts';
import { suggestChunking, type SuggestInput } from '../shared/suggest.ts';

const DAY = 86_400;
const base = (over: Partial<SuggestInput> = {}): SuggestInput => ({ earliest: 0, latest: 30 * DAY, rowLimit: 50_000, maxChunks: 2000, maxConcurrency: 8, ...over });

describe('explainChunking', () => {
  it('marks the results limit when it set the size, and the headline matches the suggestion', () => {
    const input = base({ estimatedEvents: 30_000_000 });
    const s = suggestChunking(input)!;
    const x = explainChunking({ input, suggestion: s, source: { kind: 'cribl' }, concurrency: s.concurrency, events: 30_000_000, sampled: true });
    const decided = x.steps.filter((st) => st.decided).map((st) => st.title);
    expect(s.limitedBy).toBe('rows');
    expect(decided).toEqual(['Results limit per search']);
    expect(x.headline).toContain(`${s.chunks.toLocaleString('en-US')} searches`);
    expect(x.headline).toContain(`${s.concurrency} at a time`);
    expect(x.steps[0].text).toMatch(/6 windows of 10 minutes/);
  });

  it('explains a Generic HTTP API source: its per-request limit and the count through its connection', () => {
    const input = base({ estimatedEvents: 2_000_000, sourceLimit: 10_000, rowBound: false });
    const s = suggestChunking(input)!;
    const x = explainChunking({ input, suggestion: s, source: { kind: 'http', name: 'Exabeam' }, concurrency: 2, events: 2_000_000, sampled: false });
    const api = x.steps.find((st) => st.title === 'Most events per request');
    expect(api?.decided).toBe(true);
    expect(api?.text).toMatch(/Exabeam returns at most 10,000 events per request/);
    expect(api?.text).toMatch(/split in half/);
    expect(x.steps[0].text).toMatch(/through the Exabeam connection/);
    expect(x.steps.find((st) => st.title === 'Results limit per search')?.text).toMatch(/Doesn't apply/);
  });

  it('says Splunk counts with | stats count, and that paged sources are not counted up front', () => {
    const input = base({ estimatedEvents: 1_000_000, sourceLimit: 50_000 });
    const one = explainChunking({ input, suggestion: suggestChunking(input), source: { kind: 'splunk-oneshot' }, concurrency: 2, events: 1_000_000 });
    expect(one.steps[0].text).toMatch(/\| stats count/);
    expect(one.steps.find((st) => st.title === 'Most events per request')?.text).toMatch(/^Splunk returns at most 50,000/);
    const paged = explainChunking({ input: base(), suggestion: suggestChunking(base()), source: { kind: 'paged', name: 'Cortex XSIAM' }, concurrency: 2 });
    expect(paged.steps[0].text).toMatch(/Cortex XSIAM.*can't be counted before the run/);
  });

  it('before measuring, says so instead of guessing', () => {
    const x = explainChunking({ input: base(), source: { kind: 'cribl' }, concurrency: 2 });
    expect(x.headline).toMatch(/Measuring/);
    expect(x.steps[0].text).toMatch(/Not measured yet/);
    expect(explainChunking({ input: base({ latest: 0 }), source: { kind: 'cribl' }, concurrency: 2 }).headline).toMatch(/time range/);
  });

  it('marks exactly one deciding step, whatever limits the size', () => {
    for (const over of [
      { estimatedEvents: 10 },
      { estimatedEvents: 5_000_000_000, rowLimit: 0 },
      { estimatedEvents: 1_000_000, searchCost: 0.5, timeoutSeconds: 3600 },
      { estimatedEvents: 1_000, partitionSeconds: DAY },
    ] as Partial<SuggestInput>[]) {
      const input = base(over);
      const s = suggestChunking(input)!;
      const x = explainChunking({ input, suggestion: s, source: { kind: 'cribl' }, concurrency: 2, events: input.estimatedEvents });
      expect(x.steps.filter((st) => st.decided).length, `${JSON.stringify(over)} limited by ${s.limitedBy}`).toBe(1);
    }
  });

  it('credits the range, not a limit, when everything fits in one search', () => {
    const input = base({ latest: 3600, estimatedEvents: 11_000 });
    const s = suggestChunking(input)!;
    const x = explainChunking({ input, suggestion: s, source: { kind: 'cribl' }, concurrency: 1, events: 11_000 });
    expect(s.chunks).toBe(1);
    expect(x.steps.filter((st) => st.decided).map((st) => st.title)).toEqual(['The range fits in one search']);
    expect(x.headline).toMatch(/^1 search of /);
  });
});
