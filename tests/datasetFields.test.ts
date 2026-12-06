import { describe, expect, it } from 'vitest';
import { fieldMapErrors, fieldMapsFromQuery, fieldMeaning, losesDatasetField, suggestMappings, withFieldMaps, type FieldMap } from '../shared/schema.ts';

const Q = '(dataset="fw" or dataset="proxy") action="deny"';
const DS = ['fw', 'proxy'];
const same = (out: string, ds = DS): FieldMap => ({ out, from: Object.fromEntries(ds.map((d) => [d, out])) });

describe('field maps', () => {
  it('sends shared fields plainly and fills renamed or partial fields per dataset', () => {
    const q = withFieldMaps(Q, [same('_time'), { out: 'source_ip', from: { fw: 'src_ip', proxy: 'source_ip' } }, { out: 'rule', from: { fw: 'rule' } }], DS);
    expect(q).toBe(`${Q} | extend source_ip=case(dataset=="fw", src_ip, dataset=="proxy", source_ip, dynamic(null)), rule=case(dataset=="fw", rule, dynamic(null)) | project _time, source_ip, rule`);
  });
  it('reads its own output back', () => {
    const maps = [same('_time'), { out: 'source_ip', from: { fw: 'src_ip', proxy: 'source_ip' } }, { out: 'odd name', from: { fw: 'a b', proxy: undefined } }];
    const q = withFieldMaps(Q, maps, DS);
    expect(fieldMapsFromQuery(q, DS)).toEqual(maps);
  });
  it('reads the older iff form and a plain project', () => {
    const old = `${Q} | extend rule=iff(dataset=="fw", rule, dynamic(null)) | project _time, rule`;
    expect(fieldMapsFromQuery(old, DS)).toEqual([same('_time'), { out: 'rule', from: { fw: 'rule', proxy: undefined } }]);
    expect(fieldMapsFromQuery(`${Q} | project host`, DS)).toEqual([same('host')]);
  });
  it('replaces its earlier stages instead of stacking them, and removes them with no maps', () => {
    const once = withFieldMaps(Q, [{ out: 'ip', from: { fw: 'src_ip', proxy: 'cip' } }], DS);
    expect(withFieldMaps(once, [same('_time')], DS)).toBe(`${Q} | project _time`);
    expect(withFieldMaps(once, [], DS)).toBe(Q);
  });
  it('one dataset: a rename is a plain extend', () => {
    expect(withFieldMaps('dataset="fw"', [same('_time', ['fw']), { out: 'source_ip', from: { fw: 'src_ip' } }], ['fw'])).toBe('dataset="fw" | extend source_ip=src_ip | project _time, source_ip');
    expect(fieldMapsFromQuery('dataset="fw" | extend source_ip=src_ip | project _time, source_ip', ['fw'])[1]).toEqual({ out: 'source_ip', from: { fw: 'src_ip' } });
  });
  it('after summarize, each field takes one source for every dataset', () => {
    const s = `${Q} | summarize n=count() by src_ip`;
    expect(losesDatasetField(s)).toBe(true);
    expect(withFieldMaps(s, [{ out: 'source_ip', from: { fw: 'src_ip', proxy: 'src_ip' } }, same('n')], DS)).toBe(`${s} | extend source_ip=src_ip | project source_ip, n`);
  });
  it("leaves a user's own extend alone", () => {
    const q = `${Q} | extend x=1 | project x`;
    expect(fieldMapsFromQuery(q, DS)).toEqual([same('x')]);
    expect(withFieldMaps(q, [{ out: 'x', from: { fw: 'x' } }], DS)).toBe(`${Q} | extend x=1 | extend x=case(dataset=="fw", x, dynamic(null)) | project x`);
  });
  it('checks names', () => {
    expect(fieldMapErrors([same('a'), same('a'), same(' ')]).join(' ')).toMatch(/used for two fields.*needs a name|needs a name.*used for two/);
  });
});

describe('suggested combinations', () => {
  it('knows common spellings', () => {
    expect(fieldMeaning('src_ip')).toBe('source ip');
    expect(fieldMeaning('sourceIP')).toBe('source ip');
    expect(fieldMeaning('srcip')).toBe('source ip');
    expect(fieldMeaning('dest_port')).toBe('dest port');
    expect(fieldMeaning('hostname')).toBe(fieldMeaning('host'));
  });
  it('pairs fields across datasets that mean the same but are spelled differently', () => {
    const s = suggestMappings({ fw: ['_time', 'src_ip', 'dst_port', 'host', 'rule'], proxy: ['_time', 'source_ip', 'dest_port', 'host', 'url'] });
    expect(s).toEqual([
      { out: 'dest_port', from: { fw: 'dst_port', proxy: 'dest_port' } },
      { out: 'source_ip', from: { fw: 'src_ip', proxy: 'source_ip' } },
    ]);
  });
});
