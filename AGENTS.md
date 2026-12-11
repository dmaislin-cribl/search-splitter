<!-- @cribl/apps:managed:begin -->
# Cribl App Platform Developer Guide

## Versioning

`npm run package` increments your app version before creating the archive. By default, it increments the patch version, for example `1.0.0` to `1.0.1`.

Use these flags to choose a different version bump:

- `npm run package -- --minor` increments the minor version and resets patch to `0`.
- `npm run package -- --major` increments the major version and resets minor and patch to `0`.
- `npm run package -- --version X.Y.Z` sets the exact version.


## Global Variables

The following are set on `window` automatically when your app runs inside Cribl. They are read-only and always present — do **NOT** define, assign, or polyfill them in your app code, Vite config, or environment files.

| Variable | Example | Description |
|---|---|---|
| `CRIBL_API_URL` | `https://localhost:9000/api/v1` | Base URL for all Cribl API calls |
| `CRIBL_BASE_PATH` | `/app-ui/my-app` | The base path your app is mounted at |

## How to Get User Info

Your app can read basic identity and profile info for the currently signed-in Cribl user via `window.getCriblUser()`. It returns a Promise that resolves to:

| Field | Type | Always present? |
|---|---|---|
| `id` | `string` | yes |
| `username` | `string` | yes |
| `email` | `string` | no |
| `firstName` | `string` | no |
| `lastName` | `string` | no |
| `initials` | `string` | no |

Example:

```js
const user = await window.getCriblUser();
console.log(`Hello, ${user.firstName ?? user.username}!`);
```

The result is memoized — subsequent calls return the same resolved Promise. `getCriblUser` is read-only; do not redefine it.

## How API Calls Work (Fetch Proxy)

Your app runs inside a sandboxed iframe. The platform **automatically intercepts all `fetch()` calls** to `CRIBL_API_URL` and proxies them through the parent window. This is transparent to your code — just use `fetch()` normally.

**What the proxy does for you:**
- Injects authentication headers (your app never sees or handles auth tokens)
- Rewrites URLs to scope requests to your app
- Streams responses back to your app

**What this means for your code:**
- Use `fetch()` as normal — it just works
- You do NOT need to handle authentication
- You cannot override or replace `window.fetch` (it is locked)
- Requests that don't target `CRIBL_API_URL` are passed through directly (no proxy)

### URL Rewriting Rules

The proxy applies these rewrites automatically:

| What you call | What actually happens | Why |
|---|---|---|
| `fetch(CRIBL_API_URL + '/kvstore/my-key')` | Rewritten to `/api/v1/a/{yourAppId}/kvstore/my-key` | Scopes KV store access to your app |
| `fetch(CRIBL_API_URL + '/proxy/some/path')` | Rewritten to `/api/v1/a/{yourAppId}/proxy/some/path` | Scopes proxy calls to your app |
| `fetch('https://api.example.com/data')` | Rewritten to `/api/v1/a/{yourAppId}/proxy/api.example.com/data` | External calls are routed through the platform proxy |
| `fetch(CRIBL_API_URL + '/search/jobs')` | Passed through as-is | Standard API calls are not rewritten |

**Important:** Your app cannot access other apps' resources. Any request targeting a different app ID will be rejected.

### Request Timeout

Proxied requests time out after **30 seconds** if no response is received. Use `AbortController` if you need to cancel requests earlier.

## Confirming Destructive Operations

Cribl API calls act on real customer configuration and data. Some are **volatile** — they remove or irreversibly overwrite state — and have caused apps to delete things users did not expect. **Always confirm with the user before performing a volatile operation, and never trigger one automatically (e.g. on page load, render, or a background timer).**

**Volatile operations that require confirmation:**
- **`DELETE` requests** — always. This includes deleting KV store keys, config resources (inputs, outputs, pipelines, routes, lookups, etc.), and any collection or child resource.
- **`PUT` / `POST` / `PATCH` requests that overwrite or replace** existing configuration or data (e.g. replacing a pipeline definition, bulk-updating routes).

**How to confirm:**
- Require an explicit, deliberate user action (a button click) to start the operation — do not act on implicit signals.
- Before calling the API, show a confirmation prompt that names **exactly what will be affected** (the resource name/id and the action) and warns when the action cannot be undone.
- After the operation, report the outcome (success or failure) back to the user.

Read-only operations (`GET`) never need confirmation.

## Platform APIs

API endpoint definitions are available in `openapi.json` (if downloaded during project setup).

### Key-Value Store

**Do NOT use browser storage — `localStorage`, `sessionStorage`, `IndexedDB`, or cookies — for app data.** Your app runs in a sandboxed iframe where browser storage is unreliable (it can be partitioned, cleared, or blocked by the browser or platform) and is never shared across users, devices, or sessions. **Use the app-scoped KV store below for all persistence** — user preferences, app state, cached results, and any data that must survive a reload.

Each app has a scoped KV store. Use `CRIBL_API_URL` as the base — the proxy handles scoping.

| Operation | Method | URL | Body |
|---|---|---|---|
| Get | GET | `CRIBL_API_URL + '/kvstore/the/path/to/key'` | — |
| Set | PUT | `CRIBL_API_URL + '/kvstore/the/path/to/key'` | value |
| Delete | DELETE | `CRIBL_API_URL + '/kvstore/the/path/to/key'` | — |
| List keys | POST | `CRIBL_API_URL + '/kvstore/keys'` | `{ prefix: 'my/key/prefix' }` |

### Config Group Context

Cribl REST API endpoints that don't begin with `/system/` are contextual and can be called in the context of a config group using the prefix `/m/:groupId`. Config groups can be listed using the `/master/groups` endpoint.

Endpoints beginning with `/search/` should ALWAYS use `groupId` set to `default_search` — for example: `/m/default_search/search/jobs`. Never use any other group ID for search endpoints.

When asked to build a feature, always inspect Cribl REST APIs and understand the context of the request before starting to build.

### External API Calls

To call external APIs, just use `fetch()` with the full URL. The platform will automatically route these through your app's proxy endpoint. The external domain must be declared in your app's `config/proxies.yml`.

### proxies.yml — External Domain Configuration

Your app must declare every external domain it needs to access in `config/proxies.yml`. This file lives in your project's `config/` directory and gets packaged with your app. Admins can see exactly which external endpoints your app communicates with at install time.

**Schema:**

```yaml
# config/proxies.yml
# Top-level keys are domain:port pairs (port optional, defaults to 443)

api.openai.com:
  timeout: 10000          # Optional: request timeout in ms (1000–120000, default 30000)

  # Optional: verify the upstream TLS certificate chain. Defaults to `true`.
  # Set to `false` only when targeting trusted internal endpoints that present
  # self-signed or otherwise untrusted certificates.
  rejectUnauthorized: true

  paths:                   # Optional: control which URL paths are allowed
    allowlist:             # Prefix match — request path must start with one of these
      - /v1/chat/
      - /v1/models
    blocklist:             # Prefix match — these paths are always blocked (takes precedence over allowlist)
      - /v1/admin/

  headers:                 # Optional: control header forwarding and injection
    inject:                # Headers to add to every outgoing request to this domain
      x-api-key: "'static-key'"
      Authorization: "'Bearer ' + kv.openaiApiKey"
      x-custom: kv.myHeaderValue
    allowlist:             # Only forward these headers from the original request (supports wildcards)
      - content-type
      - accept
      - x-custom-*
    blocklist:             # Never forward these headers (takes precedence, supports wildcards)
      - x-internal-*
```

**Header injection expressions** support:
- String literals: `"'my-static-value'"`
- KV store lookups: `kv.mySecretKey` (resolves encrypted KV values at request time)
- Concatenation: `"'Bearer ' + kv.apiToken"`

**Security notes:**
- Sensitive headers (`cookie`, `authorization`, `proxy-authorization`, `host`, `connection`, `transfer-encoding`) are always stripped from the original request before forwarding — use `headers.inject` to set auth headers instead
- The platform validates target domains against SSRF protections (private/reserved IPs are blocked)
- Requests are rate-limited per app (100 requests/minute)
- All proxied requests use HTTPS
- Upstream TLS certificates are verified by default (`rejectUnauthorized: true`). Disable only for trusted internal endpoints with self-signed certs.

**Example — minimal config for a single API:**

```yaml
# config/proxies.yml
api.example.com:
  headers:
    inject:
      Authorization: "'Bearer ' + kv.apiKey"
```

**Example — multiple domains with path restrictions:**

```yaml
# config/proxies.yml
api.openai.com:
  timeout: 60000
  paths:
    allowlist:
      - /v1/chat/completions
      - /v1/embeddings
  headers:
    inject:
      Authorization: "'Bearer ' + kv.openaiKey"

hooks.slack.com:
  paths:
    allowlist:
      - /services/
  headers:
    inject:
      Content-Type: "'application/json'"
```

**How it connects to fetch:** When your app calls `fetch('https://api.openai.com/v1/chat/completions', ...)`, the platform rewrites this to `/api/v1/a/{yourAppId}/proxy/api.openai.com/v1/chat/completions`, looks up `api.openai.com` in your `proxies.yml`, validates the path, injects headers, and forwards the request.

### policies.yml — Product API Access Configuration

Your app can declare which Cribl product API paths it needs to access in `config/policies.yml`. This file lives in your project's `config/` directory and gets packaged with your app. Admins can see exactly which platform resources your app requires at install time.

When an admin shares your app with a user, the declared policies are automatically granted to that user for the duration of any request made through your app. Treat `policies.yml` as the complete list of Cribl API paths your app can reach — do not rely on the signed-in user's own role permissions (see **Authorize with policiesOnly** below).

**Schema:**

```yaml
# config/policies.yml
policies:
  - object: '/system/lookups'       # Cribl product API path
    actions: ['GET']                 # HTTP methods: GET, POST, PUT, PATCH, DELETE, or ['*'] for all
  - object: '/products/stream/groups'
    actions: ['GET']
```

**Rules:**
- Only declare paths your app genuinely needs — admins review these at install time
- App-scoped paths (`/a/${appId}/kvstore/*`, `/a/${appId}/proxy/*`) are granted automatically via the AppUser role when an admin shares your app — do not redeclare them here

**Worker (`/w/:wid`) vs group (`/m/:gid`) paths:** Some APIs are available at both `/w/:wid/...` and `/m/:gid/...`. Each prefix is a separate policy `object`.

- **App calls `/m/:gid/...`:** Declare those paths only.
- **App calls `/w/:wid/...`:** Declare those paths **and** the matching `/m/:gid/...` paths. Worker API requests are authorized against the group-equivalent path.

**Example:**

```yaml
# config/policies.yml
policies:
  - object: '/system/lookups'
    actions: ['GET']
  - object: '/products/stream/groups'
    actions: ['GET']
  - object: '/products/stream/groups/*'
    actions: ['GET'] # Required for matching child group paths
  - object: '/m/:gid/system/projects/*'
    actions: ['*'] # Wildcard: all methods for matching project paths
```

**Path matching:** Declaring `/products/stream/groups` covers that exact collection path only. If your app reads individual groups, include `/products/stream/groups/*` or `/products/stream/groups/:gid`; otherwise group results can be empty.

**How it works:** When your app calls `fetch('/api/v1/system/lookups')`, the platform rewrites this to `/api/v1/a/{yourAppId}/system/lookups`, checks that `GET /system/lookups` is declared in your `policies.yml`, and grants access if the requesting user was shared the app by an admin.

**Live preview:** editing `config/policies.yml`, `config/proxies.yml`, `config/schedules.yml`, or `package.json` while running `npm run dev` reloads the app automatically so your changes take effect without a manual refresh.

### Authorize with policiesOnly

New apps use the recommended **`policiesOnly`** authorization mode, which Cribl shows as **Strict mode** on the app's **Permissions** settings tab: the app can call only the Cribl product API paths declared in `config/policies.yml`, and the signed-in user's own role permissions are not available to the app.

**What this means for you:** every Cribl product API path your app calls — frontend or backend — must have a matching entry in `config/policies.yml`. Write your app as if any undeclared path returns `403 Forbidden`, even when the signed-in user has that permission in their own role. A call that succeeds today only because of the user's own role is a bug that will surface as a `403`. Declare paths as you add API calls rather than discovering gaps later.

**Older apps** may still use the signed-in user's own permissions in addition to `policies.yml`. An admin can turn **Strict mode** on or off for an installed app from that **Permissions** tab, so if users report that an app lost access, check whether an admin turned Strict mode on. Write every new app against `policies.yml` alone, under `policiesOnly`.

## Backend Endpoints

Your app can ship server-side HTTP handlers that run on the Cribl platform, alongside (or instead of) the frontend. Declare them in `config/backend.yml`:

```yaml
# config/backend.yml
runtime: js
endpoints:
  - name: hello
    script: backend/hello.ts
    # timeout: 30   # optional execution timeout in seconds (1–900, default 30)
    # memory: 256   # optional memory ceiling in MB (1–1024, default 256)
```

Each `script` is an ESM module exporting an async `onRequest(request, context)` that returns a `Response`:

```ts
// backend/hello.ts
import { greeting } from './net.js';

export async function onRequest(request: Request, context: { appId: string }): Promise<Response> {
  const res = await fetch('/api/v1/system/info'); // Cribl API — must be granted in policies.yml
  const info = await res.json();
  return new Response(JSON.stringify({ message: greeting(context.appId), info }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
```

Write endpoints as modern ESM — npm dependencies and relative imports (`./net.js`) are welcome. `npm run build` runs **`apps build`**, which bundles each endpoint into one self-contained CommonJS file under `backend-build/`. This is required: the platform fuses each endpoint at deploy time and does **not** resolve npm packages or relative files itself, so an unbundled `import` would fail at invocation. `node:*` builtins are left external and are available at runtime. Each bundle must stay under 5 MB.

Endpoints are type-checked by `tsconfig.backend.json`, which `tsconfig.json` references — so `npm run build`'s `tsc -b` catches type errors in `backend/` before bundling. The bundle is always emitted as `.js` (a `backend/hello.ts` builds to `backend-build/backend/hello.js`) because it is generated CommonJS, not TypeScript; `apps package` rewrites the packed manifest's `script` to match. `backend-build/` is git-ignored build output — never edit it.

`apps build` loads each finished bundle to verify it really exports `onRequest`, which means your endpoint's **module top-level code runs during the build**. Keep top-level scope to declarations and imports; do the work that needs config, network, or secrets inside `onRequest`, not at module scope.

Inside a handler, `fetch()` reaches the Cribl API with relative paths (e.g. `/api/v1/system/info`) and any external domain declared in `proxies.yml`. Invoke a deployed endpoint at `/api/v1/a/{yourAppId}/endpoints/{name}`.

**Permissions are not declared in `backend.yml`** — it is compute-shape only. Cribl API access lives in `config/policies.yml` and external egress in `config/proxies.yml`; both apply app-wide, to the frontend and every backend endpoint alike. Grant a backend endpoint's Cribl API calls the same way you grant the frontend's.

**If your app is frontend-only, delete:**
- `config/backend.yml`
- `backend/*`
- `tsconfig.backend.json`, and its entry in root `tsconfig.json`'s `references`
- `config/schedules.yml` — schedules are only ever cron calls to a backend endpoint; with no backend the platform never reads this file

Leave the `apps build` step in `package.json` — it's a no-op without a manifest, and removing it breaks a backend added later.

### Scheduled Functions (schedules.yml)

Backend endpoints can also run on a cron, via the platform Schedule API. Schedules require a
backend — if your app is frontend-only, delete `config/schedules.yml` too. There is no `onSchedule`
handler and no `schedule:` field on an endpoint in `config/backend.yml` — a schedule is just an
automatic call to an endpoint you already declared there. The platform POSTs a JSON body to the
endpoint's `onRequest` at fire time, the same handler it uses for HTTP requests.

Three paths, do not mix them up:
- **Authoring / scaffold:** `config/schedules.yml` — same pattern as `config/policies.yml` and `config/proxies.yml`.
- **Pack `.tgz`:** `default/schedules.yml` (the packer copies `config/schedules.yml` here automatically).
- **Installed on the Leader:** `default/<appId>/schedules.yml`. This is the Leader's installed view — never write this path in your project.

