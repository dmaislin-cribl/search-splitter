import { Alert, Button, Drawer, IconButton, Pill, SelectField, Spinner, Text, TextField, Toast } from '@capra/core';
import type { Key } from 'react-aria-components';
import { Copy, Plus, Reload, Trash } from '@capra/icons';
import { useEffect, useMemo, useState } from 'react';
import {
  fieldMapErrors,
  fieldMapsFromQuery,
  losesDatasetField,
  profileFields,
  sampleQuery,
  suggestMappings,
  withFieldMaps,
  initialFieldMaps,
  withTimeFirst,
  type FieldMap,
  type FieldProfile,
} from '../../shared/schema';
import { datasetsInQuery, trimTrailingPipe } from '../../shared/query';
import { api } from '../lib/clients';
import { fmtNum } from '../lib/format';

/** The first dataset the query reads. */
export function datasetInQuery(query: string): string | undefined {
  return datasetsInQuery(query)[0];
}

const cache = new Map<string, FieldProfile[]>();
/** Field names already sampled for a dataset (empty until the Fields drawer has loaded them). */
export const cachedFieldNames = (datasetId?: string): string[] => (datasetId ? (cache.get(datasetId) ?? []).map((f) => f.name) : []);

const NONE = '__none__';
const MAX_SAMPLED = 8;

/** One field across the datasets, for the list of fields you can add. */
interface Available {
  name: string;
  by: Record<string, FieldProfile>;
  first: FieldProfile;
}

/**
 * Fields: choose exactly what the destination receives. Each row of "Fields to send" is one field the
 * destination gets, filled from a field of each dataset (so src_ip in one dataset and source_ip in
 * another can both arrive as source_ip). Applying rewrites the end of the query (see withFieldMaps).
 */
