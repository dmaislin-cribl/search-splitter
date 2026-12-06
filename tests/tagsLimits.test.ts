import { describe, expect, it } from 'vitest';
import { chunkQuery } from '../shared/query.ts';
import { createRun, validateConfig } from '../shared/runs.ts';
import { resolveTag, suggestTags, tagsStage, validateTags } from '../shared/tags.ts';
import { DEFAULT_SETTINGS, type RunConfig } from '../shared/types.ts';
import {
  checkChunksAgainstLimit,
  effectiveResultsLimit,
  groupFor,
  suggestedLimit,
  withResultsLimit,
  type UsageGroup,
} from '../shared/usageGroups.ts';

const at = Date.UTC(2026, 11, 5, 14, 41);
const base: RunConfig = {
  name: 'r', query: 'dataset="fw" action="deny"', earliest: 0, latest: 3600, chunkSeconds: 600, chunkLabel: '10 minutes',
  order: 'oldest', concurrency: 2, delivery: 'search', rowLimit: 50_000, autoSplit: false, minChunkSeconds: 60, retries: 1,
  jobTimeoutMinutes: 60, timeZone: 'utc', extraFields: [],
} as RunConfig;

describe('event tags', () => {
  it('fills in tokens in UTC', () => {
    expect(resolveTag('ss_{YYmmddHH}', at, 'r1')).toBe('ss_26120514');
    expect(resolveTag('b_{YYYYmmdd}_{YYYYmmddHH}_{run}', at, 'r1')).toBe('b_20261205_2026120514_r1');
  });
  it('resolves when the run is created and writes a pack_array extend', () => {
    const cfg = { ...base, tags: { field: 'ss_tags', templates: ['ss_{YYmmddHH}', 'replay', 'replay'], values: [] } };
    const run = createRun(cfg, 'backend', 'abc', at);
    expect(run.config.tags!.values).toEqual(['ss_26120514', 'replay']);
    expect(run.config.tags!.templates).toEqual(['ss_{YYmmddHH}', 'replay', 'replay']);
    expect(chunkQuery(run.config, run.id)).toBe('dataset="fw" action="deny" | extend ss_tags=pack_array("ss_26120514", "replay")');
  });
  it('validates field names, values and tokens', () => {
    expect(validateTags({ field: 'ss tags', templates: ['a'], values: [] })).toMatch(/not a valid field name/);
    expect(validateTags({ field: 'sc_run', templates: ['a'], values: [] })).toMatch(/can't hold tags/);
    expect(validateTags({ field: 't', templates: ['a"b'], values: [] })).toMatch(/can contain only/);
    expect(validateTags({ field: 't', templates: ['x_{YYYY}'], values: [] })).toMatch(/Unknown token \{YYYY\}/);
    expect(validateTags({ field: 't', templates: ['ss_{YYmmddHH}', 'migrated'], values: [] })).toBeUndefined();
    expect(validateConfig({ ...base, extraFields: [{ name: 't', value: 'x' }], tags: { field: 't', templates: ['a'], values: [] } }, DEFAULT_SETTINGS).join(' ')).toMatch(/both an extra field and the tags field/);
  });
  it('no tags, no stage', () => expect(tagsStage({ field: 'ss_tags', templates: [], values: [] })).toBeUndefined());
  it('suggests the hour stamp, then tags for the data and its purpose', () => {
    const s = suggestTags({ datasets: ['fw', 'proxy'], delivery: 'export', exportKind: 'search', sourceKinds: ['cribl_lake', 's3'] });
    expect(s[0]).toMatchObject({ tag: 'ss_{YYmmddHH}', kind: 'suggested' });
    expect(s.map((x) => x.tag)).toEqual(['ss_{YYmmddHH}', 'ss_run_{run}', 'src_fw', 'src_proxy', 'migrated']);
    expect(suggestTags({ datasets: [], delivery: 'direct' }).map((x) => x.tag)).toContain('replay');
  });
});

describe('results limit', () => {
  const system: UsageGroup = { id: 'system', enabled: true, rules: { maxResultsPerSearch: { type: 'maxResultsPerSearch', limit: 1_000_000 } } };
  const def: UsageGroup = { id: 'default', enabled: true, rules: {}, users: { 'me@example.com': {} }, usersCount: 1 };
  const power: UsageGroup = { id: 'power', enabled: true, description: 'p', rules: { maxResultsPerSearch: { limit: 2_000_000 }, maxExecutors: { limit: 10 } }, users: { 'search-splitter': {}, x: {} }, usersCount: 2 };

  it('finds the member group, else default; a non-admin sees only their group', () => {
    expect(groupFor([system, def, power], ['search-splitter'])!.id).toBe('power');
    expect(groupFor([system, def, power], ['someone'])!.id).toBe('default');
    expect(groupFor([{ id: 'analysts', rules: {} }], ['search-splitter'])!.id).toBe('analysts');
  });
  it('caps a group by the system limit and defaults to 50,000', () => {
    expect(effectiveResultsLimit([system, def, power], power)).toMatchObject({ effective: 1_000_000, setBy: 'system' });
    expect(effectiveResultsLimit([def], def)).toMatchObject({ effective: 50_000, setBy: 'default' });
    expect(effectiveResultsLimit([system, def], def)).toMatchObject({ effective: 1_000_000, setBy: 'system' });
  });
  it('flags chunks against the limit and suggests a round limit with room, up to 10,000,000', () => {
    expect(checkChunksAgainstLimit(56_888, 1, 50_000)).toMatchObject({ busiest: 56_888, over: true, suggested: 250_000 });
    expect(checkChunksAgainstLimit(18_963, 1.5, 50_000)).toMatchObject({ over: false, near: true });
    expect(checkChunksAgainstLimit(12_000_000, 1, 50_000)).toMatchObject({ beyondMax: true, suggested: 10_000_000 });
    expect(suggestedLimit(4_000_000)).toBe(10_000_000);
  });
  it('sends the whole group back with only the Results limit changed', () => {
    const body = withResultsLimit(power, 5_000_000);
    expect(body).toEqual({ id: 'power', enabled: true, description: 'p', users: power.users, rules: { maxResultsPerSearch: { type: 'maxResultsPerSearch', limit: 5_000_000 }, maxExecutors: { limit: 10 } } });
    expect(() => withResultsLimit(power, 10_000_001)).toThrow(/1 to 10,000,000/);
  });
  it('prefixes chunks with set max_results_per_search for a run limit', () => {
    expect(chunkQuery({ ...base, maxResults: 2_500_000 }, 'r')).toBe('set max_results_per_search=2500000; dataset="fw" action="deny"');
    expect(validateConfig({ ...base, maxResults: 0 }, DEFAULT_SETTINGS).join(' ')).toMatch(/1 to 10,000,000/);
  });
});
