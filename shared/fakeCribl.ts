// In-memory stand-in for the Cribl REST endpoints the app uses: search jobs, Lake datasets and the
// app KV store. Jobs advance one status per poll so tests can step the engine deterministically.
// Used by the tests (tests/fakeCribl.ts re-exports it) and by preview mode (src/lib/preview.ts).

export interface JobPlan {
  /** Polls before the job reaches its final status. */
  polls?: number;
  final?: 'completed' | 'failed' | 'canceled';
  count?: number;
  sent?: number;
  dropped?: number;
  reason?: string;
  /** Events a failed attempt writes before failing (export runs). */
  partial?: number;
  /** A delivery from the Lake cache (shared/deliver.ts). */
  delivery?: boolean;
  /** Running-job metrics: 'moving' counters grow with every status poll, 'stuck' ones never change. */
  progress?: 'moving' | 'stuck';
  /** Status polls that report 'queued' (waiting in the Cribl Search queue) before it runs. */
  queuedPolls?: number;
  /** Rows the job's results return (for example a Splunk sid or job status from a Generic HTTP dataset). */
  rows?: Record<string, unknown>[];
  /** Status polls that report Cribl provisioning compute (pendingComputeNodeStatuses) before it runs. */
  provisioningPolls?: number;
  /** The job fails because Cribl couldn't provision compute (errorStateConfig category compute_provisioning_error). */
  provisionFail?: boolean;
}

export interface FakeJob {
  id: string;
  query: string;
  earliest: number;
  latest: number;
  polls: number;
  plan: JobPlan;
  status: string;
  canceled?: boolean;
}

type Planner = (job: Omit<FakeJob, 'plan' | 'status' | 'polls'>, nth: number) => JobPlan;

/**
 * Every Stream write the app must never make: changing or deleting a Destination or Route it didn't
 * create, changing another Route's content or order, or changing a Source other than in_cribl_http.
 * The fake records them here and refuses them; tests/setup.ts fails any test that left one.
 */
export const GUARD_VIOLATIONS: string[] = [];

const APP_ID = /^search_splitter_./;
const otherRoutes = (t: { routes?: Record<string, any>[] }) => JSON.stringify((t.routes ?? []).filter((r) => !APP_ID.test(String(r.id))));

export interface FakeStreamGroup {
  inputs: Map<string, Record<string, any>>;
  outputs: Map<string, Record<string, any>>;
  pipelines: Set<string>;
  routes: { id: string; routes: Record<string, any>[]; groups?: unknown; comments?: unknown };
  /** Uncommitted files (paths relative to the config root). */
  pending: Set<string>;
  commits: Array<{ commit: string; files: string[]; message: string; effective?: boolean; at?: number }>;
  commitSeq: number;
  deploys: Array<{ version: string; method: string }>;
  deployed: string;
  /** The version the group started on (the oldest entry in its log). */
  initial: string;
  previous: string;
  /** configVersion keeps reporting the previous version for this many polls after a deploy. */
  deployLag: number;
  lagPolls: number;
}

export function newStreamGroup(): FakeStreamGroup {
  return {
    inputs: new Map([['in_cribl_http', { id: 'in_cribl_http', type: 'cribl_http', disabled: false, host: '0.0.0.0', port: 10200, sendToRoutes: true, tls: { disabled: false } }]]),
    outputs: new Map([
      ['default', { id: 'default', type: 'default', defaultId: 'devnull' }],
      ['devnull', { id: 'devnull', type: 'devnull' }],
      ['splunk_hec', { id: 'splunk_hec', type: 'splunk_hec' }],
      ['s3_archive', { id: 's3_archive', type: 's3' }],
    ]),
    pipelines: new Set(['main', 'passthru', 'devnull']),
    routes: {
      id: 'default',
      routes: [
        { id: 'r_fw', name: 'firewall', filter: "sourcetype=='pan'", pipeline: 'main', output: 's3_archive', final: true },
        { id: 'default', name: 'default', filter: 'true', pipeline: 'main', output: 'default', final: true },
      ],
      groups: { g1: { name: 'Group one' } },
      comments: [{ id: 'c1', comment: 'keep me' }],
    },
    pending: new Set(),
    commits: [],
    commitSeq: 0,
    deploys: [],
    deployed: '1cce210',
    initial: '1cce210',
    previous: '1cce210',
    deployLag: 0,
    lagPolls: 0,
  };
}

export class FakeCribl {
  /** Orders commits across groups, for the git log dates. */
  private clock = 0;

  /** A group's git log like Cribl's GET /m/<group>/version: newest first, ending at the initial version. */
  private groupLog(g: FakeStreamGroup) {
    const entry = (hash: string, at: number) => ({ hash, date: gitLogDate(at), message: '', refs: '', body: '' });
    return [...[...g.commits].reverse().map((c) => entry(c.commit, c.at ?? 0)), entry(`${g.initial}${'0'.repeat(33)}`, 0)];
  }

