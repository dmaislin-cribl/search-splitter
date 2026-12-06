import type { RunConfig } from '../shared/types.ts';

export function config(over: Partial<RunConfig> = {}): RunConfig {
  return {
    name: 'test',
    query: 'dataset="logs" | where level="error"',
    earliest: 1_000,
    latest: 1_000 + 3 * 86_400,
    chunkSeconds: 86_400,
    chunkLabel: '1 day',
    order: 'oldest',
    concurrency: 2,
    delivery: 'search',
    rowLimit: 50_000,
    autoSplit: false,
    minChunkSeconds: 60,
    retries: 1,
    jobTimeoutMinutes: 60,
    timeZone: 'utc',
    extraFields: [],
    ...over,
  };
}
