import { describe, expect, it } from 'vitest';
import { flowSources } from '../shared/flowModel';

describe('flowSources (Pick the data box)', () => {
  it('names the Splunk indexes from the SPL', () => {
    const r = flowSources({ query: 'dataset="search_splitter_splunk_oneshot"', splunk: { mode: 'oneshot', spl: '(index=_audit OR index="_configtracker") | head 100', dataset: 'x' } } as never);
    expect(r.sources).toEqual(['index=_audit', 'index=_configtracker']);
    expect(r.note).toBe('one Splunk search (SPL)');
    expect(r.detail).toBe('Splunk: _audit, _configtracker');
  });
  it('says Splunk search when the SPL names no index', () => {
    expect(flowSources({ query: '', splunk: { mode: 'oneshot', spl: 'sourcetype=x', dataset: 'x' } } as never).sources).toEqual(['Splunk search']);
  });
  it('keeps the datasets for a plain KQL query', () => {
    expect(flowSources({ query: 'dataset="web" | limit 5' } as never)).toEqual({ sources: ['web'], note: '' });
  });
  it('names the tool for other migrations', () => {
    const r = flowSources({ query: '', vendor: { vendor: 'datadog', backend: '', stream: '', query: 'service:web', provider: '' } } as never);
    expect(r.sources[0]).toBe('Datadog');
  });
});