  /**
   * What a person does in Stream: commit the group's pending files (or only `files`) and deploy
   * that commit. Returns the commit, or undefined when nothing was pending (nothing deployed).
   */
  userCommitAndDeploy(group = 'default', files?: string[], message = 'by hand in Stream', deploy = true): string | undefined {
    const g = this.stream.get(group)!;
    const before = g.commits.length;
    this.commitIn(g, { files, message, effective: true });
    if (g.commits.length === before) return undefined;
    const c = g.commits.at(-1)!;
    if (deploy) this.userDeploy(group, c.commit);
    return c.commit;
  }

  /** A person deploys a commit to the group in Stream. */
  userDeploy(group: string, version: string): void {
    const g = this.stream.get(group)!;
    g.deploys.push({ version, method: 'user' });
    g.deployed = version;
    g.lagPolls = g.deployLag;
  }

  /** A commit in one Stream group: only the named files that are pending (all pending if none named). */
  private commitIn(g: FakeStreamGroup, b: { files?: string[]; message?: string; effective?: boolean }): Response {
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    const files: string[] = b.files ?? [...g.pending];
    // Like Cribl's git: a path that is neither a config file nor changed fails the whole commit.
    const bad = files.find((f) => !g.pending.has(f) && !/^groups\/[^/]+\/local\/cribl\/(pipelines\/route\.yml|outputs\.yml|inputs\.yml|pipelines\/[^/]+\/conf\.yml)$/.test(f));
    if (bad) return new Response(JSON.stringify({ status: 'error', message: `fatal: pathspec '${bad}' did not match any files` }), { status: 500, headers: { 'content-type': 'application/json' } });
    const touched = files.filter((f) => g.pending.has(f));
    if (!touched.length) return json({ count: 1, items: [{ commit: '', files: {} }] });
    touched.forEach((f) => g.pending.delete(f));
    const commit = `${(++g.commitSeq).toString(16).padStart(7, '0')}${'a'.repeat(33)}`;
    g.commits.push({ commit, files: touched, message: b.message ?? '', effective: b.effective, at: ++this.clock });
    return json({ count: 1, items: [{ commit, files: { modified: touched } }] });
  }
  jobs = new Map<string, FakeJob>();
  kv = new Map<string, string>();
  datasets = new Map<string, { id: string; rows: Map<string, number> }>();
  /** The POST body each Lake dataset was created with. */
  datasetBodies = new Map<string, Record<string, any>>();
  /** Lake datasets whose deletion is in progress (listed with deletionStartedAt). */
  deletingDatasets = new Set<string>();
  /** Answer 403 to Search v2 Lake datasets, like an org without Search v2. */
  refuseV2 = false;
  /** A person pressed Commit and deploy on the run page (after review): commits and deploys are allowed. */
  userApproved = false;
  /** Refuse job creation for queries matching this, as Cribl does for a KQL syntax error (HTTP 400). */
  refuseQuery?: RegExp;
  /** Answer 400 to Lake datasets created with a format or Lake Partitions (acceleratedFields). */
  refuseLakeLayout = false;
  calls: string[] = [];
  /** Respond 429 to the next N job creations. */
  throttleNext = 0;
  /** Lake: how many verify polls a newly exported count stays invisible for (data settling). */
  seq = 0;
  planner: Planner = () => ({ polls: 1, final: 'completed', count: 10 });
  /** Search history entries from outside the app (people, dashboards, scheduled searches). */
  otherJobs: Record<string, unknown>[] = [];
  /** Search datasets returned by GET /search/datasets. */
  searchDatasetList: Record<string, unknown>[] = [];
  intelligence = new Map<string, { status: string; content?: string }>();
  /** Lakehouse engines: a new one reports `provisioning` for `engineProvisionPolls` GETs, then `ready`. */
  engines = new Map<string, { id: string; tierSize: string; status: string; polls: number }>();
  engineProvisionPolls = 2;
  /** Notification targets (GET /notification-targets), saved searches and their notifications. */
  notificationTargetList: Array<{ id: string; type: string }> = [];
  saved = new Map<string, Record<string, any>>();
  createdTargets: Record<string, any>[] = [];
  notifications = new Map<string, Record<string, any>>();
  /** Test emails sent through POST /notification-targets/:id/test, and an error to answer with. */
  testEmails: { id: string; to: string }[] = [];
  testEmailError?: string;
  /** System Messages posted (POST /system/messages). */
  systemMessages: Record<string, unknown>[] = [];
  /** Cribl's notifications.log, for the alert confirm search (shared/alertConfirm.ts): every alert
   * notification fires unless `notificationsSilent`; `disabledTargets` log Cribl's "is disabled" warning;
   * `internalLogsDenied` fails the search like a principal that can't read cribl_internal_logs. */
  notificationsSilent = false;
  disabledTargets: string[] = [];
  internalLogsDenied?: string;

