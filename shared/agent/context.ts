// What goes with each message to Billy about where the user is, and the "Open" links shown under
// each tool step and approval card in Ask Billy (1.3.26). Pure, for tests.

import type { ToolOutcome } from './tools.js';

type Json = Record<string, unknown>;

const PAGES: Record<string, string> = {
  '': 'the Runs page (the list of runs)',
  schedules: 'the Schedules page',
  templates: 'the Templates page',
  settings: 'the Settings page',
  health: 'the Health page',
  logs: 'the Logs page',
  jobs: 'the Search jobs page',
  explore: 'the Explore page (datasets)',
  welcome: 'the Welcome page',
  docs: 'the Help page',
  help: 'the Help page',
};

/** One line for Billy: the page, the open run or dataset and tab, and a note the page adds (New run's draft). */
export function pageContext(pathname: string, note?: string): string {
  const parts = pathname.replace(/^\/+|\/+$/g, '').split('/');
  let where: string;
  if (parts[0] === 'runs' && parts[1] === 'new') where = 'the New run page';
  else if (parts[0] === 'runs' && parts[1]) where = `the run page of run ${parts[1]}, ${parts[2] ?? 'chunks'} tab`;
  else if (parts[0] === 'explore' && parts[1]) where = `the dataset page of ${decodeURIComponent(parts[1])}`;
  else if (parts[0] === 'cleanup') where = `the Cleanup page, ${parts[1] ?? 'stream'} tab`;
  else where = PAGES[parts[0]] ?? `the ${parts[0]} page`;
  return [`The user is on ${where}.`, note].filter(Boolean).join(' ');
}

export interface AppLink {
  label: string;
  to: string;
}

const PAGE_LINKS: Record<string, AppLink> = {
  list_schedules: { label: 'Schedules', to: '/schedules' },
  create_schedule: { label: 'Schedules', to: '/schedules' },
  update_schedule: { label: 'Schedules', to: '/schedules' },
  set_schedule_enabled: { label: 'Schedules', to: '/schedules' },
  list_templates: { label: 'Templates', to: '/templates' },
  get_settings: { label: 'Settings', to: '/settings' },
  update_settings: { label: 'Settings', to: '/settings' },
  list_datasets: { label: 'Explore', to: '/explore' },
  create_notification_target: { label: 'Settings', to: '/settings' },
  list_search_jobs: { label: 'Search jobs', to: '/jobs' },
  get_search_job: { label: 'Search jobs', to: '/jobs' },
  cancel_search_job: { label: 'Search jobs', to: '/jobs' },
  search_logs: { label: 'Logs', to: '/logs' },
  get_health: { label: 'Health', to: '/health' },
  stream_cleanup: { label: 'Cleanup', to: '/cleanup/stream' },
};

/** Runs named in a tool's arguments or result, up to `max`, each as a link to its run page. */
export function toolLinks(name: string, args: Json, outcome?: ToolOutcome, max = 5): AppLink[] {
  const runs = new Map<string, string | undefined>();
  const add = (id: unknown, label?: unknown) => {
    if (typeof id !== 'string' || !id || runs.size >= max) return;
    if (!runs.has(id) || (typeof label === 'string' && !runs.get(id))) runs.set(id, typeof label === 'string' ? label : undefined);
  };
  const walk = (v: unknown, depth: number) => {
    if (depth > 3 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) return v.slice(0, 50).forEach((x) => walk(x, depth + 1));
    const o = v as Json;
    add(o.runId, o.name);
    if (Array.isArray(o.runIds)) o.runIds.forEach((id) => add(id));
    if (o.lastRunId) add(o.lastRunId, typeof o.name === 'string' ? `${o.name}: last run` : undefined);
    for (const [k, x] of Object.entries(o)) if (k !== 'runIds' && x && typeof x === 'object') walk(x, depth + 1);
  };
  add(args.runId);
  if (outcome?.status === 'ok') walk(outcome.result, 0);
  const out: AppLink[] = [...runs].map(([id, label]) => ({ label: label ? `Open ${label}` : `Open run ${id}`, to: `/runs/${encodeURIComponent(id)}` }));
  const page = PAGE_LINKS[name];
  if (page && outcome?.status !== 'error') out.push({ label: `Open ${page.label}`, to: page.to });
  return out;
}