Top-level keys in `config/schedules.yml` are schedule ids. Each record has `endpoint`, `cronSchedule`
(five-field UTC cron), and an optional `bodyExpression` (a JS expression evaluated at fire time; its
result is POSTed as the body). Do **not** nest an `id:` field inside a record — the top-level key is
the id. Up to 10 schedules per app.

```yaml
# config/schedules.yml
tick:
  endpoint: tick
  cronSchedule: '0 * * * *'
  # bodyExpression: '{ scheduleId, scheduledFor }'
```

**Do NOT:**
- Add an `onSchedule` handler — endpoints export only `onRequest`.
- Add `schedule:` (or cron) to an endpoint in `config/backend.yml` — it stays compute-shape only.
- Write `default/<appId>/schedules.yml` in your project — that path belongs to the installed app on the Leader.

## React Router

When using React Router, set the basename to `window.CRIBL_BASE_PATH`:

```jsx
<BrowserRouter basename={window.CRIBL_BASE_PATH}>
```

## Navigation

The platform synchronizes navigation between your app and the parent Cribl UI. If you use `history.pushState()` or `history.replaceState()`, the parent URL bar will update to reflect your app's current route. Navigation changes from the parent are also forwarded to your app as `popstate` events.

### Linking Out of Your App

Your app runs in a sandboxed iframe, so to leave the app, set `target="_top"` (current tab) or `target="_blank"` (new tab) explicitly.

**Recommended for internal navigation: use a client-side router** (React Router, Vue Router, TanStack Router, etc.) configured with `basename={window.CRIBL_BASE_PATH}`, and navigate with the router's `<Link>` (or equivalent). You get SPA-style transitions, automatic integration with the platform's URL sync, and no risk of the absolute-path pitfall in **Avoid** plain `<a>` tags.

| Intent | Markup |
|---|---|
| Stay inside your app (recommended) | `<Link to="/page">` from your router, with `basename={window.CRIBL_BASE_PATH}` |
| Leader UI, current tab | `<a href="/search/jobs/123" target="_top">` |
| Leader UI, new tab | `<a href="/search/jobs/123" target="_blank">` |
| External URL, current tab | `<a href="https://docs.cribl.io/..." target="_top">` |
| External URL, new tab | `<a href="https://docs.cribl.io/..." target="_blank">` |

**Live preview (`npm run dev`):** absolute paths resolve against your dev server, not the Leader UI, so `target="_top"` won't reach Cribl. Test those in installed mode.

## Theming (Light and Dark Mode)

The Cribl shell owns the theme — the user toggles light/dark in the Cribl account menu, and your app follows. **Do NOT build your own theme switcher, and do not persist a theme of your own.** Your app must work in both themes.

Your app runs in a cross-origin sandboxed iframe and cannot read the host's DOM, so the platform pushes the theme to you:

| Channel | What it is | When it arrives |
|---|---|---|
| `CRIBL_APP_LAYOUT` postMessage, `theme: 'light' \| 'dark'` | The source of truth. Theme your UI from this. | Shortly after your document loads, and again on every toggle |
| `prefers-color-scheme` inside your iframe | The host makes this track the **Cribl** theme instead of the OS. A first-paint hint only. | At first paint, before your JS runs |

### Apply the theme from `CRIBL_APP_LAYOUT`

`@capra/theme` puts the light tokens on `:root` and the dark overrides under a `.dark` class, so re-theming the whole app is a single class toggle. Install this once at startup, before you render:

```ts
// src/host-theme.ts
export type HostTheme = 'light' | 'dark';

/** Applies the Cribl shell's theme to this document. Returns a teardown fn. */
export function installThemeBridge(onTheme?: (theme: HostTheme) => void): () => void {
  const onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent) return; // any frame can post to yours
    const data = event.data as { type?: string; theme?: HostTheme } | null;
    if (data?.type !== 'CRIBL_APP_LAYOUT') return;
    if (data.theme !== 'light' && data.theme !== 'dark') return;
    document.body.classList.toggle('dark', data.theme === 'dark');
    onTheme?.(data.theme);
  };

  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}
```

Call `installThemeBridge()` from `src/main.tsx`, before `createRoot(...).render(...)`. Rules:

- Use `classList.toggle('dark', ...)` — never assign `className`, that wipes any other class on the element.
- Scope the class at `<body>` (or `<html>`): Capra portals overlays such as drawers and toasts outside your component tree, so a class on an inner wrapper leaves them light.
- Need the theme in React (an illustration, a chart palette, a canvas color)? Pass `onTheme` and keep it in state — do not read the class back out of the DOM.
- Libraries other than Capra (antd, MUI, a charting lib) do not see `.dark`. Hand them the theme yourself — e.g. antd's `ConfigProvider` dark algorithm.

### First paint

`CRIBL_APP_LAYOUT` cannot arrive before your first paint, so markup that renders before your JS — a loading skeleton in `index.html`, a splash background — has to guess. Key it off `@media (prefers-color-scheme: dark)`, which the host points at the Cribl theme by setting `color-scheme` on your iframe. Never theme components off it: it is a fallback only, it does not reflect a toggle, and Safari (WebKit) ignores the embedder's color scheme, so it can be wrong for a frame. Also add `:root { color-scheme: light dark; }` so browser-painted surfaces (scrollbars, native form controls) follow the shell.

### Make both themes work

- Every color comes from a design token, via the `token()` function in CSS — a hardcoded `#fff` or `#1a2532` is wrong in one of the two themes.
- Do not hand-write `.dark` rules to patch a token that looks off; pick the semantically correct token instead.
- Before calling a UI change done, toggle dark mode in the Cribl account menu with your app open and check both themes.

## Cribl Marketplace listing

- Root `README.md` is the customer-facing Marketplace overview. Write it in Markdown; raw HTML is ignored.
- Use `AGENTS.md` for developer guidance that should not appear in the Marketplace.
- `tags.product` accepts `stream`, `edge`, `search`, `lake`, and `insights`. It defaults to an empty array.

## UI/UX

Use the Capra design system for all UI code unless the user explicitly opts out.

Before writing any UI or page code, fetch <https://capra.cribl.io/llms.txt> and follow the absolute links it lists — first to the Page Templates index, then to the specific template page for what you're building. Do not skip this fetch: Page Templates define how pages should be structured, and generic React/frontend patterns are not a substitute for them. If more than one template could apply, ask the user which one to use.

**Best Practices**

- In CSS, always use design tokens when available. Always use the custom `token()` function to reference design tokens. Never use a CSS variable directly. Tokens are what make light and dark mode work — see **Theming**.
- React components, both from `@capra/core` and `@capra/icons`, should rarely have CSS classes applied. Adding margins or spacing should happen outside the component with wrappers.
- Don't write CSS selectors that depend on Capra component internals, classes, or HTML structure.
<!-- @cribl/apps:managed:end -->

## Search Splitter — project notes

Layout:

```text
shared/      Pure TypeScript used by the UI, the backend and the tests
  types.ts     Run / Chunk / Settings shapes (Run.v = RUN_SCHEMA_VERSION, see migrate.ts)
  ids.ts       the app's id prefixes; assertAppId guards every Stream write (create, change, delete)
  chunking.ts  window planning, launch order, auto-split
  query.ts     KQL builders (every user value is JSON-quoted or identifier-validated)
  api.ts       Cribl REST client; takes fetch + base URL so it runs in browser, backend and tests
  store.ts     KV layout (per-run keys, active markers, command queue, leases)
  engine.ts    facade: re-exports engine/* so imports never change
  engine/      the run state machine, idempotent per step: core (deps, log, helpers), step (stepRun),
               commands (applyCommand), chunks, cache, counts, exports, delivery, stream, alerts, late
  health.ts    ApiStats (calls/errors/throttles per area), waitingReason, nextHealth (KV health/engine)
  appLogs.ts   Logs page: KQL over cribl_internal_logs for this app, parseLogRow, runLogRows, mergeLogRows
  migrate.ts   migrateRun / canDrive: stored-run schema steps; a newer run is shown, never driven
  templates.ts saved run templates (KV templates/<id>), export/import JSON
  driver.ts    one engine pass over a run: commands -> step -> save
  validate.ts  coverage / truncation / dropped-event checks
backend/
  engine.ts    backend endpoint: cron tick (every minute) + UI kick + GET probe
  env.ts       API base path, per-tick call budget, tick duration
src/         React + Capra UI; src/lib/browserEngine.ts is the fallback engine
tests/       vitest; the in-memory Cribl (jobs, Lake, KV) is shared/fakeCribl.ts (re-exported by tests/fakeCribl.ts), also used by preview mode
```

Rules that keep the two engines safe:
- Only the engine that owns a run (`run.engine`) writes its document while it needs an engine (`needsEngine`). The UI queues
  commands (`cmd/<runId>/<id>`) for active runs and writes idle runs directly (`src/lib/actions.ts`).
- Every state transition in `shared/engine.ts` must tolerate being run twice (cron is at-least-once; the KV lease has no CAS).
- A Direct to Stream chunk whose launch was interrupted is never relaunched automatically (it may already have sent).
- Lake reads, the final send and every delivery batch always filter on the cache tags of the attempts that count (`cacheTagFilter`).
- Strict mode stays OFF: `package.json` → `cribl.appAuthMode: "legacy"`. `scripts/check-auth-mode.mjs` enforces it in `npm run build` and `npm test`. (The generic scaffold guidance above about `policiesOnly` does not apply to this app.)
- Every Cribl path the backend engine calls must still be in `config/policies.yml`: backend functions never impersonate the user. A server-side permission failure fails the chunk with the missing grant (`permissionFailure` in `shared/engine.ts`).
- Backend callbacks are limited to about 30/min per installation; `CALL_BUDGET_PER_TICK` is 25.
- Chunk suggestion lives in `shared/suggest.ts` (pure, tested in `tests/suggest.test.ts`).
- Lint is **oxlint** (`.oxlintrc.json`), not ESLint: typescript-eslint doesn't support TypeScript 7. `npm run check` = lint + typecheck + tests + `scripts/check-leaks.mjs`; CI (`.github/workflows/ci.yml`) runs it and packages. `release.yml` on a `v*` tag checks tag = package.json = README Version = a CHANGELOG section, packages, verifies (`scripts/verify-package.mjs`), writes the SHA-256, publishes the release, deletes older releases and tags, and pushes the unpacked package to search-splitter-app with the `APP_REPO_TOKEN` secret (skipped with a warning when unset).
- **Test guard.** `tests/fakeCribl.ts` records `GUARD_VIOLATIONS` (and answers 403) for any Destination create/change/delete outside `search_splitter_*`, any Source change other than turning `in_cribl_http` on, any routes PATCH that changes other Routes' content or order, and any app call to `/version/commit` or a deploy endpoint unless `cribl.userApproved` is set (the engine never commits or deploys; only StreamCommitDialog's press does, and tests set `userApproved` to play that press). To play the user committing and deploying in Stream, use `FakeCribl.userCommitAndDeploy(group, files?, message, deploy)` and `userDeploy(group, version)`, not a fetch; tests/streamRouting.test.ts's `setup().user()` and `until(..., autoUser)` wrap them. `tests/setup.ts` fails the test if any were recorded. Don't weaken it to make a test pass.
- **Live tests.** `tests/live/cribl.live.test.ts` (Search only) and `tests/live/stream.live.test.ts` run with `npm run test:live` (LIVE=1). The Stream file's read-only part logs the real shapes of version/status, version/files, Pipelines and Usage Groups. Its write part needs `LIVE_STREAM=1`: the app adds a Route to `devnull` on `LIVE_GROUP` (default `default`) and holds; the test plays the user and commits and deploys that group with the test's own credentials (POST /version/commit, PATCH /products/stream/groups/G/deploy), then lets the app clean up, commits and deploys again and checks the Routing table is unchanged. `LIVE_STREAM_LAKE=1` adds the Lake case and `LIVE_CLEANUP_LAKE=1` removes its dataset and Destination. Never run the write part without the user's go-ahead.
- Delivery `export` (`RunConfig.export`, kind `lake` | `search`) writes to a kept dataset. It reuses `run.cache` for the optional create and the tag count (`verifyExport` / `settleCount` in `shared/engine.ts`); send and cleanup are `skipped`. Like `direct`, an interrupted or timed-out export is never relaunched automatically (`writesAsItRuns`).
- Field profiling and the summarize builder are pure (`shared/schema.ts`). Dataset Intelligence is `/ai/settings/dataset-intelligence/:datasetId` (POST starts, 409 when running; GET status/content, 404 when none; DELETE removes).
- Lakehouse datasets have type `cribl_search` (legacy `cribl_local`); migration sources are `cribl_lake` and S3 types.
- `export` and `send` check Search runtime permissions, GET on `/m/default_search/search/srr/<name>` (`exportToLake`, `exportToSearchEngine`, `sendToCustomWorkerGroup`, `sendToUrl`). They are in `config/policies.yml` so the backend engine is not refused; `runtimeGrant` in `shared/engine.ts` names the missing one in the handoff message.
- Lakehouse targets: engines are `/m/default_search/search/local_search/engines` (`{id, tierSize, status}`; sizes `3xsmall`…`2xlarge` in `ENGINE_SIZES`). A Search dataset is POST `/m/default_search/search/datasets` `{id, provider: 'lakehouse', type: 'cribl_search', engine, retentionPeriod}`. `createExportDataset` requests a new engine once (`cache.engineRequestedAt`), polls it each pass until `ready` (fails on failed/terminated or after `ENGINE_READY_TIMEOUT_MS`), then creates the dataset; chunks wait.

