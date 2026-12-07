import { describe, expect, it } from 'vitest';
import { CriblApi } from '../shared/api.ts';
import { callTool, type ToolContext } from '../shared/agent/tools.ts';
import { configFromTemplate, defaultRange, exportTemplates, parseTemplateFile, templateFromConfig, TEMPLATE_KIND } from '../shared/templates.ts';
import { KvStore, RunStore } from '../shared/store.ts';
import { templateRunState } from '../src/lib/templates.ts';
import { FakeCribl } from './fakeCribl.ts';
import { config } from './helpers.ts';

const NOW = Date.UTC(2026, 11, 5, 12, 30);
const NOW_S = NOW / 1000;

describe('run templates', () => {
  const base = config({ name: 'Firewall replay (again)', delivery: 'lake', earliest: NOW_S - 86_400, latest: NOW_S, lake: { lakeId: 'default', datasetId: 'SearchChunker2_Cache_old', retentionDays: 1, exportClause: '', tee: false, deleteAfterSend: true, autoSend: false } as never });

  it('keeps the settings and the range length, drops the run\'s own Lake cache', () => {
    const t = templateFromConfig(base, { name: ' Firewall replay ', description: 'nightly', now: NOW });
    expect(t).toMatchObject({ name: 'Firewall replay', description: 'nightly', rangeSeconds: 86_400 });
    expect(t.config.query).toBe(base.query);
    expect(t.config.lake?.datasetId).toBe('');
    const c = configFromTemplate(t, { runId: 'r9', earliest: 100, latest: 200 });
    expect(c).toMatchObject({ name: 'Firewall replay', earliest: 100, latest: 200 });
    expect(c.lake?.datasetId).toBe('SearchChunker2_Cache_r9');
    expect(defaultRange(t, 1000)).toEqual({ earliest: 1000 - 86_400, latest: 1000 });
  });

  it('New run from a template: same length, ending at the last whole hour', () => {
    const t = templateFromConfig(base, { name: 'x', now: NOW });
    const s = templateRunState(t, NOW_S);
    expect(s.from?.latest).toBe(Date.UTC(2026, 11, 5, 12) / 1000);
    expect(s.from!.latest - s.from!.earliest).toBe(86_400);
  });

  it('export and import round-trip with new ids; bad entries and newer formats are refused', () => {
    const t = templateFromConfig(base, { name: 'A', now: NOW, createdBy: 'me' });
    const text = JSON.stringify(exportTemplates([t], NOW));
    const back = parseTemplateFile(text, NOW + 5);
    expect(back.problems).toEqual([]);
    expect(back.templates).toHaveLength(1);
    expect(back.templates[0].id).not.toBe(t.id);
    expect(back.templates[0].createdBy).toBeUndefined();
    expect(back.templates[0].config).toEqual(t.config);
    // A single template on its own is accepted too.
    expect(parseTemplateFile(JSON.stringify(t), NOW).templates).toHaveLength(1);
    const mixed = parseTemplateFile(JSON.stringify({ kind: TEMPLATE_KIND, v: 1, templates: [t, { name: 'no config' }, { ...t, config: { ...t.config, query: '' } }] }), NOW);
    expect(mixed.templates).toHaveLength(1);
    expect(mixed.problems.join(' ')).toMatch(/Template 2: it has no run settings.*Template 3: it has no query/);
    expect(parseTemplateFile('nope', NOW).problems[0]).toMatch(/not JSON/);
    expect(parseTemplateFile(JSON.stringify({ kind: TEMPLATE_KIND, v: 99, templates: [t] }), NOW).problems[0]).toMatch(/newer version/);
  });

  it('the store keeps them under templates/<id>, sorted by name', async () => {
    const store = new RunStore(new KvStore(new FakeCribl().fetch, '/api/v1'));
    await store.saveTemplate(templateFromConfig(base, { name: 'b', now: NOW, id: 't2' }));
    await store.saveTemplate(templateFromConfig(base, { name: 'a', now: NOW, id: 't1' }));
    expect((await store.templates()).map((t) => t.name)).toEqual(['a', 'b']);
    await store.deleteTemplate('t1');
    expect((await store.templates()).map((t) => t.id)).toEqual(['t2']);
  });
});

describe('agent: templates', () => {
  function setup() {
    const cribl = new FakeCribl();
    const store = new RunStore(new KvStore(cribl.fetch, '/api/v1'));
    const api = new CriblApi(cribl.fetch, '/api/v1');
    const ctx: ToolContext = { api, store, now: () => NOW, user: 'tester', where: 'backend' };
    return { store, ctx };
  }

  it('list_templates, then start_from_template asks first and starts a run with the template\'s settings', async () => {
    const { store, ctx } = setup();
    const t = templateFromConfig(config({ name: 'Search fw', query: 'dataset="fw"', chunkSeconds: 3600, earliest: 0, latest: 6 * 3600 }), { name: 'Search fw', now: NOW, id: 'tfw' });
    await store.saveTemplate(t);
    const list: any = await callTool(ctx, 'list_templates', {});
    expect(list.result[0]).toMatchObject({ id: 'tfw', name: 'Search fw', rangeHours: 6 });

    const ask: any = await callTool(ctx, 'start_from_template', { templateId: 'tfw' });
    expect(ask.status).toBe('needs_confirmation');
    expect(ask.proposal.startFromTemplateArgs).toEqual({ templateId: 'tfw' });
    expect(await store.summaries()).toHaveLength(0);

    const done: any = await callTool(ctx, 'start_from_template', { templateId: 'tfw' }, true);
    expect(done.status).toBe('ok');
    const run = (await store.getRun(done.result.runId))!;
    expect(run.config).toMatchObject({ query: 'dataset="fw"', chunkSeconds: 3600 });
    expect(run.config.latest).toBe(Date.UTC(2026, 11, 5, 12) / 1000);
    expect(run.config.latest - run.config.earliest).toBe(6 * 3600);
  });

  it('an unknown template or unreadable time fails without starting anything', async () => {
    const { store, ctx } = setup();
    expect(((await callTool(ctx, 'start_from_template', { templateId: 'nope' }, true)) as any).status).toBe('error');
    await store.saveTemplate(templateFromConfig(config({}), { name: 'x', now: NOW, id: 'tx' }));
    expect(((await callTool(ctx, 'start_from_template', { templateId: 'tx', earliest: 'soon' }, true)) as any).status).toBe('error');
    expect(await store.summaries()).toHaveLength(0);
  });
});
