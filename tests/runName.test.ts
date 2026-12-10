import { describe, expect, it } from 'vitest';
import { defaultRunBase, defaultRunName, runNameBase, runNameStamp } from '../shared/runName.ts';

describe('default run name', () => {
  it('stamps YYYYMMDDHHmm in local time', () => {
    expect(runNameStamp(new Date(2026, 11, 10, 9, 5))).toBe('202612100905');
    expect(defaultRunName('Migrate_from_Splunk', new Date(2026, 11, 10, 15, 30))).toBe('Migrate_from_Splunk_202612101530');
  });
  it('names it after the goal, else the first dataset, else the app', () => {
    expect(defaultRunBase('Migrate from Splunk', 'dataset="x"')).toBe('Migrate_from_Splunk');
    expect(defaultRunBase('Re-partition by hour', '')).toBe('Re_partition_by_hour');
    expect(defaultRunBase(undefined, 'dataset="web_logs" | where status>=500')).toBe('web_logs');
    expect(defaultRunBase(undefined, "dataset=fw.logs | limit 5")).toBe('fw_logs');
    expect(defaultRunBase(undefined, '')).toBe('Search_Splitter');
    expect(runNameBase('  ??  ')).toBe('Search_Splitter');
    expect(runNameBase('a'.repeat(80))).toHaveLength(60);
  });
});
