import { describe, expect, it } from 'vitest';
import { datasetKind, datasetSource, kindCounts } from '../shared/datasetKinds';

const ds = (type?: string, extra: { lakehouse?: boolean; provider?: string } = {}) => ({ type, lakehouse: false, ...extra });

describe('dataset kinds', () => {
  it('names every type seen on a live org', () => {
    expect(datasetKind(ds('api_http'))).toBe('Generic HTTP API');
    expect(datasetKind(ds('amazon_security_lake'))).toBe('Amazon Security Lake');
    expect(datasetKind(ds('azure_blob'))).toBe('Azure Blob Storage');
    expect(datasetKind(ds('snowflake'))).toBe('Snowflake');
    expect(datasetKind(ds('cribl_edge'))).toBe('Cribl Edge');
    expect(datasetKind(ds('cribl_lake'))).toBe('Cribl Lake');
    expect(datasetKind(ds('s3'))).toBe('Amazon S3');
    expect(datasetKind(ds('cribl_search', { lakehouse: true }))).toBe('Lakehouse');
  });
  it('reads unknown types', () => {
    expect(datasetKind(ds('api_crowd_strike'))).toBe('Crowd Strike API');
    expect(datasetKind(ds('some_store'))).toBe('Some Store');
    expect(datasetKind(ds(undefined))).toBe('Federated');
  });
  it('names the provider for Generic HTTP API datasets only', () => {
    expect(datasetSource(ds('api_http', { provider: 'NIST' }))).toBe('Generic HTTP API · provider NIST');
    expect(datasetSource(ds('s3', { provider: 'my_s3' }))).toBe('Amazon S3');
  });
  it('counts kinds, most first', () => {
    expect(kindCounts([ds('s3'), ds('api_http'), ds('s3')])).toEqual([{ kind: 'Amazon S3', count: 2 }, { kind: 'Generic HTTP API', count: 1 }]);
  });
});
