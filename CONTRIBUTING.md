# Contributing

Search Splitter is a community-built Cribl App Platform app. Developer notes (architecture, the
engine, Stream routing rules, the KV layout) are in [AGENTS.md](AGENTS.md); read it first.

## Dev loop

```bash
npm ci
npm run dev        # Vite dev server against mocks
npm run check      # oxlint, tsc -b, vitest, leak check (what CI runs)
npm run build      # app bundle plus backend endpoints
```

`npm run test:live` runs `tests/live` against a real Cribl.Cloud org. It needs `CRIBL_CLIENT_ID`,
`CRIBL_CLIENT_SECRET` and `CRIBL_ORG` in your shell. Those must never go in a file in this repo.
The Stream live test also needs `LIVE_STREAM=1`. It changes Routes on a Worker Group, then commits
and deploys it, so run it only on a group where that is fine.

## Rules

- **UI:** Capra components and `token()` styling only, following the Capra page templates
  (https://capra.cribl.io/llms.txt). No other UI libraries, no raw colors.
- **State:** runs, schedules, settings and health live in the app's KV store. No browser storage.
- **Stream:** the app only creates, changes or deletes ids that start with `search_splitter_`. The
  one exception is turning on `in_cribl_http`. `assertAppId` (shared/ids.ts) enforces this in code,
  and the test guard in `tests/fakeCribl.ts` fails any test that breaks it.
- **Auth:** keep `cribl.appAuthMode: "legacy"`. The build fails otherwise.
- **Tests:** every change comes with tests. Use `tests/fakeCribl.ts` for anything that talks to Cribl.
- **Docs:** a change that alters behavior, options or permissions updates all of these:
  - README.md
  - the in-app Help (src/pages/DocsPage.tsx, Welcome, Tour)
  - both skill copies (skills/search-splitter/SKILL.md and public/search-splitter-skill.md, which must be identical)
  - AGENTS.md
  - config/policies.yml comments, when grants change
  - CHANGELOG.md

## Releasing

See [README, Releasing](README.md#releasing). In short:
1. Bump the version and update the docs and CHANGELOG.
2. Push a `vX.Y.Z` tag. The release workflow does the rest.

## License

By contributing you agree your contributions are licensed under the Apache License 2.0 (see LICENSE).
