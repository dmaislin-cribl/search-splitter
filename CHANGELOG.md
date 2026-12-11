# Changelog

Each release is a GitHub Release `vX.Y.Z` with the installable `.tgz` and its SHA-256. Only the
latest release is kept. The release workflow takes its notes from the section for that version.

## 1.3.45

- **Change an alert before you send it again.** **Send alert** (Runs table) and **Send the alert again…** (a run's …
  menu) now open a dialog with the run's alert targets: pick other targets, change the email recipients, or create a
  **New target…**, and test first if you like. What you send to becomes the run's alert targets, and Activity says what
  changed. A finished run that had no alert targets can now get them here (**Send an alert…**) without turning on its
  automatic alerts.

## 1.3.44

- **Send a run's alert again.** **Send alert** in the Runs table, and **Send the alert again** in a run's … menu, send a
  finished run's alert again, with its results as they are now (outcome, chunks, events and delivery), to its alert
  targets, whatever the run alerts on. The app's engine sends it, so the alert search is the app's and is cleaned up as
  usual, and Activity says when Cribl sent it.
- **Logs explains Cribl's func:clone warning.** "Parsing of value expression failed. Interpreting as a string literal."
  is Cribl's own note, logged every time it builds an email notification. Logs now shows it as Info with that
  explanation in Details, and leaves it out of Warnings and errors only. The same goes for "Error deleting notification"
  ("unknown pipeline id"), which Cribl logs for every saved notification when its notification service restarts, just
  before it sets them all up again.
- **Diagrams start open.** The run page's **How the data is moving** and New run's preview diagram are shown
  to start with instead of folded. **Minimize** still folds one, and the app remembers that for you.

## 1.3.43

- **The app now checks that alerts were sent.** A few minutes after an alert's send time it reads Cribl's notifications
  log, and the run's Activity and flow diagram say *Cribl sent the alert notification to … at …*, that Cribl hadn't sent
  it 12 minutes later, or that Cribl reports the target turned off. Cribl doesn't report email delivery, so "sent" means
  it left Cribl. Proven against a real alert in a live workspace (tests/live/alertConfirm.live.test.ts).
- **Alert targets are checked when a run starts**, scheduled runs included. A target that no longer exists in Cribl is a
  warning in Activity, the alert still goes to the others, and with none left a System Message says so.
- **Send test email no longer trusts Cribl's OK for system_email.** Cribl answers OK even when email is turned off for the
  workspace and sends nothing (a known Cribl issue), so the app also looks for Cribl's "Email target system_email is
  disabled" log line and shows an error when it finds it.
- **Stream routing is checked while a run sends.** Every 5 minutes the app checks that the run's Route is still there,
  on and unchanged, and that its Output Router, Destinations and Cribl HTTP Source are too. If one is gone the run pauses
  (a Lake delivery holds) and alerts its targets, and the run page says why; **Resume** sets the Route up again and waits
  for your commit and deploy. Before, only the start of a run checked Stream.
- **Migrations let you choose the destination.** After **Migrate from another tool**, the tool tiles no longer say *Uses
  Export to Lake*; they say *To Lake, Lakehouse, Stream or more: you choose in step 3*. Step 3, Delivery and checks, shows
  every method for a migration instead of folding to the one the goal picked: Export to a Lake dataset (selected to start
  with), Export to a Search dataset (Lakehouse), Direct to Stream, the Cribl Lake cache or Search only. The migration stays
  picked whatever you choose.
- The search job viewer's dialog has a proper heading, so screen readers announce it (it logged an accessibility
  warning in the browser console). Each running job's **Cancel** in Jobs and logs names the job for screen readers.
- **Force stop on a finished run keeps its result.** When a run had finished but Cribl hadn't canceled one of its
  searches, Force stop marked the run Canceled. Now it cancels those searches, stops waiting and leaves the run Completed
  (or whatever it ended as); the dialog and the Activity log say so.
- **A deleted search job reads as gone.** Real Cribl answers a deleted job's details with HTTP 500 ("Cannot read
  properties of null"); the app now checks the job's status and treats it as not found, so canceling or deleting an
  already-deleted job reports it gone instead of failing, and the job viewer says the job expired or was deleted.
- **Your preferences are never overwritten after a failed read.** Resizing or folding a diagram, or dismissing an alert
  on Runs, saved over all your preferences (Easy or Expert, Welcome, diagram sizes) when Cribl couldn't read them at that
  moment. Now nothing is saved then. A page also reads your preferences once instead of up to seven times.

## 1.3.42

- **Easy mode is the default.** New run's Chunks and timing step now just says what the app chose, such as *24 searches
  of 1-hour chunks, about 41,000 events each, 4 at a time, about 20 minutes in all*, with **How the app chose this**: each
  limit it checked (the results limit, an API's most events per request, the size of a retry, search time, how the source is
  stored) and **Set the size** on the one that decided. Nothing to set. **Expert** at the top right of New run (or
  **Change the chunks (Expert mode)**, or Settings → **Easy or Expert mode**) shows every setting as before, plus the same
  explanation under the estimate. The choice is saved per user. A run copied with Run again, a template or a schedule keeps
  its own chunks in Easy mode too.
- **Clearer chunk sizing for APIs.** The explanation says how a Generic HTTP API source (Exabeam, Datadog, Elastic, Grafana,
  Any API and the other tools) was counted (through its own connection), how its per-request limit sizes the chunks (the
  busiest kept at half of it) and what happens to a chunk that reaches it; Splunk (`| stats count`) and paged sources (Splunk
  job and pages, Cortex XSIAM, not counted up front) get their own wording. Help and the README have the whole list.
- **Provisioning instances.** When Cribl Search starts compute for a search (the first one on a dataset after a quiet
  spell), the app shows **Cribl Search: Provisioning instances...** or **Getting instances ready...** at the top of the page,
  on Test query, and as a **Provisioning** pill on the chunk. That wait no longer counts against Test query's or a chunk's
  timeout (up to 5 minutes), and when Cribl couldn't provision compute, Test query and the app's other small searches try
  once more instead of showing an error.