- Commands are applied at most once (`run.appliedCommands`), and a `stop` older than `run.activatedAt` (set when a command makes an idle run active) is ignored, so a stop queued just as a run finished can't cancel it after a retry. Applying a command to an idle run in the UI also drops anything still queued for it.
- Export counts come from the `export` statistics events in the job's results (`parseExportStats`: sum of each worker's `eventsOut` deltas). Job `sendMetrics` describe `send` only and read 0 for export, so they are just a fallback.
- Cribl Search can't be framed, so search jobs open in `src/components/JobViewer.tsx` (context `useOpenJob`). Its searches refuse `export`/`send`; "Rerun read-only" strips those stages (`readOnlyQuery` in `shared/jobs.ts`); `$vt_results` is `dataset="$vt_results" jobId="…"` and only works on completed jobs.
- App searches outside runs go through `useBackgroundSearch` (`src/lib/backgroundSearch.ts`): the job is recorded at `jobs/<id>` (`RunStore.trackJob`) and is never canceled except by the user. Unmounting or timing out only stops waiting. `src/pages/JobsPage.tsx` lists, under Started in this app, every job Cribl tags with the app's `appId` among the newest `APP_JOBS_SCAN` (600) history jobs plus those recorded jobs (`appJobs` and `jobSource` in `shared/jobs.ts`; Owner and Started from for app-owned jobs come from the run that holds the job id, `jobRuns`/`jobOwner` in `shared/jobs.ts`, loaded by `src/lib/jobRuns.ts` and also used by Export results, since Cribl records the app, display name "unknown"; recorded jobs older than the scan resolved with `listJobs({ids})`, missing ones shown as expired; before 1.3.18 it listed only the recorded ones, so run chunks and estimates never showed), or the whole history (`GET …/search/jobs?output=short&sortExp=timeCreated&sortDir=desc&limit&offset`). Cribl's own "Send job to background" makes no API call; its UI just stops canceling on unmount.
- Deleting datasets: rules are pure in `shared/datasets.ts` (`deletability`). Lakehouse = DELETE `/m/default_search/search/datasets/:id`; Cribl Lake = DELETE `/products/lake/lakes/:lake/datasets/:id`. The UI requires typing the name (or DELETE). Never delete a dataset without that confirmation.
- Example searches for a run's destination are pure in `shared/examples.ts` (`runExamples`).
- Time tokens (1.3.28, shared/query.ts; tests/timeTokens.test.ts): `CriblApi.createJob` runs every query through `fillTimeTokens(query, earliest, latest)`, so `{{earliest}}`/`{{latest}}` (formats `:ms`, `:epoch`, `:epoch_ms`, `:date`; default ISO in UTC to the second) become that search's own window everywhere: chunks, Test query, estimates, counts, diagnose. Why: Generic HTTP API datasets (`api_http`) don't get the time picker's range in the outbound request (Cribl keeps earliest/latest reserved, SEARCH-15283), while the job's range still filters the returned `_time`, so fixed dates made Test query empty and every chunk fetch the same range. `httpTimeAdvice` (shown in New run only when a picked dataset is `api_http`; S3 and other federated datasets get nothing) offers `withTimeTokens` (Use time tokens). `checkQuery` errors on an unknown token. Relative times (`now`, `-24h`) are resolved with `searchTimeSeconds`. Verified live: a `print` of the tokens returned the job's window; in Chrome, NIST (`api_http`) with fixed dates → Use time tokens → Test query sent the first chunk's window. Not yet run against an API that filters on those arguments. The pure-KQL way also works (1.3.29, a user's working Exabeam query): `let startISO = strftime(earliestTime(), '%Y-%m-%dT%H:%M:%SZ');` before the dataset and `| where startTime == startISO`; checked live that `earliestTime()`/`latestTime()` return the job's window, also after previewQuery's stages and the results-limit prefix, and that withDatasets, chunkQuery, checkQuery and queryTips leave `let` lines alone. `usesSearchTime` makes httpTimeAdvice say it's handled.
- Dataset kinds (1.3.29, `shared/datasetKinds.ts`, tests/datasetKinds.test.ts): `datasetKind` names a dataset from its `type` (`KIND_BY_TYPE`, the 19 types seen live plus a few documented; unknown types are made readable, `api_x` → "X API"; no type = Federated), `datasetSource` adds `provider <id>` for `api_http`, `kindCounts` feeds the Datasets page pills (kinds present, most first). ExplorePage's `kindOf` wraps it; the Kind cell shows the provider under Generic HTTP rows; New run's picker description uses `datasetSource`.
- Generic HTTP providers (1.3.30, `shared/httpProvider.ts`, tests/httpProvider.test.ts): `CriblApi.httpProvider(id)` reads `GET /m/default_search/search/dataset-providers/:id` (policy added). `endpointParams` collects the `${x}` variables from the dataset's enabled endpoints and classes them start/end/reserved; `providerAdvice` returns a `fix` (`withTimeArgs`: `name='{{earliest|latest}}'` after the dataset term) when time args are missing. NewRunPage applies that fix by itself once per dataset (Undo in the Alert); `plan_run` does too, before measuring, and adds a warning. `run_search` attaches `httpAdvice` warnings. Helpers live in `shared/agent/httpCheck.ts`. A provider variable the query leaves unset fails the job; Cribl reports that only in `errorStateConfig.errors[].message` (not `completionInfo`), which `jobError` in shared/api.ts reads for `toJobInfo` and `jobFailureReason` and turns into "add x='…'" (1.3.32). Cribl stamps events without their own time with the window's latest minus 1 s (live, PoetryDB), so `stampedWithWindowEnd` allows 1 s. `RunConfig.sourceLimit` (API limit per call, HTTP only) drives `sourceCapped`, sizing `limitedBy: 'source'`, and a split only when `retrySafe`; no `searchCost` for HTTP sources.
- Migrate from Splunk (1.3.32, `shared/splunk.ts`, `src/components/SplunkPanel.tsx`, tests/splunk.test.ts): goal `splunk` (src/lib/templates.ts). `RunConfig.splunk = {mode: 'oneshot'|'paged', spl, dataset, statusDataset?, resultsDataset?, pageSize?, params?}`; the query is `splunkRunQuery` (NewRunPage makes the KQL box read-only while it applies). SPL gets `search` and `| eval _splunk_time=_time`; `cleanupStage` restores `_time` and drops `SPLUNK_INTERNAL_FIELDS`; `encodeSpl` encodes `% & + '`. Oneshot: sourceLimit 50,000, sizing and verify counts use Splunk's `| stats count` (`splunkSizeQuery`, `splunkCountQuery` via `chunkCountQuery` in countCheck.ts). Paged: `Chunk.splunk` phases job → wait → page… (`pagedSourceQuery`, used by `chunkSourceQuery` and `chunkQuery`; control phases have no delivery stages, `isSplunkControl`); `splunkControlDone`/`splunkPageDone` in engine/chunks.ts. Continuation launches don't add attempts/tries and keep the cacheTag (every page of a try shares it); a new try restarts at job, except a failed page after page 1 on a delivery that isn't `retrySafe` sets `splunk.retry` and reads the same page again (core.ts `failAttempt`). Wait polls every `SPLUNK_WAIT_MS` (10 s) up to `jobTimeoutMinutes`. Page size is capped by the row limit where it applies (`pageRowCap`, duplicated from limits.ts to avoid an import cycle; splunk.ts imports nothing from query.ts). `check.source` = Splunk's resultCount; short → `maybeTruncated`. Paged runs: no Recommended-chunks estimate, no late recount, Verify counts needs the status dataset (`splunkProblems`). Test query uses `testPaged`. Billy: `spec.splunk` (`configFromSpec`, plan_run), `check_http_dataset` says `splunk` when an endpoint `isSplunkUrl`. Archive (DDSS/SmartStore on S3) is a plain dataset query (`draftQuery`). New run's DraftPreview now renders below the step columns. Not run against a live Splunk; proven with FakeCribl (`JobPlan.rows`) and in Chrome with mocked datasets.
- Connect to Splunk (1.3.33, `shared/splunkSetup.ts`, tests/splunkSetup.test.ts): the panel (src/components/SplunkPanel.tsx) is Where (search head / S3 archive), 1. Connect, 2. What to copy, Advanced (oneshot vs paged, own datasets). Connect creates provider `search_splitter_splunk` (POST `/m/default_search/search/dataset-providers`, or PATCH `/…/:id` when it exists; `splunkProviderBody`: authenticationMethod none, paginationMethod none, five endpoints from `splunkEndpoints` with Cribl methods `GET`/`POST_BODY`, an Authorization header `Bearer <token>` or `Basic …`) and the missing datasets `search_splitter_splunk_<role>` (POST datasets, `{type: 'api_http', provider, enabledEndpoints: [role]}`), only after `confirmWarning` lists `describeConnect`. `CriblApi.saveHttpProvider`/`createHttpDataset` refuse ids not starting `search_splitter_`. Shapes from Cribl source (`EndpointMethod = GET|POST|POST_BODY`, PATCH partial-resource, secrets masked on read, so Change re-asks for the token); not run on a live workspace (a test create was refused by the session's permission check). The index list is the `indexes` endpoint (`/services/data/indexes?output_mode=json&count=0`, dataField entry) run as `INDEXES_QUERY`, read by `parseIndexes`; `splFromPicks` builds SPL; `indexSpan` feeds Use their full range (`onUseRange`). `SplunkDraft.connected` comes from the oneshot dataset existing; not connected → `draftToConfig` leaves datasets empty, so `splunkProblems` says connect. Billy: `spec.splunk` without `dataset` uses the connection (`connectedConfig`), else plan_run fails with "Connect to Splunk". Proven in Chrome with mocked Cribl and Splunk.
- Migrate from another tool (1.3.34, `shared/vendors.ts`, `src/components/VendorPanel.tsx`, `src/components/GoalTiles.tsx`, tests/vendors.test.ts): goals `exabeam|grafana|elastic|datadog|databricks|xsiam|api` (templates.ts, `migrate: true` with splunk; GoalTiles renders two RadioGroups, "Start from a goal" and "Migrate from another tool", on New run and Welcome's How it works via `FlowDemo goals`). Catalog: `Vendor {backends: Backend {host, auth, streams: Stream}}`; `providerId` = `search_splitter_<vendor>` (multi-backend `_<backend>`, custom `search_splitter_api_<slug>`), datasets `datasetIdFor(provider, stream)`. `vendorProviderBody`: paginationMethod none, auth none or login (Exabeam token, Sentinel AAD, custom OAuth), header values quoted with `jsString` (Cribl evaluates header values as JS; 1.3.33's Splunk headers were bare, fixed in splunkSetup.ts). Bodies follow Cribl's rule (tokens substituted as text, then the body is evaluated as JS): `JSON.stringify({...`${query}`...})` with `templateValue` escaping, form bodies as templates with percent-encoding; tests simulate that (`criblBody`). No in-provider pagination (cursor tokens are null on page 1): `Stream.limit` becomes `sourceLimit` and chunks that reach it are split. `vendorRunQuery` = `dataset=… query='…' <params> startTime=… endTime=…` + `transform` (`project-away` the token fields, `_time` from the event via `timeStage`, `where _vt < latestTime()` so inclusive ends don't duplicate). XSIAM XQL reuses the Splunk paged engine with `SplunkConfig.api='xsiam'` (`jobTool`, `readSid` reads `reply`, `readStatus` reads XSIAM statuses; one read per query, `XSIAM_LIMIT` 1000; chunks.ts splits during wait when `number_of_results > 1000`). `RunConfig.vendor`, `vendorProblems` in validateSetup, Billy `spec.vendor` (fails with "press Connect" when the dataset is missing). Not run against any real vendor; KQL pieces checked with read-only `print` in Cribl.
- Simple/Advanced query (1.3.35): New run's Search box shows `sourceQuery` (Splunk: `draftSpl`, typing sets `ownSpl`; vendors: `vendorDraft.query`) on Simple and the read-only KQL on Advanced; the panels no longer edit the query. `sourceQueryOf(config)` (shared/vendors.ts) gives the run page's Basic view (src/components/RunQuery.tsx). Test over: `shared/testWindow.ts` (tests/testWindow.test.ts); default `range` = the run's own earliest/latest (1.3.37): New run renders `rangePicker` (Start, End, quick ranges; one state with step 2) first in the wizard's step 1 Search panel, above Run name and the query (1.3.38). End takes `now` (`isNowText`/`parseEnd` in src/lib/format.ts, resolved to the current minute each render and fixed at Start). Goal/template pickers render only when `onFirst` (form view or wizard step 0). SplunkPanel's Show internal indexes defaults on. FieldsDrawer `sample` prop: built datasets are sampled through the run query over the test window (Splunk `oneshotQuery` with `| head 500`), not `dataset=… | limit 500`, which providers with required tokens refuse.
- Sign-ins (1.3.35–1.3.36): the app stores none. What the user types on Connect goes only into the Generic HTTP provider (Authorization header or login settings), which Cribl masks on read, so Change re-asks. The user won't keep credentials in the KV store or as separate secrets; don't add saved sign-ins back.
- Preview fills in (1.3.39): `FlowModel.sourceNote` and `pending` (shared/flowModel.ts). `flowSources(cfg)` (tests/flowSources.test.ts) names Splunk indexes from the SPL (`index=…`), XSIAM, or the vendor and stream, else the KQL datasets; `modelFromRun` uses it for migrations (the query's dataset is only the app's connection). New run keeps `reached` (furthest wizard step) and passes `previewPending` (flow steps whose `stepOfFlow` > reached, fresh wizard runs only) to DraftPreview; FlowDiagram draws those `.is-pending` (dashed, number badge, "Not chosen yet" plus the step), with no progress bar or live animation.
- Restore from DDAA, then copy (1.3.40, Splunk Cloud only; `shared/ddaa.ts`, `shared/engine/restore.ts`, `src/components/DdaaRestore.tsx`, `src/components/RestoreCard.tsx`, tests/ddaa.test.ts). SplunkPanel asks **Which Splunk?** (`SplunkDraft.deployment`, guessed by `isSplunkCloudHost`); Enterprise shows no DDAA at all and its provider gets no DDAA endpoints (`splunkEndpoints(host, ddaa)`, `splunkProviderBody(host, auth, ddaa)`, `connectionRoles(ddaa)`). `SplunkConfig.restore` (RestoreConfig: indexes, via app|splunk, requestedAt, baseline, pollMinutes, maxWaitHours, countDataset, statusDataset, clearDataset, email, restoreIds). The four DDAA endpoints (`ddaa_size`, `ddaa_restore`, `ddaa_status`, `ddaa_clear`, arguments index/startTime/endTime/email/restoreId) are UNVERIFIED guesses at Splunk Web's calls, all in `ddaaEndpoints()`; replace them there once someone captures Splunk Web's requests on a DDAA stack (the readers `readRestoreSize`/`readRestores` accept many shapes). `stepRun` holds a restore run before Stream routing and launches (`restoreHolding`, `stepRestore`): each check is one `| tstats count` through the oneshot dataset plus one status search per index; ready on Success for every index, or count > baseline and the same twice (`countSaysReady`); fails on Failed/Expired/Cleared or after maxWaitHours (Retry resets the wait). Ready queues a `restore_ready` alert (queueAlert override, no new AlertEvent). `restoreChores` logs the day-25 warning and the Clear reminder (also due on terminal runs). Commands `restoreReady`, `restoreFailed`, `clearRestore`. `RunSummary.restore` feeds `overlappingRestores` on New run.
- `RunStore.settings()` shares one read for 5 seconds (`SETTINGS_TTL_MS`), cleared by `saveSettings` (1.3.34; tests/store.settingsCache.test.ts). Steppers on New run sit in `.stepper-fit` (scrolls at 1024px); the Jobs table in `.table-scroll`.

- Ownership: the server-side engine's jobs are owned by the app (`user === appId`, `displayUsername` "unknown"); `toJobInfo().appOwned`. Core History's My History filters `user === <you>`, so those show only under All History. Browser-engine and in-app searches are owned by the user.
- Links into the Cribl UI go through `src/lib/criblLinks.ts` (absolute, from the origin of CRIBL_API_URL). A job's page is `/search/<jobId>`; History is `/search/history?scope=all-history&filter=…`. `useAppHref` in `src/App.tsx` passes absolute URLs through Capra's RouterProvider. Cribl pages send `X-Frame-Options: DENY`, so never iframe them.
- tee: `ExportTarget.tee` / `LakeCacheConfig.tee` (default on in the UI, missing = off for old runs). Tee'd export chunks count with `resultCount`, not export stats. A Lakehouse export with tee=true can be capped at max results per search (Cribl's Export.ts).
- Lake datasets are created with `searchConfig.searchVersion` (`ExportCreate.searchVersion`, `LakeCacheConfig.searchVersion`; UI default v2). Cribl answers 403 to v2 without an Enterprise license and Search v2. `lakeNameConflict` (shared/datasets.ts) refuses names being deleted or differing only in case; the engine checks it before every Lake create.

- Runs execute server-side only. New run has no engine choice and won't start without the backend; Settings has no engine field (`Settings.engine` is ignored). Permission refusals fail the chunk/step (`permissionFailure` → `failAttempt`, not retried); nothing sets `run.engine = 'browser'` any more. `src/lib/browserEngine.ts` only finishes older browser runs, which can be moved with Run on Cribl.

- App ID is `search-splitter` (was `search-chunker-2`; a new ID installs as a separate app with its own KV). `CACHE_DATASET_PREFIX` stays `SearchChunker2_Cache_` so old caches are still recognised. `npm run package` with no `--version` bumps the patch in package.json itself.