  private notificationLog(query: string): JobPlan {
    if (this.internalLogsDenied) return { polls: 1, final: 'failed', reason: this.internalLogsDenied };
    const saved = query.match(/channel startswith "([^"]+)__"/)?.[1] ?? '';
    const rows: Record<string, unknown>[] = [];
    if (!this.notificationsSilent) {
      for (const n of this.notifications.values()) {
        if (n.conf?.savedQueryId === saved && !this.disabledTargets.some((t) => (n.targets ?? []).includes(t))) rows.push({ channel: n.id, message: n.conf?.message ?? '', n: 1, at: Date.now() / 1000 });
      }
    }
    for (const t of this.disabledTargets) rows.push({ channel: `output:${t}`, message: `Email target ${t} is disabled, its notifications will not be sent`, n: 1, at: Date.now() / 1000 });
    return { polls: 1, final: 'completed', rows };
  }

  maxConcurrentRunning = 0;
  /** Runs right after the app saves a Routing table: a test can play another writer here. */
  afterRoutesPatch?: (g: FakeStreamGroup, group: string) => void;
  /** Stream config per Worker Group (Sources, Destinations, Pipelines, Routing table, Git). */
  stream = new Map<string, FakeStreamGroup>([['default', newStreamGroup()]]);
  /** Fail the next N Stream config calls whose "METHOD path" matches, with this status. */
  streamFail: Array<{ match: RegExp; status: number; times?: number }> = [];
  /** Delivery searches matching one of these fail once each (the pattern is then removed), after
   * writing `partial` events. */
  failDeliveries: Array<{ match: RegExp; partial?: number; reason?: string }> = [];

  private isDelivery(q: string) {
    return /^(set [^;]+; )?cribl dataset="[^"]+" \| where sc_try in \([^)]*\) \| project-away sc_run, sc_try \|/.test(q);
  }

  private cacheCount(q: string): number {
    const m = q.match(/cribl dataset="([^"]+)" \| where sc_try in \(([^)]*)\)/);
    if (!m) return 0;
    const ds = this.datasets.get(m[1]);
    return [...m[2].matchAll(/"([^"]+)"/g)].reduce((n, x) => n + (ds?.rows.get(x[1]) ?? 0), 0);
  }

  running(): number {
    return [...this.jobs.values()].filter((j) => j.status === 'running' && !this.isMeta(j)).length;
  }

  /** Why a Stream write breaks the app's rules (see GUARD_VIOLATIONS), or undefined when it's fine. */
  private guard(g: FakeStreamGroup, method: string, rest: string, body: string | undefined): string | undefined {
    if (method === 'GET') return undefined;
    const parsed = (): Record<string, any> => JSON.parse(body ?? '{}');
    const im = rest.match(/^\/system\/inputs\/([^/]+)$/);
    if (im && decodeURIComponent(im[1]) !== 'in_cribl_http') return 'changed a Source other than in_cribl_http';
    if (im && (parsed().disabled !== false || Object.keys(parsed()).length < Object.keys(g.inputs.get('in_cribl_http') ?? {}).length)) return 'changed in_cribl_http beyond turning it on';
    if (rest === '/system/outputs' && method === 'POST' && !APP_ID.test(String(parsed().id))) return `created Destination ${parsed().id}`;
    const om = rest.match(/^\/system\/outputs\/([^/]+)$/);
    if (om && !APP_ID.test(decodeURIComponent(om[1]))) return `${method === 'DELETE' ? 'deleted' : 'changed'} Destination ${decodeURIComponent(om[1])}`;
    if (rest === '/routes/default' && method === 'PATCH' && otherRoutes(parsed()) !== otherRoutes(g.routes)) return "changed another Route's content or order";
    return undefined;
  }

  private isMeta(j: FakeJob) {
    return j.query.startsWith('cribl dataset=') && !this.isDelivery(j.query);
  }

  fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input, 'https://leader.test');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const method = (init.method ?? 'GET').toUpperCase();
    this.calls.push(`${method} ${path}${url.search}`);
    const body = typeof init.body === 'string' ? init.body : undefined;
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

    // ---- KV
    if (path === '/kvstore/keys' && method === 'POST') {
      const { prefix } = JSON.parse(body ?? '{}');
      return json([...this.kv.keys()].filter((k) => k.startsWith(prefix)));
    }
    if (path.startsWith('/kvstore/')) {
      const key = decodeURIComponent(path.slice('/kvstore/'.length));
      if (method === 'GET') return this.kv.has(key) ? new Response(this.kv.get(key)) : new Response('', { status: 404 });
      if (method === 'PUT') {
        this.kv.set(key, body ?? '');
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        this.kv.delete(key);
        return new Response(null, { status: 204 });
      }
    }

    // ---- Search jobs
    const jobsBase = '/m/default_search/search/jobs';
    if (path === jobsBase && method === 'GET') {
      // Search history: this app's jobs plus otherJobs (searches from outside the app), newest first.
      const mine = [...this.jobs.values()].map((j) => ({ id: j.id, query: j.query, status: j.status, user: 'search-splitter', appId: 'search-splitter' }));
      return json({ items: [...this.otherJobs, ...mine.reverse()], count: this.otherJobs.length + mine.length });
    }
    if (path === jobsBase && method === 'POST') {
      if (this.throttleNext > 0) {
        this.throttleNext--;
        return json({ message: 'Too many searches' }, 429);
      }
      const req = JSON.parse(body ?? '{}');
      if (this.refuseQuery?.test(req.query ?? '')) {
        return json({ message: "mismatched input '(' expecting ')'; token: (; line: 1 column: 137", name: 'KustoError', line: 1, column: 137 }, 400);
      }
      const id = `job${++this.seq}`;
      const base = { id, query: req.query, earliest: req.earliest, latest: req.latest };
      let plan: JobPlan = this.isMeta(base as FakeJob) ? { polls: 0, final: 'completed' as const } : this.planner(base, this.seq);
      if (/^dataset="cribl_internal_logs" .*its notifications will not be sent/.test(req.query ?? '')) plan = this.notificationLog(req.query);
      if (this.isDelivery(req.query)) {
        const f = this.failDeliveries.findIndex((x) => x.match.test(req.query));
        const count = this.cacheCount(req.query);
        if (f >= 0) {
          const [fail] = this.failDeliveries.splice(f, 1);
          plan = { polls: 1, final: 'failed', partial: fail.partial ?? 0, reason: fail.reason ?? 'Destination unavailable', delivery: true };
        } else plan = { polls: 1, final: 'completed', count, delivery: true };
      }
      this.jobs.set(id, { ...base, plan, polls: 0, status: 'running' });
      this.maxConcurrentRunning = Math.max(this.maxConcurrentRunning, this.running());
      return json({ items: [{ id }] });
    }
    const m = path.match(/^\/m\/default_search\/search\/jobs\/([^/]+)(\/[a-z]+)?$/);
    if (m) {
      const jid = decodeURIComponent(m[1]);
      const job = this.jobs.get(jid);
      const sub = m[2] ?? '';
      if (!job) {
        // A search from outside the app (otherJobs): cancel and delete it like Cribl does.
        const o = this.otherJobs.find((j) => j.id === jid);
        if (!o) return json({ message: 'not found' }, 404);
        if (sub === '/cancel') { if (o.status === 'running' || o.status === 'queued') o.status = 'canceled'; return new Response(null, { status: 200 }); }
        if (sub === '/status') return json({ items: [{ status: o.status }] });
        if (sub === '' && method === 'DELETE') {
          if (o.status === 'running') return json({ message: `Cannot delete search job ${jid} while it is running. Cancel the job first, then delete it.` }, 409);
          this.otherJobs = this.otherJobs.filter((j) => j !== o);
          return json({ items: [o] });
        }
        if (sub === '') return json({ items: [o] });
        return json({ metrics: {} });
      }
      if (sub === '' && method === 'DELETE') {
        if (job.status === 'running') return json({ message: `Cannot delete search job ${jid} while it is running. Cancel the job first, then delete it.` }, 409);
        this.jobs.delete(jid);
        return json({ items: [{ id: jid }] });
      }
      if (sub === '/status') {
        if (job.status === 'running' && !job.canceled && (job.plan.provisioningPolls ?? 0) > 0) {
          job.plan.provisioningPolls!--;
          return json({ status: 'running', pendingComputeNodeStatuses: { countCold: job.plan.provisioningPolls! > 0 ? 1 : 0, countWarm: 1 } });
        }
        if (job.status === 'running' && !job.canceled && (job.plan.queuedPolls ?? 0) > 0) {
          job.plan.queuedPolls!--;
          return json({ items: [{ status: 'queued' }] });
        }
        if (job.status === 'running' && !job.canceled) {
          if (job.polls >= (job.plan.polls ?? 0)) this.finish(job);
          else job.polls++;
        }
        return json({ items: [{ status: job.status }] });
      }
      if (sub === '/cancel') {
        job.canceled = true;
        job.status = 'canceled';
        return new Response(null, { status: 200 });
      }
      if (sub === '/metrics') {
        if (job.status === 'running' && job.plan.progress) {
          const n = job.plan.progress === 'moving' ? 1000 * (job.polls + 1) : 500;
          return json({ metrics: { totalMetrics: { eventsIn: n, bytesIn: n * 200 }, sendMetrics: { eventsOut: 0 } } });
        }
        if (job.plan.sent === undefined) return json({ metrics: {} });
        return json({ metrics: { sendMetrics: { eventsOut: job.plan.sent, droppedEvents: job.plan.dropped ?? 0 } } });
      }
      if (sub === '/results') return new Response(this.results(job));
      if (sub === '') return json({ items: [{ id: job.id, query: job.query, status: job.status, user: 'search-splitter', appId: 'search-splitter', completionInfo: job.plan.provisionFail ? undefined : job.plan.reason, ...(job.plan.provisionFail ? { errorStateConfig: { coordinated: true, errors: [{ category: 'cpe_cold_start_timeout', message: 'Cold start timed out waiting for instance' }] } } : {}) }] });
    }

    // ---- Lake datasets
    const dm = path.match(/^\/products\/lake\/lakes\/([^/]+)\/datasets(?:\/([^/]+))?$/);
    if (dm) {
      const id = dm[2] && decodeURIComponent(dm[2]);
      if (!id && method === 'POST') {
        const req = JSON.parse(body ?? '{}');
        if (this.datasets.has(req.id)) return json({ message: 'exists' }, 409);
        if (this.refuseV2 && req.searchConfig?.searchVersion === 'v2') {
          return json({ status: 'error', message: 'Search v2 is not enabled or licensed for this organization' }, 403);
        }
        if (this.refuseLakeLayout && (req.format || req.acceleratedFields)) return json({ status: 'error', message: 'should NOT have additional properties' }, 400);
        this.datasets.set(req.id, { id: req.id, rows: new Map() });
        this.datasetBodies.set(req.id, req);
        return json({ items: [{ id: req.id }] });
      }
      if (!id && method === 'GET') {
        const live = [...this.datasets.keys()].map((k) => ({ id: k }));
        const deleting = [...this.deletingDatasets].map((k) => ({ id: k, deletionStartedAt: 1 }));
        return json({ items: [...live, ...deleting] });
      }
      if (id && method === 'DELETE') {
        if (!this.datasets.delete(id)) return json({ message: 'not found' }, 404);
        return new Response(null, { status: 200 });
      }
    }
    if (path === '/m/default_search/search/datasets' && method === 'GET') return json({ items: this.searchDatasetList });
    if (path === '/m/default_search/search/datasets' && method === 'POST') {
      const b = JSON.parse(body ?? '{}');
      if (this.searchDatasetList.some((d) => d.id === b.id)) return json({ message: `Dataset ${b.id} already exists` }, 409);
      this.searchDatasetList.push(b);
      return json({ count: 1, items: [b] });
    }
    const enginesBase = '/m/default_search/search/local_search/engines';
    if (path === enginesBase && method === 'POST') {
      const b = JSON.parse(body ?? '{}');
      if (this.engines.has(b.id)) return json({ message: `Engine ${b.id} already exists` }, 409);
      this.engines.set(b.id, { id: b.id, tierSize: b.tierSize, status: 'provisioning', polls: 0 });
      return json({ count: 1, items: [this.engines.get(b.id)] });
    }
    if (path === enginesBase && method === 'GET') return json({ items: [...this.engines.values()] });
    const em = path.match(/^\/m\/default_search\/search\/local_search\/engines\/([^/]+)$/);
    if (em && method === 'GET') {
      const e = this.engines.get(decodeURIComponent(em[1]));
      if (!e) return json({ message: 'not found' }, 404);
      if (e.status === 'provisioning' && ++e.polls > this.engineProvisionPolls) e.status = 'ready';
      return json({ count: 1, items: [{ id: e.id, tierSize: e.tierSize, status: e.status }] });
    }
    const im = path.match(/^\/ai\/settings\/dataset-intelligence\/([^/]+)$/);
    if (im) {
      const id = decodeURIComponent(im[1]);
      if (method === 'GET') return this.intelligence.has(id) ? json(this.intelligence.get(id)) : json({ error: 'Dataset intelligence not found' }, 404);
      if (method === 'POST') {
        if (this.intelligence.get(id)?.status === 'processing') return json({ error: 'Dataset intelligence generation is already in progress' }, 409);
        this.intelligence.set(id, { status: 'processing' });
        return json({ status: 'processing' }, 201);
      }
      if (method === 'DELETE') {
        this.intelligence.delete(id);
        return new Response(null, { status: 204 });
      }
    }
    if (path === '/notification-targets' && method === 'POST') {
      const body = JSON.parse(String(init?.body));
      if (this.notificationTargetList.some((t) => t.id === body.id)) return new Response('exists', { status: 409 });
      this.createdTargets.push(body);
      this.notificationTargetList.push({ id: body.id, type: body.type });
      return json({ items: [body] });
    }
    if (path === '/system/messages' && method === 'POST') {
      const body = JSON.parse(String(init?.body));
      this.systemMessages.push(body);
      return json({ items: [body], count: 1 });
    }
    const tt = path.match(/^\/notification-targets\/([^/]+)\/test$/);
    if (tt && method === 'POST') {
      // Like Cribl's Test Target: sends now, and answers 400 with the SMTP error when delivery fails.
      const id = decodeURIComponent(tt[1]);
      const target = this.notificationTargetList.find((t) => t.id === id);
      if (!target) return new Response(JSON.stringify({ message: `Notification target ${id} not found.` }), { status: 404 });
      if (target.type !== 'smtp') return new Response(JSON.stringify({ message: 'Target does not support connection check' }), { status: 405 });
      const to = String(JSON.parse(String(init?.body ?? '{}')).testEmails ?? '');
      if (this.testEmailError) return new Response(JSON.stringify({ message: this.testEmailError }), { status: 400 });
      this.testEmails.push({ id, to });
      return json({ items: [target] });
    }
    if (path === '/notification-targets' && method === 'GET') return json({ items: this.notificationTargetList, count: this.notificationTargetList.length });
    if (path === '/m/default_search/search/saved' && method === 'GET') return json({ items: [...this.saved.values()], count: this.saved.size });
    if (path === '/m/default_search/search/saved' && method === 'POST') {
      const body = JSON.parse(String(init?.body));
      if (this.saved.has(body.id)) return new Response('exists', { status: 409 });
      this.saved.set(body.id, body);
      return json({ items: [body] });
    }
    const nm = path.match(/^\/m\/default_search\/search\/saved\/([^/]+)\/notifications\/([^/]+)$/);
    if (nm && method === 'PATCH') {
      const nid = decodeURIComponent(nm[2]);
      if (!this.notifications.has(nid)) return new Response('not found', { status: 404 });
      const body = JSON.parse(String(init?.body));
      this.notifications.set(nid, { ...this.notifications.get(nid), ...body });
      return json({ items: [this.notifications.get(nid)] });
    }
    const sm = path.match(/^\/m\/default_search\/search\/saved\/([^/]+)(\/notifications)?$/);
    if (sm) {
      const id = decodeURIComponent(sm[1]);
      const saved = this.saved.get(id);
      if (!saved) return new Response('not found', { status: 404 });
      if (!sm[2] && method === 'DELETE') {
        this.saved.delete(id);
        for (const [nid, n] of this.notifications) if (n.conf?.savedQueryId === id) this.notifications.delete(nid);
        return json({ items: [saved] });
      }
      if (!sm[2] && method === 'GET') {
        const items = [...this.notifications.values()].filter((n) => n.conf?.savedQueryId === id);
        return json({ items: [{ ...saved, schedule: { ...saved.schedule, notifications: { ...saved.schedule?.notifications, items } } }] });
      }
      if (sm[2] && method === 'POST') {
        const body = JSON.parse(String(init?.body));
        if (body.conf?.savedQueryId !== id) return new Response('savedQueryId mismatch', { status: 400 });
        if (this.notifications.has(body.id)) return new Response('exists', { status: 409 });
        this.notifications.set(body.id, body);
        return json({ items: [body] });
      }
    }
    // ---- Stream config
    const fail = this.streamFail.find((f) => f.match.test(`${method} ${path}`));
    if (fail && /^\/(m\/(?!default_search)|products\/stream\/groups\/)/.test(path)) {
      if (fail.times === undefined || --fail.times <= 0) this.streamFail.splice(this.streamFail.indexOf(fail), 1);
      return json({ message: `fake failure ${fail.status}` }, fail.status);
    }
    const gm = path.match(/^\/m\/(?!default_search)([^/]+)(\/.*)$/);
    if (gm) {
      const g = this.stream.get(decodeURIComponent(gm[1]));
      if (!g) return json({ message: 'no such group' }, 404);
      const rest = gm[2];
      const dir = `groups/${decodeURIComponent(gm[1])}/local/cribl`;
      const violation = this.guard(g, method, rest, body);
      if (violation) {
        GUARD_VIOLATIONS.push(`${method} ${path}: ${violation}`);
        return json({ message: `guard: ${violation}` }, 403);
      }
      const im2 = rest.match(/^\/system\/inputs\/([^/]+)$/);
      if (im2) {
        const id = decodeURIComponent(im2[1]);
        if (method === 'GET') return g.inputs.has(id) ? json({ count: 1, items: [{ ...g.inputs.get(id), status: { health: 'Green' } }] }) : json({ message: 'not found' }, 404);
        if (method === 'PATCH') {
          g.inputs.set(id, JSON.parse(body ?? '{}'));
          g.pending.add(`${dir}/inputs.yml`);
          return json({ count: 1, items: [g.inputs.get(id)] });
        }
      }
      if (rest === '/system/outputs' && method === 'GET') return json({ count: g.outputs.size, items: [...g.outputs.values()].map((o) => ({ ...o, status: {} })) });
      if (rest === '/system/outputs' && method === 'POST') {
        const o = JSON.parse(body ?? '{}');
        if (g.outputs.has(o.id)) return json({ message: `Output ${o.id} already exists` }, 409);
        g.outputs.set(o.id, o);
        g.pending.add(`${dir}/outputs.yml`);
        return json({ count: 1, items: [o] });
      }
      const om = rest.match(/^\/system\/outputs\/([^/]+)$/);
      if (om) {
        const id = decodeURIComponent(om[1]);
        if (!g.outputs.has(id)) return json({ message: 'not found' }, 404);
        if (method === 'PATCH') g.outputs.set(id, JSON.parse(body ?? '{}'));
        if (method === 'DELETE') g.outputs.delete(id);
        if (method !== 'GET') g.pending.add(`${dir}/outputs.yml`);
        return json({ count: 1, items: [g.outputs.get(id) ?? { id }] });
      }
      if (rest === '/pipelines' && method === 'GET') return json({ count: g.pipelines.size, items: [...g.pipelines].map((id) => ({ id })) });
      const pm = rest.match(/^\/pipelines\/([^/]+)$/);
      if (pm && method === 'GET') return g.pipelines.has(decodeURIComponent(pm[1])) ? json({ count: 1, items: [{ id: decodeURIComponent(pm[1]) }] }) : json({ message: 'not found' }, 404);
      if (rest === '/routes/default' && method === 'GET') return json({ count: 1, items: [structuredClone(g.routes)] });
      if (rest === '/routes/default' && method === 'PATCH') {
        const next = JSON.parse(body ?? '{}');
        // Like git: saving an identical table leaves nothing to commit.
        if (JSON.stringify(next) !== JSON.stringify(g.routes)) g.pending.add(`${dir}/pipelines/route.yml`);
        g.routes = next;
        this.afterRoutesPatch?.(g, decodeURIComponent(gm[1]));
        return json({ count: 1, items: [g.routes] });
      }
      if (rest.startsWith('/version/files') && method === 'GET') {
        // Like Cribl: the files of one commit (the working tree without ?commit=), as a tree of path segments.
        const at = url.searchParams.get('commit') ?? '';
        const c = at ? g.commits.find((x) => x.commit.startsWith(at) || at.startsWith(x.commit)) : undefined;
        const names = at ? (c?.files ?? []) : [...g.pending];
        return json({ count: 1, items: [{ count: names.length, items: pathTree(names), ...(at ? { commitMessage: `commit ${at}` } : {}) }] });
      }
      if (rest.startsWith('/version/diff') && method === 'GET') {
        const file = url.searchParams.get('filename') ?? '';
        return json({ count: 1, items: [{ diffJson: g.pending.has(file) ? [{ oldName: file, newName: file, blocks: [{ header: '@@ -1,2 +1,3 @@', lines: [{ type: 'context', content: ' routes:' }, { type: 'insert', content: '+  - id: search_splitter_route' }] }] }] : [] }] });
      }
      if (rest === '/version' && method === 'GET') return json({ count: 0, items: this.groupLog(g) });
      if (rest === '/version/status' && method === 'GET') return json({ count: 1, items: [{ modified: [...g.pending], created: [], deleted: [], not_added: [], conflicted: [], renamed: [], staged: [], files: [] }] });
      if (rest === '/version/commit' && method === 'POST') {
        if (!this.userApproved) GUARD_VIOLATIONS.push(`${method} ${path}: the engine must never commit (only a person, after review)`);
        const b = JSON.parse(body ?? '{}');
        // Like Cribl: effective commits need the group named in the body.
        if (b.effective && !b.group) return json({ status: 'error', message: '"effective" param must be used with "group"' }, 400);
        return this.commitIn(g, b);
      }
    }
    if (path === '/version' && method === 'GET') {
      const all = [...this.stream.values()].flatMap((g) => this.groupLog(g).slice(0, -1).map((e, i) => ({ e, at: [...g.commits].reverse()[i]?.at ?? 0 })));
      const initial = [...this.stream.values()].map((g) => ({ e: this.groupLog(g).at(-1)!, at: 0 }));
      return json({ count: 0, items: [...all, ...initial].sort((a, b) => b.at - a.at).map((x) => ({ ...x.e, refs: '' })) });
    }
    if (path === '/version/commit' && method === 'POST') {
      if (!this.userApproved) GUARD_VIOLATIONS.push(`${method} ${path}: the engine must never commit (only a person, after review)`);
      const b = JSON.parse(body ?? '{}');
      if (b.effective && !b.group) return json({ status: 'error', message: '"effective" param must be used with "group"' }, 400);
      const g = this.stream.get(String(b.group));
      if (!g) return json({ message: 'no such group' }, 404);
      return this.commitIn(g, b);
    }
    const dg = path.match(/^\/products\/stream\/groups\/([^/]+)\/(deploy|configVersion)$/);
    if (dg) {
      const g = this.stream.get(decodeURIComponent(dg[1]));
      if (!g) return json({ message: 'no such group' }, 404);
      if (dg[2] === 'deploy' && (method === 'POST' || method === 'PATCH')) {
        if (!this.userApproved) GUARD_VIOLATIONS.push(`${method} ${path}: the engine must never deploy (only a person, after review)`);
        const v = JSON.parse(body ?? '{}').version;
        g.deploys.push({ version: v, method });
        g.deployed = v;
        g.lagPolls = g.deployLag;
        return json({ count: 1, items: [{ id: dg[1], configVersion: v }] });
      }
      if (dg[2] === 'configVersion' && method === 'GET') {
        if (g.lagPolls > 0) {
          g.lagPolls--;
          return json({ count: 1, items: [g.previous] });
        }
        g.previous = g.deployed.slice(0, 7);
        return json({ count: 1, items: [g.deployed.slice(0, 7)] });
      }
    }
    if (path === '/products/stream/groups') return json({ items: [{ id: 'default' }, { id: 'prod', name: 'Prod' }, { id: 'edge', isFleet: true }] });
    return json({ message: `fake: no route for ${method} ${path}` }, 501);
  };

  private finish(job: FakeJob) {
    job.status = job.plan.final ?? 'completed';
    // Export into a Lake or Search dataset: credit the attempt's tag with what it wrote.
    const exp = job.query.match(/sc_try="([^"]+)" \| export to (?:lake|search) (\S+)/);
    const written = job.status === 'completed' ? (job.plan.count ?? 0) : (job.plan.partial ?? 0);
    if (exp && written) {
      const ds = this.datasets.get(exp[2]);
      if (ds) ds.rows.set(exp[1], (ds.rows.get(exp[1]) ?? 0) + written);
    }
    if (job.status !== 'completed') return;
    // Final send from the cache (also a delivery batch to Stream).
    const send = job.query.match(/^(?:set [^;]+; )?cribl dataset="([^"]+)" \| where sc_try in \(([^)]*)\).*\| send/);
    if (send) {
      const ds = this.datasets.get(send[1]);
      const tags = [...send[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
      job.plan.sent = tags.reduce((s, t) => s + (ds?.rows.get(t) ?? 0), 0);
      job.plan.dropped = 0;
    }
  }

  private results(job: FakeJob): string {
    if (job.plan.rows) return [JSON.stringify({ isFinished: true, job: {}, totalEventCount: job.plan.rows.length }), ...job.plan.rows.map((r) => JSON.stringify(r))].join('\n');
    if (job.plan.delivery && /\| export to /.test(job.query)) {
      const n = job.status === 'completed' ? job.plan.count ?? 0 : job.plan.partial ?? 0;
      return [JSON.stringify({ isFinished: true, job: {}, totalEventCount: 1 }), JSON.stringify({ status: 'Exporting complete', eventsOut: n })].join('\n');
    }
    const verify = job.query.match(/^cribl dataset="([^"]+)" \| where sc_try in \(([^)]*)\) \| summarize/);
    if (verify) {
      const ds = this.datasets.get(verify[1]);
      const tags = [...verify[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
      const rows = tags.filter((t) => ds?.rows.has(t)).map((t) => ({ sc_try: t, n: ds!.rows.get(t) }));
      return [JSON.stringify({ isFinished: true, job: {}, totalEventCount: rows.length }), ...rows.map((r) => JSON.stringify(r))].join('\n');
    }
    // Export run count: every attempt the run wrote, grouped by tag.
    const all = job.query.match(/^cribl dataset="([^"]+)" \| where sc_run == "([^"]+)" \| summarize/);
    if (all) {
      const ds = this.datasets.get(all[1]);
      const rows = [...(ds?.rows.entries() ?? [])].filter(([t]) => t.startsWith(`${all[2]}-`)).map(([t, n]) => ({ sc_try: t, n }));
      return [JSON.stringify({ isFinished: true, job: {}, totalEventCount: rows.length }), ...rows.map((r) => JSON.stringify(r))].join('\n');
    }
    // Verify counts: a source count for one chunk window.
    if (/\| summarize n=count\(\)$/.test(job.query)) {
      return [JSON.stringify({ isFinished: true, job: {}, totalEventCount: 1 }), JSON.stringify({ n: job.plan.count ?? 0 })].join('\n');
    }
    return JSON.stringify({ isFinished: true, job: {}, totalEventCount: job.plan.count ?? 0 });
  }
}

/** A git log date for a fake commit (one minute apart). */
function gitLogDate(at: number): string {
  return new Date(Date.UTC(2026, 0, 1) + at * 60_000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' +0000');
}

/** File paths as Cribl's /version/files tree of path segments. */
function pathTree(paths: string[]): { name: string; children?: unknown[] }[] {
  const root: Map<string, Map<string, unknown>> = new Map();
  for (const p of paths) {
    let node = root as Map<string, unknown>;
    for (const part of p.split('/')) {
      if (!node.has(part)) node.set(part, new Map());
      node = node.get(part) as Map<string, unknown>;
    }
  }
  const out = (m: Map<string, unknown>): { name: string; children?: unknown[] }[] =>
    [...m].map(([name, kids]) => ((kids as Map<string, unknown>).size ? { name, children: out(kids as Map<string, unknown>) } : { name }));
  return out(root as Map<string, unknown>);
}
