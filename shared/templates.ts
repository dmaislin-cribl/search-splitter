// Saved run templates: a run's settings under a name, to start new runs from (New run, the
// Templates page, and the agent's start_from_template). A template keeps the full RunConfig so
// nothing New run can set is lost, plus the length of its time range; the range itself is chosen
// when a run starts from it. Stored in KV as templates/<id>; exported and imported as JSON.

import { cacheDatasetId } from './runs.js';
import type { RunConfig } from './types.js';

export const TEMPLATE_KIND = 'search-splitter-templates';
export const TEMPLATE_FILE_VERSION = 1;
export const MAX_TEMPLATES = 200;

export interface RunTemplate {
  id: string;
  name: string;
  description?: string;
  /** The run settings. earliest/latest are the range it was saved with; runs choose their own. */
  config: RunConfig;
  /** Length of the saved range in seconds (the default range for a new run: the same length, ending now). */
  rangeSeconds: number;
  createdAt: number;
  createdBy?: string;
  updatedAt: number;
}

export interface TemplateFile {
  kind: typeof TEMPLATE_KIND;
  v: number;
  exportedAt: string;
  templates: RunTemplate[];
}

export function newTemplateId(now = Date.now()): string {
  return `t${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** A template from a run's settings. Run-specific parts (the Lake cache dataset, tags already filled in) are dropped. */
export function templateFromConfig(config: RunConfig, p: { name: string; description?: string; now: number; createdBy?: string; id?: string }): RunTemplate {
  const clean: RunConfig = {
    ...config,
    name: p.name.trim(),
    tags: config.tags ? { ...config.tags, values: [] } : undefined,
    lake: config.lake ? { ...config.lake, datasetId: '' } : undefined,
  };
  return {
    id: p.id ?? newTemplateId(p.now),
    name: p.name.trim(),
    description: p.description?.trim() || undefined,
    config: clean,
    rangeSeconds: Math.max(0, config.latest - config.earliest),
    createdAt: p.now,
    createdBy: p.createdBy,
    updatedAt: p.now,
  };
}

/** The default range for a run from a template: the saved length, ending at `endSec` (now, to the hour). */
export function defaultRange(t: Pick<RunTemplate, 'rangeSeconds'>, endSec: number): { earliest: number; latest: number } {
  return { earliest: endSec - t.rangeSeconds, latest: endSec };
}

/** A run's config from a template, over the given range, with a fresh Lake cache dataset. */
export function configFromTemplate(t: RunTemplate, p: { runId: string; earliest: number; latest: number; name?: string }): RunConfig {
  return {
    ...t.config,
    name: p.name?.trim() || t.name,
    earliest: p.earliest,
    latest: p.latest,
    lake: t.config.lake ? { ...t.config.lake, datasetId: cacheDatasetId(p.runId) } : undefined,
  };
}

export function exportTemplates(list: RunTemplate[], now: number): TemplateFile {
  return { kind: TEMPLATE_KIND, v: TEMPLATE_FILE_VERSION, exportedAt: new Date(now).toISOString(), templates: list };
}

/**
 * Templates from an exported file (or a single template), checked and given new ids so an import
 * never overwrites. Returns the templates and one problem per entry that was skipped.
 */
export function parseTemplateFile(text: string, now: number): { templates: RunTemplate[]; problems: string[] } {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { templates: [], problems: ['The file is not JSON.'] };
  }
  const d = doc as Partial<TemplateFile> & Partial<RunTemplate>;
  const items: unknown[] = d?.kind === TEMPLATE_KIND ? (Array.isArray(d.templates) ? d.templates : []) : d && typeof d === 'object' && 'config' in d ? [d] : [];
  if (d?.kind === TEMPLATE_KIND && typeof d.v === 'number' && d.v > TEMPLATE_FILE_VERSION) {
    return { templates: [], problems: [`The file is from a newer version of the app (format ${d.v}). Upgrade the app to import it.`] };
  }
  if (!items.length) return { templates: [], problems: ['No templates found in the file.'] };
  const templates: RunTemplate[] = [];
  const problems: string[] = [];
  items.slice(0, MAX_TEMPLATES).forEach((raw, i) => {
    const why = templateProblem(raw);
    if (why) {
      problems.push(`Template ${i + 1}: ${why}`);
      return;
    }
    const t = raw as RunTemplate;
    templates.push({ ...t, id: newTemplateId(now + i), name: t.name.trim(), createdAt: now, updatedAt: now, createdBy: undefined });
  });
  if (items.length > MAX_TEMPLATES) problems.push(`Only the first ${MAX_TEMPLATES} templates were read.`);
  return { templates, problems };
}

function templateProblem(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return 'not an object.';
  const t = raw as Partial<RunTemplate>;
  if (typeof t.name !== 'string' || !t.name.trim()) return 'it has no name.';
  const c = t.config as Partial<RunConfig> | undefined;
  if (!c || typeof c !== 'object') return 'it has no run settings.';
  if (typeof c.query !== 'string' || !c.query.trim()) return 'it has no query.';
  if (!(typeof c.chunkSeconds === 'number' && c.chunkSeconds > 0)) return 'it has no chunk size.';
  if (!['search', 'direct', 'lake', 'export'].includes(String(c.delivery))) return 'its delivery is not one the app knows.';
  if (!(typeof c.concurrency === 'number' && c.concurrency >= 1)) return 'it has no parallel searches at a time.';
  if (!(typeof t.rangeSeconds === 'number' && t.rangeSeconds >= 0)) return 'it has no range length.';
  return undefined;
}