- New run: Recommended chunks (`autoSize`) is on for new runs and off for Run again. While on, a 1.5 s debounced effect re-measures on query/range change (`recommend()`, superseded estimates are canceled via `sizeGen`): a full `sizeQuery` count up to `FULL_COUNT_MAX_SECONDS` (1 day), else `SAMPLE_COUNT` (6) × `SAMPLE_SECONDS` (600) windows, 3 at a time, combined by `estimateFromSamples` (rate, peak, search cost). `suggestChunking` takes the largest NICE_SIZE meeting rows (only when `rowLimitApplies`), time (`TARGET_SEARCH_SECONDS` / (cost × `DEFAULT_WRITE_FACTOR`)), timeout and maxChunks; `chunkOptions` gives ±2 sizes with verdicts for the options table. Editing chunk size or unit turns auto off; parallel searches at a time does not. The write factor 2 is an assumption, not measured.
- Row limit semantics (`shared/limits.ts`, verified in Cribl source/e2e, not on a live org): `max_results_per_search` caps what a job keeps; `export to lake` writes every event (tee or not) → `countIsMinimum`, never `maybeTruncated`; Lakehouse `export to search` with tee adds `LIMIT` → truncated; `send` is treated as capped (unconfirmed). Auto-split is Search only. New run turns tee off by itself when chunks exceed half the limit (until the user touches tee).
- Pause/resume: commands `pause` (running → `paused`, `pausedAt`) and `resume`. A paused run still polls in-flight chunks but launches nothing; `needsEngine` keeps it active only while chunks are running/launching.
- Several datasets: `withDatasets(query, ids)` / `datasetsInQuery` in shared/query.ts write `(dataset="a" or dataset="b")` (syntax confirmed in Cribl Search source). New run's Datasets picker is a multiple SelectField; FieldsDrawer uses the first dataset.
- Query tips: `queryTips` in shared/optimize.ts (pure; `splitPipes` respects quotes/brackets). Rules come from docs.cribl.io/search/optimize-searches/ plus internal Search guidance (`has` vs `contains`). A tip's `fix` is offered only when the rewrite is mechanical; set `changesMatches` when it can alter what matches.
- Ask Billy in New run (src/components/BillyDrawer.tsx, shared/billy.ts; the menu's Ask Billy is AssistantDrawer, see AI tools): `/ai/q/kql` {messages, datasets:[{id}], fieldDescriptions, currentKqlQuery} -> {kql}; chat `POST /ai/q/agents/cribl_copilot` {messages, sessionId, turnId, stream:false, tools:[]} -> {role, content}, falling back to `search_agent` on 404/400. Header `x-context` = base64 {uiMode:'search', app:{id}}. Confirmed in Cribl source (AiProxy, agents registry, tests), not on a live org. The briefing is folded into the first user message; settings come back in a ```json block (`parseRecommendation`) and are applied only on click. Granted in policies.yml.
- Table filter/sort: `useTableView` / `filterAndSort` in src/lib/tableView.ts with `TableFilterBar` (Capra FilterToolbar needs controlled selection, which these tables don't have). Capra Table sorts nothing itself: pass `allowsSorting` on columns plus `sortDescriptor`/`onSortChange`. A `renderActionColumn` must return an element for every row (null breaks the table: "Cell count must match column count").
- Schedules (`shared/schedules.ts`, `shared/scheduler.ts`, page `/schedules`): KV `schedules/doc/<id>` plus marker `schedules/next/<id>/<epoch s>`. `fireDueSchedules` runs at the top of every backend tick (before the idle return), takes lease `schedule-<id>`, re-reads the doc, saves the run with deterministic id `scheduledRunId(id, at)` unless it exists, then advances `nextAt` (repeat) or turns off (once). Repeat window = [at − period − lag, at − lag), so runs are back to back; missed periods catch up one per tick. A start that fails `validateSchedule` turns the schedule off with `lastError`. No editing: "Open in New run" + save a new one.

- Help: `src/pages/DocsPage.tsx` (route `/docs`, menu "Help") is the in-app manual with a Capra TableOfContents; it scrolls to `location.hash` itself because the router doesn't. The start page is `src/pages/WelcomePage.tsx` (route `/welcome`, menu "Welcome"): copy in `src/lib/welcome.ts` (plain data, tested in `tests/help.test.ts`), interactive demo `FlowDemo` (see Flow diagrams below). `useWelcomeOnStart()` in App decides once per app load (module flag `decided`; never put `navigate` in its effect deps, because React Router returns a new `navigate` on every location change, which re-ran the redirect and trapped users on Welcome in 1.0.5) and redirects `/` with `startRedirect(prefs, startPath, currentPath)` (shared/store.ts, 1.3.41), only while the user is still on `/`: to `/welcome` on first start (`welcomeSeen` unset) or with `welcomeAtStart`, otherwise to `/runs/new` (also when prefs can't be read). Welcome is the first menu item, above Runs. Prefs are saved per user at KV `prefs/<user id>` (`RunStore.userPrefs`, `currentUserKey()` in `src/lib/env.ts`). Deep links are never redirected. The tour is `src/components/Tour.tsx` (`TourProvider`, `useTour().open`, menu "Tour"); it no longer opens by itself. Keep `TOUR_STEPS`, the welcome copy and the diagram in step with the UI.
- New run time range: the default and the day-or-longer quick ranges end on `floorToHour(now, tz)` (`src/lib/format.ts`), so both ends sit on the hour in the chosen zone; `quickRange` ends ranges under a day (Last 5 / 15 minutes, hour, 4 hours) at the current minute. The run's `concurrency` is shown as "Parallel searches at a time" everywhere (renamed from "Chunks at a time" in 1.3.12; the field name is unchanged). Grid columns (`.span-*`) have `min-width: 0` and wide tables sit in `.table-scroll`, so a table scrolls in its column instead of running under the next one. Fields drawer: rows that grow the list go through `grow`, which calls `withTimeFirst` (shared/schema.ts) so the first chosen fields bring `_time` first; don't add rows with `setMaps` directly.
- `src/components/HelpTip.tsx` is the circled "?" tip (react-aria TooltipTrigger with a 100 ms delay, styled like Capra's Tooltip with tokens in App.css `.help-tip*`), because Capra's Tooltip has a fixed 500 ms delay. Use `HelpHeading` for section headings, `WithHelp` beside card titles, and `Metric`'s `help` prop. Tips are text only.

Commands: `npm test`, `npm run typecheck`, `npm run build`, `npm run package -- --version X.Y.Z`.
- Estimate box (`EstimateSummary` in NewRunPage): describes the *selected* size via `evaluateChunkSize` / `describeChunkSize` (shared/suggest.ts, also used by `chunkOptions`), not only the recommendation. `fmtEstimate` says "1 second"; sizes read "10-minute chunks" (`sizeAdjective`).
- Dataset suffix: `ExportCreate.suffix` (UI default on) + `baseId`. `withDatasetSuffix` in shared/runs.ts is applied inside `createRun`, so New run, Run again and schedules all stamp `_YYYYmmddHH` (UTC, creation hour) from `baseId ?? datasetId`, never twice. Only new datasets (`export.create`) are stamped.
- Event tags (shared/tags.ts, src/components/EventTagsPanel.tsx): `RunConfig.tags {field, templates, values}`; `createRun` resolves tokens ({YYmmddHH}, {YYYYmmddHH}, {YYYYmmdd}, {run}, UTC) into `values`; chunks add `| extend <field>=pack_array(...)` after extra fields. `pack_array` confirmed in Cribl source, not on a live org.
- Results limit (shared/usageGroups.ts, src/components/ResultsLimitPanel.tsx): GET `/m/default_search/search/usage-groups`; PATCH `/…/usage-groups/:id` takes the whole group (`withResultsLimit` sends everything back, minus `usersCount`). Effective = app's group (`groupFor([appId])`, else `default`) capped by `system`; a group with no rule falls back to system's (assumption). `RunConfig.maxResults` prefixes chunks with `set max_results_per_search=N; ` (Search Admin only can raise). Row limit follows the effective limit until touched. Confirmed in Cribl source/docs, not on a live org; which group the app identity lands in is unverified.
- Fields panel (FieldsDrawer, shared/schema.ts): rows are `FieldMap {out, from: {dataset: source}}`. `withFieldMaps` writes `| extend out=case(dataset=="a", src, …, dynamic(null)) | project …` (plain project for same-name-everywhere; `extend new=old` for one dataset or after summarize/project, `losesDatasetField`). `fieldMapsFromQuery` reads it back (also the older iff form; a user's own extend is left alone). `suggestMappings` pairs fields by `fieldMeaning` (src/source, dst/dest, ip/addr, user/username…). `case`, `iff`, `dynamic(null)` seen in Cribl source, not run on a live org; relies on events carrying `dataset`.
- Re-planning only touches unstarted chunks (`isUnstarted`: pending, 0 attempts, no job ids). `resize` (paused runs only for the size; concurrency any time) and adaptive sizing (`adaptChunks`, needs `config.adaptive`) both rely on that, so they are safe for every delivery. The timeout split in `pollChunks` is Search only (writing deliveries may already have delivered part of the chunk).
- `run.throttle.limit` caps launches below `config.concurrency` after a 429/503 and rises by one every `THROTTLE_RECOVER_MS`; it is deleted when it reaches the setting.
- Coordinator safeguards live in `shared/flow.ts` (pure) and are off for runs without the config fields, so older runs keep their behaviour. `tuneFlow` (`config.tuneConcurrency`, state in `run.flow`) is called from `launchChunks`; the launch limit is min(concurrency, throttle.limit, flow.limit). It measures events from *finished* chunks (`movedEvents`) over `flowWindowMs`, not live metrics, so it is unit-consistent. `config.launchGapSeconds` + `run.lastLaunchAt` allow one launch per gap. Stall detection (`config.stallMinutes`) reads `api.jobProgress` (job `/metrics`) at most every `PROGRESS_SAMPLE_MS` per running chunk, only when the status is `running`; `handleStall` in engine.ts cancels, then retries only if `retrySafe(run)` or a direct send reported `eventsOut` 0, and splits on the second stall. Keep these calls inside the 25-call tick budget (`canSpend`). Diagnose slowness (`src/components/DiagnoseModal.tsx`) runs `diagnosisQuery` in the browser and saves `diag/<runId>` (`RunStore.saveDiagnosis`; `deleteRun` removes it). Query tips `send-centralized` and `export-coordinator` are in shared/optimize.ts (`centralizingStages`).
- Recommended approach: `approachAdvice` (shared/advice.ts, pure) feeds New run's `ApproachAdvice` card (src/components/newrun/ApproachAdvice.tsx) and plan_run's `recommendedApproach`. Rule: never apply a recommendation without the user choosing it (button in New run, explicit agreement for Billy/agent); "Keep my choice" is form state only and the Start summary repeats the recommendation. Keep the why/gains/costs text honest about what the user gives up.
- Split parts: `run.after` = previous part's id. `driveRun` doesn't step a part until the previous one is no longer active (any outcome); a stop command still applies. `startPartRuns` saves later parts first.
- Finish alerts run inside `stepRun` the step a run becomes terminal (`raiseAlert`, once, `run.alerted`). New runs alert through notification targets (see Alerts to Cribl notification targets below). The old Stream alert, `alertQuery` = `print ... | send`, is still sent for older runs with `alert.send`; New run no longer offers it.
- Usage Group changes write `audit/<id>` (`shared/audit.ts`). Undo restores only `rules.maxResultsPerSearch`, and only when the current limit still equals the change's `after` (`undoCheck`).
- `.show objects(...)` is run alongside the estimate (`shared/objects.ts`); it lists objects and sizes without reading data. Lakehouse datasets return `success == false` and are dropped. Unverified on a live org.
- Version restarted at 1.0.0 (December 2026). Older 2.2.x history references in docs were reworded to "older builds".
- `RunConfig.targetEvents`: chunks sized by events per search (`sizeForEvents` from the estimate's rate in New run; `observedRate` of finished chunks in ResizeModal). Recorded on resize; `adaptChunks` also halves unstarted chunks expected over 1.5× it. There is no built-in event cap: users add `| limit` to the query themselves.
- AI tools (`shared/agent/`): one catalog `AGENT_TOOLS` in tools.ts, used by Ask Billy (`src/components/AssistantDrawer.tsx`, browser context from `toolContext()` in src/lib/actions.ts) and the `agent` backend endpoint (`backend/agent.ts`, GET catalog in MCP shape, POST `{tool, args, confirm}`).
  - Write tools return `needs_confirmation` until `confirm: true`. No delete or Usage Group tools, on purpose.
  - Run specs go through `configFromSpec` (spec.ts), whose defaults must match New run's.
  - Starts and commands go through `shared/commands.ts` (`saveNewRun`, `issueCommand`), shared with src/lib/actions.ts.
  - Ask Billy (1.3.26) runs through `AgentLoop` (shared/agent/loop.ts, pure). The app runs the loop, not the model. Transports:
    - `CriblCopilotTransport`: native tools on `POST /ai/q/agents/cribl_copilot` with `stream: true` and `tools: nativeTools()` (`{id, description, schema}`). The NDJSON is read by `TurnReader` (native.ts).
    - `TextProtocolTransport`: the older trailing ```tool block (`parseToolCall`, protocol.ts).
    - `FallbackTransport`: native first. On 400/404 it uses the text protocol for the rest of the session.
  - Billy's stream (recorded in tests/fixtures/billy-*.ndjson):
    - Text arrives as `{name:'agent:cribl_copilot', role:'assistant', content}` deltas. A page tool call is `{content:null, tool_calls:[{id, function:{name, arguments}}]}`.
    - Billy's own tools (kql-agent, search_docs) show up as tool_calls too. They are answered inside the same stream by a `{role:'tool', tool_call_id}` line, so `TurnReader` runs only the calls left unanswered that name one of our tools.
    - Loading notices are `{notificationMessageType:'loadingMessage', content:[...]}`. Cribl cuts every tool result except the last to 8,000 characters (`NATIVE_RESULT_CHARS` 7500).
  - Approvals:
    - `nativeTools()` has no `confirm`, and the loop strips any `confirm` the model sends (callTool would otherwise honour `args.confirm`).
    - A write tool is called with confirm false. `needs_confirmation` becomes `loop.pending` (an `Approval` with `key` = call id + `argsKey`), and `decide(key, approve)` runs exactly those stored args with confirm true.
    - One change per turn: other writes in the same turn get "one change at a time". A new user message settles an open card as "nothing changed".
    - Read-only calls in one turn run in parallel. `MAX_AGENT_STEPS` is 12. `stop()` answers unanswered calls, so the conversation stays valid.
  - planId:
    - With `ToolContext.plans` (the drawer keeps one Map per conversation), plan_run stores the spec and returns `startRunArgs: {planId, events, bytes}`.
    - start_run, create_schedule and update_schedule take `planId` (`withPlan`). nativeTools drops `spec` from those three, so the catalog went from 72 KB to 28 KB.
    - The agent endpoint has no plans map; it still takes `spec` and answers planId with an error.
  - start_run checks cost approval (`approve: true`) before the confirmation card, so a card never fails afterwards for want of it.
  - Page context: `pageContext(pathname, pageNote())` (context.ts, src/lib/pageNote.ts; New run sets its draft with `usePageNote`) goes with each user message as `(App context: …)`.
  - `toolLinks` gives the Open links under tool steps and done cards.
  - `ReplyText` renders Billy's Markdown through `src/lib/miniMarkdown.ts`: React elements only, never HTML, and https links only.
  - Tests:
    - tests/agentLoop.test.ts: recorded playback, the loop on FakeCribl tools, and the safety cases (no self-approval, args-bound cards, one change at a time, injected instructions, the text fallback).
    - `npm run eval:billy` (tests/live/billy.live.test.ts, LIVE=1): real cribl_copilot with real tools on a seeded FakeCribl store, so the workspace never changes.
  - The skill source is `skills/search-splitter/SKILL.md`. DocsPage imports it `?raw`, and `public/search-splitter-skill.md` must stay identical (tested). Keep it generic: no org IDs or names.
  - Phase 2 tools (1.3.27) are in `shared/agent/opsTools.ts` (`OPS_TOOLS`, spread into AGENT_TOOLS after `run_again`, which stays in tools.ts because it uses `planFromTemplate`). The shared helpers (ok, fail, confirmFirst, loadRun, …) are in `shared/agent/kit.ts`; opsTools imports only types from tools.ts, so there is no runtime import cycle.
    - Run tools: get_chunk, get_run_logs (paged with `before`), validate_run; writes rerun_chunks (`rerunAdvice` text on the card), refresh_counts, stream_cleanup (cleanupStream or checkCleanup command).
    - Search job tools: list_search_jobs (app scope as the Jobs page, `appJobs` with `ToolContext.appId`), get_search_job, get_job_results (≤50 rows), run_search (`readOnlyQuery`; refused on the backend, which has a 20-call budget), cancel_search_job.
    - search_logs: cribl_internal_logs in the browser only, plus run logs. get_health reads `health/engine`. get_activity: a finished run's time is `finishedAt ?? updatedAt`.
    - Results with Cribl text carry `note: UNTRUSTED`.
    - The drawer stores `UserPrefs.billySeenAt` and offers "What happened since your last visit" after 30 minutes away.
    - Tests: tests/opsTools.test.ts. FakeCribl's job detail now returns query, status, user and appId.
  - Verified live (1.3.26, eval:billy 5/5, 4 to 9 s per prompt): native tool chains, approvals and planId starts. 1.3.27: eval:billy 11/11 (activity digest, run logs, real Search history, a real quick search at about 20 s, health, re-run behind the card). Also checked in Chrome: the drawer against live Billy (cards, Approve, Markdown, links). Unverified: calling the endpoint with an external API token; the drawer inside Cribl's App Platform frame.
- Engine sizing (`shared/engineSizing.ts`): `ENGINE_GB_PER_DAY` must match `ENGINE_SIZE_INFO`. `recommendEngineSize` takes the run's bytes over its expected duration (else its range) plus ongoing GB a day, with 25% headroom. It is shown by `EngineSizingGuide` in LakehouseTarget and `CreateEngineModal` (Explore page → New engine), and offered as the `engine_sizing_guide` / `create_engine` tools.
- Robustness (1.0.0 audit): `Chunk.tries` counts launches over a chunk's life (never reset by Retry), and Lake/export tags use it, so a tag is never reused. `retrySafe(run)`: an ambiguous failure (poll 404, repeated status errors, a 5xx/network error creating the job, a failed job) is retried automatically only for search, lake and tagged exports; a failed direct job is retried only if its send metrics show nothing delivered. A cancel that Cribl answers "Search queue limit reached" is throttling (`isQueueFull`, attempt given back). `cancelJob` returns false on failure; failed cancels go to `run.pendingCancels` and are retried every step (`needsEngine` stays true). Retry-After is honoured. Create steps retry 429/5xx/network for `CREATE_RETRY_MS`. Commands are removed only after the run is saved (`peekCommands`/`ackCommands`). `saveRun` writes the active marker first and deletes it last; `saveSchedule` writes the new marker first. A second Send while one is under way is ignored. Lake verify won't settle below what each chunk's export reported writing (`writtenCount`) and never auto-sends an empty cache. The backend tick rotates which run it drives first. The agent endpoint has a hard 20-call budget.
- Staggering (`shared/stagger.ts`): `Run.startAt` (no launch before it; `waitingToStart`), `linkRuns` for parts (sequential = `after`, staggered = `startAt` steps, parallel), `applyStart` for one run, `Schedule.jitterMinutes` (stable FNV offset per schedule and start; the window doesn't move). `startAdvice` compares active + new searches with the Usage Group's numeric `maxConcurrentAdhocSearchesPerUser`/`maxConcurrentSearches` (percent values are skipped) or Settings' max concurrency.
- Verify counts (`RunConfig.verifyCounts`, `shared/countCheck.ts`, `checkCounts` in engine.ts): every place a run would finish goes through `finalize()`, which first sets `run.countCheck` and counts `<query> | summarize n=count()` per completed chunk window, the run's concurrency at a time (3 tries each), then compares with `deliveredCount` and applies `countCheck.then`. Lake checks before Send; a mismatch blocks auto-send.
- Alerts to Cribl notification targets (`RunAlert.notify`, `shared/notify.ts`, `notifyTargets` in engine.ts): Cribl has no send-to-target API, and Search notifications fire only from scheduled saved searches (SavedQueries.ts, NotificationTargetTypes.ts in Cribl source). Since 1.3.9, `queueAlert` (engine/alerts.ts) makes `alertId(runId, now)`, writes `print ..., alert_id="<alert>" | export to lake search_splitter_alerts` first, then POSTs one saved search per alert, `search_splitter_alert_<alert>` (`alertSavedSearch`: `where alert_id == "<alert>"` over [-1h, now), `onceCron(alertFireAt(now))` = the first whole UTC minute at least `ALERT_LEAD_MS` (60 s) later), and one notification per target, `search_splitter_alert_<alert>__<key>_notify` (condition search, resultsCount > 0; email targets carry `targetConfigs[].conf.emailRecipient`; recipients are part of the key). 409s count as done, so a repeat is safe. `schedule.jitterPercent: 0` is required: Cribl's default jitter is 20% of the schedule interval capped at 1 hour, which for a once-a-year cron is the full hour (relative times use the scheduled time, not the jittered start; Cribl docs Scheduled searches > Jitter). The 1.3.5–1.3.8 design (one search per target, `*/5` over [-10m, -5m)) took 6–10 minutes; Cribl started those 1–48 s after each mark (its jitter). New events have no `notify` field, so leftover per-target searches find nothing; the idle cleanup deletes them (no marker). `targetOfChannel` reads the target from either channel form. A search made by Send test alert in the browser is owned by that user, so the backend's DELETE gets 403 (seen live): the cleanup writes `alertforeign/<id>` and skips it from then on (`ALERT_CLEANUP_MIN_CALLS` is 3 for that list), Health shows `appCantDelete` with Delete, and `deleteAlertSearch` removes the record. No PATCH any more (grant removed). `alert.send` (Stream) is kept for old runs only. Live (1.3.5): the alert search runs and Cribl fires `<id>_notify` (notifications.log); every notification is also copied to System Messages (`system_notifications`, type `bulletin_message`, selectable since 1.3.5). `{{searchResultsUrl}}` opened "Pack … not found" for app-owned saved searches, so ALERT_MESSAGE no longer uses it. Email delivery is outside the workspace: Send test email (POST `/notification-targets/:id/test {testEmails}`, smtp only, 400 with Cribl's error) is the only delivery check. The func:clone "Parsing of value expression failed" warning on email notifications is Cribl's, benign.
- Email delivery (checked live 2026-12-07): Send test email (POST /notification-targets/<id>/test, `{ testEmails: "a,b" }`) is synchronous: the Notifications Service sends through the SMTP target at once and answers 400 with the SMTP error, 405 for a non-email target, 200 when the relay accepted it. `system_email` mail (SendGrid, `do-not-reply@<workspace>-<org>.criblcloud.email`) did arrive but Gmail filed it in Spam; Glean's Gmail search doesn't index Spam. `EMAIL_SPAM_TIP` (shared/notify.ts) is shown under email recipients and after every test; keep the spam advice in Help and README.
- Layout (src/App.css): the document scrolls, not `.main`. `.shell` has `min-block-size: 100vh` and the menu sits in a sticky `.shell-nav` wrapper (100vh). Don't pin html/body/#root to `height: 100%` again: that clipped everything below the iframe's height.
- New notification targets (`shared/notifyTargets.ts`, `src/components/CreateTargetModal.tsx`, tool `create_notification_target`): POST `/notification-targets` with only the fields for the type (RestNotificationTargetSchema). Review step lists `describeTargetForm` (URLs redacted to the host, keys never shown). SNS `topicArn`/`messageGroupId` are JS expressions in Cribl, so non-ARN values are quoted. Webhook auth and SNS credential field names are Cribl's common names, not read from source. No edit or delete, on purpose.
- Saved-search names must match `^[a-zA-Z0-9 _-]+$` (max 256), confirmed by a live HTTP 400: `alertSavedSearchName` never puts recipients or punctuation in the name.
- **Several destinations (Lake cache).** `RunConfig.lake.destinations` (shared/deliver.ts) replaces `RunConfig.send` for new Lake cache runs; older runs keep one send (`runDestinations` maps them). After verify, `deliverAll` in shared/engine.ts plans `cache.deliveries` (batches of ≤24 chunks / ~5M events × each destination), creates any new Lake dataset or Lakehouse dataset before its first batch (a new engine is requested at run start by `requestDestinationEngines`, then `lakehouseEngineReady` waits for Ready, up to an hour from the request; `cache.destEngines` keeps its status), and runs at most `concurrency` delivery searches. Never auto-retry a delivery batch: it may have delivered part of its events. The `send` command (Deliver again) resets only failed batches; tagged dataset destinations get a new `sc_try` per attempt (`deliveryTag`), old ones kept in `oldTags`. The cache is deleted only when every batch completed. `deliveryTarget` joins destination keys with `TARGET_SEP` so overlap checks match any shared destination.
- **LakehouseTarget handlers call several setters in a row** (switching mode clears the dataset and engine too). When mapping them onto one object (DestinationsPanel), each setter must build on the previous one's result, or the last call wins.

- **Flow diagrams (1.1.0–1.2.0).** One model, `shared/flowModel.ts` (pure, tested in `tests/flowModel.test.ts`): `modelFromRun(run, flowLabels(config))` gives the six steps (data, plan, run, check, deliver, notify) with state, progress and detail, the chunk grid (`chunkCells`, at most `MAX_CELLS` squares, grouped in its worst state), example rows, the check (cache / verify / tags / chunk), destinations, and the Notify box text (`notifyLine` from `notifyPhrase` per target, cut to one line by `fitNotifyLine` with "+N more"; `notifyAll` is the hover title). Previews and demos never call Cribl: `simulatedRun(config, t)` makes a pretend Run at t in 0..1 (phases in `SIM`), so the Welcome demo (`demoModel`, `demoConfig`, made-up datasets), Help and New run's preview animate exactly the way a live run is drawn.
- Delivery explanations (1.3.12): `shared/deliveryGuide.ts` (`DELIVERY_GUIDE`, `DELIVERY_ORDER`) is the one text for each method: bestFor, what, why, watch, after. `src/components/DeliveryExplainer.tsx` renders it (Card) and `DeliveryTiles` (RadioGroup of RadioTile) is Welcome's method picker. Capra limits ToggleButtonGroup to 2–4 short choices, so the 5 methods and 6 goals use RadioTile. New run's goals track `goalId` (Summarize and Search a long range share `search`, which made both look selected); `goal` is cleared when the delivery no longer matches. Help shows the explainer above each method's diagram. Keep the guide's facts in step with the README when a delivery changes.
  - `src/components/flow/FlowDiagram.tsx` draws a model as one SVG (viewBox 1140 wide; `.flow-*` and per-step `.fs-<step>` token classes in App.css: data info, plan highlight, run accent, check brand, deliver success, notify warning). Steps are buttons when `onSelect` is passed; `showSteps` adds Capra Progress bars per step. Box contents come from a plain function `frame()`, not an inner component, because an inner component remounts on every tick and restarts the CSS animations.
  - `useFlowClock` ticks only while the element is on screen and the tab is visible, and starts paused with reduced motion (CSS also stops every animation then).
  - `FlowDemo` (Welcome with `controls`, Help per method with `fixed`), `DraftPreview` (New run; memoized on `JSON.stringify(config)` and owns its clock, so the form doesn't re-render per frame; plans over 20,000 chunks are previewed from their first part), `LiveFlow` (run page; step click opens the Chunks, Validation, Activity or Results tab), `ConceptDiagrams` (Help: coordinator funnel, recovery, tuning).
- **New run wizard.** `view` is `'wizard'` (default) or `'form'`; both render the same JSX blocks defined just before the page's return (`searchPanel`, `timeA`, `runControls`, `timeB`, `deliveryPanel`, `tagsPanel`, `alertPanel`, `verifyControl`, `limitsPanel`), so there is one draft and one set of rules. Form order is unchanged. Wizard steps (1.3.41, `SetupStep` 0–3, `SETUP_STEPS`): 0 Data (searchPanel; with Splunk it renders inside SplunkPanel as `children`, so the step is one card), 1 Chunks and timing (`rangeLine` with Change, timeA/timeB, runControls, limits), 2 Delivery and checks (delivery, verify; `eventTimePanel` only when `showEventTime`, else under the Advanced Collapse with tags), 3 Notify and review (review list, Start/Schedule with `id="start-run"`). A picked goal folds the tiles to one line (`goalPicked && !goalOpen`), the delivery folds to one line while the goal chose it (`deliveryOpen`), and Splunk's connection folds once connected (`setupFolded` in SplunkPanel) with the SPL as a line plus Edit SPL (`splEdit`). Templates are offered under the goals (Start from a template, Manage templates → /templates); the menu has no Templates item, and Search jobs and Logs are one item, Jobs and logs (`src/components/JobsLogsTabs.tsx`). Diagrams (DraftPreview, LiveFlow) start open since 1.3.44 (the user asked; they started folded before): `usePanelView(key, size, defaultCollapsed)`, and a saved fold per user wins. The run page's Chunks tab folds to one line when every chunk is done. The Summary card's Start buttons show only in the form view; Ctrl+Enter works on the last wizard step. `verifyControl` renders inside the limits panel only in the form view. Add new controls to a block, not to one view.
- Releases: each version gets a GitHub Release `vX.Y.Z` with `search-splitter-X.Y.Z.tgz` and its `.sha256` attached, and older releases and their tags are deleted. From 1.3.5 the Release workflow does this on a pushed tag (README, Releasing). Before packaging, update the Import from URL link in README's **Install** section (`releases/download/vX.Y.Z/search-splitter-X.Y.Z.tgz`) along with the Version row. Import from Git does not use releases: it clones a ref, and `main` holds source, not the packaged app.
- Stream routing (1.3.0, `shared/streamRouting.ts`): `SendTarget.routing` is `route` or `manual`. `route` makes `plannedSetups` records on the run (`run.streamSetup`). `setupStreamRouting` in `shared/engine.ts` runs before any chunk or delivery sends:
  1. Check `in_cribl_http`.
  2. Check the outputs and the Route's Pipeline (`passthru` unless chosen).
  3. Warn (never refuse) if `version/status` shows the files already pending: the user's commit will include those edits.
  4. Set `written`, then checkpoint.
  5. Add the Lake datasets and Destinations, the Output Router (more than one output) and the Route at index 0.
  6. The engine never commits or deploys (1.3.7; since 1.3.17 only `shared/streamCommit.ts` does, on a person's press after review, see below). `toCommit` = `pendingConflicts(versionStatus, configFiles(...))`. If empty (already committed by hand), `ready` at once with a warning. Otherwise `awaiting: 'commit'`, `commitFiles = toCommit`, an "On hold: …" warn log, and `checkAwaiting` polls (below).
- `cleanupStreamRouting` runs on TERMINAL runs, and `needsEngine` keeps them active while a cleanup is pending. Remove mode deletes the Route, the Output Router and each `createdOutputs` Lake Destination unless `outputUsed` (a Route's `output` or another output's JSON names it); deleted ids go in `removedOutputs`. Datasets and the turned-on Source stay. It never commits: it sets `cleanupUncommitted` and `commitFiles`, and the run page (StreamRoutingCard alert, RunProgressDialog `stream-cleanup-commit` for `CLEANUP_NOTICE_MS` after `finishedAt`) asks the user to commit and deploy. `reactivateRouting` (Retry, Deliver again) sets the Routes up again. The `cleanupStream` command is Clean up now; `cleanupMode: 'remove'` overrides Keep.
- Cleanup live (1.3.9): at cleanup the engine records `cleanupBaseVersion` (groupConfigVersion) and `watchCleanup` sets `cleanupWatchUntil` (now + `CLEANUP_WATCH_MS`, 24 h) and `cleanupCheckAt`. `checkCleanupLive` (step.ts, after `cleanupStreamRouting`, gated by `routingCleanupDue`) polls every `AWAIT_POLL_MS`: no `commitFiles` pending and the version differs from the base → clears `cleanupUncommitted`, sets `cleanupLiveAt`, logs "Cleanup is live in Stream: …". At the deadline it deletes `cleanupWatchUntil` and logs "Stopped checking …". `needsEngine` stays true while `cleanupWatchUntil` is set (no clock in needsEngine: the engine ends the watch). Command `checkCleanup` (run page Check again) restarts the watch, checking at once. `RunSummary.streamCleanup` lists groups with `cleanupUncommitted` on finished runs (Runs pill "Cleanup: commit and deploy in Stream", Needs attention); `waitingReason` has a cleanup line.
- Commit and deploy steps (1.3.9): `src/components/StreamSteps.tsx` (`streamStepTexts`, variants hold / cleanup / preview) with `streamGroupUrl(group)` = `<origin>/stream/m/<group>/routes` (from Cribl's UI routes; unverified live). Used by StreamRoutingCard, RunProgressDialog (`ProgressStep.streamSteps`), New run's Start dialog and the Cleanup page. `StreamActionBanner` (App.tsx, every page but Welcome) polls summaries every 30 s and uses pure `shared/streamActions.ts`.
- Cleanup page (1.3.9, `/cleanup/:tab`, menu Cleanup; `/datasets` redirects to `/cleanup/cache`): tabs stream, lake, cache (the old DatasetsPage, now `src/pages/cleanup/CacheDatasetsTab.tsx`), alerts (AlertSearchesCard, moved off Health) and other (Sources runs turned on). Pure `shared/appInventory.ts` (tests/appInventory.test.ts): `classifyGroup` lists `search_splitter_*` routes and outputs with owner (`ownerRun`, longest run id prefix; Lake Destinations via `runIndex` creators), `usedBy`, status in_use / left_over / reusable and `blocked`; `appDatasets` (createdDatasets, export.create, ALERTS_DATASET); `lakeDestinationFor`. `deleteStreamItem` asserts the app id, refuses an active run's item or an output something sends to (`outputUsed`, exported from engine/stream.ts), takes the `stream/<group>` lease and removes a Route through `changeRoutingTable` (now `Pick<EngineDeps,'api'>`). The page reads the newest 60 runs in full. Lake datasets are never deleted from it: rows link to `/explore/<id>`.
- Routed and manual sends add `| extend sc_route="<runId>_<key>"`, where the key is `send` or the destination id. The app only deletes or changes ids starting `search_splitter_`. Never use QuickConnect on `in_cribl_http`.
- Reusable Route default (1.3.10): `DEFAULT_ROUTING` (shared/streamRouting.ts, re-exported by StreamTargetPanel) has `reuse: true`, and `routingFromSpec` sets `reuse = routeReuse !== false`. Unset `reuse` on saved runs, templates and schedules still means per-run: New run loads them through `loadedRouting` (`reuse: false` unless set), and the radio writes `reuse: false` explicitly.
- Reusable Route (1.3.1, `StreamRouting.reuse`): marker and id come from `sharedRouteKey(group, outputs)` (`shared_<fnv>`, outputs sorted), so every run to the same group and Destination set shares `search_splitter_shared_<hash>`. Setup reuses it (`reused`, nothing to commit) when `routeInPlace` and `routerInPlace` hold and the files aren't pending; in place but pending holds like any setup ("On hold:"); otherwise it writes and holds as usual. Cleanup and `cleanupStream` always skip shared setups: the app never removes a reusable Route.
- Safe Routing table writes (1.3.5): setup and cleanup hold a per-group KV lease (`deps.lock`, `lease/stream/<g>`, `GROUP_LOCK_MS` 5 min; best effort, no CAS) around read-change-write; a run that can't get it waits `LOCK_RETRY_MS` with `LOCK_WAIT` as its setup error. `changeRoutingTable(deps, group, change, landed)` reads, skips the write when `landed` already holds (a repeated step), PATCHes, reads back, and re-applies on the fresh table up to `TABLE_WRITE_ATTEMPTS` (3), then a 503 ApiError (retried later). A person's save between our GET and PATCH can still be lost; README Limitations says so.
- Stream change preview (1.3.5): `planStreamChanges(setups, routingFor)` returns one `StreamChangePlan` per target (route, router, datasets, Lake Destinations, Source, files the user commits, afterRun). `describeStreamChanges` turns one into lines; `routingSummary` is built from it. New run's Start confirm and approval dialog render `StreamChangesList`; `plan_run` returns `streamChanges`.
- Pipeline (1.3.5): `StreamRouting.pipeline` (absent = passthru) is copied to `StreamSetup.pipeline` only when not passthru; `pipelineOf(s)` reads it. `sharedRouteKey(group, outputs, pipeline)` adds the Pipeline only when it isn't passthru, so reusable Routes made before 1.3.5 keep their key. Setup checks that Pipeline exists. `CriblApi.streamPipelines` lists them (`GET /m/<g>/pipelines`); `list_stream_destinations` returns them; spec `routePipeline`.
- Late recount (1.3.5, `shared/engine/late.ts`, `shared/countCheck.ts`): `config.lateRecountMinutes` makes `setFinal` schedule `run.lateCheck` (`pending`, `dueAt`). A finished backend run has no active marker, so `saveRun` writes a schedule marker `schedules/next/late~<runId>/<sec>`; `fireDueSchedules` turns a due `late~` marker into the active marker. `needsEngine` is true while it is running (or pending on the browser engine). `runLateRecount` counts `chunksToRecount` against `lateBaseline` and records `grew`; it never resends. Retry clears it.
- Alert tests and cleanup (1.3.5): `alertNotification` sets `targetConfigs[].conf.includeResults: true` (Cribl renders the full `{{resultSet}}` only with it; newer Leaders refuse without it). `queueAlert` (engine/alerts.ts) is shared by run alerts and `sendTestAlert` (a pretend run `testalert<ts>`, status "test"; Logs shows it without a run link). Send test message = POST `/system/messages` (`systemTestMessage`). `shared/alertCleanup.ts`: each queued alert writes KV `alertsearch/<savedId>/<ms>` first (one per alert since 1.3.9) (`EngineDeps.markAlertSearches`); every 10 minutes the backend deletes `search_splitter_alert_*` saved searches with no marker in 30 minutes (`api.deleteSavedSearch` refuses other ids) and prunes markers. The cleanup runs after the runs, capped at what is left of the tick's call budget minus the Health write (`cleanupAlertSearches(..., maxCalls)`); backend tests pin the clock (`vi.setSystemTime`) because a cleanup minute adds two calls. Health shows `AlertSearchesCard`.
- Run detail dialogs: `src/components/RunProgressDialog.tsx` `slowStep(run)` (pure, tests/progress.test.ts) picks Stream setup (setup `pending` without `awaiting`), the hold (`awaiting`; `action: true`, no spinner, key includes the awaiting state), Stream cleanup (finished, written, cleanup pending/running), finish-the-cleanup (`cleanupUncommitted`, within `CLEANUP_NOTICE_MS`), count check, late recount or cache verify; each opens once per page load (module Set) and says Done when the step ends. Lake staging: `LAKE_STAGING_SECONDS` 300 (Cribl schema default `maxFileOpenTimeSec`), `lakeDestinationsOf(routing)` = app-created Lake Destinations plus `StreamRouting.lakeDestinations` (existing `cribl_lake` outputs, recorded by StreamTargetPanel from the group's output types), `lakeStagingText` is shown on New run, in the Start confirm, the dialog and StreamRoutingCard.
- New run's Start dialog (1.3.9) is one Capra `Modal` (size lg, `approve` state) for both Start and Approve and start, not `Modal.confirm`: `Modal.confirm` has no height cap, so the long Stream text pushed its buttons off screen. Keep long confirmations in a `Modal` with `Modal.FooterActions`.
- New run safeguards (`safeguards` in NewRunPage): approval, secrets, overlap ("Deliver them anyway") and split-into-parts render in the wizard's Review step above the errors, otherwise in the Summary card; never both.
- Packaging: `npm run package` is `COPYFILE_DISABLE=1 apps package`; without it macOS tar (used by `@cribl/apps`) adds `._*` AppleDouble entries that macOS tar hides when listing. `scripts/verify-package.mjs` parses the gzip tar in Node (pax paths included), so it sees what Cribl unpacks on Linux, and fails on `._*`.
- Stream commit paths (1.3.5 fix): the Routing table is `groups/<g>/local/cribl/pipelines/route.yml` (Cribl docs, Configuration Files). `routes.yml` doesn't exist. FakeCribl's commit rejects unknown paths, and the live test checks each commit's files (`commitFilesOf`).
- Logs page (1.3.5): `shared/appLogs.ts` builds one KQL over `cribl_internal_logs` (searches.log `stats.appId == "search-splitter"`, app-backend.log `cid == "app:search-splitter"` minus "tick complete", notifications.log channels `search_splitter_alert_*`, service/notifications/cribl.log) and merges it with KV run logs (`runLogRows`, at most 40 runs). Run filter is `_raw contains "<runId>"` (queries carry `sc_run`/`sc_route`, alert rows `run_id`). KQL gotchas found live: `startswith` is not allowed in the search terms (use `| where`), `take_any` not `any`, no `strcat_array`. `src/pages/LogsPage.tsx`; tests in tests/appLogs.test.ts.
- Diagram size and minimize (1.3.5): `src/lib/collapse.ts` `usePanelView(key)` keeps `prefs.collapsed[key]` and `prefs.sizes[key]` (small/medium/large/full; `.flow-size-*` max widths in App.css). Width slider (1.3.22): `src/lib/panelSize.ts` (pure, tested in tests/panelSize.test.ts) adds a pixel width, `PANEL_WIDTH` 480–1800 step 20 with the top end meaning `full`; saved as text (`"1080"`), old preset names still read. A pixel width gets `.flow-size-custom` and an inline `max-inline-size` on `.flow-svg`; the save to KV waits 500 ms after the slider stops. Capra has no Slider, so it is a native `input type=range` (`.flow-width-range`, `accent-color` token).
- Parallel searches and the search queue (1.3.25): `ParallelModal` (run page button **Parallel searches: N**, running or paused) sends `resize {concurrency}`; commands.ts sets `flow.limit` to the new number when raised (tuning measures again) and logs how running searches finish first. `shared/searchLoad.ts` (tests/searchLoad.test.ts): a chunk is queued when its polled `jobStatus` is `queued` (seen live: Cribl reports `queued` then `running` past the Usage Group's 4 ad hoc searches per user, tests/live/queue.live.test.ts) or still `new` 30 s after launch; after 60 s `trackSearchLoad` (step.ts, after pollChunks) logs once, reads Search history at most every 2 min (one `listJobs`, guarded by canSpend) and keeps `run.load` {queued, outside, outsideQueued, app, users}; clears with an info line. `appOwned` jobs are this app's other runs. The run page shows the queue Alert, `get_run` returns `searchQueue`, New run's Room to start now adds outside searches to `startAdvice` (less this app's browser-engine searches).
- Pop-out (1.3.23; every sized diagram since 1.3.24): FlowDiagram's `onPopOut` adds the caption button; `src/components/flow/Popout.tsx` `PopoutHost` shows the inline panel, or the note plus the portal with Back to the app. DraftPreview (`flow:newrun`), FlowDemo with a collapseKey (Welcome) and LiveFlow use it; out, the diagram is full width with no size or minimize controls, and `useFlowClock(..., keepRunning)` ignores visibility and document.hidden so it keeps animating. `src/lib/popout.ts` `usePopout(name, title)` opens an about:blank popup (`window.open`), copies every `<style>`/stylesheet link (absolute hrefs), mirrors `<html>`/`<body>` attributes (so `body.dark` from host-theme.ts follows), and PopoutHost `createPortal`s the panel into it, so it shares the page's React state and fetch proxy. Document Picture-in-Picture is not used: it needs a top-level page and the app is in a sandboxed iframe. A refused or cross-origin popup (sandbox without allow-popups or allow-same-origin) shows the inline 'allow pop-ups' Alert. Closing the window (polled every 500 ms), Back to the app, or unmounting/leaving the page brings it back. Proven in Chrome through Playwright with a sandboxed-iframe harness (live updates, step click into the app, theme follow, both ways back); not yet seen inside Cribl. Keys: `flow:welcome`, `flow:newrun`, `flow:run`. FlowDemo without a key (Help) is full width and not collapsible.
- Health (1.3.5): backend/engine.ts wraps fetch with `ApiStats` (per `classifyPath` area), collects `waitingReason` for driven runs, logs one `console.info('tick complete', …)`, and when it drove anything, writes `health/engine` (`nextHealth`, 2 KV calls). The Health page reads that key directly.
- Migrations (1.3.5): `store.getRun` returns `migrateRun(raw).doc`. Add a step to `RUN_STEPS` and bump `RUN_SCHEMA_VERSION` when a stored shape changes. `canDrive` is false for a run with a newer `v`; `driveRun` returns it untouched and Run detail shows `NEWER_RUN_TEXT`.
- Templates (1.3.5, `shared/templates.ts`): a template keeps the full `RunConfig` (lossless for New run) plus `rangeSeconds`; `templateFromConfig` drops the Lake cache id and filled tag values; `configFromTemplate` gives a fresh cache id. New run takes `templateRunState(t, now)` (same length, ending at the last whole hour). `/runs/new` is keyed by `location.key` in App.tsx so picking a template while on New run remounts the form. Agent: `list_templates`, `start_from_template` → `planTemplate` → `assessPlan` (shared with `planRun`) → `startPlanned` (shared with `start_run`), so the same checks, approval and confirmation apply. Import gives new ids and never overwrites.
- Continuity (1.3.5): `Schedule.continueFromLastGood`. At fire time `fireDueSchedules` reads the last run; once it is finished, `lastGoodEnd` (unbroken completed chunks from its start, `split` skipped; the full range when completed; its start for a Lake cache run that didn't complete) becomes `from` in `windowFor(s, at, from)`, capped at `CONTINUE_MAX_PERIODS` (7) periods and Settings' chunk limit. Recorded as `Schedule.lastGood`.
- Estimate (1.3.5, shared/cost.ts): `streamCopies(config)` × (bytes + events × (`SEND_OVERHEAD_BYTES` 64 + extra fields)) = `CostPreview.streamBytes`; shown on the cost line with the search count, and saved in `run.estimate`.
- Usage Group concurrency: `capacityOf(groups, ids)` (shared/stagger.ts) reads `maxConcurrentAdhocSearchesPerUser` / `maxConcurrentSearches` when it's a plain count; New run warns on Parallel searches at a time above it, and start advice uses it.
- Import from Git: the public repo `dmaislin-cribl/search-splitter-app` (its `main`, the default branch) holds only the unpacked package (`package.json`, `static/`, `default/`, `README.md`), like Viz-Lab, so the bare URL installs. Cribl clones the default branch when no ref is given; this repo's `main` is source and fails with "App is missing static/index.html". On each release, replace that repo's contents with the new `build/search-splitter-X.Y.Z.tgz` (README.md from this repo's main) and push. The older `app` branch here holds 1.3.2 and is no longer referenced.
- Stream commits (1.3.2 fix, test-side since 1.3.7): a commit goes to the Leader's `/version/commit` with `{message, group, effective: true, files}`; the group-scoped `/m/<g>/version/commit` without `group` is refused with 400. The app no longer commits; FakeCribl and the live test still model this for the user's commit. While setup or cleanup retries, `StreamSetup.error` says why (shown on the run page).
- Commit and deploy (1.3.3, user-only since 1.3.7): `StreamRouting.deploy` and `deployOthers` (and spec `routeDeploy`/`deployOthers`) are ignored. Before writing, setup records `baseVersion` (the group's `configVersion`) and `othersUndeployed`, which is `undeployedChanges` of `api.filesChangedSince(g, deployed)`: the group's git log `GET /m/<g>/version` (newest first, only commits touching the group) down to the deployed commit, then `GET /m/<g>/version/files?commit=<each newer>` (the files of that one commit, as a tree of path segments: flatten with `filePaths`), minus anything uncommitted. If the deployed commit isn't in the group log, its date from the Leader log `GET /version` decides which group commits are newer. `checkAwaiting` polls every `AWAIT_POLL_MS` (30 s): no file of ours uncommitted and `configVersion` still `baseVersion` → `awaiting: 'deploy'`; differs → `ready` (clears `awaiting`, `commitFiles`). Runs from 1.3.3–1.3.6 that the app committed (`s.commit`, `deployedAt`) still finish through the old version-check path. `summarize` sets `RunSummary.streamHold` (Runs list pill, Needs attention filter); `waitingReason` says "On hold: …". New run shows `preflightAdvice(readPreflight(...))`. Checked live (1.3.5): `/version/files?commit=X` is that commit's files.
- Lake Destinations (1.3.3): `StreamRouting.lakeOutputs` (`LakeOutputPlan {datasetId, create?}`). Their ids `lakeOutputId(ds)` = `search_splitter_lake_<ds>` are also in `outputs`. Setup creates the dataset in Lake `default` if asked, then `buildLakeOutput` (copied from real Cloud Lake Destinations: `storageLocationId: cribl_lake`, gzip, json). `touchesOutputs` adds outputs.yml to the files checked for the hold (only pending ones are listed). Since 1.3.7 remove-mode cleanup deletes the ones the run created (`createdOutputs`) unless something still sends to them; existing ones are left alone. `pickableOutputs` offers `search_splitter_lake_*` again. Lakehouse Destinations (`cribl_search_engine`) can't be created by the app (they need ingest URLs and tokens); existing ones are pickable.

- Validation (1.3.7, `shared/validate.ts`, `src/components/ValidationTab.tsx`): `validateRun` checks carry `optional` when not turned on (Verify counts off), and `runVerdict` ignores those. `chunkVerdicts` gives each leaf chunk `verified | review | unchecked` with reasons (row limit, dropped, `countCheck.mismatched`, `lateCheck.grew`, missing counts, `countIsMinimum`). `get_run` returns `verdict`. First and last events: `edgeQueries(query)` (readOnlyQuery, `sort by _time asc|desc | limit EDGE_ROWS`) run in the browser with `api.runAndWait` over the chunk window; `edgeVerdict` (start included, end excluded; `rowTime` takes s or ms). Refresh counts from Cribl: command `refreshCounts` → `shared/engine/refresh.ts` reads `sendMetrics` / `exportStats` / `resultCount` for `refreshableChunks` (completed, has jobId, no figures; lake excluded, counted from the cache), at most `REFRESH_MAX_CHUNKS`, and records `run.countsRefresh`. Read-only; no new grants.
- Re-run and chunk details (1.3.19): command `rerunChunks` (`chunkIds`) in `shared/engine/commands.ts` resets the picked finished/failed/canceled leaf chunks (old `jobId` → `lastJobId`, `reruns` counts completed ones), puts the run back to running, re-arms routing, clears `countCheck`/late check and the cache verify; it refuses a Lake cache already sent. `rerunAdvice` (`shared/validate.ts`) is the UI's wording and duplicates flag; keep both rules in step. `logText` builds the log download. `ChunkDetailsModal` lives in `ValidationTab.tsx`. Not exposed to the AI tools. Tests: `tests/rerun.test.ts`.
- Lake arrival check (1.3.20, `shared/arrival.ts` pure, `shared/engine/arrival.ts`): for runs whose routed targets include a Cribl Lake Destination (`stagedLakeOutputs` = `lakeDestinationsOf` over `routedTargets`). `RunConfig.lakeArrivalCheck` (missing = on) and `lakeArrivalWaitSeconds` (clamped to `LAKE_ARRIVAL_MIN_SECONDS` 300 … 3600 by `arrivalWaitSeconds`; New run and the spec never go lower). `stepRun` calls `scheduleArrival` on every terminal step (also in `finishAfterAlert`): sets `run.arrivalCheck` once, from `lastSentAt` (direct: last chunk `completedAt`; lake: last delivery batch) and `arrivalTargets` (marker `targetMarker`, dataset from `lakeOutputs`, expected from `sentTo`: chunk `sentCount` or the destination's batch `events`). `runArrival`: on the first due step reads `streamOutputs(group)` for `destPath` (existing Destinations) and `maxFileOpenTimeSec` (pushes `dueAt` out when longer); then `arrivalCountQuery` per dataset over the run's range (all time with `eventTime`), every `ARRIVAL_RECOUNT_MS` until found ≥ expected or `ARRIVAL_SETTLE_MS` (10 min). `needsEngine` keeps the run active while pending/running (no wake marker: it lasts minutes). `cleanupHeldForLake` (engine/stream.ts) holds `routingCleanupDue`/`cleanupStreamRouting` until the check is done, or 300 s after the last send with the check off. `clearLateCheck` (Retry, Deliver again, re-run) also drops `arrivalCheck`. Validation check id `lake-arrival` (`arrivalState`); wait kind `lake-arrival` (`lakeArrival` in progress.ts, step `check` in flowModel); RunProgressDialog step `lake-arrival`; `get_run.lakeArrival`; spec `checkLakeArrival`/`lakeArrivalWaitSeconds`. Seen live: the app's Lake Destination has `maxFileOpenTimeSec: 300`, `maxFileIdleTimeSec: 300`, `destPath`. The count query was not run live yet (Search timed out); FakeCribl answers it through the generic `summarize n=count()` path. Tests: `tests/arrival.test.ts`.
- Server-side parallelism (1.3.21, `launchChunks` in `shared/engine/chunks.ts`, `launchAllowance`/`progressDue` in `shared/flow.ts`): seen live, a run set to 3 at a time ran 1 when searches took ~1 min. The backend tick has `CALL_BUDGET_PER_TICK` 25 (about 9 go to schedules, lease, settings, health), and the old loop saved a checkpoint per launch, read every running job's `/metrics` each pass and let `launchGapSeconds` start one chunk per step. Now: pick up to `slots` chunks (`launchAllowance` = one per gap since `lastLaunchAt`, so a step a minute later fills every slot), mark them `launching`, **one** `deps.checkpoint` for the batch, then `createJob` each; on 429/503, a query error or a hand-off the rest go back with `unpick`/`giveBack` (don't `unpick` before `throttle`, which already returns the attempt). Metrics are first read at `PROGRESS_FIRST_MS` (2 min). `tests/backend.test.ts` "runs N searches at a time…" drives real ticks and fails on the old code (1 running). `RunSummary.running` (chunks running or launching) feeds `activeLoad().runningNow`; New run re-reads summaries every `REFRESH_SECONDS` (15) while How it runs shows (wizard step 1 or form) and has Refresh (`StartOptions` `onRefresh`).
- History source (1.3.21, `shared/historySource.ts`, pure; tests/historySource.test.ts): `RunConfig.source = { kind: 'history', jobs: HistoryJob[], from? }`; `createRun` uses `historyChunks` (ids `h1…`, one per job, `Chunk.sourceJobId`, duplicates dropped); `chunkQuery(config, runId, cacheTag, chunk)` starts from `chunkSourceQuery` (`dataset="$vt_results" jobId="…"`), and counts/late/report/diagnosis pass the chunk too. Seen live: `$vt_results` ignores the time range (-1m and -30d both returned all 100 events), so `splitChunk` returns undefined and `replanUnstarted` is a no-op for history chunks, Change chunk size logs a warning, `scheduleLateRecount` skips, `findOverlaps` returns []. `asHistoryRun` sets query `HISTORY_QUERY`, range min..max of the jobs (labels), autoSplit/adaptive/targetEvents/lateRecount off; `validateHistory` refuses Search only, bad ids, more than `HISTORY_MAX_JOBS`; `splitIntoParts` splits by job count. UI: Export results' **Send to a destination…** (`historyJobsFrom`) navigates to `/runs/new` with `NewRunState.history`; NewRunPage `hist` swaps steps 0/1 for `historyPanel`/`historyTimePanel` and hides Search only. Not in the AI tools yet.
- NDJSON export (1.3.21, `shared/resultsExport.ts`): `NdjsonStream` (same `add`/`blob`/`rows`/`bytes` as `CsvStream`, `job_id`/`chunk_start`/`chunk_end` first and `time_utc` after `_time`, bigint as text), `rowStream(format)`, `partFileName(c, i, format)`, `archiveName(base, kind, format)` (kind `csv` = the plain file, named `.csv` or `.ndjson`). Modal: Format radio.
- Progress digests and the held success alert (1.3.21, `shared/notify.ts`, `shared/engine/alerts.ts`; tests/progressAlerts.test.ts): `AlertEvent` `progress`, `RunAlert.progressEveryJobs`/`progressEveryMinutes` (`progressCadence`: 25 / 30, clamped 1–10000 / 5–1440), `progressDue` (running, more finished since `Run.progressAlerted.done`, not all done, ≥ `PROGRESS_MIN_GAP_MS` 5 min since the last, jobs or minutes reached), `progressMessage`, `raiseProgressAlert` (after `launchChunks` in `stepRun`; `queueAlert` with status `progress`; a failure is counted so it isn't retried every step). `finishAlertDue(run)` replaces `config.alert && !alerted`: a `completed` run waits while `arrivalHolding`; `alertText` adds a `Lake arrival:` body line and `, events missing in Lake` to the subject when `arrivalState` fails. Spec/tools: `alertEvents` accepts `progress`, plus `progressEveryJobs`/`progressEveryMinutes`.
- Runs totals (1.3.19): `shared/runStats.ts` `runStats(run)` is stored in `RunSummary.stats` by `summarize`; `totals(summaries, period, now, extra)` adds them up. `src/components/RunTotals.tsx` backfills summaries saved before 1.3.19 by reading up to 200 runs once (module cache keyed by `updatedAt`).
- Job owner (1.3.19): `jobRuns`/`jobOwner` in `shared/jobs.ts`, `src/lib/jobRuns.ts` `runsForJobs` maps job ids to runs so Search jobs and Export results show the run's creator for app-owned jobs. Cribl's own History still shows `search-splitter`/`unknown`; don't try to change that (platform limit).
- Cache datasets (1.3.7, `shared/cacheDatasets.ts`, pure, tests/cacheDatasets.test.ts): lists `SearchChunker2_Cache_*` and the older Search Chunker app's `LEGACY_CACHE_PREFIXES` (`SearchChunker_RunCache_*`, always orphaned). `cacheDatasetRow(ds, fullRun, active)`: deleting (Lake `deletionStartedAt` or `cache.cleanup` completed), orphaned (no run, legacy, or sent with `deleteAfterSend` but still there), in_use, waiting, stopped (canceled/failed/completed_with_errors before sending), kept. Created = `run.createdAt` or `timeFromRunId` (run ids start with base36 ms); expires = created + retention. The page reads full runs for owned datasets (at most `MAX_RUN_READS`).
- License: Apache-2.0 (`LICENSE`, package.json `license`, README License section). Keep them in sync.
- Alert events (1.3.12): `RunAlert.events?: AlertEvent[]` (`failure` | `success` | `cache_ready`); `on` ('failure'/'always') is read only when `events` is missing (`alertEvents()` in shared/notify.ts; 'always' = failure+success, and only legacy 'always' alerts on cancelled). `alertsOnStatus`, `alertFor` (drops cache_ready unless delivery is lake; none = undefined), `alertEventLabel`/`alertWhenText` for UI. `RunSummary.alertOn` is now `AlertEvent[]`. Lake cache runs with `cache_ready`: `cacheAlertDue`/`raiseCacheAlert` (shared/engine/alerts.ts) run in `stepRun` before the send block once `cache.verify === 'completed'`, queue one alert with status `cache_ready` through `queueAlert`, and record `Run.cacheAlerted`; the final alert (`alerted`) follows at the end as before. UI: checkboxes in RunAlertPanel and ScheduleModal (no Capra CheckboxGroup). ScheduleModal keeps `alert.notify` from New run. Agent: `spec.alertEvents`.
- Cache-ready pop-up (1.3.12): RunDetailPage opens a Modal "The cache is complete: deliver it now?" once per page load per run when `waiting_to_send`, not `sendRequested` and `lake.autoSend` off; it reuses `sendLines()` (shared with the Deliver confirmation) and `startSend()`.
- Lake datasets in route mode (1.3.12): StreamTargetPanel hides `LAKE_OUTPUT_PREFIX` outputs from the Stream Destinations picker (they are managed in LakeRouteTargets by dataset; picking keeps them in `outputs`), adopts orphan app Lake outputs from older saved runs as `lakeOutputs`, and passes `inStream` so LakeRouteTargets can say "already set up by an earlier run". Summaries use `routedText(outputs, lakeOutputs)` (shared/deliver.ts) to show "Lake dataset <id>".
- Run status card (1.3.12): `src/components/RunOverview.tsx` on RunDetailPage replaces the four Metric cards. RunDetailPage computes `next: NextAction` (text, appearance, optional action) in priority order: ready to deliver, delivery failed, delivering, Stream hold, paused, running (counting/verifying), retry, cleanup not live, finished, stopped. Tiles: the six `model.steps` from `modelFromRun` (same as the diagram; step 4 also carries countCheck/lateCheck/row-limit lines and Deliver the cache's ready/deleted state), then Stream (`streamSetup`) and Latest activity. `onOpen(OverviewTarget)` navigates to a tab or scrolls to `#run-stream`, `#run-cache`, `#run-flow`, `#run-detail`. LiveFlow no longer passes `showSteps`. STEP_TITLE.check is 'Validate'. `Check.waiting` (shared/validate.ts) shows a Waiting pill instead of Unknown.
- Stage System Messages (1.3.12): `RunConfig.stageMessages` (New run default true, agent default true, older runs off). `shared/stageMessages.ts` `currentStage(run)` → started | held | ready | delivering | completed | completed_with_errors | failed | canceled; `stageMessage()` builds `{id: search_splitter_<run>_<stage>, title: 'Search Splitter: <word>', text}` (one line, under 110 chars); `alertCovers()` skips a stage an alert to System Messages already reports. `postStageMessage` (shared/engine/stages.ts) runs at the end of each `stepRun` and records `Run.stageMessages`; a failed post is logged once. Alert notifications are one line: ALERT_MESSAGE 'Search Splitter: {{resultSet}}' with the search projecting only `message, run_id` (run_id keeps Logs' run links).
- Health drill-down (1.3.12): `ApiStats.wrap` keeps `EndpointStats.recent` (newest first, `API_ERRORS_KEPT` 10: at, status, method, path, `errorText(body)` ≤ 200 chars). `explainApiError()` (shared/health.ts) gives `{expected, meaning}`; expected: 404 on /kvstore, 409 on POST, 404 on DELETE, 429/503. HealthPage's Errors cell is a Button opening a Drawer; older health docs fall back to `last`. Logs accepts `?q=` as its starting text filter (`useTableView` `initialFilter`). Datasets actions use `.table-actions` (two fixed slots, no wrap).
- Alert template (1.3.13, replaced in 1.3.16 by `alertText`): `ALERT_MESSAGE` was `Search Splitter: {{resultSet[0].message}}` with `includeResults: false` for every target. The full `{{resultSet}}` came through unreplaced in system_email mail (1.3.12) and adds a result table on other targets; field references need no Include search results. This supersedes the 1.3.5 note about `includeResults: true`.
- Progress dialogs (1.3.14): RunProgressDialog closes non-action steps (and any step once done) after `AUTO_CLOSE_S` (15) with a footer countdown; `action` steps (commit and deploy) stay. `.row.align-end` aligns buttons with labeled fields (QueryPanel's Time range row).
- Re-partition by hour (1.3.15): `shared/partitions.ts` reads a Search dataset's `path`/`bucket` (kept by `searchDatasets()`) into a `PartitionLayout` (time unit, path fields) and `partitionAdvice` (coarse when coarser than an hour; Amazon Security Lake suggests `time` in ms). `RunConfig.eventTime` adds `eventTimeStage` (`| extend _time=iff(isnotnull(todouble(f)), …, _time)`) first in `withExtraFields`, so it applies to every delivery and sc_try stays next to `| export to`. New Lake datasets take `LakeLayout` (`format`, `partitions` sent as `acceleratedFields`) through `CriblApi.createLakeDataset`, which retries without them on a 400; the engine uses `createLakeDatasetLogged` (core.ts). `SuggestInput.partitionSeconds` grows chunks to whole days (`limitedBy: 'partition'`) unless rows or the timeout stop it (`partitionNote`). Advice ids `event-time` and `align-day`. Goal `repartition` (`repartitionState`). UI: `EventTimePanel`, `LakeLayoutFields`, a Partitions column on Datasets. `.row-end` now wraps.
- Alert text and progress (1.3.16): `alertText(run, override)` (shared/notify.ts) writes the alert's summary into each notification at creation: `conf.message` one line, email `subject` `Search Splitter: "<run>" <outcome>` and a few-line `body` (Cribl turns `\n` into `<br>`). No `{{…}}` templates: Cribl fills `{{resultSet[0].field}}` only with includeResults on, so some orgs mailed the placeholder. `ALERT_MESSAGE` is gone; `alertNotification(t, alert, text)`. `alertTargets()` drops `system_notifications` when another target is picked, because Cribl copies every notification to System Messages (two identical bell entries otherwise); `alertCovers()` now skips the finished/failed stage message for any alert with targets. This supersedes the 1.3.13 note.
- `shared/progress.ts` `waitProgress(run, now)`: count check / late recount (chunks done, ETA from the rate so far), cache verify (elapsed vs 5 min typical, 15 max, next count), `lakeStaging` (LAKE_STAGING_SECONDS after the last chunk for routed Lake Destinations), `alertWait` (until `alertFireAt`, plus 5 min for email). Used by `modelFromRun` (overrides the check/deliver/notify step detail and progress; `ModelOptions.now`), RunOverview (Time left), the next-action line and RunProgressDialog (Capra `Progress`, 1 s clock). The dialog keeps one wait per run: a wait after another replaces it while open, and `waitsShown` stops a later wait from reopening once one was shown (fixes the second "Keep it running in the background").
- Run page order (1.3.16): Run status, the Stream card only while `streamNeedsYou`, timeline and tab, then late data, the Stream card otherwise, and LiveFlow last.
- Billy (1.3.16): `agentRequest()` adds `context: { resources: { availableDatasets: [] }, files: {} }` like Cribl's own clients; `replyText` takes the last assistant line with content from NDJSON and skips tool lines; `CHAT_AGENTS` adds `open_investigator`; BillyDrawer tries every agent except on 401/403/timeouts and reports each agent's status.
- Still needed (1.3.17): `validateSetup()` (shared/runs.ts) returns `{ step, message }` with the wizard step each problem is fixed on (`SETUP_STEPS`); `validateConfig` maps it to messages. New run adds its own issues with a step (dates 1, event time and name conflict 3, secrets and overlap acks 4, the engine check none) and shows them with `StillNeeded` (src/components/newrun/StillNeeded.tsx): grouped, current step first, step badges, Go to step.
- New run (1.3.16): "Test on the first chunk" is **Test query**. The wizard's Review step hides the Summary card's list (`reviewing`) and gains an Estimate row. `LakeLayoutFields` (format, Lake Partitions) also shows for new Lake destinations of a Lake cache run (DestinationsPanel) and new Lake datasets through Stream (LakeRouteTargets, `LakeOutputPlan.create.format`). Federated object stores: `pickableOutputs` adds `format` (`objectStoreFormat`, JSON default) for `OBJECT_STORE_TYPES`; StreamTargetPanel's "Format that lands in object storage" is UI only and compares with `objectFormatText`; nothing PATCHes a Destination.
- Tile groups (1.3.17): every horizontal RadioGroup of RadioTile takes `FORCE__className="tile-grid"` (plus `tile-grid-4` for New run's 7 goals, 4 + 3; `tile-grid-3` for the chunk-size presets) and each tile `FORCE__className="tile-even"`, so tiles in a row share one width and height; vertical tile lists take `tile-stack` (full width). Capra has no grid layout prop, so this is the documented escape hatch; the classes set only layout on our own elements (App.css). Use them for any new tile group.
- Commit and deploy with review (1.3.17): `shared/streamCommit.ts` `reviewCommit(api, run, setup, stage)` (read-only: the app's files still pending, each file's `api.versionDiff` (`GET /m/<g>/version/diff?commit=HEAD&filename=`, diff2html `diffJson` → `diffLines`), what the app added, `leftAlone`, `undeployed`, `blocked` when `othersInFiles` (recorded at setup and cleanup) or nothing is left) and `commitAndDeploy(api, review, {message, alsoUndeployed})` (re-reads status, `api.commitFiles` → `/version/commit` with fallback `/m/<g>/version/commit`, then `api.deployGroup`: POST `/products/stream/groups/<g>/deploy`, fallbacks PATCH and `/master/groups/<g>/deploy`). Only `src/components/StreamCommitDialog.tsx` calls it; a test greps the engine for these calls. `checkAwaiting`/`watchCleanup` notice the new version as for a commit in Stream. Response shapes are from Cribl source, unverified live.
- Reusable Route cleanup (1.3.17): `StreamRouting.reuseCleanup` (`keep` default, `disable`, `remove`); cleanup acts on a shared setup only when no other active run uses the Route (`EngineDeps.routeInUse` → `store.runsUsingRoute`), else keeps it and logs why. `cleanupStream` with `cleanupMode` also applies to a finished shared setup (run page Remove/Disable). StreamTargetPanel previews the Route from `routesTable`.
- Query errors (1.3.17): `isQueryError` (400 with KustoError / "mismatched input") fails the chunk without retry and marks the pending leaves failed ("Not started: …"); step.ts ends the run `failed` (`QUERY_ERROR`). Cribl KQL has no exponent literals (`1e3` is a parse error, checked live): `EVENT_TIME_DIVISOR` and the auto divisor use plain numbers, and fields are quoted with `fieldRef` (`['name']`).
- New run (1.3.17): default range is the hour ending an hour before the current hour; quick ranges end `SETTLE_SECONDS` (5 min) ago with an "End now instead" note. Lake format defaults to parquet everywhere (spec too); Lake Partitions are gone from the UI and agent spec (cardinality belongs to Stream Workers; the engine still sends `partitions` for older saved configs). EventTimePanel is "Partition time" (`exampleEventQuery`, `exampleFields`, `hourPath`/`dayPath`). `PendingEntries` (src/components/newrun/pending.tsx) lets a panel report a picked-but-unadded entry; `stepBlocked`/`goStep` block Next until the step is complete. RunAlertPanel shows `alertPreviews`. Confirmations use `confirmWarning`/`confirmDanger` (src/lib/confirm.tsx), a full Capra Modal with X and Cancel; don't use `Modal.warning`/`Modal.danger` (no X, no Cancel). Latest activity dedupes repeats (`latestActivity`, src/lib/activity.ts).
- Export results (1.3.18; NDJSON and Send to a destination in 1.3.21, see above; `shared/resultsExport.ts`, pure apart from `fetchJobRows`): `runExportCandidates(run)` (leaf chunks' `jobId`, plus `lastJobId` as an unpicked earlier attempt), `csvCell` (quotes; formula-looking text gets `'`), `CsvStream` (1.3.20: no row cap; each page is encoded into its own Blob as it arrives, columns grow as later pages add fields, the header is written last), `crc32Blob`, `zipBlob` (stored or deflated entries; no ZIP64, so over `ZIP_MAX_BYTES` (4 GB) it throws `zipTooLarge`), `tarBlob`/`tarHeader` (ustar, GNU base-256 sizes over 8 GB; gzip and deflate-raw in the browser with `src/lib/compress.ts`, `gzipBlob`/`deflateRawBlob` streaming a Blob through CompressionStream), `fetchJobRows` (pages `resultsPage` by `EXPORT_PAGE_ROWS`; `onPage` streams pages without keeping them; `maxRows` optional, unlimited by default; returns `read`). `api.resultsPage` now returns `stored` (persistedEventCount), `matched` (totalEventCount) and `limited` (warning `MAX_RESULTS_PER_SEARCH`), seen live: a capped job said 500000 of 680590. `resultCounts(id)` reads one row for the Jobs page's Event count (module cache `countCache`). UI: `src/components/ExportResultsModal.tsx` (Capra Table with controlled selection, history lookup via `listJobs({ids})`, files single/per search, kind csv/zip/tgz), opened from RunDetailPage (candidates captured at open, so refreshes don't reset the picks), JobsPage (selection + row download icon) and JobViewer. No new grants (job results GET was already granted).
- Preview mode (1.3.41): `shared/preview.ts` (pure; tests/preview.test.ts) seeds a FakeCribl as if everything were set up (`seedPreview`: Splunk Cloud provider with DDAA at `PREVIEW_SPLUNK_HOST`, every vendor's provider and datasets, sample datasets, an engine, targets, history jobs), answers searches with `previewPlan` (additive counts `floor(rate*latest) - floor(rate*earliest)` keyed by `sourceKey`, so chunks and verify counts agree; sample rows, index lists, DDAA steps) and routes what FakeCribl lacks (`previewRouter`: engine probe/kick, dataset providers, Usage Groups, srr, AI 404). `src/lib/preview.ts`: the flag in localStorage (else window.name; read once per load), the simulator in sessionStorage (`snapshot`/`restore`), and a 2 s tick that runs `fireDueSchedules` and `driveRun` for backend runs, pulling a DDAA restore's `nextAt` to now. Every Cribl call goes through `appFetch` (src/lib/appFetch.ts; clients.ts and backend.ts use it), so add new fetches there too, never `fetch` directly. UI: `src/components/PreviewMode.tsx` (menu item, `askStartPreview`, banner with Start over / Leave preview); Welcome has Try it in preview mode. The browser storage here is deliberate: preview state must never reach the workspace's KV.
- Preview additions (1.3.42): the sample datasets have plain names (`firewall_logs`, `web_access`, `dns_logs`, `windows_security`, `okta_auth`, `cloudtrail_archive`); `shownInPreview(id)` (src/lib/preview.ts) hides `search_splitter_*` from New run's and Datasets' lists while preview is on. `previewRouter` answers the backend `jobAction` like backend/engine.ts, and `snapshot`/`restore` keep `otherJobs`, so a deleted search stays deleted after a reload. The banner is sticky (`.preview-banner-sticky`) and `body.preview-on` draws a warning outline round `.shell`.
- Provisioning (1.3.42, `shared/api.ts`; tests/provisioning.test.ts): Cribl Search v2 starts compute on demand. Job `/status` carries `pendingComputeNodeStatuses {countCold, countWarm}` → `provisioningOf` ('cold' = "Provisioning instances...", 'warm' = "Getting instances ready...", `PROVISIONING_TEXT`); a job that failed to provision has `errorStateConfig.errors[].category` `compute_provisioning_error` or `cpe_*` (`isProvisioningFailure`). Both come from Cribl's SearchAnimatedLoadingScreen and SearchErrorCategory. `jobState(id)` returns `{status, provisioning}`; `jobFailure(id)` `{reason, provisioning}`. `waitForJob` leaves provisioning time (up to `PROVISIONING_GRACE_MS`, 5 min) out of the timeout and throws `ProvisioningError`; `runAndWait` and Test query retry once on it. The engine records `Chunk.provisioning/provisionedMs/provisionCheckedAt` (cleared by `failAttempt` and the reset list in core.ts), logs once per chunk and takes the grace off the chunk timeout. UI: `api.onProvisioning` → `src/lib/provisioning.ts` (`useProvisioning`) → `ProvisioningNotice` under the preview banner; `ChunkStatusPill` shows Provisioning.
- Stopping what won't stop (1.3.42): `cancelJob` returns true when the cancel is refused but the job is already terminal (or 404); `cancelAndWait(id)` polls until terminal or 'gone'. Refused cancels sit in `run.pendingCancels` with `run.pendingCancelSince`; `retryCancels` gives up after `CANCEL_GIVE_UP_MS` (15 min) with a warn log, so `needsEngine` can't stay true forever (the 1.3.41 zombie). The backend endpoint takes `{jobAction: 'cancel'|'delete', jobIds}` (≤ 4 ids, `[\w.-]{1,80}`) and acts only on jobs whose `appId` is the app's (`jobAction` in backend/engine.ts, tested in tests/backend.test.ts), because the server-side engine's jobs are owned by the app and the user's own cancel can be refused. `src/lib/jobControl.ts` `stopJob`/`removeJob` try the browser, then the backend; Jobs and logs and the job viewer use them, re-read running rows (`confirmRunning`) and toast what really happened. Cribl answers 409 to DELETE on a running job, so cancel first. `forceStop(run)` (src/lib/actions.ts) stops `runJobIds(run)`, applies a stop with a no-op cancel and drops pendingCancels; the run page offers it a minute after Stop (`stuckStop`).
- Easy and Expert mode (1.3.42): `UserPrefs.mode` (KV `prefs/<user>`), `useMode()` in src/lib/mode.ts (default 'easy'; saves only after `userPrefs` reads, never over unreadable prefs). In Easy, New run's Chunks step (both views) renders `easyChunks` (src/components/newrun/EasyChunks.tsx) instead of timeA/timeB/runControls, and hides limitsPanel; a fresh run is forced to autoSize, sizeBy 'time', preset 'balanced'; a copied run (`from`) keeps its chunks and says so. `explainChunking` (shared/chunkExplain.ts, pure; tests/chunkExplain.test.ts) turns the SuggestInput + Suggestion into a headline and steps with `decided` on the one `limitedBy` names (none when the range fits in one search); `ExplainSource` is cribl | http (vendor name) | splunk-oneshot | paged. Expert shows the same steps in a Collapse under EstimateSummary. Keep the explanation in step with shared/suggest.ts. Settings has the same choice (RadioTiles). GoalTiles shows one "Migrate from another tool" tile (`MIGRATE = 'migrate-tool'`) and then the tools; `NewRunState.migrate` opens New run on that step (Runs' one Migrate button).
- Test query's sample events are one `.sample-events` box (15rem, always-visible scroll bar, keyboard-focusable region).
- Migration goals (1.3.43): `goal` matches a `migrate` template whatever the delivery (`t.migrate || t.delivery === choice`), so changing the delivery keeps Splunk/vendor setup; step 3 never folds for them (`!goal.migrate`), and the tool tiles' description is `MIGRATE_TO` (GoalTiles). `Template.delivery` is only the starting choice for a migration.
- Found by the 1.3.43 browser review (tests/live/jobs.live.test.ts): real Cribl answers GET `/search/jobs/:id` for a deleted job with HTTP 500 ("Cannot read properties of null (reading 'type')") while `/status` says 404, and DELETE on a running job is 409. `getJob` asks `/status` on a 500 and throws ApiError 404 when the job is gone. `forceStop` on a terminal run (only pendingCancels left) clears them and keeps the status (`TERMINAL`). `RunStore.userPrefs` shares one read per user for `PREFS_TTL_MS` (5 s), never caches a failure, and `saveUserPrefs` replaces it; every read-modify-write of prefs (`savePref`, Runs' dismiss, mode.ts, Welcome) must let a failed read stop the save.
- Alert and routing checks (1.3.43). `shared/alertConfirm.ts` (pure; tests/alertChecks.test.ts, live tests/live/alertConfirm.live.test.ts): `notifyTargets` stores `run.alerted.confirm` (`newConfirm`: alert id, fireAt, targets with their notification id as `channel`); `checkAlertSent` (engine/alerts.ts, non-blocking: one step creates the search, a later one reads it) runs from `CONFIRM_AFTER_MS` (2 min) after fireAt, every `CONFIRM_RETRY_MS`, until `CONFIRM_GIVE_UP_MS` (12 min); states pending/running/sent/missing/unknown (a refused search, e.g. the app can't read `cribl_internal_logs`: unknown, info line). `confirmQuery` searches the full saved-search id plus Cribl's "its notifications will not be sent" warning over 24 h; **Cribl term search matches whole words, so a prefix like "search_splitter_alert_" finds nothing: filter prefixes with `| where ... startswith`**. `needsEngine` keeps a finished run active while the confirm is open. `checkAlertTargets` runs once per run (`run.targetCheck`) on the first running step; with no target left it posts System Message `search_splitter_<run>_targets`. Send test email for system_email also searches for the disabled warning (PLAT-16905: Cribl's test returns 200 while disabled; the target's conf shows `host: dummy-host` at init either way, so that alone means nothing). `watchRouting` (engine/stream.ts) checks ready setups every `ROUTE_WATCH_MS` (5 min, first check one interval after ready) with `routingProblem` (Route present, on, `routeInPlace`; router; outputs; `checkCriblHttp`); a problem pauses a running run (a delivering one holds), `resetSetup` (shared with `reactivateRouting`) puts the setup back to pending with `broken` set, and `queueAlert` tells the targets. Setup now re-reads `baseVersion` whenever it is missing, not only before the first write. FakeCribl answers the confirm search from its `notifications` (`notificationsSilent`, `disabledTargets`, `internalLogsDenied`). Live tests default to the `main` workspace (`CRIBL_WORKSPACE`); the Cribl MCP server in this setup reads `demo`.
- Send the alert again (1.3.44; editable 1.3.45): command `resendAlert` (engine/commands.ts) only sets `run.alertResend` on a TERMINAL run with valid targets. `Command.notify` (from `ResendAlertModal`) replaces the targets: emails are normalized, `validateNotify` must pass, and when they differ from the run's they are written to `run.config.alert.notify` (a run with no alert gets `{events: [], notify}`, so nothing alerts on its own) with a "changed the alert targets" log line. The dialog reuses `AlertTargetsPicker` (Notify list, New target…, recipients, tests), split out of RunAlertPanel, with `resend` for its wording; `needsEngine` keeps it active, and `stepRun` calls `resendAlert` (engine/alerts.ts), which queues the finish alert from the run as it is now (`queueAlert`, no override), whatever `alertEvents` say, counts `alertResends`, and sets a fresh `alerted.confirm`. It goes through the engine, not the browser, because alert searches the browser creates belong to the user and the backend's cleanup can't delete them (403). UI: Runs table **Send alert** (`canResend`: any FINISHED_RUN) and the run page … menu (any TERMINAL_RUN), both opening ResendAlertModal. `KNOWN_CRIBL_NOTES` (shared/appLogs.ts) turns expected Cribl lines into Info rows with a `note`; Logs filters them out of Warnings and errors only on the client. Known so far: func:clone "Parsing of value expression failed" (every email notification) and conf:notifications "Error deleting notification" / "unknown pipeline id=<notification>" (Cribl's notification service `cleanupServer` at boot, once per saved notification, seen live 18:02:43Z on 2026-12-11).