export default function FieldsDrawer({
  datasetIds,
  query,
  isOpen,
  onClose,
  onCountBy,
  onProject,
  sample,
}: {
  /** Every dataset the query reads. */
  datasetIds: string[];
  /** The current query; its final `| project …` (and the panel's own extend) fills the rows. */
  query: string;
  isOpen: boolean;
  onClose: () => void;
  /** Adds `| summarize count() by <field>` to the query. */
  onCountBy?: (field: string) => void;
  /** Replaces the query with one that sends only the chosen fields. */
  onProject?: (query: string) => void;
  /**
   * Sample with this query and window instead of `dataset=… | limit 500` over 24 hours: datasets whose
   * provider needs arguments (Migrate from Splunk or another tool) can't be read bare.
   */
  sample?: { query: string; earliest: number; latest: number; label: string };
}) {
  const key = datasetIds.join('\n');
  const sampled = datasetIds.slice(0, MAX_SAMPLED);
  const [profiles, setProfiles] = useState<Record<string, FieldProfile[]>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState<string[]>([]);
  const [maps, setMaps] = useState<FieldMap[]>([]);
  const [filter, setFilter] = useState('');
  const [showFrom, setShowFrom] = useState<string[]>(datasetIds);
  const multi = datasetIds.length > 1;
  const perDataset = multi && !losesDatasetField(query);

  async function load(id: string, force = false) {
    const ck = sample ? `${id}\n${sample.query}\n${sample.earliest}\n${sample.latest}` : id;
    if (!force && cache.has(ck)) return setProfiles((p) => ({ ...p, [id]: cache.get(ck)! }));
    setLoading((l) => [...l, id]);
    setErrors(({ [id]: _, ...rest }) => rest);
    try {
      const now = Math.floor(Date.now() / 1000);
      const res = sample
        ? await api.runAndWait(sample.query, sample.earliest, sample.latest, 500, 120_000)
        : await api.runAndWait(sampleQuery(id, 500), now - 86_400, now, 500, 60_000);
      const f = profileFields(res.rows);
      cache.set(ck, f);
      if (sample) cache.set(id, f);
      setProfiles((p) => ({ ...p, [id]: f }));
    } catch (e) {
      setErrors((x) => ({ ...x, [id]: e instanceof Error ? e.message : String(e) }));
    } finally {
      setLoading((l) => l.filter((x) => x !== id));
    }
  }

  useEffect(() => {
    if (!isOpen) return;
    setMaps(initialFieldMaps(fieldMapsFromQuery(query, datasetIds), rowFor));
    setShowFrom(datasetIds);
    for (const id of sampled) if (!profiles[id]) void load(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, key]);

  const namesIn = (d: string) => (profiles[d] ?? []).map((f) => f.name);

  // ---- Changing the rows ----
  const update = (i: number, m: FieldMap) => setMaps((all) => all.map((x, j) => (j === i ? m : x)));
  const remove = (i: number) => setMaps((all) => all.filter((_, j) => j !== i));
  /** A row for `name`, filled from every dataset that has a field of that name. */
  const rowFor = (name: string): FieldMap => ({
    out: name,
    from: Object.fromEntries(datasetIds.map((d) => [d, !perDataset || namesIn(d).includes(name) || !profiles[d] ? name : undefined])),
  });
  const isSent = (name: string) => maps.some((m) => m.out === name || Object.values(m.from).includes(name));
  /** Applies a change that adds rows. Going from "every field" to a chosen list puts _time first, so
   * events keep their original time; it can still be removed. */
  const grow = (fn: (all: FieldMap[]) => FieldMap[]) =>
    setMaps((all) => withTimeFirst(all, fn(all), rowFor));
  const add = (names: string[]) => grow((all) => [...all, ...names.filter((n) => !all.some((m) => m.out === n || Object.values(m.from).includes(n))).map(rowFor)]);

  // ---- Fields you can add ----
  const available = useMemo<Available[]>(() => {
    const map = new Map<string, Available>();
    for (const d of showFrom) {
      for (const f of profiles[d] ?? []) {
        const a = map.get(f.name) ?? { name: f.name, by: {}, first: f };
        a.by[d] = f;
        map.set(f.name, a);
      }
    }
    return [...map.values()];
  }, [showFrom, profiles]);
  const shown = available.filter((f) => !filter || f.name.toLowerCase().includes(filter.toLowerCase()));
  const notYet = shown.filter((f) => !isSent(f.name));

  // ---- Fields that look like the same thing ----
  const suggestions = useMemo(
    () =>
      perDataset
        ? suggestMappings(Object.fromEntries(sampled.filter((d) => profiles[d]).map((d) => [d, namesIn(d)]))).filter(
            (s) => !maps.some((m) => Object.entries(s.from).every(([d, n]) => m.from[d] === n)),
          )
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [perDataset, profiles, maps, key],
  );
  const combine = (s: { out: string; from: Record<string, string> }) =>
    grow((all) => {
      const names = new Set(Object.values(s.from));
      // Rows that only carried one of these fields are folded into the combined row.
      const rest = all.filter((m) => !(names.has(m.out) && Object.values(m.from).every((v) => !v || names.has(v))));
      return [...rest, { out: s.out, from: Object.fromEntries(datasetIds.map((d) => [d, s.from[d]])) }];
    });

  // ---- Result ----
  const base = useMemo(() => withFieldMaps(query, [], datasetIds), [query, key]); // eslint-disable-line react-hooks/exhaustive-deps
  const next = withFieldMaps(query, maps, datasetIds);
  const tail = next.slice(base.length).replace(/^\s*\|\s*/, '| ');
  const unchanged = next === trimTrailingPipe(query);
  const problems = fieldMapErrors(maps);
  const sending = maps.filter((m) => m.out.trim() && datasetIds.some((d) => m.from[d]));
  const empty = perDataset && sending.length ? datasetIds.filter((d) => !sending.some((m) => m.from[d])) : [];
  const noTime = sending.length > 0 && !sending.some((m) => m.out === '_time');

  const apply = () => {
    onProject?.(next);
    Toast.success(sending.length ? `The destination will receive ${sending.length} ${sending.length === 1 ? 'field' : 'fields'}.` : 'All fields will reach the destination.');
    onClose();
  };

  const copy = async (name: string) => {
    try {
      await navigator.clipboard.writeText(name);
      Toast.success(`Copied ${name}.`);
    } catch {
      Toast.info(`Field name: ${name}`);
    }
  };

  // Columns of the mapping grid: "Send as", one source per dataset (or one shared source), remove.
  const sourceCols = perDataset ? datasetIds : [datasetIds.length === 1 ? datasetIds[0] : 'all'];
  const gridStyle = { gridTemplateColumns: `minmax(140px, 1.2fr) repeat(${sourceCols.length}, minmax(120px, 1fr)) auto` };
  const sourceItems = (d: string, current?: string) => {
    const names = d === 'all' ? [...new Set(sampled.flatMap(namesIn))] : namesIn(d);
    const list = current && !names.includes(current) ? [current, ...names] : names;
    return [{ id: NONE, label: 'Not sent' }, ...list.map((n) => ({ id: n, label: n }))];
  };
  const setSource = (i: number, m: FieldMap, col: string, v: string | undefined) =>
    update(i, { ...m, from: col === 'all' || !perDataset ? Object.fromEntries(datasetIds.map((d) => [d, v])) : { ...m.from, [col]: v } });

  const footer = onProject && datasetIds.length > 0 && (
    <div className="stack-sm">
      {problems.map((p) => <Alert key={p} appearance="danger" layout="inline">{p}</Alert>)}
      {empty.length > 0 && (
        <Alert appearance="warning" layout="inline" title={`Nothing is sent from ${empty.join(', ')}`}>
          {`Pick at least one field in the ${empty.join(', ')} ${empty.length === 1 ? 'column' : 'columns'}, or remove ${empty.length === 1 ? 'that dataset' : 'those datasets'} from the query. Otherwise ${empty.length === 1 ? 'its' : 'their'} events arrive empty.`}
        </Alert>
      )}
      {noTime && <Alert appearance="warning" layout="inline">Add _time, or events get the time they are written instead of their original time.</Alert>}
      {!unchanged && (
        <div className="stack-xs">
          <Text variant="body-sm-semibold">{tail ? 'The query will end with' : 'The query will send every field'}</Text>
          {tail && <pre className="billy-code">{tail}</pre>}
        </div>
      )}
      <div className="row-between">
        <Text variant="body-sm-normal" color="subtle">
          {sending.length ? `${fmtNum(sending.length)} ${sending.length === 1 ? 'field' : 'fields'} to send` : 'Every field will be sent.'}
        </Text>
        <div className="row-tight">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={apply} disabled={unchanged || problems.length > 0 || empty.length > 0}>Apply</Button>
        </div>
      </div>
    </div>
  );

  const title = !datasetIds.length ? 'Fields' : multi ? `Fields in ${datasetIds.length} datasets` : `Fields in ${datasetIds[0]}`;

  return (
    <Drawer isOpen={isOpen} onClose={onClose} width={multi ? 820 : 600} mode="overlay" title={title} footer={footer || undefined}>
      <div className="stack-lg">
        {!datasetIds.length && <Text color="subtle">Choose a dataset, or add dataset="…" to the query, to see its fields.</Text>}
        {datasetIds.length > 0 && (
          <>
            <Text as="p" variant="body-sm-normal">
              {perDataset
                ? 'Choose what the destination receives. Each row is one field it gets: type the name to send it as, then pick which field of each dataset fills it. Pick differently named fields to combine them, for example src_ip and source_ip as source_ip. With no rows, every field is sent.'
                : multi
                  ? 'Choose what the destination receives. The query summarizes or projects first, so events no longer say which dataset they came from: each row takes one field for every dataset. Type a new name to rename it. With no rows, every field is sent.'
                  : 'Choose what the destination receives. Each row is one field it gets; type a new name under Send as to rename it. With no rows, every field is sent.'}
            </Text>

            {/* 1. Fields to send */}
            <div className="stack-sm">
              <div className="row-between">
                <Text variant="heading-xs">{`1. Fields to send${sending.length ? ` (${sending.length})` : ''}`}</Text>
                {maps.length > 0 && <Button size="sm" variant="tertiary" onClick={() => setMaps([])}>Clear all (send every field)</Button>}
              </div>
              {maps.length === 0 ? (
                <Text variant="body-sm-normal" color="subtle">No fields chosen, so every field is sent. Add fields from the list below{suggestions.length ? ', or combine the suggested ones' : ''}.</Text>
              ) : (
                <div className="map-grid" style={gridStyle}>
                  <Text variant="body-sm-semibold">Send as</Text>
                  {sourceCols.map((c) => (
                    <Text key={c} variant="body-sm-semibold">{c === 'all' ? 'From (every dataset)' : multi ? `From ${c}` : 'From field'}</Text>
                  ))}
                  <span />
                  {maps.map((m, i) => (
                    <div key={i} className="map-row">
                      <TextField aria-label={`Send as (row ${i + 1})`} value={m.out} onChange={(v) => update(i, { ...m, out: v })} />
                      {sourceCols.map((c) => {
                        const cur = c === 'all' ? datasetIds.map((d) => m.from[d]).find(Boolean) : m.from[c];
                        return (
                          <SelectField
                            key={c}
                            aria-label={`${m.out || 'Field'} from ${c === 'all' ? 'every dataset' : c}`}
                            canSearch
                            items={sourceItems(c, cur)}
                            value={cur ?? NONE}
                            onChange={(k: Key | null) => setSource(i, m, c, !k || k === NONE ? undefined : String(k))}
                          />
                        );
                      })}
                      <IconButton icon={Trash} size="sm" variant="tertiary" aria-label={`Remove ${m.out || 'row'}`} onClick={() => remove(i)} />
                    </div>
                  ))}
                </div>
              )}
              <div>
                <Button size="sm" variant="tertiary" leadingIcon={Plus} onClick={() => grow((all) => [...all, { out: '', from: {} }])}>Add an empty row</Button>
              </div>
            </div>

            {/* 2. Suggested combinations */}
            {suggestions.length > 0 && (
              <div className="stack-sm">
                <Text variant="heading-xs">2. Fields that look like the same thing</Text>
                {suggestions.map((s) => (
                  <Alert
                    key={s.out + JSON.stringify(s.from)}
                    appearance="info"
                    layout="inline"
                    title={Object.entries(s.from).map(([d, n]) => `${n} (${d})`).join(' and ')}
                    action={{ label: `Send as ${s.out}`, onClick: () => combine(s) }}
                  >
                    {`Combine them into one field, ${s.out}, so the destination gets the same name from every dataset.`}
                  </Alert>
                ))}
              </div>
            )}

            {/* 3. Fields you can add */}
            <div className="stack-sm">
              <Text variant="heading-xs">{`${suggestions.length ? '3' : '2'}. Fields you can add`}</Text>
              {multi && (
                <SelectField
                  label="Show fields from"
                  selectionMode="multiple"
                  items={sampled.map((d) => ({ id: d, label: d }))}
                  value={new Set(showFrom)}
                  onChange={(keys: Set<Key>) => setShowFrom(datasetIds.filter((d) => keys.has(d)))}
                  helperText={datasetIds.length > MAX_SAMPLED ? `The first ${MAX_SAMPLED} datasets are sampled.` : undefined}
                />
              )}
              <div className="row">
                <div className="grow"><TextField label="Filter fields" value={filter} onChange={setFilter} placeholder="Filter fields" /></div>
                <IconButton icon={Reload} aria-label="Sample again" variant="tertiary" onClick={() => sampled.forEach((d) => void load(d, true))} />
                {onProject && notYet.length > 0 && <Button size="sm" variant="secondary" leadingIcon={Plus} onClick={() => add(notYet.map((f) => f.name))}>{`Add all ${fmtNum(notYet.length)}`}</Button>}
              </div>
              <Text variant="body-sm-normal" color="subtle">{sample ? `From up to 500 events, ${sample.label}.` : `From 500 events in the last 24 hours${multi ? ' of each dataset' : ''}.`}</Text>
              {sampled.filter((d) => errors[d]).map((d) => <Alert key={d} appearance="danger" title={`Could not sample ${d}`}>{errors[d]}</Alert>)}
              {loading.length > 0 && <Spinner title={`Sampling ${loading.join(', ')}`} />}
              {!loading.length && showFrom.every((d) => profiles[d]) && !available.length && <Text color="subtle">{sample ? `No events ${sample.label}.` : 'No events in the last 24 hours.'}</Text>}
              <div className="field-list">
                {shown.map((f) => {
                  const p = f.first;
                  const sent = isSent(f.name);
                  const where = showFrom.filter((d) => f.by[d]);
                  return (
                    <div key={f.name} className="field-item">
                      <div className="stack-xs grow">
                        <div className="row-tight">
                          <Text variant="body-sm-semibold">{f.name}</Text>
                          <Pill variant="muted">{p.types[0]}</Pill>
                          {multi && where.map((d) => <Pill key={d} variant="muted" appearance="info">{d}</Pill>)}
                        </div>
                        <Text variant="body-sm-normal" color="subtle">
                          {multi
                            ? `${where.map((d) => `${d}: in ${Math.round(f.by[d].coverage * 100)}% of events`).join(' · ')}${p.top[0] ? ` · e.g. ${p.top[0].value}` : ''}`
                            : `In ${Math.round(p.coverage * 100)}% of events · ${fmtNum(p.distinct)}${p.distinctCapped ? '+' : ''} values${p.top[0] ? ` · e.g. ${p.top[0].value}` : ''}`}
                        </Text>
                      </div>
                      {onCountBy && p.role === 'dimension' && <Button size="sm" variant="tertiary" onClick={() => onCountBy(f.name)}>Count by</Button>}
                      <IconButton icon={Copy} size="sm" aria-label={`Copy ${f.name}`} variant="tertiary" onClick={() => void copy(f.name)} />
                      {onProject && (
                        <Button size="sm" variant={sent ? 'tertiary' : 'secondary'} leadingIcon={sent ? undefined : Plus} disabled={sent} onClick={() => add([f.name])} aria-label={sent ? `${f.name} is sent` : `Add ${f.name}`}>
                          {sent ? 'Added' : 'Add'}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>
    </Drawer>
  );
}