- **Runs that won't stop, fixed.** A search Cribl kept refusing to cancel could hold a run as running forever, and only
  removing the app cleared it. Now:
  - the app cancels such searches as the app through its backend endpoint (only searches it started);
  - refused cancels are retried for 15 minutes, then the run stops waiting and its Activity names the searches;
  - a minute after Stop, a run that still hasn't stopped shows **This run hasn't stopped** with **Force stop** (also in
    the run's … menu), which cancels what it can and marks the run Stopped;
  - Jobs and logs checks a search with Cribl before showing it as running, cancels a running search before deleting it
    (Cribl refuses otherwise), and says whether it really stopped.
- **Test query's 20 sample events** sit in a short box with its own, always-visible scroll bar, so the page no longer grows.
- **Migrate from another tool is one choice**: one tile on New run and one button on Runs; the tool is picked on the next step.
- **Preview mode**: the banner stays at the top of every page, reads **PREVIEW MODE: made-up data, nothing is real**, and an
  orange frame surrounds the app. Sample datasets have plain names (`firewall_logs`, `web_access`, `dns_logs`,
  `windows_security`, `okta_auth`, `cloudtrail_archive`) and the app's `search_splitter_…` connection datasets are hidden
  from the lists. Cancel and Delete in Jobs and logs work, running searches too, and stay done after a reload.

## 1.3.41

- **The app opens on New run.** The first time each user starts the app it still opens on Welcome; after that it
  opens on **+ New run** instead of Runs. Tick **Show this page when the app starts** on Welcome to open there every
  time. A link straight into a page is never redirected.
- **Welcome is at the top of the menu**, above Runs.
- The Welcome page no longer mentions saving a sign-in (sign-ins stay in Cribl's provider).
- **Preview mode.** Choose **Preview mode** in the menu (or **Try it in preview mode** on Welcome) to see the whole
  experience with made-up data. Nothing runs in Cribl or Splunk and nothing is saved in your workspace: every call goes
  to a pretend Cribl in the browser tab. Everything is set up as if it were perfect: Splunk Cloud with DDAA restores,
  every other tool, sample Lake, S3 and Lakehouse datasets, a Stream Worker Group and notification targets. Test query,
  Recommended chunks, Splunk's index list and the restore steps answer with believable results, counts always add up,
  runs finish in a minute or two and a DDAA restore is ready in seconds. Alerts are shown but never sent. A banner offers
  **Start over** and **Leave preview**.
- **New run has four steps instead of five**: Data, Chunks and timing (Time and chunks and How it runs merged),
  Delivery and checks, Notify and review. Each step is much shorter:
  - a picked goal folds to one line with **Change**, and so does the delivery it chose;
  - the diagram is behind **Show diagram**;
  - the step intro sits under the steps instead of in its own card;
  - the time range, set in step 1, shows as one line in step 2 with **Change**;
  - Partition time shows only for day-partitioned sources and the re-partition goal; Event tags are under **Advanced**;
  - migrating from Splunk, step 1 is one card: once connected, the connection is one line, and the SPL built from What
    to copy is one line with **Edit SPL**;
  - the Data step's subtitle names the Splunk indexes (`Splunk: index=fw`);
  - shorter helper text.
- **Run names are filled in**: what the run does (the goal, else the dataset), then the local date and time
  (`Migrate_from_Splunk_202612101530`). Type over it to rename.
- **Splunk Cloud check**: when the connection's address isn't a `*.splunkcloud.com` address, the DDAA restore says so
  and points to Splunk Enterprise under Which Splunk?.
- **Run page**: a finished run's chunk table folds to one line (**Show chunks**) when every chunk is done, and the
  diagram starts folded.
- **Menu**: Templates moved into New run (**Start from a template**, with **Manage templates**); Search jobs and Logs are
  one item, **Jobs and logs**, with a tab each.

## 1.3.40

- **Restore from DDAA, then copy (Splunk Cloud).** Migrate from Splunk asks **Which Splunk?**: Splunk Cloud Platform or
  Splunk Enterprise, guessed from the address. On Splunk Cloud, **Archived in DDAA: restore it, then copy** walks Splunk
  Web's seven restore steps through the app's Splunk connection: sign in, Settings › Indexes, the index, the date
  range (the run's Time range), **Check size**, email, **Restore** (you confirm first), with **Restore status** after.
  Or restore in Splunk Web and tick **I requested the restore**. Splunk documents no restore API, so the app sends the
  calls Splunk Web makes. They are untested against a live DDAA stack; Splunk Web stays the fallback.
- **The run waits for the restore.** Before any chunk, it counts the indexes over the range with `| tstats count`
  every 10 minutes (and reads Splunk's restore status). It copies once Splunk says Success, or the count rose and held
  twice. Then it sends a **restore ready** alert to the run's notification targets and copies with any delivery: Lake,
  Lakehouse, Search only, Direct to Stream or the Lake cache. It gives up after 48 hours (you can change it), or on
  Failed, Expired or Cleared.
- **The run page's Restore from DDAA card** shows the checks, with **Start copying now**, **Restore failed** and, at
  the end, **Clear restore**. The run warns at day 25 of the 30 that Splunk keeps restored data, and reminds you to
  clear the restore when it's done. New run warns when another run already restored the same indexes and range.
- **Splunk Enterprise shows no DDAA at all.** Its archive option reads **SmartStore or frozen buckets**, and its
  connection gets no restore calls.

## 1.3.39

- **The New run diagram fills in as you go.** Steps you haven't reached yet are drawn dashed with **Not chosen yet**
  and the wizard step that sets them, instead of showing defaults such as a new Lake dataset. Each one fills in when
  you reach its step.
- **Pick the data names what the run reads.** For Splunk, the indexes in your SPL (`index=_audit`, `index=_configtracker`)
  and "one Splunk search (SPL)", not the app's connection dataset and "one KQL query"; for other tools, the tool and
  what it copies. The run page's diagram shows the same.

## 1.3.38

- **Time comes first in step 1.** The time range now sits at the top of the Search panel, above Run name and the
  query, instead of under Test query. Test query still runs over it by default, and step 2 shows the same range.

## 1.3.37

- **Time range in step 1.** Start, End and the quick ranges now show in step 1 under Test query, and Test query runs
  over them by default (**Test over** › The run's time range). It's the same range as step 2, so it carries over.
  The first chunk's window and the last 15 minutes to 7 days are still there; the separate custom test window is gone.
- **End takes now.** Type `now` (any case) in End: the run ends at the minute you press Start. End also takes
  `2026-12-10 11:00` with a space.
- **The goal tiles show on step 1 only.** Steps 2 to 5 show just the stepper.
- **Splunk lists internal indexes by default** (`_internal`, `_audit`…); untick **Show internal indexes** to hide them.

## 1.3.36

- **Sign-ins live only in the provider.** The sign-in you type on Connect is kept in the app's Generic HTTP provider,
  which Cribl masks on read; the app keeps no other copy. Help, README and the skill no longer mention secrets.

## 1.3.35

- **Type SPL, not KQL.** When migrating, the Search box has a **Simple** tab where you type the tool's own query
  (Splunk: SPL as in Splunk's search bar; or LogQL, Datadog search, XQL, NRQL…) and an **Advanced (KQL)** tab with the
  full query the app builds. The index pickers fill the SPL; the Splunk panel no longer has its own SPL box. A run's
  page shows the same: **Basic** (the SPL) and **Advanced** (the full query).
- **Test over** in step 1: test the query over the first chunk's window, the last 15 minutes, hour, 24 hours or 7 days,
  or a window you type. An empty test now says the tool answered and held nothing for that window.
- **Fields works for Splunk and other tools.** It sampled `dataset=… | limit 500`, which a provider needing a query
  and a time range refuses ("must be set to exact values by Provider"). It now samples through the run's query over the
  test window (Splunk: `| head 500`).
- **No saved sign-ins.** Built and then taken out before release: the KV store isn't encrypted. Connect asks for the
  sign-in each time, as before.
- Checked live: Cribl Cloud reached a real Splunk 10.6 search head through the app's provider (quoted Bearer header,
  index list), and user and password sign-in ran a oneshot search.

## 1.3.34

- **Migrate from another tool.** New run has a second group of goals, **Migrate from another tool**: Splunk, plus new
  tiles for **Exabeam** (events, alerts, cases), **Grafana** (Loki logs, Prometheus or Mimir metrics, Tempo traces),
  **Elastic** (index documents: logs, APM, metrics), **Datadog** (logs, spans, metrics, events, audit), **Databricks**
  (rows of a table or SQL query through a SQL warehouse) and **Cortex XSIAM** (XQL over any dataset; alerts, incidents,
  audit). **Any API** covers New Relic (NRQL), Microsoft Sentinel (Log Analytics), Falcon LogScale, OpenSearch, Graylog,
  Jaeger, and any other JSON API you describe (endpoint, body, where the events are, time format, limit per call).
- Same three steps as Splunk: **Connect** (the app creates its own Generic HTTP API provider and datasets after you
  confirm; keys stay in Cribl), **What to copy** in the tool's own query language, and where it lands (step 4). Each
  chunk asks for its own window, keeps each event's own time, and is sized under the API's limit per call; chunks that
  reach it are flagged and split. XSIAM XQL starts a query per chunk, waits for it and reads its results. Ask Billy
  plans the same runs (`spec.vendor`). Built from each vendor's API docs and tested against an in-memory Cribl; not yet
  run against the tools, so use Test query first.
- **Welcome's How it works** now shows the same goal tiles as New run, both groups, and opens New run on the one you pick.
- **Fix: Connect to Splunk's headers.** Cribl evaluates provider header values as JavaScript, so the Authorization
  header 1.3.33 wrote (`Bearer …` unquoted) couldn't be read. Header values are now written quoted. Press **Change** and
  Connect again on a connection made with 1.3.33.
- From a browser audit: New run's steps scroll instead of overflowing at 1024 pixels, the Search jobs table scrolls
  inside its card, the flow diagram's and run overview's accessible names now start with their visible text, and
  settings are read once per load (reads within 5 seconds share one request). Heap after a forced GC stays flat over
  repeated in-app navigation.

## 1.3.33

- **Migrate from Splunk is now three plain questions.** Where is the data (in Splunk: hot, warm, cold or restored DDAA;
  or archived to S3: DDSS or SmartStore), **Connect to Splunk**, and what to copy.
- **Connect to Splunk** takes the search head and a Splunk token (or a user and password) and sets up the Cribl Search
  side itself: one Generic HTTP API provider, `search_splitter_splunk`, and its five datasets, after you confirm the list
  of what it creates. No provider or dataset to build by hand any more. The token stays in the provider's Authorization
  header in Cribl; the app keeps no copy. Your own providers and datasets are never changed.
- **Pick indexes from Splunk's own list**, with event counts and dates, plus an optional sourcetype and search terms (or
  write the SPL yourself). **Use their full range** sets the run's dates from the picked indexes.
- One search call per chunk is the default; the search job read in pages and your own datasets moved under **Advanced**.
  The panel says where the copy lands (the delivery in step 4). Ask Billy uses the same connection.
- New permissions: create the app's provider (POST `/m/default_search/search/dataset-providers`) and update it (PATCH);
  upgrading asks you to approve them. Not yet run against a live workspace or Splunk.

## 1.3.32

- **Failed searches say why.** Cribl puts some failures only in the job's `errorStateConfig` (not `completionInfo`),
  so Test query showed "The search failed." and the job viewer "Cribl Search did not report a reason." The app now
  reads both, everywhere it reports a failed job (Test query, chunk errors, the job viewer, Billy).
- **Generic HTTP API: a provider variable the query doesn't set fails the search** (checked live:
  "The following parameters must be set to exact values by Provider exabeam_…: exaFilter"). The failure now says
  which arguments to add (`exaFilter='…'`), and New run's notice says so before you test, instead of "may fail".
  New run's Data step now stays put until the query sets them: **Still needed** names each one. Provider bodies
  written as a JavaScript expression (`JSON.stringify({…filter:`${exaFilter}`…})`) are read the same way.

- **Migrate from Splunk** (new goal in New run → Start from a goal). Copies Splunk data chunk by chunk, so moving off
  Splunk doesn't need Splunk Professional Services: from the search head (hot, warm, cold and restored DDAA data)
  through Splunk's REST search API, or from a DDSS or SmartStore archive on S3. Search head modes: **one call per
  chunk** (oneshot; at most 50,000 events a call, so API limit per request is 50,000, chunks are sized from Splunk's
  own `| stats count`, and Verify counts asks Splunk too) and **job and pages** (each chunk creates a Splunk search job,
  waits for it, reads its results a page at a time as separate Cribl searches, and is checked against Splunk's
  `resultCount`; a failed page starts a new job where that can't duplicate data, or reads the same page again for
  Direct to Stream). You write SPL; the app builds the query, keeps each event's own time and drops Splunk's internal
  fields. The panel lists the four provider endpoints to create, Test query runs job, status and first page, and
  Billy plans these runs with `spec.splunk`. Not yet run against a live Splunk search head.
- New run's preview diagram moved below the step, since it matters most once a run starts.

## 1.3.31

- Docs catch up with 1.3.30: the Tour says New run adds a Generic HTTP API's time arguments for you, Welcome's
  "Pick the data" names Generic HTTP APIs, and the README's feature list and file map cover the Generic HTTP
  provider checks and the API limit per request.

## 1.3.30

- **Generic HTTP API time arguments are added for you.** New run reads the dataset's provider (its endpoints' URL,
  body and headers) to see which `${…}` arguments it takes. When it takes a start and end time (Exabeam's
  `startTime` and `endTime`) and the query doesn't pass them, New run adds `startTime='{{earliest}}'
  endTime='{{latest}}'` right after the dataset by itself, so every chunk asks the API for its own window. **Undo**
  in the notice takes them out again. Ask Billy's plans do the same and say so. The time range itself stays in step 2
  (Time and chunks): the tokens are filled per chunk when each search runs, and Test query uses the first chunk.
- **Catches APIs that return the same events for every chunk.** Cribl stamps events that carry no time of their own
  with the window's end (checked live), so a query without the time arguments delivered the same events once per
  chunk. The notice names the provider's arguments and says when an endpoint takes no time range at all (run it as
  one chunk), and Test query says when every event it got was stamped that way.
- **API limit per request.** Many HTTP APIs return at most N events per call and can't page (Exabeam's Search API:
  3,000). New run's **API limit per request** (Generic HTTP datasets only) sizes chunks so the busiest stays at half
  of it, marks a chunk that returns that many as cut off by the API, and splits and re-runs it where that can't
  duplicate events (Search only, Lake cache, tagged exports). Billy takes it as `sourceLimit`.
- No search-time estimate for Generic HTTP API datasets: an API call's time doesn't follow the window.
- Ask Billy: new read-only tool `check_http_dataset`, and `list_datasets` gives each dataset's kind and provider.
- Needs one more read permission, `GET /m/default_search/search/dataset-providers/*`; without it the notice falls back
  to general advice.

## 1.3.29

- **Dataset kinds by name.** The Datasets page and New run's Datasets picker name every kind instead of folding most into
  "Federated": Amazon S3, Amazon Security Lake, Azure Blob Storage, Google Cloud Storage, Generic HTTP API, Snowflake,
  ClickHouse, Cribl Edge, Cribl Leader, Okta API, Microsoft Graph API and so on. Types the app doesn't know yet get a
  readable name from the type. The Datasets page filters by each kind you have.
- **Generic HTTP API datasets show their provider**, in the picker (`Generic HTTP API · provider NIST`), on the Datasets
  page and on the dataset's own page.
- **The KQL way to pass the time range also works.** `let startISO = strftime(earliestTime(), '%Y-%m-%dT%H:%M:%SZ');`
  before the dataset, then `| where startTime == startISO and endTime == endISO`. `earliestTime()` and `latestTime()`
  follow each chunk's window (checked live), and the query works in Cribl Search too. New run recognizes it for Generic
  HTTP API datasets, and Help, the README and Billy describe it next to the `{{earliest}}` and `{{latest}}` tokens.

## 1.3.28

- **Time tokens for Generic HTTP API datasets.** Cribl doesn't pass the time range on to a Generic HTTP API
  request (it keeps `earliest` and `latest` for the time picker), so the API's own time arguments had to be fixed
  dates. Test query then found nothing whenever those dates didn't overlap the first chunk, and every chunk of a run
  asked the API for the same range. Now write `startTime='{{earliest}}' endTime='{{latest}}'`: each search the app
  starts (every chunk, Test query, the estimate, counts) fills in its own window. `{{earliest}}` is ISO 8601 in UTC;
  `:ms`, `:epoch`, `:epoch_ms` and `:date` give other formats.
- New run notices a Generic HTTP API dataset in the query and says how to pass the range. With fixed dates it warns
  and offers **Use time tokens**, which swaps them for tokens. Other datasets (S3, Lake, Lakehouse) get no notice.
- **Test query** shows the window it searched and, with tokens, the query exactly as it ran.
- Ask Billy, the skill, Help, the README, the Tour and the New run wizard explain the tokens.
- Tested live: the tokens reach Cribl as the job's window, and in Chrome a Generic HTTP dataset's Test query sent the
  first chunk's window.

## 1.3.27

- **Ask Billy covers runs, search jobs, logs and health.** New tools (phase 2 of the agentic plan):
  - **Runs:** one chunk (`get_chunk`), a run's log by level, chunk or text (`get_run_logs`), the Validation checks
    (`validate_run`), re-run chosen chunks (`rerun_chunks`; the card says when that sends duplicates), refresh counts,
    clean up a finished run's Stream Routes (`stream_cleanup`), and run an earlier run again (`run_again`).
  - **Search jobs:** Search history, this app's searches or everyone's (`list_search_jobs`); one job with its counts and the
    run it belongs to; a page of a job's results; a quick read-only search (`run_search`, export and send removed); and
    cancel a job.
  - **Logs and health:** the Logs page (`search_logs`), the Health page (`get_health`), and a digest of what happened since
    a time (`get_activity`).
- **While you were away.** Open Ask Billy after 30 minutes or more and it offers **What happened since your last visit**.
  There's also an **Is everything healthy?** starter.
- Text that comes from Cribl data or logs is marked as data in tool results, so Billy doesn't take instructions from it.
- The same tools are on the agent endpoint for outside AI clients, except `run_search` and the Cribl part of `search_logs`,
  which need the app's chat.
- Tested live: `npm run eval:billy` passes 11 of 11 prompts (4 to 21 seconds each).

## 1.3.26

- **Ask Billy uses Cribl's native tool calling.** Billy (the `cribl_copilot` agent) now gets the app's tools as real tools
  instead of reading them from a text briefing, and his answer streams in as he writes it. He can run several lookups at
  once, and takes up to 12 steps for one message. Where Cribl refuses native tools, the app falls back to the older text
  protocol on its own. Tested live: five prompts (why a run failed, pause a run by name, plan and start a run, list
  datasets, a run name holding instructions) pass in 4 to 9 seconds each.
- **The app approves changes, not Billy.** Every change is a card with the exact settings; **Approve** runs exactly what it
  shows, and if Billy changes anything a new card appears. Billy can no longer approve his own change: before, a `confirm`
  he wrote into a tool call was honoured. One change at a time; writing a new message leaves an open card undone.
- **Billy knows where you are**: the page, the run and tab you have open, or your New run draft.
- **Open links** under each lookup and finished change go to the run, Schedules, Templates or Settings.
- **Billy's answers show their formatting**: headings, lists, bold, code and links to the Cribl docs.
- **A smaller tool list**: `plan_run` returns a `planId` that `start_run` and schedules take in the app's chat, so the run
  spec is sent once. Billy's tool list went from 72 KB to 28 KB per step. The agent endpoint for outside AI clients still
  takes `spec`.
- `start_run` asks for the cost approval (`approve: true`) before its confirmation, so an approved card never fails for
  want of it.
- `npm run eval:billy` runs the live Billy eval.

## 1.3.25

- **Change parallel searches while a run goes.** **Parallel searches: N** at the top of a running or paused run sets a
  new number. Running searches are never interrupted: lower it from 3 to 2 and the 3 running finish, then only 2 run at a
  time; raise it and more start within about a minute. With throughput tuning on, a raise takes effect at once instead of
  only lifting tuning's ceiling. The settings line says when more are running than the new number.
- **The app notices when searches queue in Cribl Search.** When the run's searches wait in the Cribl Search queue for more
  than a minute (past the Usage Group's concurrent-search limit, often because of searches outside the app), the run page
  says how many, how many other searches Search history shows running outside the app and who ran them, and offers to lower
  parallel searches or pause. The log and the AI assistant's `get_run` say the same. Tested live: Cribl reports `queued`
  for searches past the limit.
- **Room to start now** on New run also counts searches running outside the app.

## 1.3.24

- **Pop out works on every flow diagram with size controls**, not only the run page: New run's preview (Your run, step
  by step) and Welcome's example run have **Pop out** beside Minimize too. The button now sits in the diagram's own
  row on all three. A popped-out preview or example keeps animating even when the app's tab is hidden or scrolled away.

## 1.3.23

- **Pop out How the data is moving.** On the run page, **Pop out** moves the live flow diagram into its own window that
  keeps updating, so it can stay on screen while you work elsewhere. Resize the window to resize the diagram; clicking a
  step opens its detail in the app. **Back to the app**, or closing the window, puts it back. If the browser blocks the
  window, the app says to allow pop-ups for the Cribl page.

## 1.3.22

- **Width slider on the flow diagrams.** Beside S, M, L and Full width, a slider sets any width from 480 px up to Full
  width in 20 px steps (How this run moves data on the run page, New run and Welcome). The app remembers it per user,
  like the presets; a preset picked earlier still loads.

## 1.3.21

- **Parallel searches at a time works on the server-side engine.** A run set to 3 at a time could run only 1 when its
  searches took about a minute: the engine has 25 Cribl calls a minute, and it saved the run before every launch,
  polled each search's metrics every pass and let the 10-second launch gap start only one search per step. Now it picks
  every free slot and saves once for all of them, the launch gap allows one start per 10 seconds since the last one (so
  a step a minute later fills every slot), and a search's metrics are first read after 2 minutes. Tested against the
  real tick budget: 3 at a time now runs 3.
- **How it runs shows what's running now.** Room to start now says what running runs are set to use and how many
  searches are running right now. It updates every 15 seconds while the step is open, and has **Refresh**.
- **Send searches from Search history to any destination.** Export results has **Send to a destination…**: New run
  opens with the picked searches (from a run, from Search jobs or from the job viewer) as its source, and you choose
  Direct to Stream, a Lake cache to up to five destinations, Export to Lake or Export to Lakehouse. Each search becomes
  one chunk that reads its stored results with `$vt_results`, so nothing is searched again. Seen live, `$vt_results`
  ignores the time range, so these chunks never split or resize; late recount is off for them.
- **Export results as NDJSON.** Choose CSV or NDJSON (one JSON object per line, nested fields kept), as a plain file,
  .zip or .tgz, still with no row limit.
- **Progress digests while a run goes.** New alert event: a digest of the jobs finished since the last one, every
  N jobs (25 by default) or N minutes (30 by default), whichever comes first, at least 5 minutes apart. New run
  estimates how many a run sends, and previews one.
- **The success alert waits for the Lake arrival check.** A run routed to a Cribl Lake Destination sends its success
  alert once the check is done, with what it found (the subject adds "events missing in Lake" when some aren't there).
  Failures still alert at once.

## 1.3.20

- **Lake arrival check for data sent through Stream to Lake.** A run that routes to a Cribl Lake Destination (one the app
  creates or an existing one) now checks that its events reached Lake. Stream stages those events in files and writes each
  file to Lake only when it closes (Max file open time, 300 seconds by default), so the check always waits at least 300
  seconds after the last send, longer when you set **Wait after the last send** higher or the Destination keeps its files
  open longer. Then it counts the run's events (by `sc_route`) in each Lake dataset once a minute, for up to 10 minutes, and
  compares with what was sent. On by default; turn it off under **Delivery and checks**.
- **The delay is spelled out.** New run, the Start confirmation, the run page's dialog and countdown, the Validation tab and
  the AI tools all say how long the check adds. The run finishes as before, but its verdict stays **Not fully verified**
  until the count is in, and **Events arrived in Lake** needs review when events are still missing.
- **Stream cleanup waits for the staged files.** Cleanup can remove the Lake Destination the run created, so it now waits
  for the arrival check (or 300 seconds after the last send when the check is off) instead of starting as the run ends.

- **Export results has no row limit.** It used to stop at 1,000,000 rows. Now each page of results is written to the file
  as it arrives instead of being held in memory (Chrome and Edge keep large files on disk), so exports of millions of rows
  work; .zip and .tgz are compressed by streaming too. A .zip holds up to 4 GB: for a bigger export the app asks you to
  choose .csv or .tgz.

## 1.3.19

- **Owner shows who ran the run.** The server-side engine searches as the app, so Cribl records the user `search-splitter`
  and the name `unknown`. Search jobs and Export results now show the person who created the run as the **Owner**, and
  **Started from** names the run (**Run: FW backfill**). Cribl Search's own History still shows `unknown`; the app can't change
  that.
- **Runs page totals.** **Across all runs** adds up the runs created in the last 24 hours, 7 days, 30 days or all time: runs by
  delivery, data searched (bytes and events read, from Cribl job metrics), events found and delivered (and dropped), the source
  check, time covered and chunks done, search time, and how many finished runs passed Validation. Each run keeps its figures in
  its summary; runs saved by older builds are read once to compute them.
- **Re-run chunks from Validation.** A chunk that needs review (or failed or was stopped) has **Re-run**, and **Re-run the chunks
  that need review** does them all. The app says first what it does to the data: Search only and an unsent Lake cache have no
  duplicates; Direct to Stream and exports deliver the chunk's events again, so the destination gets them twice, and the button
  says so. A Lake cache that was already sent can't be re-run in place; **Run this window again** opens New run for that window.
  The earlier job stays openable and exportable.
- **Chunk details and log download.** **Details** on a Validation row shows the chunk's window, status, attempts and re-runs,
  counts, data read, search time, its search jobs, what Validation found and its own log lines. **Download the run's log** and
  **Download this chunk's log** save the log as tab-separated text.

## 1.3.18

- **Export results from Search history.** A Search only run's page has **Export results**: it lists every chunk's search
  (including the server-side engine's jobs, which Cribl shows under All History), whether Cribl still has it and its count,
  and downloads the picked ones as one CSV or one CSV per search, as .csv, .zip or .tgz. Optional `job_id`, `chunk_start`,
  `chunk_end` and `time_utc` columns. Other runs have it in the … menu.
- **Search jobs: Event count, check boxes and export.** A new **Event count** column shows what each job kept (**N of M
  (limit)** when the results limit cut it off). Tick any jobs and choose **Export results of N**, or use a row's download icon.
  The job viewer has **Export results** beside Open in Cribl Search.
- **Cut-off searches are named.** The export reads Cribl's stored and matched counts and says when a search kept fewer
  events than it matched, and lists expired searches, so a partial file is never mistaken for a complete one.
- **Started in this app shows every app search.** It listed only searches recorded from a Results tab, a dataset's Search tab or
  the job viewer, so run chunks and New run estimates never showed and the view was often empty. It now lists every job Cribl
  tags with the app's id among the newest 600 in Search history, plus the recorded ones, and **Started from** says
  **A run (server-side engine)**, **A run**, **New run estimate** or **This app**.
- Actions on Search jobs stay on one line, and expired jobs no longer show Running… or a Cancel button.

## 1.3.17

- **Still needed says which step.** New run's Summary groups what blocks Start by the step it is fixed on, each with the
  step's number and name and a **Go to step** link. The current step's problems come first; when there are none, it says
  "Nothing more on this step. Later steps still need:", so a reminder such as choosing a Stream Destination is clearly for
  step 4, not the one on screen.
- **Commit and deploy from the app, after you review.** A run on hold for Stream now has **Review, commit and deploy**: it shows
  each file the app changed with its diff, what it added, the other uncommitted files it leaves alone and any undeployed
  changes the deploy would also make live (tick to confirm), then commits only the app's files with a message naming the run
  and deploys that commit. It refuses when a file also holds someone else's uncommitted edits. The engine still never commits
  or deploys on its own. New grants: `version/diff`, `version/commit` and the group deploy.
- **Reusable Route: see it, and choose what happens after.** New run previews the Route (position, id, filter, Pipeline,
  output) and says whether it is already in Stream. When the run ends, keep it (recommended), disable it or remove it; the app
  does so only when no other active run uses it.
- **Query errors stop the run at once.** A query Cribl can't parse fails the first chunk without retries, marks the rest
  *Not started* and ends the run *Failed* with Cribl's message. Fixed the cause seen in Partition time: Cribl KQL rejects
  exponent numbers such as `1e3`.
- **Partition time.** Re-partition by hour now starts from `_time`, or a time field from the event: **Load an example event**
  lists the event's fields, and **How the folders change** shows its folder by day and by hour.
- **Parquet by default, no Lake Partitions.** New Lake datasets are Parquet unless you choose JSON. Lake Partitions are no
  longer offered: they belong with the Stream Workers that write the data.
- **Safer default time range.** New runs start with a whole hour that ended at least an hour ago. Quick ranges end 5 minutes
  ago (with **End now instead**), and an end near now offers **End 5 minutes ago**.
- **Next waits for the step.** Next is blocked until the step is complete, and a Lake dataset or destination you picked but
  didn't add counts as missing. Destinations have one Add button per kind.
- **Alert preview.** Notify shows the message each target gets, and for email the subject and body.
- **Validation explains its wait.** Verify counts says up front that it adds a count after the chunks, and how long Lake
  staging takes.
- **Confirmations can be closed.** Every confirmation (Stop run, Delete, and so on) has an X and Cancel and closes with Escape.
- **Latest activity stays readable.** Repeated messages show once with "(N times)", and long lines are cut to two lines.
- **Even tiles.** The goal tiles on New run, the delivery methods on Welcome, the chunk-size presets and the Delivery list
  are laid out as an even grid: every tile in a row has the same width and height, and titles no longer break word by word.

## 1.3.16

- **Alerts say what happened.** Each notification now carries a short summary of the run, written in full, with no
  `{{resultSet[0].message}}` placeholder left in email. Email gets a subject naming the run and its outcome
  (`Search Splitter: "fw replay" finished`) and a few lines: outcome, chunks, delivery and run id.
- **No more duplicate bell entries.** Cribl copies every notification to System Messages, so when System Messages is picked
  with other targets the app no longer sends it separately, and the finished message isn't posted twice.
- **Slow steps show progress.** *Checking the counts* and *Recounting late data* show a bar of chunks counted and the time
  left; *Checking the Lake cache* shows the time so far against the usual few minutes and the next count; Lake Destinations
  through Stream count down the 5-minute staging; alerts count down to when Cribl sends them, and say email can take a few
  minutes more. The stage tiles, the diagram, Time left and the dialog all show it.
- **One progress dialog per run.** A wait that follows another takes over the open dialog, and once you close a wait dialog
  the run's later waits stay on the page, so *Keep it running in the background* doesn't pop up twice.
- **The run page leads with the detail.** The timeline and the Chunks, Results, Validation and Activity tabs now come right
  after Run status, so they are visible without scrolling; the live diagram moved to the bottom. The Stream card stays
  above the tabs while you need to commit and deploy.
- **Ask Billy is sturdier.** Requests send the context Cribl's own clients send, replies are read correctly when the agent
  answers line by line with tool traffic first, `open_investigator` is tried as a fallback, and a failure names each agent's
  HTTP status and error.
- **Choose the format of every new Lake dataset**: Parquet or JSON, plus Lake Partitions, for Lake cache destinations and
  Lake datasets written through Stream, not only Export to Lake. For S3, Azure Blob or GCS Destinations (federated),
  Route to Destinations shows the format each writes and, under **Format that lands in object storage**, says where to
  change it in Stream when it isn't the one you choose (Parquet, JSON or Raw); the app still never edits Destinations.
- **Test on the first chunk is now Test query.** The last New run step no longer repeats its list in the Summary card; the
  Review list gains the Estimate.
- The Alerts panel says alerts go out after the run ends, and that email can take several more minutes.

## 1.3.15

- **Re-partition by hour.** Datasets now shows how each dataset is partitioned. Sources partitioned only by day, such as
  Amazon Security Lake (`…/eventDay=20230428/…`), are marked **By day** and offer **Re-partition by hour**. It exports the
  source into a new Cribl Lake dataset, which Cribl partitions by hour:
  - **Event time** sets each event's `_time` from its own field (for Security Lake, `time` in milliseconds), so a day's events
    don't all land in one hour. **Check event time** shows how many hours a sample spans before and after.
  - The new dataset is **Parquet**, with up to three **Lake Partitions** taken from the source's path (such as source and region).
  - Chunks are suggested as whole days, because shorter chunks each list the whole day of objects again. The Recommended
    approach card says so and offers **Use 1-day chunks**.
- Event time works with every delivery that writes, and Billy and AI clients can use it (`eventTimeField`, `lakeFormat`, `lakePartitions`).
- Help, the Tour and the Welcome page describe Re-partition by hour.
- The New run summary's buttons wrap instead of spilling over the form when the column is narrow.

## 1.3.14

- **Progress dialogs close themselves.** *Checking the Lake cache*, *Checking the counts* and the
  other "working on it" dialogs close after 15 seconds (the footer counts down) and the run keeps
  going in the background. Dialogs that ask you to commit and deploy in Stream stay open.
- **Run query and Copy line up with the Time range box** on the Results tab and wherever the query
  panel appears.

## 1.3.13

- **Alert emails show the message.** Notifications now use `{{resultSet[0].message}}`, so email,
  Slack and the other targets get one line, such as `Search Splitter: "fw replay" finished: 24 of
  24 chunks.` Before, email showed the placeholder `{{resultSet}}` itself. *Include search results*
  is now off on the app's notifications, so no result table is added. Alerts already queued keep
  the old template; the next alert uses the new one.

## 1.3.12

- **Every delivery option explains itself.** Picking a delivery (Lake cache, Direct to Stream, Export
  to Lake, Export to Lakehouse, Search only) now shows what it does, why you'd choose it, what to
  watch for and what is left afterwards. The same explanation appears under New run's Delivery
  choice, under its goals, in Welcome's example run and above each method's diagram in Help.
- **Start from a goal picks one goal.** Choosing *Summarize a long range* no longer also selects
  *Search a long range* (both use Search only). The goals are now tiles that say which delivery each
  uses, matching Welcome's method tiles, and the Runs page's goal cards name it too.
- **Shorter quick ranges.** The time range now offers Last 5 minutes, Last 15 minutes, Last hour and
  Last 4 hours next to Last 24 hours, 7 days and 30 days. Ranges under a day end at the current
  minute; a day or longer still ends on the hour.
- **"Chunks at a time" is now "Parallel searches at a time"** on New run, Settings, Change… on a
  running run, Help, the Welcome demo and the agent. Saved runs and settings are unchanged.
- **The chunk-size table no longer runs under the Summary.** It scrolls sideways inside its column.
- **Alerts: tick any combination.** *Alerts* (New run and Schedule) are now checkboxes instead of
  one choice: *If it fails or finishes with errors*, *When it finishes with no errors* and, for Lake
  cache runs, *When the cache is complete (totals checked, before delivery)*. For a Lake cache run
  the success alert reads *When it is delivered to the destinations*, so ticking both gives two
  notifications: one when the cache is ready, one when it has been delivered. Nothing ticked means
  no alert. Runs, templates and schedules saved before 1.3.12 keep alerting as before. The agent
  takes `alertEvents` (`failure`, `success`, `cache_ready`); `alert` still works. Schedules now keep
  the notification targets chosen in New run (they were dropped when the schedule set the alert).
- **The run page shows the whole run on one screen.** A new *Run status* card at the top replaces the
  four metric cards. Its first line says what is happening and what to do next, with the button for
  it: for a Lake cache run whose cache is complete, *The cache is complete and checked: N events.
  Nothing goes to … until you choose Deliver*, next to **Deliver**. Under it are the progress,
  events, time and engine, then one tile per stage (the six steps, plus Stream and the latest
  activity), yellow when the run waits for you and red when a stage failed, each one click from its
  detail. The diagram below no longer repeats the step tiles.
- **"Check the counts" is now "Validate"**, matching the Validation tab it opens. In Validation,
  *Everything in the cache was sent* says *Waiting* and why (the cache is ready and waiting for you
  to choose Deliver) instead of *Unknown · Not sent yet*.
- **System Messages at each stage.** New runs post one short line to the Cribl notification bell
  when they start, go on hold in Stream, have the cache ready to deliver, start delivering, and
  finish or fail. On by default; turn it off under *Alerts* (`stageMessages` for the agent). A stage
  already covered by an alert to System Messages is not posted twice.
- **Shorter notifications.** Alerts to Slack, email and the other targets now carry one line
  (`Search Splitter: "fw replay" finished: 24 of 24 chunks.`) instead of every field of the alert
  event; the email subject is *Search Splitter*. Test messages are shorter too.
- **Dig into Health errors.** Each area's *Errors* count on Health opens its recent failed calls:
  time, method, path, HTTP status, what it means, Cribl's message, and *Expected* (the app handles
  it: a KV key not saved yet, something that already exists, throttling) or *Needs a look*. Counts
  that are all expected say so instead of showing red. Engine errors link to Logs.
- **Datasets: a tidier Actions column.** *Migrate to Lakehouse* and the delete icon sit on one line,
  in the same place on every row.
- **A clear pop-up when the cache is ready.** With *Deliver automatically* off, opening (or
  watching) a Lake cache run whose cache is complete asks *The cache is complete: deliver it now?*,
  with what goes where. *Not yet* keeps it waiting. New run says under the checkbox what each
  setting does, and the Start dialog says so too.
- **Lake datasets in a Stream route are easier to follow.** Under *Cribl Lake datasets (optional)*,
  pick or name a dataset and choose *Add dataset*. The added datasets show as *This run writes to*,
  each saying the Stream side is handled for you (or already set up by an earlier run and reused),
  and the form folds into *Add another Lake dataset*. The app's own `search_splitter_lake_*`
  Destinations no longer appear in the *Stream Destinations* list as a second, oddly named way to
  pick the same thing, and summaries say *Lake dataset fw_replay* instead of the Destination id.

## 1.3.11

- **The Notify box says who gets what.** In the flow diagram (Welcome, Help, New run and every run
  page), step 6 now names each alert target and what it gets, for example *If it fails, send email
  someuser@co.com via system_email; a Slack message via slack_soc*. Email shows its recipients
  (the first, then +N), and Slack, PagerDuty, webhook, Amazon SNS and System Messages each say what
  they send. After the alert it starts with *Sent*, or shows the notification problem. When the
  targets don't fit on one line it ends in *+N more*, and hovering shows them all.

## 1.3.10

- **New runs to Stream use a reusable Route by default.** *A reusable Route for every run to these
  Destinations* (one per Worker Group, Destination set and Pipeline) is now preselected on New run
  and is what the AI agent uses unless asked otherwise. The first run adds it and waits for one
  commit and deploy. Later runs, including scheduled ones, find it in place and start at once, with
  nothing to commit, deploy or clean up. *A Route just for this run* (two commits and deploys,
  nothing left in Stream) is still one click away. Runs, templates and schedules saved earlier keep
  the Route they had. The Start confirmation says which one applies and how many commits and
  deploys it means.
- **Check spam for alert email.** Alerts and Send test email now remind you that spam filters often
  catch these automated messages: check your Spam or Junk folder and mark one Not spam. A Gmail
  inbox was filing `system_email` alerts there. Help and README say so first under *No email?*, and
  explain that an OK from Send test email means Cribl's mail service accepted the message at once.

## 1.3.9

- **Clear steps whenever Stream needs you.** Routing a replay to Stream needs two commits and deploys
  that only you can do: one before the run sends and one after it, to make the cleanup live. Each
  time, the app now shows numbered steps: open Worker Group G in Stream (a link to its Routes page,
  where Commit & Deploy is), commit the listed files (with Copy commit message), deploy G, and the app
  carries on by itself. They appear on the Start confirmation as a preview, in the run's dialog, on
  its Stream routing card and on the Cleanup page. A banner at the top of every page, **Stream needs
  you: commit and deploy**, names each group and the runs waiting on it.
- **The app now sees when a cleanup is live.** After a run removes its Route, Output Router and
  Cribl Lake Destinations, it checks every 30 seconds, for up to a day, and marks the cleanup live
  once the group runs a new version. Use **Check again** after that. Until then the Runs list shows
  **Cleanup: commit and deploy in Stream** under Needs attention. The Stream routing card lists what
  was removed and what was kept. For each Lake dataset the run created, it says the dataset holds
  the replayed events and links to it in **Datasets**, where you delete it.
- **New Cleanup page** (menu Cleanup, replacing Cache datasets). Its tabs:
  - **Stream items:** the app's Routes, Output Routers and Lake Destinations in every Worker Group,
    with who added them and what still uses them. Delete a left-over one after a confirmation, then
    commit and deploy.
  - **Lake datasets:** the datasets the app created, each with a link to delete it in Datasets. The
    app never deletes them.
  - **Cache datasets.**
  - **Alert searches:** moved here from Health.
  - **Other:** Cribl HTTP Sources a run turned on.

  The old `/datasets` link opens the Cache datasets tab. No new permissions.
- **Datasets no longer has a Dataset Intelligence column.** Each dataset's Dataset Intelligence tab is
  unchanged.
- **Alerts leave Cribl in about 1 to 3 minutes instead of 6 to 10.** Until now each target had one
  saved search that ran every 5 minutes over the alerts from 10 to 5 minutes earlier. Now each alert
  (success, failure or errors, and Send test alert) writes its event and then gets its own saved
  search, `search_splitter_alert_<alert>`, scheduled once for the next whole minute at least a minute
  away, with Cribl's random start delay (jitter) turned off. It reads only that alert's event, with
  one notification per target, so each target is notified once. The app deletes it about
  30 minutes later, and also deletes the per-target searches earlier versions kept. New alert events
  don't carry the field those older searches matched, so a leftover one can't send them again.
  The app no longer updates notifications in place, so the PATCH notification grant is gone.
- **The alert search cleanup no longer retries what it can't delete.** A search made by **Send test
  alert** in the browser belongs to the user who sent it, and Cribl refuses the app's engine when it
  tries to delete it (HTTP 403). The cleanup used to try again every 10 minutes. Now it records the
  refusal (KV `alertforeign/<id>`) and stops, and **Cleanup > Alert searches** says so, with **Delete**
  (which runs as you).
- **Start this run? fits on screen again.** On New run, the Start confirmation was a narrow alert that
  grew with its text, so for a run routed to Stream (with Lake staging and the list of Stream changes)
  it ran off the bottom of the screen and its Start run button couldn't be reached. It is now a wide
  dialog whose text scrolls, with Cancel and Start run always visible at the bottom, and the
  explanation is split into short paragraphs. The approval dialog (Approve and start) uses the same one.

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
