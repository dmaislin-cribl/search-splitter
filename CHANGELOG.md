# Changelog

Each release is a GitHub Release `vX.Y.Z` with the installable `.tgz` and its SHA-256. Only the
latest release is kept. The release workflow takes its notes from the section for that version.

## 1.3.8

- Version bump. No changes since 1.3.7 yet; later changes before the release go in this section.

## 1.3.7

- **You commit and deploy in Stream; the app never does.** Its policies no longer grant commit or
  deploy, and the choice "The app commits its files and deploys" is gone. When a run routes to Stream
  Destinations, the app adds the Route, Output Router, Lake dataset, Lake Destination or Source change
  it needs, then holds the run. A dialog (**Commit and deploy in Stream to start sending**), the run
  page and the Runs list (**On hold**) say which files to commit and which Worker Group to deploy. The
  run checks every 30 seconds and starts sending by itself once the group runs that version. If the
  Route was already committed by hand, there is nothing to commit and the run starts at once.
- **Remove everything the run added.** The default cleanup now also removes the Cribl Lake
  Destinations the run created, unless another Route or Output Router still sends to one (Lake
  datasets and their events stay). After cleanup, the run page asks you to commit and deploy again
  (**Commit and deploy in Stream to finish the cleanup**).
- **Warnings instead of refusals:** if the files to commit already hold someone else's uncommitted
  edits, or the group has committed changes nobody deployed, New run and the run log say your commit
  or deploy includes them; the run no longer fails for it.
- The hold lists only the files that actually changed (an existing Lake Destination no longer adds
  `outputs.yml`).
- Billy and the MCP tools: `routeDeploy` and `deployOthers` are ignored.
- **Validation, chunk by chunk:** one verdict for the run (No dropped data found, Some evidence needs
  review, Not fully verified) with tiles for chunks verified and events counted, sent and dropped, and
  a table giving every chunk its own verdict and reason. Checks you didn't turn on show Off and don't
  hold the verdict back. `get_run` returns the verdict too.
- **First and last events:** on any chunk, two read-only searches of its window show its earliest and
  latest events and say whether they fall inside the window (a time-zone or `_time` check).
- **Refresh counts from Cribl:** reads missing send metrics, export statistics or result counts from
  the chunks' search jobs again, without rerunning anything.
- **Cache datasets:** lists the caches the older Search Chunker app left (`SearchChunker_RunCache_…`),
  shows when each was created and when retention removes it, adds **Run stopped** (ended before
  sending), and marks a cache that should have been deleted after sending as Orphaned, with the reason.

## 1.3.6

- **Dialogs while the run waits:** Setting up Stream and Cleaning up Stream (a commit and deploy can take
  a few moments), and Checking the counts, Recounting late data and Checking the Lake cache.
- **Lake staging explained:** routing to a Cribl Lake Destination says events arrive about 5 minutes later
  (Stream stages them for 300 seconds by default), on New run, in the Start confirm and on the run page.
- **Delete a run from its row:** the Runs table has a trashcan on each finished, failed, stopped or paused
  run (greyed out while it runs). Ticking several and choosing Delete runs still works.
- **Fixed:** step by step, the Review step didn't show the "Deliver them anyway" box that the duplicate
  delivery error asked for (it was only in the Summary card). The errors now name the box.
- **Alerts:** Send test email, Send test message and Send test alert are grouped under Test before the
  run, with their buttons in one column and each result under its description.

## 1.3.5

- **Fixed: macOS junk in the package.** Packages built on a Mac held hidden `._*` files (AppleDouble)
  next to every file. `npm run package` now sets `COPYFILE_DISABLE=1`, and `verify-package` reads the
  archive itself and fails on them.
- **License:** Apache-2.0 (`LICENSE`, package.json `license`).
- **Safer Stream changes:** one run at a time changes a Worker Group's Routing table (a KV lease),
  and each write is read back and re-applied if someone else saved Routes at the same moment (up to
  three tries). Every Stream write is checked against the app's own ids (`search_splitter_*`).
- **Preview of Stream changes:** the Start confirm and the agent's plan list exactly what each Worker
  Group gets: Route, Output Router, Lake datasets and Destinations, Source, files committed, deploy.
