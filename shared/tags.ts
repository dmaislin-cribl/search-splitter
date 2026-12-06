// Event tags: a list of values written to one array field on every event of a run, e.g.
// `| extend ss_tags=pack_array("ss_26120514", "replay")`. Tags may contain tokens that are filled in
// when the run is created (so a schedule stamps each run afresh): {YYmmddHH}, {YYYYmmddHH},
// {YYYYmmdd} (UTC) and {run} (the run ID).

import type { DeliveryMode, EventTags, ExportKind } from './types.js';

export const DEFAULT_TAG_FIELD = 'ss_tags';
export const MAX_TAGS = 20;
export const TAG_TOKENS = ['{YYmmddHH}', '{YYYYmmddHH}', '{YYYYmmdd}', '{run}'] as const;
const TAG_VALUE = /^[A-Za-z0-9_.:\-{}]{1,128}$/;

/** Fills in the tokens of one tag for a run created at `atMs`. */
export function resolveTag(template: string, atMs: number, runId: string): string {
  const iso = new Date(atMs).toISOString(); // 2026-12-05T14:41:00.000Z
  const ymdh = iso.slice(0, 13).replace(/[-T]/g, ''); // 2026120514
  return template
    .replace(/\{YYYYmmddHH\}/g, ymdh)
    .replace(/\{YYmmddHH\}/g, ymdh.slice(2))
    .replace(/\{YYYYmmdd\}/g, ymdh.slice(0, 8))
    .replace(/\{run\}/g, runId);
}

/** Tags with every token filled in, duplicates dropped. */
export function resolveTags(tags: EventTags, atMs: number, runId: string): EventTags {
  return { ...tags, values: [...new Set(tags.templates.map((t) => resolveTag(t.trim(), atMs, runId)).filter(Boolean))] };
}

export function validateTags(tags: EventTags): string | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tags.field)) return `"${tags.field}" is not a valid field name for tags. Use letters, digits and underscores.`;
  if (['_time', '_raw', 'sc_run', 'sc_try'].includes(tags.field)) return `"${tags.field}" can't hold tags; choose another field name.`;
  if (tags.templates.length > MAX_TAGS) return `Use at most ${MAX_TAGS} tags.`;
  const bad = tags.templates.find((t) => !TAG_VALUE.test(t.trim()));
  if (bad !== undefined) return `Tag "${bad}" can contain only letters, digits, _ . : - and tokens such as {YYmmddHH}, up to 128 characters.`;
  const token = tags.templates.flatMap((t) => t.match(/\{[^}]*\}/g) ?? []).find((t) => !(TAG_TOKENS as readonly string[]).includes(t));
  if (token) return `Unknown token ${token}. Use ${TAG_TOKENS.join(', ')}.`;
  return undefined;
}

/** The extend stage for the tags, or undefined when there are none. */
export function tagsStage(tags: EventTags | undefined): string | undefined {
  const values = tags?.values ?? [];
  if (!tags || !values.length) return undefined;
  return `extend ${tags.field}=pack_array(${values.map((v) => JSON.stringify(v)).join(', ')})`;
}

export interface TagSuggestion {
  tag: string;
  why: string;
  kind: 'suggested' | 'recommended';
}

/** Tags worth offering for a run: the hour stamp always, then ones that describe the data and where it goes. */
export function suggestTags(o: { datasets: string[]; delivery: DeliveryMode; exportKind?: ExportKind; sourceKinds?: string[] }): TagSuggestion[] {
  const out: TagSuggestion[] = [
    { tag: 'ss_{YYmmddHH}', why: 'The hour the run started (UTC), e.g. ss_26120514. Find every event a run sent with one filter.', kind: 'suggested' },
    { tag: 'ss_run_{run}', why: 'The run ID, to tie events back to this run.', kind: 'recommended' },
  ];
  for (const d of o.datasets.slice(0, 5)) {
    const clean = d.replace(/[^A-Za-z0-9_.:-]/g, '_');
    if (clean) out.push({ tag: `src_${clean}`, why: `The events came from dataset ${d}; useful when a run reads several datasets.`, kind: 'recommended' });
  }
  const purpose =
    o.delivery === 'direct' || o.delivery === 'lake'
      ? { tag: 'replay', why: 'The events were replayed, so destinations can tell them from live data.' }
      : o.delivery === 'export' && o.exportKind === 'search' && (o.sourceKinds ?? []).some((k) => /lake|s3/i.test(k))
        ? { tag: 'migrated', why: 'The events were migrated into Lakehouse.' }
        : o.delivery === 'export'
          ? { tag: 'backfill', why: 'The events were backfilled into a dataset.' }
          : undefined;
  if (purpose) out.push({ ...purpose, kind: 'recommended' });
  return out;
}