- **Late data:** "Recount late data after N minutes" counts the chunks again after the run and shows
  the windows that gained events, with a pre-filled new run for them. A range that ends near now
  offers to end 5 minutes earlier.
- **Fixed: commit and deploy of Routes.** The app committed `routes.yml`, which Cribl doesn't use; the
  Routing table is `pipelines/route.yml`. Route changes now really are committed and deployed (checked on a
  live org: each commit lists `pipelines/route.yml`), and the uncommitted-edits check looks at the right file.
- **Alert tests:** Send test message (System Messages), Send test alert (the whole alert path to every picked
  target), and an honest Send test email result for `system_email`.
- **Include search results** is on for every alert notification (needed for `{{resultSet}}`); older ones
  are updated in place.
- **Alert search cleanup:** the app deletes its alert saved searches 30 minutes after their last alert and
  creates them again when needed; Health lists them with Delete (new grants: DELETE on the app's saved
  searches, POST `/system/messages`).
- **Logs page:** this app's lines only, from `cribl_internal_logs` plus each run's log: every search it
  started and how it ended, each alert notification Cribl sent, the engine, warnings and errors. Filter by
  time, run, area and errors; a run's menu opens its logs.
- **Alerts:** System Messages (the Cribl bell) is a target; **Send test email** shows Cribl's delivery error;
  the alert message no longer links to "Pack … not found", and existing alert notifications are updated in
  place on the next alert (new grants: notifications PATCH, `/notification-targets/*/test`).
- **Diagrams:** pick a size (S, M, L, Full width) or minimize them; remembered per user.
- **Health page:** the engine's last busy minute, calls and errors by area, recent errors, and runs
  that are waiting and why.
- **Stored-run migrations:** runs carry a schema version; a run written by a newer version is shown
  but not driven.
- **Fixed: undeployed-changes check.** On a real org `/version/files?commit=X` lists the files of commit X,
  as a tree of path segments, not the changes since X. The pre-flight now walks the group's git log
  to the commits newer than the deployed one and lists their files (new read grants `/m/*/version`
  and `/version`).
- **Live Stream test:** `tests/live/stream.live.test.ts` reads a Worker Group's pre-flight, Pipelines
  and Usage Group limits (LIVE=1), and with `LIVE_STREAM=1` routes a run to `devnull`, commits,
  deploys and checks the Routing table is unchanged afterwards.
- **Pipeline choice:** a routed run sends through passthru by default, or any Pipeline the Worker Group has.
- **Templates:** Save as template (New run, Run detail), a Templates page with export and import as JSON,
  Start from a template in New run, and the agent tools `list_templates` and `start_from_template`.
- **Continue from the last good chunk:** a repeating schedule can start each run where the last one stopped
  completing chunks, so a period a failed run missed is searched again.
- **Estimate:** the cost line adds the number of searches and the bytes sent to Stream.
- **Usage Group limit:** Chunks at a time warns when it is above the Usage Group's concurrent-search limit.
- **Engineering:** the engine is split into modules, property tests cover chunk planning, a test-wide
  guard fails any Stream write outside the app's own ids, oxlint, CI, and a tag-driven release
  workflow with a checksum.

## 1.3.3

Stream routing: commit and deploy pre-flight (auto mode waits when others' undeployed changes would
go live; manual mode leaves commit and deploy to you), Cribl Lake datasets as Route targets (creates
the dataset and a Lake Destination), existing Lakehouse Destinations pickable. Docs brought up to date.

## 1.3.2

Fix the Stream commit (name the group). README: install from URL, Git or file.

## 1.3.1

Stream routing to chosen Destinations, with cleanup and reusable Routes.

## 1.2.2

README Install section with an Import from URL link to the release `.tgz`.

## 1.2.1

Animated flow diagrams, the New run wizard, and Fields selects `_time` by default.

## 1.0.7

Fix the Welcome trap, broaden the welcome message, add Kevin Morris as author.

## 1.0.5

Coordinator safeguards, a recommended approach, and docs.

## 1.0.2

First version.
