# Search Splitter

[![CI](https://github.com/dmaislin-cribl/search-splitter/actions/workflows/ci.yml/badge.svg)](https://github.com/dmaislin-cribl/search-splitter/actions/workflows/ci.yml)

Run one long Cribl Search query as many smaller time-chunked searches. Runs execute on Cribl, so they keep going after you close the browser.

## Install

There are three ways to install. All three give you the same app, and upgrading keeps your runs, schedules and settings. Each way starts in Cribl at **Apps > Add App**.

| Option | Best when | What you give Cribl |
|---|---|---|
| 1. Import from URL | Cribl can reach GitHub, and you want a specific version | The release's `.tgz` link |
| 2. Import from Git | Cribl can reach GitHub, and you want to upgrade from one fixed address | The `search-splitter-app` repository URL |
| 3. Import from file | Cribl can't reach GitHub, or you want to check the file first | A `.tgz` you downloaded |

### Option 1: Import from URL

Choose **Import from URL** and paste:

```
https://github.com/dmaislin-cribl/search-splitter/releases/download/v1.3.45/search-splitter-1.3.45.tgz
```

That link installs version 1.3.45. Every release on the [Releases](https://github.com/dmaislin-cribl/search-splitter/releases) page has its own link, under **Assets**.

### Option 2: Import from Git

Choose **Import from Git** and paste:

```
https://github.com/dmaislin-cribl/search-splitter-app
```

Leave the branch or tag empty. [search-splitter-app](https://github.com/dmaislin-cribl/search-splitter-app) holds only the packaged app and is updated with every release, so it always has the latest version. Don't use this repository, `search-splitter`: it holds the source code, which Cribl can't install ("App is missing static/index.html").

### Option 3: Download the release and import from file

1. Open the [latest release](https://github.com/dmaislin-cribl/search-splitter/releases/latest).
2. Under **Assets**, download `search-splitter-1.3.45.tgz`. Don't use the "Source code" downloads: they aren't the packaged app.
3. In Cribl, choose **Import from file** and select the downloaded `.tgz`.

To check the download, get the `.sha256` file from the same release and run `shasum -a 256 -c search-splitter-1.3.45.tgz.sha256` in the folder that holds both files. It prints `OK` when the file is intact.

### After installing

Review the permissions the app asks for, its backend endpoint and its schedule, then approve them. Then share the app with the people who should use it.

### Upgrading

Open the three-dot menu on Search Splitter and choose **Upgrade**. Use the same option you installed with:

* **Import from URL:** give it the newer release's link.
* **Import from Git:** upgrade from the same `search-splitter-app` URL.
* **Import from file:** download the newer release's `.tgz` and select it.

A new version can ask for new permissions; approve them when asked.

## Summary

Search Splitter is a Cribl app for pulling back more data than a single search may return. It splits a time range into back-to-back windows and runs your KQL query once per window, several at a time. It tracks every chunk, retries failures, splits chunks that hit the row limit, and delivers results to Cribl Stream directly, through a Cribl Lake cache, or into a Lake or Lakehouse dataset you keep. A server-side engine drives each run, so closing the tab, switching tabs or logging out does not stop it.

## Quick Start

1. Install the package (see [Install](#install)), approve its permissions, and share it with its users.
2. Open the app. The first time, **Welcome** explains what the app does and why, with a diagram of the flow. Choose **Take the one-minute tour** there for a page-by-page walkthrough.
3. Choose **New run**, pick a dataset, write the query and set the time range (it starts as one whole hour that ended at least an hour ago, for example 12:00 to 13:00 at 14:20, so late events have arrived; change either end, or pick a quick range from Last 5 minutes to Last 30 days. Quick ranges end 5 minutes ago, because the newest events may still be arriving: New run says so and offers **End now instead**. An end you type within 5 minutes of now gets a warning and **End 5 minutes ago**. Type `now` (any case) in **End** to end the run at the minute you press Start). The time range also comes first in step 1, above the query, so you can test over it; it carries over to step 2. **Recommended chunks** sizes the chunks for you.
4. Choose where the events go, then **Start run**. Follow the run on its page, or close the browser and come back later.

## Help Inside The App

* **Help** in the menu explains every page, feature, setting and permission, with answers to common questions and a contents list.
* **Welcome**, at the top of the menu, is the start page: what the app does, why it matters, and an interactive example run: pick a delivery method, datasets, a range, a chunk size and parallel searches at a time, and an animated diagram plays the run with made-up data (no Cribl calls). Click any step to see what it does. It opens by itself the first time each user starts the app. After that the app opens on **+ New run**, or on Welcome every time if they tick **Show this page when the app starts** (saved per user in the app's KV store, never in the browser). It never replaces a link straight into a run or page.
* **Diagrams in Help.** Help has an animated diagram for each delivery method (Lake cache, Direct to Stream, Export to Lake, Export to Lakehouse, Search only), plus diagrams of the coordinator funnel, how chunks recover, and throughput tuning.
* **Tour** in the menu opens the one-minute walkthrough of each page. It also opens from **Take the one-minute tour** on Welcome and from Help.
* A small circled **?** next to each major area shows a short explanation as soon as you point at it or tab to it.

## What This App Does

**Search any amount of data, over any time range, and deliver all of it.** Backfilling a new tool, migrating to Cribl Lake, answering an audit or rebuilding a SIEM after an outage can mean searching months or years of data, often terabytes or petabytes spread across Lake, Lakehouse, S3 and other federated sources. One search that big runs for hours, hits row limits and can time out before it returns. Search Splitter turns it into many small searches that each finish quickly. You choose how to split it: by time window (minutes, hours, days or weeks) or by how many results each search should return, or let it measure the data and recommend a size. It runs them in parallel on Cribl, now or on a schedule, retries and re-splits what fails, checks every count, and delivers the results to Cribl Stream, Cribl Lake, Lakehouse or up to five destinations at once. A Cribl notification target is told when the run ends.

* Primary purpose: Run a KQL search over a long time range as many smaller searches, so each stays under a data source's row limit, and deliver the results reliably.
* Key capabilities:
  * Preview mode. Choose **Preview mode** in the menu to try the whole app with made-up data: nothing runs in Cribl or Splunk, and nothing is saved in your workspace. Every connection is already set up (Splunk Cloud with DDAA restores, the other tools, Lake, Lakehouse, Stream), Test query, Recommended chunks, Splunk's index list and the restore steps answer with made-up results, and runs finish in a minute or two. See [Preview mode](#preview-mode).
  * Step-by-step New run. New run is a four-step wizard (Data, Chunks and timing, Delivery and checks, Notify and review) with **Previous** and **Next**, so only one section shows at a time. Once you pick a goal, the goal tiles fold to one line (**Goal: Migrate from Splunk · Change**), and step 3 shows the delivery the goal chose as one line until you choose **Change** (a migration from another tool shows every delivery method instead, because you choose where the data goes). Below the step, a preview (open to start with; **Minimize** folds it, and the app remembers) draws the run you are setting up (your datasets, chunk dates, parallel searches at a time, check and destinations) and plays it as an animation, labelled Preview because nothing runs until you start it; click any box to jump to that step. It fills in as you go: a step you haven't reached yet is drawn dashed with **Not chosen yet** and the wizard step that sets it, instead of the defaults. **Pick the data** names what the run reads: the Splunk indexes from your SPL (`index=_audit`), or the tool and what it copies, with the kind of query (one Splunk search, one XQL query…). The last step lists every choice with **Change** links before **Start run** or **Schedule…**. **Still needed** in the Summary groups what blocks Start by the step it is fixed on, with the step's number and a **Go to step** link: the current step's first, then later steps ("Nothing more on this step. Later steps still need:"). **Next** is blocked until the step on screen is complete; it then says **Finish this step before going on** and lists what is missing. A Lake dataset or Stream destination you picked but didn't add (**Add Lake dataset**, **Add Stream destination**, **Add Lakehouse dataset**) counts as missing, so it isn't silently left out. **All on one page** shows every setting at once; both layouts edit the same run.
  * Live flow on every run. A run's page shows the same diagram live: running chunks pulse, data moves into the step that is working, the count check and each destination fill, and a progress bar under each step shows how far it has got, next to events, events a minute, parallel searches at a time and time left. Click a step to open its detail. The Notify box names each alert target and what it gets, for example "email someuser@co.com via system_email; a Slack message via slack_soc" (hover it for the full list when they don't all fit).
  * Background execution. Runs always execute on Cribl: a backend function advances them every minute with no browser open. New runs can't start until backend functions are available.
  * True parallelism. Run 1 to 8 parallel searches at a time (configurable), with automatic back-off when Cribl Search throttles new searches. Parallel searches at a time warns when it is above your Usage Group's concurrent-search limit. The server-side engine has 25 Cribl calls a minute, so it starts every free slot in one step with one save (1.3.21; before, a run set to 3 at a time could run only 1 when its searches took about a minute). On **How it runs**, **Room to start now** shows what running runs are set to use and how many searches are running right now; it updates every 15 seconds while the step is open, and **Refresh** reads it at once.
  * Throughput tuning (on by default for new runs). Every export, and any send after a `sort`, `summarize`, `join` or `limit`, goes through the Search coordinator, so past a point more parallel searches at a time just queue behind one node. The run starts at about half your parallel searches at a time and adds one while events delivered per minute keep rising by at least 10%; when one more stops helping, it steps back, holds for 15 minutes and tries again. It never runs more than you set, and the run page's **N of up to M at a time** shows where tuning is now. Turn tuning off to run your number from the start. Chunks also start at least 10 seconds apart on average (configurable): a step can start one chunk per 10 seconds since the last start, so a step a minute later fills every free slot.
  * Stall detection (on by default for new runs, 15 minutes). About once a minute the engine reads each running search's metrics (events and bytes read, events sent). A search whose counters stop moving for the set time is canceled and retried where that can't duplicate data (Search only, Lake cache, tagged exports, or a send that hasn't sent anything yet), and split in half if it stalls again. Otherwise it fails with a note to check the destination.
  * Recommended approach. In New run, under Delivery, the app suggests a faster way to move the data when the size or query calls for one, and changes nothing until you choose it. A Lake or Lakehouse export (or Lake cache run) of 100 million events or more, 1 TB or more, or a month or more of data without a size scan, is recommended **Direct to Stream**, because every export goes through the Search coordinator while `send` runs on every executor. The card says what gets better and what you give up: Stream needs a route to the final destination, a chunk that fails part-way isn't retried on its own, and Lake cache runs lose the cache check and their several destinations. A Direct to Stream query with `sort` gets **Remove sort**; `summarize`, `join` and similar are explained only. With throughput tuning off and 3 or more parallel searches at a time, it suggests turning tuning on. Choose the action, or **Keep my choice**: the card folds into a note, and the Start summary says what was recommended and that you kept yours. Billy's `plan_run` returns the same recommendations and asks before changing anything.
  * Diagnose slowness. On a run's **…** menu, reruns the slowest finished chunk's window as a count-only search, without its export or send, so it writes nothing. If reading alone is much faster than the chunk was, delivery (for exports, the coordinator) is the slow part; if it takes about as long, the source is. The result and what to try next stay on the run's page; when delivery is the slow part of an export, **Open in New run with Direct to Stream** copies the run's settings with `send` instead (nothing starts until you choose Start).
  * Recommended chunks (on by default). Once you set the query and time range, the app measures the data: one count search for ranges up to a day, or six 10-minute samples spread across longer ranges, so a year of petabytes costs six small searches. From the event rate, the busiest sample and how long Cribl took to search each second of data, it picks the largest chunk size where each search takes about 10 minutes, stays under half the chunk timeout and, when the row limit applies, holds at most half of it. The busiest chunk also stays under about 1,000,000 events, even with a 10,000,000 results limit, so a failure never redoes a huge search. Three recommendations are offered as tiles: **Safer** (smaller chunks), **Balanced** (the default) and **Faster** (fewer, larger chunks inside the limits); each says what a failed chunk would redo. With no query, it splits the range into about 24 chunks.
  * Chunk size options. A table beside the recommendation shows smaller and larger sizes with the number of searches, events per chunk, time per search, time for the whole run and an outcome (Recommended, OK, Slower, Risky or Blocked). Step the size with **Smaller chunks** / **Larger chunks**, or choose **Use** on a row.
  * Query tips. Under the query, the app flags slow or risky syntax and scan results, following Cribl's Optimize Log Searches guidance: unnamed or wildcard datasets, `where` filters that belong before the first pipe, `contains` where `has` would do, `lookup`/`sort` before filters, separate `extend`s, per-chunk `sort`/`limit`/averages, large events with no `project`, slow reads, bursty data, and `send` with tee. Safe rewrites have an **Apply** button.
  * Ask Billy. A conversation with the Cribl AI Copilot in New run. Billy is briefed on the app's delivery options, the current settings, the size estimate and the query tips. Describe the goal ("replay last month of denies to our SIEM") and Billy recommends the delivery, chunk size and tee, shown as a card you apply in one click. `/query` writes KQL from plain English with Billy's KQL assistant, `/optimize` rewrites the query, `/explain` explains it, `/plan` recommends an approach. Needs Cribl AI turned on with its terms accepted. The app tries Cribl's `cribl_copilot` agent, then `open_investigator` and `search_agent`; if none answers, the message names each agent with its HTTP status and error.
  * Several datasets in one run. Pick more than one dataset and every chunk reads them together with `(dataset="a" or dataset="b")`, so all their events go to the same destination in one run.
  * Change parallel searches while a run goes. On a running or paused run, **Parallel searches: N** at the top of the run page sets a new number. Running searches are never interrupted: lower it from 3 to 2 and the 3 running finish, then only 2 run at a time; raise it and more start within about a minute. With throughput tuning on, the run goes to your new number and measures again from there.
  * Queued searches and searches outside the app. Cribl Search queues searches past your Usage Group's concurrent-search limit, and searches from people, dashboards and scheduled searches count against the same limits. When the run's searches wait in that queue for more than a minute, the run page shows **N searches are waiting in the Cribl Search queue**, with how many other searches are running outside the app and who ran them (from Search history), and the log says so. Lower parallel searches, pause until the others finish, or wait. On New run, **Room to start now** also counts searches running outside the app.
  * Pause and resume. **Pause** lets running chunks finish and starts no new ones; **Resume** carries on from where it stopped. While paused, **Change chunk size** re-plans only the chunks that have not started (same time covered, nothing redone), and can change how many run at a time.
  * Time estimates. New run's Summary shows the expected events, data read, the number of searches, total search time, an estimate of the bytes sent to Stream (for Direct to Stream and Stream destinations), and time from start to finish. The run page shows the time left (also while paused) and the estimated total.
  * Stored objects. For Lake and S3 datasets the estimate also runs `.show objects(...)`, a listing that reads no data, to report the stored objects and bytes in the range and about how much each chunk reads.
  * Size chunks by events per search. Enter about how many events each search should handle; the app sets the chunk length from the event rate, which sets how many searches the run makes. Also available in **Change chunk size** on a paused run, using the rate the finished chunks saw.
  * Adaptive chunk sizing (on by default). Halves chunks that have not started when finished chunks show they would come close to the row limit or the timeout, and splits a timed-out Search only chunk instead of retrying it whole.
  * Throttle awareness. When Cribl Search refuses new searches, the run lowers how many chunks run at a time and raises it again as searches are accepted.
  * Split a run that is too big. When the chunks are over the per-run maximum, **Start N runs** creates parts that cover exactly the range. Choose how they start: back to back, staggered N minutes apart, or all at once. Lake parts each get their own cache.
  * Staggered and cascading starts. New run recommends how to start, from the searches already running and your Usage Group's concurrent-search limit. A single run can start now, in N minutes, or after another run finishes. Schedules can spread each start by a stable 0 to N minutes, so schedules due at the same time don't launch together.
  * Verify counts against the source (option). After the chunks finish, the app counts what the query matches in each chunk's window and compares it with what the chunk delivered: exact per chunk for Lake caches and tagged exports, the send metrics for Direct to Stream. Mismatches show on the Validation tab and in the chunk table, and stop a Lake cache's automatic delivery.
  * Lake arrival check (on by default for runs routed to a Cribl Lake Destination through Stream). Stream stages those events and writes each file to Lake only when it closes, so the app waits at least 300 seconds after the last send (more if you ask, or if the Destination's **Max file open time** is longer), then counts the run's events in each Lake dataset by `sc_route` once a minute for up to 10 minutes and compares with what was sent. This adds at least 5 minutes before the run is fully verified, and New run says how much; the run's Stream cleanup waits for it too.
  * Approval for big runs. Runs over the thresholds in Settings (1 TB read or 24 hours of searching by default) must be approved by typing the run name; the run records who approved it.
  * Stream routing. Direct to Stream (and each Stream destination of a Lake cache run) checks the Worker Group's Cribl HTTP Source (`in_cribl_http`, port 10200), where `send` delivers: it must exist, be on and send to Routes, and the run can turn it on if you ask. Then choose **Route to Destinations** and pick one or more of the group's Destinations: when the run starts, before anything sends, it adds one passthru Route at the top of the Routing table that matches only its own events (they carry `sc_route`), to that Destination or, for several, through one Output Router. The run itself never commits or deploys: it is then **on hold**, and a dialog and the run page say which files to commit and which group to deploy. Choose **Review, commit and deploy** to see the diff and commit and deploy from the app, or do it in Stream. The run starts sending by itself once the group runs that version. When the run finishes, fails or is stopped, the server-side engine removes everything the run added (the Route, the router and the Lake Destinations it created), or disables or keeps the Route, as you chose; you commit and deploy once more to finish. The run page's **Stream routing** card offers **Clean up now** when a cleanup failed or a Route was kept. **I'll set up Stream myself** changes nothing in Stream and shows the filter to copy into your own Route. QuickConnect isn't used, because it redirects a whole Source. Choose a reusable Route for repeated or scheduled runs: the first run adds it, later runs to the same Destinations reuse it with nothing to commit, and it stays until you remove it in Stream. Before Start it checks the group for uncommitted and undeployed changes and tells you what your commit and deploy would bring along. It can also route into a Cribl Lake dataset (new or existing) through a Lake Destination it creates, or to an existing Lakehouse Destination. While the run sends, it checks every 5 minutes that the Route (on and unchanged), the Output Router, the Destinations and the Cribl HTTP Source are still in the group's config; if one is gone it pauses the run, alerts, and on **Resume** sets the Route up again.
  * Safe Routing table changes. Only one run at a time changes a Worker Group's Routing table (a lease in the app's KV store), and every write is read back. If someone else saved Routes at the same moment, the app applies its Route again on top of their table, up to three times, and otherwise waits and tries later. Every Stream write is checked against the app's own ids (`search_splitter_*`) before it is sent.
  * Preview of Stream changes. Start's confirmation (and Billy's plan) lists, per Worker Group, exactly what the run changes: the Route and its filter and Pipeline, an Output Router, Lake datasets and Destinations it creates, the Source it turns on, the files you will commit and the group you will deploy, and what happens afterwards.
  * Pipeline choice. A routed run sends its events through passthru (unchanged) by default, or through any Pipeline the Worker Group has.
  * Late data. **Recount late data after N minutes** counts every chunk again that long after the run ends and shows the windows that gained events, with **New run for these windows**. It only reports; the new run delivers every event in those windows again. When the range ends at or near now, New run warns and offers to end it 5 minutes earlier.
  * Templates. **Save as template** in New run or on a run's page keeps every setting under a name. Start a run from it under **Start from a template** in New run (open the goal tiles with **Change** if they are folded), or on the Templates page (**Manage templates** there); the range defaults to the same length of time, ending now. Export and import templates as JSON to move them between organizations. Billy can list them and start from one.
  * Jobs and logs. One menu item with two tabs, **Search jobs** and **Logs**. Logs shows this app's lines only, from Cribl's internal logs plus each run's own log: every search a run started and how it ended (failed, canceled, events found, time), when Cribl sent each alert notification, the app's server-side engine, and its warnings and errors. Filter by time, run, area, and warnings and errors only. A run's … menu opens its logs.
  * Health page. Shows when the server-side engine last did work, its Cribl API calls, errors and throttles by area (Search, Stream, Lake, KV and others; choose an area's **Errors** to see each recent failed call, what it means, Cribl's message and whether it is **Expected** or **Needs a look**), its recent errors, and every run that is waiting and why (on hold for your commit and deploy, another run changing the same Worker Group, throttling, or a run saved by a newer version of the app).
  * Duplicate guard. Before a Direct to Stream, Lake cache or export run delivers a time range an earlier run already delivered to the same destination, Start asks you to confirm.
  * Secret and personal data checks on extra fields, tags and send URLs, before they are copied into every event.
  * System Messages at each stage (on by default): one short line in the Cribl notification bell when a run starts, goes on hold in Stream, has its cache ready to deliver, starts delivering, and finishes or fails, e.g. `"fw replay": cache ready, 30,000 events. Choose Deliver in Search Splitter.` Turn it off under **Alerts**.
  * Alerts. Tick any combination: if a run fails or finishes with errors, when it finishes with no errors, **while it runs: a progress digest** of the jobs finished since the last one, and, for Lake cache runs, when the cache is complete (before delivery), so a good Lake cache run can notify twice: cache ready, then delivered. A digest goes out every N finished jobs (25 by default) or every N minutes (30 by default) with at least one finished, whichever comes first, never closer than 5 minutes apart, and lists how many finished, the time they cover, their events and where the run stands; New run estimates how many digests the run sends. A run routed to a Cribl Lake Destination sends its success alert after the Lake arrival check, saying how many events landed (and `events missing in Lake` in the subject when some haven't); failures still alert at once. Each gives a banner on the Runs page, and optionally a notification to any Cribl notification target (System Messages, the Cribl notification bell; Webhook, Slack, PagerDuty, Amazon SNS, Email), the same targets Cribl Search alerts use. Under **Test before the run**, **Send test email** sends one email through an Email target right away and shows Cribl's delivery error if it fails. For `system_email` Cribl answers OK even when email is turned off for the workspace and sends nothing (a known Cribl issue), so the app also looks in Cribl's log for its "is disabled" warning and says so. **Send test message** puts one test message in System Messages now. **Send test alert** sends a test through the same path as a run's alert (alert event, saved search, notification) to every picked target, within about 1 to 3 minutes. Each notification is a short summary written into the notification itself, with no Cribl template variables and no result table: one line (`Search Splitter: "fw replay" finished: 24 of 24 chunks.`), and for email a subject naming the run and its outcome (`Search Splitter: "fw replay" finished`) plus a few lines (outcome, chunks, delivery, run id). Cribl copies every notification to System Messages (the bell), so when you pick System Messages and other targets, the app doesn't send System Messages separately and the bell shows each alert once. Alerts go out only after a run ends (or, for Lake cache runs, when the cache is ready; or a progress digest while it runs), never when it starts. **New target…** creates a Slack, Webhook, PagerDuty, Amazon SNS or Email target from the app, after you review it. **Send alert** (Runs table) and **Send the alert again** (the run's … menu) send a finished run's alert again, with its results as they are now (outcome, chunks, events, delivery), to the run's alert targets, whatever the run alerts on; the app's engine sends it, about 1 to 3 minutes later, and Activity says when Cribl sent it. On **Logs**, Cribl's "Parsing of value expression failed. Interpreting as a string literal." (`func:clone`) shows as Info with a note: Cribl logs it every time it builds an email notification, and it is harmless. So does "Error deleting notification" (`conf:notifications`, "unknown pipeline id"), which Cribl logs for each saved notification when its notification service restarts, just before it sets them all up again; old alert searches add one each, and **Cleanup > Alert searches** deletes them. The app writes one alert event to the Lake dataset `search_splitter_alerts`, and a one-time saved search for that alert (`search_splitter_alert_<alert>`) sends the notification about 1 to 3 minutes later; nothing depends on a standing scheduled search, so deleting an old alert search can't stop later alerts. Three checks keep alerts and Stream honest. When a run starts (a scheduled one too) the app checks that each alert target still exists in Cribl; a missing one is a warning in Activity, the alert still goes to the others, and with none left a System Message says so. A few minutes after an alert's send time the app reads Cribl's notifications log, and Activity says **Cribl sent the alert notification to … at …**, or that Cribl hadn't sent it 12 minutes later, or that Cribl reports the target turned off (the flow diagram's Notify box shows the same). Cribl doesn't report email delivery, so "sent" means it left Cribl. While a run sends through Stream, every 5 minutes the app checks that its Route is still there, on and unchanged, and that its Output Router, Destinations and Cribl HTTP Source are too; if one is gone the run pauses (a Lake delivery holds) and alerts its targets, and **Resume** sets the Route up again and waits for your commit and deploy.
  * Run report and chunk queries. Download a Markdown report of any run, and see the exact query each chunk runs, before or after starting.
  * Continue from the last good chunk (schedule option). When a repeated run ends without completing every chunk, the next run starts where its completed chunks stop, so the period it missed is searched again (at most 7 periods back).
  * Scheduled runs. From New run, choose **Schedule…** to start the run once at a set time, or repeat it every N hours, days or weeks over the period that just ended (with an optional wait for late data), so repeated runs leave no gaps or overlaps. Keep as many schedules as you need on the **Schedules** page; missed starts catch up one a minute. **Edit** changes a schedule's name, timing and alert in place; **Edit run settings** opens it in New run, where **Update schedule…** saves into the same schedule.
  * Chunk plan preview before you start. Windows never overlap and never leave a gap.
  * Test the query (Test query: `| limit 20` over the first window, nothing sent) before starting.
  * Migrate from Splunk. A **Migrate from another tool** tile that copies data out of Splunk, chunk by chunk, without Splunk Professional Services. **Connect to Splunk** takes your search head and a token and sets up the Cribl Search connection itself (you confirm first); then pick indexes from Splunk's own list. It reads from the search head (hot, warm and cold buckets, and DDAA data restored to it) through Splunk's REST search API, or from a DDSS or SmartStore archive on S3. Two ways to read the search head: **one search call per chunk** (oneshot, at most 50,000 events a call, so chunks are sized under it from Splunk's own count, and a chunk that hits it is flagged) and **job and pages** for large volumes (each chunk starts a Splunk search job, waits for it, and reads its results a page at a time; every chunk is checked against Splunk's own result count). The app builds the query, keeps each event's own time and drops Splunk's internal fields. On Splunk Cloud it can also restore data archived in DDAA first: it walks Splunk Web's restore steps (or you restore in Splunk Web), waits until the data is searchable, sends a restore-ready alert, then copies it with any delivery.
  * Migrate from another tool: **Exabeam**, **Grafana** (Loki logs, Prometheus or Mimir metrics, Tempo traces), **Elastic**, **Datadog** (logs, spans, metrics, events, audit), **Databricks** and **Cortex XSIAM** each have their own tile under **Migrate from another tool**, and **Any API** covers New Relic (NRQL), Microsoft Sentinel (Log Analytics), CrowdStrike Falcon LogScale, OpenSearch, Graylog, Jaeger and any other JSON API you describe. Same three steps as Splunk: **Connect** (the app sets up its own Generic HTTP API provider and datasets after you confirm), **What to copy** (the tool's own query language: Exabeam search filters, LogQL, PromQL, TraceQL, Lucene, Datadog search syntax, SQL, XQL, NRQL, KQL…), and where it lands (step 3). Each chunk asks the tool for its own window, keeps each event's own time and is sized under the API's limit per call.
  * Generic HTTP API datasets. The app reads the dataset's provider and adds the API's time arguments as `{{earliest}}` and `{{latest}}`, so each chunk asks the API for its own window. It warns when an endpoint takes no time range (every chunk would return the same events), and **API limit per request** keeps chunks under an API's cap per call (Exabeam: 3,000) and flags chunks it cut off.
  * Automatic retries with growing delays. Throttling does not use up a retry.
  * Auto-split. A Search only chunk that reaches the row limit is halved and re-run, down to one-minute windows. Lake exports and the Lake cache write every event whatever the row limit, so they aren't split.
  * Delivery: Direct to Stream (`send`, optional `tee=true`, with an optional Route to chosen Destinations or Cribl Lake datasets), Cribl Lake cache (collect, verify, then deliver once to one or more destinations), Export to a Lake dataset, Export to a Search dataset (Lakehouse), or Search only.
  * Several destinations at once. A Lake cache run can deliver to up to five places in any mix (Stream groups or URLs, Lake datasets, Lakehouse datasets, new or existing, including a new lakehouse engine) while reading the source only once. Each destination is fed from the cache in batches, with its own counts; a failed batch is rerun on its own with **Deliver again**.
  * Migrate to Lakehouse. Copy a Cribl Lake or Amazon S3 dataset into a Lakehouse (Search) dataset as a chunked, retried and counted run.
  * Datasets page. See every Search dataset, its field schema (inferred from a sample), build a `summarize` without writing KQL, and turn Dataset Intelligence on or off.
  * Exactly-once Lake delivery. Only the latest successful attempt of each chunk is counted and sent, so retried or split chunks are never sent twice.
  * Start from a goal. The Runs page and New run offer six starting points (Backfill to Stream, Collect, check, then deliver, Migrate to Lakehouse, Export to a Lake dataset, Summarize a long range, Search a long range) that preselect the delivery, and a second group, **Migrate from another tool** (Splunk, Exabeam, Grafana, Elastic, Datadog, Databricks, Cortex XSIAM, Any API). On New run they are tiles that name the delivery each one uses (Summarize and Search a long range both use Search only, and only the one you pick is selected). Welcome's How it works shows the same two groups of tiles. Picking a goal, a Delivery option, or a method in Welcome's example run shows the same explanation underneath: what it does, why you'd choose it, what to watch for, and what is left afterwards. Help shows it above each method's diagram.
  * Run again. Copy any run's settings into a new run in one click.
  * Send the alert again. **Send alert** (Runs table) and **Send the alert again…** (the run's … menu) open a dialog that sends a finished run's alert again, with its results as they are now (outcome, chunks, events, delivery), whatever the run alerts on. It starts with the run's alert targets; change them, change the email recipients, or create a **New target…**, and test first if you like. What you send to becomes the run's alert targets (Activity says what changed), and a run that had no targets can get them here (**Send an alert…**) without turning on its automatic alerts. The app's engine sends it, about 1 to 3 minutes later, and Activity says when Cribl sent it.
  * Live run page: a timeline strip of every chunk across the time range (select a segment to filter the chunk table), percent done, events per minute, time left, and failures grouped by cause with a one-click retry, even while the run is still going (only the failed chunks are retried). The browser tab title shows progress, and a notice appears when the run finishes.
  * Filters everywhere. Filter runs by name and status (Running, Needs attention, Ready to send), and chunks by status, retries or row limit. Datasets, Search jobs and the Cleanup tabs have a filter box, kind or status pills, and sortable column headers.
  * Fields panel. Open **Fields** to choose exactly what the destination receives. Each row is one field: type the name to send it as and pick which field of each dataset fills it, so `src_ip` from one dataset and `source_ip` from another can both arrive as `source_ip` (the panel suggests such pairs). The first field you add brings `_time` with it, listed first, so events keep their original time; remove it if you really don't want it. The footer shows how the query will end (`| extend … case(dataset==…) | project _time, …`) before you apply it. You can also add a `summarize count() by` a field in one click.
  * Background searches and a Search jobs page. Every search you start in the app (a run's Results tab, a dataset's Search tab, the job viewer, the first-chunk test) runs as a Cribl Search background job: leaving the page or closing the app never cancels it. Choose **Run in background** to stop waiting; a search still running after 2 minutes moves to the background on its own. **Search jobs** lists every search the app started (**Started in this app**: run chunks, New run estimates and the searches above, found by the app id Cribl tags them with among the newest 600 jobs in history, plus the ones the app recorded), or your whole Cribl Search history, with **Open**, **Cancel**, **Delete** and a download icon for each job, an **Event count** column, and check boxes to export several jobs' results at once (see Exporting results from Search history).
  * Search job viewer. Select a chunk's search job to open it inside the app (Cribl Search can't be shown in the app's frame). See the job's query, time range, status and results as a table (choose the columns), as events, or as a field summary, page through them, and filter a page. **Rerun read-only** runs the query again without its `export` or `send` stage, so nothing is written twice. **Search these results** queries the job's stored results with `dataset="$vt_results" jobId="…"` without rerunning it.
  * Results tab. Every run that wrote to a dataset has a **Results** tab with a search box and example searches made for that run: its dataset, its `sc_run` tag, the fields it kept with `| project`, and its chunk size. Examples cover the latest events, events over time, a check that every kept field arrived, top values and measures over time, events per chunk attempt, and excluding retried attempts.
  * Delete datasets. Lakehouse datasets and Cribl Lake datasets you created can be deleted from **Datasets**, after you type the dataset name. `main`, the engine metrics datasets, built-in Lake datasets, federated datasets and datasets a run is writing to can't be deleted.
  * Delete runs. Use the trashcan on a run's row, or select runs on the Runs page and choose **Delete runs** (the run page's **⋯** menu has **Delete run** too), optionally also deleting their search jobs from Cribl Search history. Running runs can't be deleted.
  * Pause, Resume, Stop, Retry unfinished, and Deliver (Send to Stream on older Lake cache runs) from any browser, at any time.
  * Validation tab: one verdict for the run (**No dropped data found**, **Some evidence needs review** or **Not fully verified**) with chunks verified and events counted, sent and dropped; the run-wide checks (coverage, completion, row limit, dropped events, and the source and late-data recounts when on); a **Chunk by chunk** table with each chunk's verdict and reason; **First and last events** for any chunk (two read-only searches of its window that check its events fall inside it); and **Refresh counts from Cribl**, which reads missing figures from the chunks' search jobs again.
  * Re-run chunks from Validation: **Re-run** on a chunk, or **Re-run the chunks that need review**, after a dialog that says whether it delivers duplicates (Direct to Stream and exports do; Search only and an unsent Lake cache don't; a Lake cache already sent can't be re-run, so it offers a new run for the window). **Details** on a row shows everything recorded about the chunk, with its log.
  * Runs page totals (**Across all runs**): for the last 24 hours, 7 days, 30 days or all time, runs by delivery, data searched, events found and delivered, the source check, time covered, search time and how many runs passed Validation.
  * Activity log for every run, downloadable as text for the whole run or one chunk.
  * A Cleanup page (menu **Cleanup**) for everything the app may leave behind, in tabs: **Stream items** (its Routes, Output Routers and Cribl Lake Destinations in every Worker Group, with the run that added each and whether anything still uses it; delete a left-over one after a confirm, then commit and deploy), **Lake datasets** (the ones it created, each with **Open in Datasets to delete**; the app never deletes them), **Cache datasets**, **Alert searches** and **Other** (Cribl HTTP Sources a run turned on). See [Cleaning up](#cleaning-up).
  * Its Cache datasets tab lists every cache dataset, including ones the older Search Chunker app left (`SearchChunker_RunCache_…`), with when it was created and when Lake retention removes it. Its status is In use, Waiting to send, Run stopped (the run ended before sending), Kept, Orphaned (no run owns it, or it should have been deleted after sending and wasn't, with the reason) or Deleting. Delete one or all orphans from there.
  * Built-in help: a Welcome page with an architecture diagram on first start, a Help page, a one-minute tour, and fast ? tips on every major area.
* Intended users: Analysts and platform owners moving data out of Cribl Search, and anyone running a backfill.
* Works with: Cribl Search, and Cribl Stream through `send`. The Lake cache needs Cribl Lake on Cribl.Cloud. Background execution needs Cribl 4.20 or later with App backend functions enabled.

## When To Use This App

* A data source caps results per search (for example 50,000 rows) and you need a longer time range.
* You need to search and send to Cribl Stream, then on to another destination, without overwhelming either side.
* You are backfilling a long period and don't want to keep a browser tab open for hours.

## Before You Install

* Required Cribl product: Cribl Search. For background execution, Cribl 4.20 or later with backend functions enabled on the Leader.
* Required permissions: An admin approves the API grants listed under Permissions, and shares the app with its users.
* Required external systems: None.

## Installation

See [Install](#install) at the top of this page: Import from URL, Import from Git (`search-splitter-app`), or download the release and Import from file. Review the declared permissions, the backend endpoint and the schedule, then share the app with the users who should run it.

## Configuration

Open **Settings** in the app. Every setting is optional and has a safe default.

| Setting | Required | Description | Default | Scope |
|---|---|---|---|---|
| Server status check interval | No | Seconds between status checks within each one-minute server tick | 10 | per-app |
| Browser status check interval | No | Seconds between status checks for older runs still on the browser engine | 3 | per-app |
| Parallel searches at a time | No | Default and maximum number of chunks that run together | 2 / 8 | per-app |
| Automatic retries per chunk | No | Retries after a failed chunk | 2 | per-app |
| Cancel a chunk after | No | Minutes before a stuck search is canceled | 60 | per-app |
| Row limit to watch for | No | Flag (or split) chunks that return this many events or more. New runs use the Usage Group's results limit when Cribl reports one | 50,000 | per-app |
| Maximum chunks per run | No | Upper bound on the chunk plan | 1,000 | per-app |
| Time zone | No | Zone used for start and end times | Local | per-app |
| Default Worker Group | No | Worker Group pre-selected for Stream delivery | `default` | per-app |
| Lake ID | No | Lake that cache datasets are created in | `default` | per-app |
| Dataset retention | No | Days a cache dataset is kept if it is never deleted | 7 | per-app |
| Operator that saves results | No | Appended to each chunk in Lake cache mode. `{dataset}` is replaced with the dataset name | `export to lake {dataset}` | per-app |

## How To Use

1. Choose **New run**, or a goal under **Start** on the Runs page. New run opens step by step; the preview at the top updates as you go, and you can click any box in it to jump to that step.
2. **Data.** Pick one or more **Datasets** from the list (it sets `dataset="…"` in the query), then finish the KQL query. Don't add a time range, because each chunk supplies its own, and don't add a `send` operator. Choose **Fields** to see what the dataset contains, and **Test query** to check the query returns what you expect (it runs with `| limit 20` over **Test over**: by default the run's own time range, which comes first in step 1's Search panel and shows as one line in step 2; or the first chunk's window or the last 15 minutes to 7 days. Nothing is sent, and it shows the window and the query as it ran; the 20 sample events sit in a short box with its own scroll bar). For a **Generic HTTP API** dataset, Cribl doesn't pass the time range on to the API (`earliest` and `latest` are kept for the time picker), so pass it as query arguments with time tokens: `startTime='{{earliest}}' endTime='{{latest}}'`. Each search the app starts (every chunk, Test query, the estimate) fills in its own window: `{{earliest}}` is ISO 8601 in UTC (`2026-11-09T12:34:24Z`), and `:ms`, `:epoch`, `:epoch_ms` and `:date` give other formats (`{{latest:epoch}}`). Or compute them in KQL, which also works in Cribl Search itself: `let startISO = strftime(earliestTime(), '%Y-%m-%dT%H:%M:%SZ');` (and `endISO` from `latestTime()`) before the dataset, then `| where startTime == startISO and endTime == endISO`. `earliestTime()` and `latestTime()` follow each chunk's window. New run reads the dataset's provider to see which arguments its endpoint takes: when it takes a start and end time the query doesn't pass, New run adds them as `{{earliest}}` and `{{latest}}` by itself (**Undo** in the notice takes them out), so you keep picking the range above the query and each chunk asks for its own window. It warns when the endpoint takes no time range at all (Cribl stamps events without a time of their own with the window's end, so every chunk would deliver the same events again; run it as one chunk), and Test query says when every event was stamped that way. With fixed dates it offers **Use time tokens**. If the API returns at most N events per call and can't page (Exabeam's Search API: 3,000), set **API limit per request**: chunks are sized so the busiest stays at half of it, and a chunk that returns N is marked as cut off by the API (split and re-run for Search only, Lake cache and tagged exports). There's no search-time estimate for HTTP APIs. Other datasets (S3, Lake, Lakehouse) need nothing: the chunk's range already applies.
3. **Chunks and timing.** The time range from step 1 shows as one line (**Change** goes back to it). In **Easy** mode (the default) that is all there is to do: the app measures your data, picks the chunk size, how many searches run at a time and the safeguards, and shows one line, such as *24 searches of 1-hour chunks, about 41,000 events each, 4 at a time, about 20 minutes in all*, with **How the app chose this** under it (see [Easy and Expert mode](#easy-and-expert-mode)). Choose **Expert** at the top right (or **Change the chunks (Expert mode)**) for every setting: **Recommended chunks** sizes the chunks for you; compare the other sizes in the options table and choose **Use** on one, or set the size yourself. The estimate box always describes the selected size, and the Chunk plan card shows every window. Below that: parallel searches at a time, how the run (or its parts) starts, and under **Limits, retries and extra fields** the retries, timeout, throughput tuning and stall restart.
4. **Delivery and checks.** Choose **Direct to Stream**, **Cribl Lake cache**, an export, or **Search only**, and whether to verify counts against the source (a note says the check adds a count per chunk after the run, so the run takes longer). For Stream, check the Cribl HTTP Source status and choose **Route to Destinations** (pick them, and what happens to the Route afterwards) or **I'll set up Stream myself**. The Summary panel beside the steps shows the searches, destination and an estimate, plus anything still to fix.
5. **Notify and review.** Choose who is told when the run ends (a preview shows the message each target gets, and for email the subject and body), check the review list (each line has **Change**), then choose **Start run** (or press Ctrl+Enter / Cmd+Enter) and confirm, or **Schedule…** to start it later or on repeat. Prefer one page? Choose **All on one page** at the top right.
6. Follow progress on the run page: **Run status** at the top shows the whole run on one screen: what is happening and what to do next (with the button, such as **Deliver** when the cache is ready), the progress, events and time, and one tile per stage (Pick the data, Plan the chunks, Run the searches, **Validate**, Deliver, Notify, plus Stream and the latest activity). Click a tile for its detail. Under it come the timeline and the tab you opened (Chunks, Results, Validation or Activity), so the run's detail is on screen without scrolling; the Stream routing card moves above them only while you need to commit and deploy. **How the data is moving**, the run's diagram, is at the bottom, open (**Minimize** folds it, and the app remembers). Once every chunk is done and none needs a look, the chunk table folds to one line, **23 of 23 chunks done · Show chunks**. **Time left** estimates when it finishes. Slow steps after the chunks show their own progress: **Checking the counts** and **Recounting late data** a bar of chunks counted and the time left at the rate so far, **Checking the Lake cache** the time so far against the usual few minutes (at most 15) and when it counts next, Lake Destinations through Stream a countdown to when Stream closes its files (5 minutes by default), and alerts a countdown to when Cribl sends them. The tiles, the diagram and the dialog all show it. You can close the browser at any time.
7. To hold a run, choose **Pause**, then **Resume** when you're ready.
8. To repeat a run, choose **Run again** on its page or in the Runs table menu, schedule it, or choose **Save as template** to start it again later from **Start from a template** in New run.
9. To catch events that arrive late, set **Recount late data after (minutes)** under **Delivery and checks**. The run page's **Late data** card shows what it found.
10. If a run seems stuck, open **Health** to see whether the engine is working and what each waiting run is waiting for.
11. To see every search a run started, its errors and its alert notification, open **Jobs and logs**, then **Logs** (or a run's … menu, **Logs: searches, errors and alerts**).
12. The flow diagrams on Welcome, New run and the run page have a size picker (S, M, L, Full width), a width slider for any size between (480 px up to Full width, in 20 px steps) and **Minimize**. The app remembers them for you. **Pop out** in each of those diagrams (New run's preview, Welcome's example and the run page's **How the data is moving**) puts it in its own window that keeps updating, so you can leave it on screen while you work elsewhere; resize the window to resize the diagram, and click a step to open its detail in the app. **Back to the app** (in either place), or closing the window, puts it back. If nothing opens, allow pop-ups for your Cribl page. Leaving the page closes the window. A preview or example keeps animating in its window even when the app's tab is hidden.

### Easy and Expert mode

New run starts in **Easy** mode. Easy hides the chunk settings: the app counts your data (or samples it over a long range), picks the recommended Balanced chunks, the searches at a time and the usual retries, timeout and stall restart, and says what it chose and why. Choose **Expert** at the top right of New run, **Change the chunks (Expert mode)** in step 2, or **Easy or Expert mode** in Settings to see every setting: Safer, Balanced or Faster, sizing by time or by events per search, the options table, parallel searches, when the run starts, retries, timeouts, limits and extra fields. The choice is saved for you only, and you can switch back at any time; both modes build the same run. A run copied with **Run again**, a template or a schedule keeps its own chunks in Easy mode too, and says so.

**How the app chooses the chunks.** It measures the data first, then takes the tightest of these limits; the step that set the size is marked **Set the size** under **How the app chose this** (Expert mode has the same list under the estimate, in **How the app chose the recommended chunks**):

1. **Measuring the data.** Up to 24 hours, one count over the whole range. Longer, six 10-minute windows spread across the range, scaled up. Splunk counts with `| stats count` through the same connection the chunks use. A Generic HTTP API (Exabeam, Datadog, Elastic, Any API and the other tools) is counted through its own connection, so the API answers the count the way it answers a chunk. Splunk job-and-pages and Cortex XSIAM can't be counted before the run, so the range is split into about 24 searches and each reads every page.
2. **Most events per request.** For an API that returns at most N events per call and can't page (Exabeam: 3,000; the table under [Migrating from other tools](#migrating-from-other-tools)), the busiest chunk is kept at half of N. A chunk that still returns N is marked cut off by the API and split in half where that can't copy anything twice.
3. **Results limit per search.** Where Cribl can cut a search off (Search only, Direct to Stream, a tee'd Lakehouse export), the busiest chunk stays at half your Usage Group's results limit. Exports write every event, so it doesn't apply to them.
4. **Size of a retry.** The busiest chunk stays under about 1,000,000 events, so a failed chunk never redoes a huge search.
5. **Search time.** From how long the counts took, each chunk is sized to search in about 10 minutes (writing takes about twice as long as counting), and never more than half the chunk timeout. Not used for HTTP APIs, where a call's time follows what it returns.
6. **How the source is stored.** A day-partitioned source (such as Amazon Security Lake) reads the whole day anyway, so chunks grow to a day when nothing else stops them.
7. **No other limit.** The range is split into about 24 searches, never more than **Maximum chunks per run** (Settings).

If a chunk still turns out bigger than expected, it is flagged on the run page; Search only runs, and API sources where it can't copy anything twice, split it and run the halves.

### Preview mode

Preview mode lets you, or someone you are showing the app to, go through the whole experience without running anything. Choose **Preview mode** at the bottom of the menu, then **Start preview**. The app reloads with a banner that stays at the top of every page, **PREVIEW MODE: made-up data, nothing is real**, and an orange frame around the whole app, so no page looks real.

* Every connection is already set up, as if everything were perfectly configured: Splunk Cloud with the DDAA restore calls, every other tool under **Migrate from another tool**, sample Lake, S3 and Lakehouse datasets with familiar names (`firewall_logs`, `web_access`, `dns_logs`, `windows_security`, `okta_auth`, `cloudtrail_archive` and more), a Lakehouse engine, Stream Worker Groups and notification targets. The app's own connection datasets (`search_splitter_…`) are hidden from the dataset lists in preview, so only the samples show.
* **Jobs and logs** works as it does for real: **Cancel** and **Delete** stop and remove searches, running ones too, and they stay gone after a reload.
* Test query, Fields, Recommended chunks, Splunk's index list, Check size, Restore and Restore status answer with made-up results. Counts always add up, so Verify counts matches.
* Runs are driven in the browser tab every 2 seconds, so they finish in a minute or two. A DDAA restore is ready within seconds. Alerts are shown on the run page but never sent. Commit and deploy in Stream is pretended too.
* Preview runs, schedules and templates stay in that browser tab (its session storage) until you choose **Leave preview** or close the tab. **Start over** goes back to the sample setup. Nothing is written to Cribl's KV store, and your real runs and settings are untouched; they come back when you leave preview.
* Ask Billy isn't available in preview mode.

### Exporting to a Lake or Search dataset

Choose **Export to a Lake dataset** or **Export to a Search dataset (Lakehouse)** under Delivery. Pick an existing dataset, or, for Lake, create a new one with its retention. Each chunk ends with `| export to lake <id>` or `| export to search <id>`, and its events stay in that dataset.

With **Tag events** on (the default), every event gets `sc_run` and `sc_try`. After the last chunk, the app counts the dataset per attempt, so each chunk's count is exact. If a retried chunk had already written some events, the Validation tab reports how many and gives a query that excludes them. With tags off, counts come from Cribl's export statistics, and duplicates can't be identified.

**Keep the results in Cribl Search history (tee=true)** is on by default for exports, the Lake cache and Direct to Stream. Each chunk's search job then holds the events it wrote, instead of the two-per-worker statistics events you get with tee off, so you can open them in the job viewer or in Cribl Search. Turn it off for very large chunks. With tee on, a Lakehouse export can be capped at the "max results per search" limit; keep tagging on so the app counts what each chunk really wrote.

**Format of new Lake datasets.** Wherever the app creates a Lake dataset (Export to Lake, a Lake destination of a Lake cache run, or a Lake dataset written through Stream), the format is **Parquet** (faster searches on structured events) unless you choose **JSON**. Lake Partitions aren't offered: they are cardinality settings that belong with the Stream Workers that write the data, so set them in Cribl Lake or Stream if you need them. Cribl Lake already files every event by the hour of its `_time`. An existing dataset keeps its own format: Cribl sets it on the dataset, not per search.

**Format in federated object storage.** For S3, Azure Blob or Google Cloud Storage reached through a Stream Destination (what a federated Search dataset reads), the format (JSON, Raw or Parquet) is a setting on that Destination, and the app never changes your Destinations. When you pick one under Route to Destinations, the list shows what each writes, and **Format that lands in object storage** lets you choose Parquet, JSON or Raw: if a picked Destination writes something else, the app says so and where to change it in Stream (Data > Destinations > the Destination > General Settings > Data format, then commit and deploy). That change applies to everything that sends to the Destination, so a separate Destination for the run may suit better. Parquet gives the fastest federated searches; Raw keeps only `_raw`.

New Lake datasets are created as **Dataset type v2** unless you choose v1. v2 needs an Enterprise license with Search v2 turned on; if Cribl refuses it, the run stops and says so, and you can start it again with v1. The app also refuses a new Lake dataset name that matches one still being deleted, or an existing one in a different letter case (for example `TEST` while `test` is being deleted).

Exporting needs the Search Admin or Editor role. A Search dataset must be on a lakehouse engine in Ready status.

### Choosing or creating the Lakehouse target

With **Export to a Search dataset (Lakehouse)**, or a **Lakehouse dataset** destination of a Lake cache run, choose:

* **Existing dataset**: pick the engine to narrow the list (it shows each engine's size and status), then the dataset.
* **New dataset**: pick an existing engine, or **New engine…** with an ID and a size (Nano, 75 GB a day, up to 2X-Large, 9,600 GB a day). Set the dataset ID and retention (1 day to 10 years).
* **Sizing guide**: with **New engine…**, the guide lists every size and what it suits. It recommends one from the run's estimated data spread over its expected duration, plus any data that keeps arriving, with 25% headroom. **Datasets → New engine** creates an engine on its own, with the same guide.

New Lake and Lakehouse datasets get the date and hour added to their name by default (`_YYYYmmddHH`, UTC, the hour the run starts), for example `fw_backfill_2026120514`, so each run and each scheduled run writes to its own dataset. Turn **Add the date and hour to the new dataset's name** off to use exactly the name you typed. Lake cache destinations always use the name as typed.

An export run creates the engine when it starts, waits for it to be Ready (up to an hour), creates the dataset, and only then starts the chunks. A Lake cache run with a new Lakehouse destination asks for the engine at the start too, but its chunks don't wait: only delivery to that destination waits for Ready (see Staging results in Cribl Lake). The Start confirmation names the engine and its size, because engines are billed by size until you delete them. The app never deletes or resizes engines.

### Ask Billy and AI clients

* **Ask Billy** in the menu runs the whole app from a prompt. Billy can:
  * list and explain runs, down to one chunk, the run's log and its Validation checks;
  * plan a run with an estimate and a recommended chunk size, then start it, or run an earlier run again;
  * pause, resume, resize, retry or stop a run, re-run chosen chunks (the card says when that sends duplicates), refresh counts, clean up a finished run's Stream Routes, and deliver a Lake cache (or redeliver only its failed batches);
  * list Search history (this app's searches or everyone's), open a job and page through its results, run a quick read-only search, and cancel a job;
  * search the app's logs, check its health, and sum up what happened while you were away (the drawer offers it when you come back after 30 minutes or more);
  * size and create Lakehouse engines;
  * manage schedules and settings.
* Billy looks things up on his own, and can run several lookups at once. His answer streams in as he writes it.
* Every change appears as a card with the exact settings it will use. It runs only when you choose **Approve**, and it runs exactly what the card shows. If Billy changes anything, a new card appears. Billy can't approve his own change.
* Billy knows which page you're on: the run and tab you have open, or your New run draft.
* Each lookup and each finished change has **Open** links to the run, Schedules, Templates or Settings.
* Billy uses Cribl's native tool calling (the `cribl_copilot` agent). Where Cribl refuses it, the app falls back to the older text protocol on its own. Up to 12 Billy steps run for one message, then the app asks you to say "go on".
* Billy can't delete anything or change Usage Group limits.
* **Claude, Cursor and other AI clients** use the same tools through the app's agent endpoint, `/api/v1/a/search-splitter/endpoints/agent`.
  * Install the Search Splitter skill from **Help → AI assistant and automation**, using Copy or Download.
  * It authenticates with a Cribl API token.
  * It asks you before every change, and works alongside the Cribl MCP server.

### Results limits and Usage Groups

Each chunk is one Cribl Search search, and a search keeps at most its Usage Group's Results limit (50,000 by default, up to 10,000,000). New run reads the app's Usage Group and the system group and checks the busiest chunk against the limit. When chunks would be cut off, raise the limit for this run only (`set max_results_per_search`, Search Admin), raise the app's Usage Group, or raise the system limit. Each change to a group is confirmed first, names the group and its members, and changes only the Results limit. Every change is recorded in **Settings > Change log** (who, when, before and after) with **Undo**, which restores the old limit after checking nobody changed it since.

### Event tags

**Add tags to every event** writes an array field (default `ss_tags`) to every event, with the suggested `ss_{YYmmddHH}` (for example `ss_26120514`), recommended tags such as `src_<dataset>` and `replay`, and your own. Tokens are filled in when each run starts.

### Migrating Lake or S3 data to Lakehouse

1. Open **Datasets**, find the Lake or S3 dataset, and choose **Migrate to Lakehouse**.
2. New run opens with the query `dataset="<source>"` and **Export to a Search dataset** selected. Choose the target Lakehouse dataset.
3. Set the time range to the data you want to copy, let **Recommended chunks** size it, and start the run.

Lake exports include `_raw`. Add `| project-away _raw` to the query if the target should not keep it.

### Migrating from Splunk

Customers leaving Splunk can copy their data with Cribl instead of paying for a Splunk migration service. Choose **New run** → **Migrate from another tool** → **Migrate from Splunk**. The panel asks three things:

1. **Which Splunk?** **Splunk Cloud Platform** or **Splunk Enterprise**. The app picks one from the address (`*.splunkcloud.com` is Splunk Cloud); change it if it guessed wrong. **Where is the data?** **In Splunk** (hot, warm or cold buckets), **Archived to S3** (Splunk Cloud: DDSS; Splunk Enterprise: SmartStore or frozen buckets), and on Splunk Cloud only, **Archived in DDAA: restore it, then copy** (see [Restore from DDAA, then copy](#restore-from-ddaa-then-copy)). Splunk Enterprise has no DDAA, so the panel shows none of it.
2. **Connect to Splunk** (once). Enter your search head (`splunk.example.com`; port 8089 unless you give another) and a Splunk token (Splunk Web: Settings › Tokens) or a user and password, then **Connect**. The app shows exactly what it will create and waits for you to confirm: one Generic HTTP API provider, `search_splitter_splunk`, that calls Splunk's REST API, and five datasets on it (`search_splitter_splunk_oneshot`, `_job`, `_status`, `_results`, `_indexes`). On Splunk Cloud it also adds the four DDAA restore calls and their datasets (`_ddaa_size`, `_ddaa_restore`, `_ddaa_status`, `_ddaa_clear`). The token goes into the provider's Authorization header in Cribl, like any provider's key; the app keeps no copy. Next time the panel says **Connected to …**; **Change** points it at another search head or sign-in (the token is asked for again, because Cribl doesn't show it back). The app never changes or deletes a provider or dataset you made.
3. **What to copy.** Type the Splunk search (SPL) in the **Search** box, on its **Simple (SPL)** tab, as you would in Splunk's search bar (`index=_internal sourcetype=splunkd`); **Advanced (KQL)** shows the full query the app builds around it. To fill it for you, pick one or more **Indexes** from Splunk's own list, with how many events each holds and their dates (internal indexes such as `_internal` and `_audit` are listed too; untick **Show internal indexes** to hide them). Optionally add a **Sourcetype** and more search terms (**Narrow it down**), or choose **Write the Splunk search myself** for any SPL without `earliest=` or `latest=`. **Use their full range** sets the run's time range to the picked indexes' first and last events.

**Test over** (under Test query) picks the window Test query and Fields use: the run's time range (the default; its Start and End come first in step 1, above the query, and step 2 shows them as one line), the first chunk's window, or the last 15 minutes, hour, 24 hours or 7 days. A test that finds nothing says Splunk answered and held nothing for that window. A run's page shows its SPL under **Basic** and the full query under **Advanced**.

Where the copy lands is the run's delivery in step 3: **Export to a Lake dataset** is selected, and Lakehouse, Direct to Stream (any Stream destination, such as another SIEM) and the Lake cache work too. Each chunk asks Splunk for its own window (start included, end excluded), keeps each event's own `_time`, drops Splunk's internal fields (`_bkt`, `_cd`, `_si`, `_serial`, `_indextime`, `splunk_server`, `punct`, `linecount`, `date_*` and so on), writes it, and is checked.

**Advanced: how the app reads Splunk.**

* **One search call** (the default). Each chunk is one oneshot call (`POST /services/search/jobs`, `exec_mode=oneshot`). Splunk returns at most `maxresultrows` (50,000 by default) per call, so **API limit per request** is 50,000: Recommended chunks sizes from Splunk's own count (`| stats count`) so the busiest chunk stays under it, Verify counts asks Splunk too, and a chunk that returns 50,000 is marked as cut off (split and re-run where that can't duplicate data).
* **A Splunk search job read in pages**, for large volumes. Each chunk creates a search job for its window (it returns a `sid`), waits for it (checked every 10 seconds, up to the chunk timeout), then reads every page (`offset`, `count`; 10,000 by default, up to 50,000), each as its own Cribl search, and is checked against the job's `resultCount`. Pages don't use up retries. If a page fails, Search only, Lake cache and tagged exports start a new Splunk job; Direct to Stream and untagged exports read the same page again, since earlier pages were already sent. Recommended chunks can't measure this way (there is no job yet), so pick the chunk size yourself. Test query creates a job for the first chunk, waits for it and shows its first 20 events, the `sid` and Splunk's count.
* **Use Generic HTTP datasets I set up myself** picks your own datasets instead of the connection, with the endpoints to create (URL, POST body, data field).

Splunk limits searches per role (`srchJobsQuota`), so keep **Parallel searches at a time** at or under it. Splunk Cloud needs REST API access turned on and Cribl Cloud's addresses allowed on port 8089. Ask Billy plans the same runs (`spec.splunk`, using the connection).

For an archive, pick the S3 dataset that reads the buckets with the Splunk partitioning type (DDSS or SmartStore), and optionally one index. Splunk isn't involved.

#### Restore from DDAA, then copy

Splunk Cloud only. Data archived in DDAA (Dynamic Data Active Archive) can't be searched until Splunk restores it. A restore brings a date range of an index back into the index itself for exactly 30 days. It can take up to 24 hours, counts against your DDAA restore entitlement, and Splunk refuses a range that overlaps a restore already in place. Choose **Archived in DDAA: restore it, then copy**, pick the archived indexes in **What to copy**, set the Time range, and **3. Restore from DDAA** walks Splunk Web's own steps:

1. **Sign in**: the Splunk connection above. Its token or user needs the `indexes_edit` capability.
2. **Settings › Indexes**: Splunk's index list.
3. **The archived indexes**: the ones you picked.
4. **Restore › Date range**: the run's Time range.
5. **Check size**: how much each index would bring back, and Splunk's warning when it's too large (restore a shorter range, or split the run by time).
6. **Email** (optional): Splunk's own email when it finishes.
7. **Restore**: after you confirm, the app asks Splunk to restore each index. **Restore status** reads Splunk's status (Pending, In progress, Success, Cleared, Expired, Failed).

Or choose **Me, in Splunk Web**: **Open Settings › Indexes** opens Splunk Web, and you tick **I requested the restore in Splunk Web** once you have. It's also the way to reuse data that's already restored. Either way, the app counts what's searchable at that moment (`| tstats count` over the range), so it can tell restored data from what was already there.

Splunk documents no API for restores. The app sends the calls Splunk Web makes, through the connection (`shared/ddaa.ts`). These haven't been tested against a live DDAA stack yet. If Splunk doesn't take them, restore in Splunk Web instead; the rest works the same.

The run then waits before any chunk. Every **Check Splunk every** minutes (10 by default) it counts the indexes over the range with `| tstats count`, and reads the restore status when the app started the restore. It copies once Splunk says Success, or the count rose above what was there when the restore was asked for and held for two checks. Then it sends a **restore ready** alert to the run's notification targets (step 4) and copies with whatever delivery you chose: a Lake dataset, Lakehouse, Search only (results kept in Search history), Direct to Stream, or the Lake cache. The run fails after **Give up after** hours (48 by default), or when Splunk reports Failed, Expired or Cleared; **Retry** waits again. On the run page, **Restore from DDAA** shows the checks, and offers **Start copying now** (skip the wait) and **Restore failed** (Splunk Web shows Failed or Expired).

Limits the app keeps to:
* **30 days.** Restored data goes away 30 days after it becomes searchable. The run logs a warning at day 25 if it's still copying.
* **Overlaps.** New run warns when another run asked to restore the same indexes over an overlapping range in the last 30 days.
* **Past data only.** The range must end before now.
* **Sizing.** Before the restore, Test query and Recommended chunks see only what's searchable now, so pick the chunk size yourself.

When the run ends, it reminds you to clear the restore. **Clear restore** on the run page asks Splunk to clear it, after a confirmation; or use Splunk Web (Settings › Indexes › the index › Restore › Clear). Ask Billy can't start a restore: it points you to this panel.

### Migrating from other tools

Choose **Migrate from another tool** (one tile on New run, one button on Runs), then the tool on the next step: Splunk, Exabeam, Grafana, Elastic, Datadog, Cortex XSIAM, the other tools in the table below, or **Any API**. Picking any other goal tile leaves the tool list. Each works like Migrate from Splunk:

1. **Connect to the tool** (once). Give its address (or region or site) and a way to sign in. The app shows what it will create and waits for you to confirm: one Generic HTTP API provider, `search_splitter_<tool>` (Grafana: one per part, `search_splitter_grafana_loki`, `_prometheus`, `_tempo`; Any API custom: `search_splitter_api_<name>`), and one dataset per kind of data, `<provider>_<endpoint>`. Keys go into the provider's headers or sign-in in Cribl; the app keeps no copy. Header values are JavaScript expressions in Cribl, so the app writes them quoted.
2. **What to copy.** Pick the kind of data in the panel and type the query in the tool's own language in the **Search** box (**Simple** tab). **Advanced (KQL)** shows the KQL query the app builds, which passes your query and each chunk's window to the dataset.
3. **Where it lands** is step 3, Delivery and checks. Every method is offered: **Export to a Lake dataset** (selected to start with), **Export to a Search dataset (Lakehouse)**, **Direct to Stream** (any Stream destination, such as another SIEM), the **Cribl Lake cache** (stage, check, then deliver to up to five destinations) or **Search only**. The tool tiles say *To Lake, Lakehouse, Stream or more: you choose in step 3*.

| Tool | What it copies | Sign-in | Most per call |
|---|---|---|---|
| Exabeam New-Scale | Events (Search API), alerts and cases (Threat Center) | API key (client ID and secret) | 3,000 |
| Grafana | Loki log lines (LogQL), Prometheus or Mimir samples (PromQL), Tempo traces (TraceQL) | Instance ID and access policy token, bearer token, or none | Loki 5,000; Tempo 1,000 traces |
| Elastic | Documents in an index or data stream (logs, APM, metrics), with a Lucene query | API key, user and password, or bearer | 10,000 |
| Datadog | Logs, APM spans, metrics, events, Audit Trail | API key and application key, by site | Logs 5,000; others 1,000 |
| Databricks | Rows of a table or SQL query, through a SQL warehouse | Personal access token | 20,000 rows, 50 seconds |
| Cortex XSIAM | Any dataset with XQL; alerts, incidents, management audit logs | Standard API key and its ID | XQL 1,000 per chunk; others 100 |
| Any API: New Relic | NRQL through NerdGraph | User key | 5,000 |
| Any API: Microsoft Sentinel | Any Log Analytics table with KQL | App registration (client credentials) | 500,000 rows |
| Any API: Falcon LogScale | A repository with a query | API token | whole window |
| Any API: OpenSearch, Graylog, Jaeger | Index documents; messages; spans of a service | Per tool | 10,000; 10,000; 1,000 traces |
| Any API: custom | Any HTTPS JSON API that takes a time range | None, bearer, basic, an API key header, or OAuth client credentials | what you set |

For a custom API, give the endpoint path with `${startTime}`, `${endTime}` and (optionally) `${query}` in it or in the body, the method (GET, POST with JSON, POST with a form), the JSON path of the events array, the time format the API takes, the event time field, and the most events it returns per call. Chunks that reach that limit are flagged and split where that is safe.

Cortex XSIAM's XQL runs like Splunk's job and pages: each chunk starts an XQL query, waits for it, then reads up to 1,000 results; a chunk whose query found more is split before anything is read. Databricks runs one SQL statement per chunk that must finish within 50 seconds, so keep chunks small. Use **Test query** before a long run; Ask Billy plans the same runs (`spec.vendor`, using the connection).

### Re-partitioning by hour

Some sources are partitioned only by day. Amazon Security Lake stores objects as `…/region=us-west-2/accountId=…/eventDay=20230428/part-000.parquet`, so a search for one hour still lists and reads every object of that day. **Datasets** shows each dataset's partitions (read from its path template) and marks the ones coarser than an hour **By day**.

1. Choose **Re-partition by hour** on the dataset (Datasets list or the dataset page), or pick the goal of that name in New run.
2. New run opens as **Export to a Lake dataset**, creating `<dataset>_hourly`. Cribl Lake partitions every dataset by `_time` down to the hour, so the work is making sure each event carries its own time:
   * **Partition time** is `_time` by default. Choose **A time field from the event** to file each event by one of its own fields instead: **Load an example event** runs your query with `| limit 1` over the first day of the range and lists the event's fields with their values, epoch fields first, and **How the folders change** shows the example event's folder as the source has it (`%Y/%m/%d`) and as Lake will write it (`%Y/%m/%d/%H`). The chosen field sets each event's `_time` before it is written (`| extend _time=…`). For Security Lake (OCSF) it is filled in as `time`, in milliseconds. The unit can be seconds, milliseconds, microseconds, nanoseconds, or worked out from each value. Events without the field keep their time.
   * **Check event time** reads up to 10,000 events from the first day of the range and says how many hours they span, before and after the rewrite. It warns when they all land in one hour or fall outside the run's range (a wrong unit).
   * **Format**: Parquet (faster searches) is chosen for you; JSON is Cribl's default.
3. Chunks are suggested as whole days, because a shorter chunk lists the whole day again: 24 one-hour chunks would read the same day's objects 24 times. The Recommended approach card says so if you pick shorter chunks, and offers **Use 1-day chunks**.

Event time works with every delivery that writes (Export, Lake cache, Direct to Stream), so a Stream Lake Destination also files events by their own hour. If Cribl refuses the format when the dataset is created, the run creates it with Cribl's defaults (still partitioned by hour) and says so in its log. No new permissions are needed.

### Exporting results from Search history

A Search only run (Summarize or Search a long range) leaves one Cribl Search job per chunk, so its results are spread over many jobs in History. Each job also holds the events it wrote when a writing run keeps its results (tee). To download them:

1. **From a run:** on a Search only run, choose **Export results** at the top of the run page (other runs: the … menu, **Export results from Search history**). The dialog lists every chunk's search, in time order, with its owner (the server-side engine's jobs are owned by the app and show under All History in Cribl Search, so they are listed for everyone who can open the run), whether Cribl still has it, its event count and any note. Completed chunks are ticked; earlier failed attempts, expired jobs and split chunks are not.
2. **From Search jobs:** tick the searches you want (any owner you can see, under **All Search jobs I can see**) and choose **Export results of N**, or use a row's download icon under **Actions** for just that search. The **Event count** column shows what each job kept, and **N of M (limit)** when the results limit cut it off.
3. **From the job viewer:** **Export results**, beside **Open in Cribl Search**.

Choose the **Format**, **CSV** or **NDJSON** (one JSON object per line, with nested fields kept as JSON), then **One file with every picked search** or **one per search**, and download it as is (`.csv` or `.ndjson`, not compressed), as a **.zip** or as a **.tgz** (both compressed). Options add `job_id`, `chunk_start` and `chunk_end` (first), and `time_utc`, a readable copy of `_time`. CSV columns are every field seen, `_time` first; text that a spreadsheet would run as a formula (starting with `=`, `+`, `@` or `-` and a letter) gets a leading `'`. NDJSON keeps every value as Cribl returned it.

**Send to a destination…** in the same dialog sends the picked searches somewhere instead of downloading them: New run opens with them as its source (step 1 lists them, with **Remove**), and you choose any delivery but Search only: **Direct to Stream** (any Worker Group, Route or Destination), a **Cribl Lake cache** delivered to up to five destinations, **Export to a Lake dataset**, or **Export to a Search dataset (Lakehouse)**. Each picked search becomes one chunk that reads its stored results with `dataset="$vt_results" jobId="…"`, so the data isn't searched again, then takes the run's usual stages (fields, tags, Event time, send or export). Checks, alerts, Stream routing and cleanup work as for any run. Seen live, `$vt_results` ignores the time range, so a history chunk is never split or resized (each half would send the whole search again); late recount is off, because stored results don't change. Verify counts count each job's stored results. Cribl's limits apply: only completed searches, only while history keeps them, and Users and Editors read only searches they ran or that were shared with them (the server-side engine reads the app's own jobs).

What history can give you:

* **Each job keeps at most its Results limit** (`max_results_per_search`: 50,000 by default, up to 10,000,000 per Usage Group, or in the query with `set max_results_per_search=N;`). Cribl reports both counts, so the export says when a search kept fewer events than it matched ("kept 500,000 of 680,590") and lists it under **needs a look**. Rerun that window in smaller chunks, or export to a Lake dataset, to get every event.
* **Cribl Search history deletes jobs after its TTL** (7 days by default, Settings > Search > Limits > Search history TTL) or when the history is full. Expired searches are listed but can't be exported: run the chunk again.
* There is no row limit. The file is built in your browser a page at a time (Chrome and Edge keep large files on disk, not in memory), so an export of millions of rows works; it takes as long as reading them from Cribl. A **.zip** holds up to 4 GB: for more, choose the plain file or .tgz.
* Exporting only reads job results. It needs no new permissions.

### Exploring a dataset

Open **Datasets** and choose a dataset. The list names each dataset's kind from its type (Lakehouse, Cribl Lake, Amazon S3, Amazon Security Lake, Azure Blob Storage, Google Cloud Storage, Generic HTTP API, Snowflake, ClickHouse, Cribl Edge and so on), with a filter for each kind you have. Generic HTTP API datasets also name the provider they call, here and in New run's Datasets picker (`Generic HTTP API · provider NIST`).

* **Fields:** a schema inferred from up to 10,000 recent events: type, how often each field is present, distinct values, top values, and whether it suits a measure or a group-by.
* **Summarize:** pick calculations (count, sum, average, minimum, maximum, distinct count), group-by fields and an optional time bucket. Preview the result on the sample window, or choose **Run over a long range** to open it as a new chunked run.
* **Search:** run any search on the dataset, with example searches built from the sampled fields.
* **Dataset Intelligence:** enable, regenerate or turn off Cribl AI's reference file for the dataset, and read it. Generation takes 2 to 3 minutes.
* **Delete dataset:** shown for Lakehouse and Cribl Lake datasets you can delete. Type the dataset name to confirm. Deleting removes the dataset and all its events.

### Routing to Stream Destinations

`send` delivers to a Worker Group's Cribl HTTP Source (`in_cribl_http`, port 10200). From there, Stream's Routes decide where the events go, which is often the catch-all to `default`. To land them where you want, choose **Route to Destinations** under **Stream delivery** (Direct to Stream, or each Stream destination of a Lake cache run):

1. **Source check.** New run checks that `in_cribl_http` exists, is on and sends to Routes. If it's off, you can have the run turn it on.
2. **Destinations.** Pick one or more of the group's Destinations, up to 10. With one, the Route points straight at it. With several, the Route points at one Output Router that copies every event to each of them. The Route sits at the top of the Routing table and matches only the run's events, which carry `sc_route`. Every other Route is left as it was.
3. **Cribl Lake datasets.** Under **Cribl Lake datasets (optional)**, pick a Lake dataset or tick **Create a new Lake dataset** and name one (with retention), then choose **Add dataset**. There is nothing to create in Stream yourself: the run creates the dataset if it's new, adds a Cribl Lake Destination `search_splitter_lake_<dataset>` and routes to it. Added datasets are listed under **This run writes to**, each saying whether the app adds its Destination or reuses one from an earlier run; **Add another Lake dataset** adds more. These Destinations are not listed under **Stream Destinations**, and summaries name the dataset. Cleanup removes a Destination the run created (the dataset stays); one that was already there is reused and left alone. For a Lakehouse dataset, pick the group's existing Cribl Lakehouse Destination (type `cribl_search_engine`); the app doesn't create those.
4. **Pipeline.** The Route uses passthru, so events arrive as Search sent them. Pick another of the group's Pipelines to change them on the way; check the result with **Test**. A reusable Route is one per Destination set and Pipeline.
5. **Which Route.**
   * **A reusable Route** (the default since 1.3.10) is one per Worker Group, Destination set and Pipeline. The first run adds it (one commit and deploy), later runs reuse it with nothing to commit or deploy. New run shows the Route as it is or will be (position, id, name, filter, Pipeline, output, Final) and whether it is already in Stream. **When the run ends** you choose: keep it (recommended), disable it or remove it. The app disables or removes it only when no other active run uses it; otherwise it keeps it and logs which runs still do. A finished run's page also offers Remove or Disable, and the Cleanup page lists it. Scheduled runs start on time once it is in place.
   * **A Route just for this run** adds it at the start and cleans it up at the end (remove, disable or keep): two commits and deploys per run, and nothing stays in Stream. Choose it for one-off runs. Runs, templates and schedules saved before 1.3.10 keep the Route they had.
6. **Commit and deploy, after you review.** The run itself never commits or deploys. When it is on hold, **Review, commit and deploy** on the run page shows each file the app changed with its diff, what the app added (the Route, Output Router and Lake Destinations as Stream config), the other uncommitted files in the group (left alone, not committed) and any committed changes nobody deployed yet, which the deploy would also make live: tick **I understand: deploy those changes too** to go ahead. It commits only the app's files, with a message naming the run, then deploys that commit. If a file the app changed also holds someone else's uncommitted edits, it refuses and asks you to commit in Stream. You can always commit and deploy in Stream instead; the run notices either way. New run first checks the group, read-only, and warns when the files you will commit already hold someone else's uncommitted edits, or when the group has committed changes nobody deployed yet (your deploy makes them live too).
   * **Start:** the app adds the Route (and any Output Router, Lake dataset, Lake Destination or Source change), then the run is **on hold**. The dialog **Commit and deploy in Stream to start sending** and the run page list the files to commit (only the ones that changed: `pipelines/route.yml`, plus `outputs.yml` or `inputs.yml` when needed) and the group to deploy. The run checks every 30 seconds and starts sending by itself once the group runs that version. **Stop** ends the wait. If the Route was already committed (by hand, say), there is nothing to commit and the run starts at once.
   * **After the run:** with **Remove everything the run added** (the default), the app removes the Route, the Output Router and the Cribl Lake Destinations it created, unless another Route or Output Router still sends to one. Lake datasets and their events stay, and so does the Cribl HTTP Source if the run turned it on. Or choose to only disable the Route, or keep everything. Stream keeps running the old version until you commit and deploy again: the dialog **Commit and deploy in Stream to finish the cleanup** (for an hour after the run ends) and the run page list the steps. The app checks every 30 seconds, for up to a day, and marks the cleanup **live** once the group runs a new version (**Check again** after that). The Runs list shows **Cleanup: commit and deploy in Stream** until then, under **Needs attention**.
7. **Manual.** **I'll set up Stream myself** changes nothing in Stream and shows a copy-ready filter for your own Route.

Before Start, the confirmation lists exactly what the run changes in each Worker Group. Only one run changes a group's Routing table at a time; another run shows "Waiting for another Search Splitter run to finish changing …" until it is done. Each write is read back, and if someone saved Routes at the same moment, the app applies its Route again on top of their table.

Dialogs that only say the app is working (such as **Checking the Lake cache**) close by themselves after 15 seconds and the run carries on; ones that ask you to commit and deploy stay open. Whenever you need to act in Stream, the app shows numbered steps: **1. Open Worker Group G in Stream** (a link to the group's Routes page, where Commit & Deploy is), **2. Commit** the listed files (with **Copy commit message**), **3. Deploy G**, then the app carries on by itself. They are on the Start confirmation (as a preview), in the dialog, on the run page's Stream routing card and on the Cleanup page. A banner at the top of every page, **Stream needs you: commit and deploy**, names each group and the runs waiting on it. The run page shows a dialog when you need to act in Stream (**Commit and deploy in Stream to start sending**, and **… to finish the cleanup**), and the Runs list marks the run **On hold**. Close the dialog any time; the run keeps waiting. Count checks show a **Checking the counts** dialog the same way (also **Recounting late data** and **Checking the Lake cache**), with a progress bar and the time left. One wait that follows another takes over the open dialog, and once you close a wait dialog the run's later waits only show on the page.

**Lake data arrives about 5 minutes later.** A Cribl Lake Destination stages events in files on the Worker Nodes and writes each file to Lake when it closes, after 300 seconds by default (**Max file open time** on the Destination). So events sent through Stream to a Lake Destination (one the app creates, or an existing `cribl_lake` one you pick) can take about 5 minutes to appear in the Lake dataset, and a little longer to be searchable. New run, the Start confirmation, the dialog and the run's Stream routing card say so, and after the last events the run page counts down the staging time. The run's own counts use what `send` reported; the **Lake arrival check** (on by default) is what waits for the staging. It waits at least 300 seconds after the last send (**Wait after the last send** in New run raises it, never lower; it also waits longer by itself when the Destination's Max file open time is longer), then counts the run's events in each Lake dataset (`dataset="<ds>" | where sc_route == "<marker>" | summarize n=count()`) once a minute until they match what was sent, for up to 10 minutes. The run finishes as before, but its Validation verdict stays **Not fully verified** until then, and the Stream cleanup waits too, so the Lake Destination the run created isn't removed while it still holds staged files. With a reusable Route the marker is shared by every run using it, so the count can include their events. A Pipeline that removes `sc_route` makes the count read 0.

The run page's **Stream routing** card shows the Route, Output Router, Lake Destinations, what you need to commit and deploy, and its cleanup, with **Clean up now** when a cleanup failed or a Route was kept. After the cleanup it lists what was removed (and whether that is live yet) and what was kept: for each Lake dataset the run created, **Kept: Lake dataset X holds the replayed events** with a link to open it in **Datasets**, where **Delete dataset** removes it after you type its name.

### Cleaning up

The **Cleanup** page gathers what the app may leave behind:

* **Stream items.** Every `search_splitter_*` Route, Output Router and Cribl Lake Destination in each Worker Group: *In use* (a running run needs it, or another Route or Output Router sends to it), *Left over* (nothing needs it: a kept or disabled Route, a failed cleanup, an older version) or *Reusable Route*. Delete a left-over one with the bin icon: the app names it, re-checks nothing sends to it, and changes only Stream's working config, so the page then shows the commit and deploy steps for that group. It never deletes anything an active run uses, or anything not named `search_splitter_*`.
* **Lake datasets.** The Lake datasets behind Cribl Lake Destinations (they hold the replayed events), datasets runs exported to, and `search_splitter_alerts`. The app never deletes them: **Open in Datasets to delete** takes you to the dataset, where **Delete dataset** asks you to type its name. Cribl refuses while a Lake Destination still writes to it; delete that on Stream items first.
* **Cache datasets**, **Alert searches** (moved from Health) and **Other** (Cribl HTTP Sources a run turned on, shown only, because other senders may use them).

The old `/datasets` address opens the Cache datasets tab. QuickConnect is never used, because on `in_cribl_http` it would catch every sender's events.

### Staging results in Cribl Lake

1. The app creates a temporary dataset named `SearchChunker2_Cache_<run id>`.
2. Each chunk tags its events (`sc_run`, `sc_try`) and saves them to the dataset.
3. The app counts the dataset until two counts 30 seconds apart match.
4. The run shows **Ready to send**. Nothing is delivered until you choose **Deliver** (**Send to Stream** on runs made before destinations), unless you turned on **Deliver automatically when the cache is complete**. With it off, the run page pops up **The cache is complete: deliver it now?** with what goes where; **Not yet** keeps it waiting. Tick the **When the cache is complete** alert to be notified at this point, and **When it is delivered to the destinations** for a second notification after delivery.
5. The cache is delivered to each destination in batches of up to 24 chunks or about 5 million events. Each batch is one search that reads only its chunks' latest attempts from the cache, removes the tag fields and sends or exports them, a few searches at a time (the run's parallel searches at a time). Lake and Lakehouse destinations with tagging on get their own `sc_run` and `sc_try`, one per batch attempt.
6. New destination datasets are created just before their first batch: a Lake dataset (**Create a new Lake dataset**), or a Lakehouse dataset (**New dataset**) on an existing engine or on a new engine of the size you pick. A new engine is requested when the run starts, so it provisions while the chunks fill the cache; delivery to that destination waits until the engine is Ready (up to an hour), and the other destinations don't wait. Engines are billed by size until you delete them; the app never deletes or resizes one.
7. The dataset is deleted once every destination has its data, if you left that option on.

Delivery is never retried automatically, because a failed batch may have delivered some of its events. **Deliver again** reruns only the failed batches; finished batches, and destinations that are done, are not repeated. For a tagged dataset destination, the Destinations table on the run page gives a query that reads the run's events without the attempts that failed part-way. A Stream destination may receive those events twice.

Why batches rather than one search per destination: `export` always runs on the Search coordinator, so a single search over the whole cache would push every event through one process. Bounded batches keep each search a known size and give each destination its own failure and retry unit.

### Validating a run

The run page's **Validation** tab reconciles a run chunk by chunk.

* **The verdict.** **No dropped data found** when every window is covered, every chunk completed, no row limit was reached and the counts agree; **Some evidence needs review** when a check or a chunk failed; **Not fully verified** when some evidence isn't there yet (an unfinished run, or counts Cribl didn't report). Tiles show chunks verified and events counted, sent and dropped.
* **Checks for the whole run.** Coverage (no gaps or overlaps), completion, the row limit, dropped events, and, when turned on, the source counts and the late-data recount. Checks you didn't turn on show **Off** and don't hold the verdict back.
* **Chunk by chunk.** Each chunk's verdict (Verified, Needs review or Not verified) with its reason, its counts and its search job.
* **First and last events.** On any chunk, two read-only searches over its window (the run's query without its send or export, sorted by `_time`, 5 events each way). The app says whether the events fall inside the window, start included and end excluded. Events outside it usually mean a time-zone or `_time` problem. Nothing is sent or written.
* **Refresh counts from Cribl.** Shown when completed chunks have no recorded figures (runs from older builds, or metrics Cribl hadn't published yet). It reads them from each chunk's search job again without rerunning anything, and says how many it updated and how many Cribl no longer has.
* **Events arrived in Lake.** For runs routed to a Cribl Lake Destination through Stream: waits at least 300 seconds after the last send for Stream to close its staged files, then counts the run's events in each Lake dataset once a minute (up to 10 minutes) and compares with what was sent. Shows **Waiting** until then; fewer events than sent needs review. **Off** when you turned the check off in New run.
* **Details.** On any chunk: its window, status, attempts and re-runs, counts, data read, search time, its search jobs (current, earlier attempt, source count), what Validation found and the chunk's own log lines. **Download this chunk's log** saves them; **Download the run's log** at the top saves the whole run's log as tab-separated text.
* **Re-run.** On a chunk that isn't verified and has finished, failed or stopped, and as **Re-run the chunks that need review** for all of them. A dialog first says what it does to the data. Search only: the new job replaces the old, nothing is sent. Lake cache not yet sent: the window is searched into the cache again with a new attempt tag and only the new attempt is delivered, so no duplicates. Direct to Stream and exports: the chunk's events are delivered again, so the destination gets the ones it already has twice; the button reads **Re-run and send duplicates**, and the run's log records who asked. A Lake cache that was already sent can't be re-run in place (it would send every chunk again); **Run this window again** opens New run with the run's settings for just that window. The earlier search job stays openable and exportable, and the run's counts and source checks are worked out again. Re-run isn't available through the AI tools.

These figures come from Cribl Search. They show nothing was lost between the query and the send or export, not what the destination received; compare with Stream's own Source and Destination metrics for that.

## Permissions

Strict mode is off. The package sets `cribl.appAuthMode` to `legacy` (shown as Open on the app's Permissions tab), and the build fails if it is anything else. In the app UI, calls use the signed-in user's own permissions plus the grants in `config/policies.yml`.

Backend functions never act as a user, so the server-side engine has only the `policies.yml` grants. Runs always execute server-side. When a search, send or dataset create is refused for a permission (for example "not allowed to export"), the chunk or step fails and its error names the missing grant; it is not retried. The app's policies include the Search runtime permissions that `export` and `send` check (`exportToLake`, `exportToSearchEngine`, `sendToCustomWorkerGroup`, `sendToUrl`), so once an admin approves them, export and send runs work. (Older builds moved the run to the browser engine on a refusal.)

Routing to Stream Destinations adds grants on each Worker Group:

* **Read:** its Sources, Destinations, Pipelines, Routing table, Git status, changed files since the deployed version, and the deployed version.
* **Change** only the app's own objects (`search_splitter_*`): the run's Route, its Output Router and Cribl Lake Destinations. It changes the Cribl HTTP Source only when you ask the run to turn it on. Cribl policies can't limit a path to an id prefix, so the Destinations grant covers every Destination in the group; the app's code refuses any id that isn't its own, and its tests fail if it ever tries.
* **No commit, no deploy.** The app has no grant for either; you commit and deploy in Stream.

If an admin turns Strict mode on, the browser engine is limited to `policies.yml` too. The next upgrade sets it back to Open, because the package's value applies on upgrade.

### Cribl API Endpoints Used

| Method | Endpoint | Purpose |
|---|---|---|
| POST, GET | `/m/default_search/search/jobs` | Create one search job per chunk and for each app search; list your search history on Search jobs |
| GET | `/m/default_search/search/jobs/:id/status` | Check whether a chunk has finished |
| GET, DELETE | `/m/default_search/search/jobs/:id` | Read a failure reason and a job's details in the job viewer; delete a run's jobs from Search history when you choose to |
| GET | `/m/default_search/search/jobs/:id/results` | Read event counts, Lake verify counts and export statistics (chunks and delivery batches) |
| GET | `/m/default_search/search/jobs/:id/metrics` | Read events delivered and dropped by `send` (chunks, the final send, Stream delivery batches) |
| POST | `/m/default_search/search/jobs/:id/cancel` | Cancel chunks on Stop or timeout, and a job you cancel on Search jobs or in the job viewer |
| GET | `/m/default_search/search/usage-groups` | Read the results limit and the concurrent-search limit (start recommendations) |
| PATCH | `/m/default_search/search/usage-groups/:id` | Raise a Usage Group's results limit, only after you confirm the group and its members (and Undo) |
| POST | `/notification-targets/:id/test` | **Send test email**: Cribl sends one email through an Email target now and returns its delivery error |
| POST | `/system/messages` | **Send test message**: one test message in System Messages (the Cribl bell) |
| DELETE | `/m/default_search/search/saved/:id` | Delete the app's own alert saved searches (`search_splitter_alert_*` only): 30 minutes after their last alert, or **Delete** on Cleanup > Alert searches |
| GET, POST | `/notification-targets` | List Cribl notification targets for **Alerts > Notify**; create one when you choose **New target…** and confirm (never edited or deleted) |
| GET, POST | `/m/default_search/search/saved`, `…/saved/:id` | Create one saved search per alert (`search_splitter_alert_<alert>`), scheduled once for the next minute; list the app's alert searches for the cleanup and the Cleanup page |
| POST | `/m/default_search/search/saved/:id/notifications` | Attach one notification per target to the alert's saved search |
| GET, POST | `/m/default_search/search/jobs…` on `cribl_internal_logs` | **Logs** page: a search, as you, over Cribl's internal logs filtered to this app (`stats.appId`, `cid`, the alert channels) |
| POST | `/ai/q/kql`, `/ai/q/agents/:agentId` | Ask Billy: write KQL from plain English, and chat with the Cribl AI Copilot |
| GET | `/products/stream/groups` | List Worker Groups for delivery |
| GET, PATCH | `/m/:group/system/inputs/:id` | Check the Cribl HTTP Source `in_cribl_http`; turn it on only when you ask |
| GET, POST, PATCH, DELETE | `/m/:group/system/outputs`, `…/outputs/:id` | List Destinations; add the run's Output Router and Cribl Lake Destinations (`search_splitter_*`); delete only the app's Output Router |
| GET | `/m/:group/pipelines`, `…/pipelines/:id` | List the group's Pipelines for the Route's Pipeline picker; check that the chosen Pipeline (`passthru` by default) exists |
| GET, PATCH | `/m/:group/routes/default` | Add the run's Route at the top of the Routing table; later remove or disable only that Route |
| GET | `/m/:group/version/status`, `/m/:group/version`, `…/version/files`, `/version` | Pre-flight and the hold: uncommitted files, committed changes not yet deployed, and whether the group runs the new version (the group's git log, the files of each newer commit, and the Leader log only to date a deployed commit made for another group) |
| GET | `/products/stream/groups/:group/configVersion` | Wait until the group runs the new version |
| GET | `/m/:group/version/diff` | Show each file's uncommitted diff in **Review, commit and deploy** |
| POST | `/version/commit`, `/m/:group/version/commit` | Commit only the app's files, after you review them and press **Commit and deploy** |
| POST, PATCH | `/products/stream/groups/:group/deploy`, `/master/groups/:group/deploy` | Deploy that commit to the group, on the same press |
| GET, POST | `/products/lake/lakes/:lakeId/datasets` | List Lake datasets; create one per Lake cache run, export and destination datasets you ask for (Parquet unless you choose JSON), and the `search_splitter_alerts` dataset on the first alert to a target |
| GET, PATCH, DELETE | `/products/lake/lakes/:lakeId/datasets/:id` | Write to and delete a run's cache dataset |
| GET, POST | `/m/default_search/search/datasets` | List Search datasets, their kind, engine and Dataset Intelligence status; create a Lakehouse dataset on an engine (an export run or a Lake cache destination), or the Generic HTTP datasets of a Connect (Splunk or another tool) |
| GET, POST | `/m/default_search/search/local_search/engines` | List lakehouse engines with size and status; create one when you choose New engine (an export run or a Lake cache destination) |
| GET | `/m/default_search/search/local_search/engines/:id` | Wait for an engine to be Ready before creating a dataset on it |
| GET, PATCH | `/m/default_search/search/dataset-providers/*` | Read a Generic HTTP API dataset's provider, to see which time arguments its endpoint takes; update the app's own providers (Connect, Change) |
| POST | `/m/default_search/search/dataset-providers` | Create the app's own provider (`search_splitter_splunk`, `search_splitter_exabeam`, `search_splitter_<tool>`…) after you confirm Connect |
| GET, PATCH, DELETE | `/m/default_search/search/datasets/*` | Read and write the cache and export datasets from Search; delete a Lakehouse dataset you confirm on the Datasets page |
| GET | `/m/default_search/search/srr/exportToLake`, `…/exportToSearchEngine` | Let the server-side engine run `export to lake` and `export to search` |
| GET | `/m/default_search/search/srr/sendToCustomWorkerGroup`, `…/sendToUrl` | Let the server-side engine `send` to a named Worker Group or a custom URL |
| GET, POST, DELETE | `/ai/settings/dataset-intelligence/:datasetId` | Read, generate and remove a dataset's Dataset Intelligence file |

Path grants cannot be limited to a name prefix, so DELETE is granted on Lake and Search datasets. The app deletes cache datasets (`SearchChunker2_Cache_…`, and the older app's `SearchChunker_RunCache_…`) when you confirm, and any other dataset only when you choose **Delete dataset** and type its name. It never deletes a dataset on its own.

### Backend endpoint and schedule

| Item | Value | Purpose |
|---|---|---|
| Endpoint | `engine` (timeout 90 s, 256 MB) | Advances runs: checks chunk status, starts the next chunks, verifies and sends the Lake cache |
| Endpoint | `agent` (timeout 120 s, 256 MB) | Tools for AI clients: `GET` lists them, `POST {tool, args, confirm}` runs one. Changes need `confirm: true`; nothing deletes |
| Schedule | `engine-tick`, every minute (`* * * * *`, UTC) | Drives runs and starts due schedules with no browser open. When nothing is due or active, a tick makes two KV list calls and exits |

Each tick makes at most 25 Cribl API calls, below the per-installation backend callback limit (30 a minute). Busy runs advance over several ticks.

## External API Access

None. The app makes no calls outside Cribl.

## Data And Storage

* The app's KV store holds settings, run documents (query, time windows, chunk status, activity log), run summaries, queued commands, schedules, and each run's latest Diagnose slowness result (`diag/<run ID>`, removed with the run). Each run has its own keys.
* Schedules are kept under `schedules/doc/<id>`, with a small `schedules/next/<id>/<time>` marker that the engine tick lists once a minute to find what is due.
* Each user's own preferences (whether they have seen the Welcome page and want it at every start, which run alerts they dismissed, which diagrams they minimized and at what size) are kept under `prefs/<Cribl user ID>`.
* Usage Group changes made from the app are kept under `audit/<id>`, with the group before and after, for the change log and Undo.
* The app never stores search results. With the Lake cache, results go into a temporary Lake dataset in your own environment.
* Alerts to notification targets create, in your own environment: the Lake dataset `search_splitter_alerts` (one small event per alert, kept 30 days) and one saved search per alert, `search_splitter_alert_<alert>`, which runs once, at the next minute, and notifies that alert's targets. The app deletes each one 30 minutes after its alert (it checks every 10 minutes), and also deletes the per-target alert searches earlier versions kept (`search_splitter_alert_<target>`, every 5 minutes). **Cleanup > Alert searches** lists them, with **Delete**. A search made by **Send test alert** belongs to you, so the app can't delete it by itself; that tab marks it and you delete it there. The app never touches other saved searches. Each queued alert leaves a small KV marker `alertsearch/<saved search>/<time>`.
* Deleting a run removes it from the app only.

## Known Limitations

* Preview mode is made up from start to finish: its results, counts and timings say nothing about your data or how long a real run takes, and it doesn't check your permissions, connections or Stream setup. Its runs live only in the browser tab.

* The sign-in you type on Connect is kept only in the app's Generic HTTP provider (its Authorization header or login settings), which Cribl masks when it's read back, so **Change** asks for it again. The app keeps no other copy, in its KV store or anywhere else.
* Migrate from another tool (Exabeam, Grafana, Elastic, Datadog, Databricks, Cortex XSIAM and Any API) follows each vendor's published API and Cribl's Generic HTTP provider rules, and is tested against an in-memory Cribl; it has not been run against those tools yet, so use Test query first. Databricks statements over 50 seconds are cancelled and return nothing. XSIAM XQL reads at most 1,000 results per query (chunks that find more are split) and needs a Standard API key (Advanced keys sign each call and aren't supported). Datadog metrics come at the rollup Datadog picks for the window. Tokens the tool hands out that expire (Exabeam, Sentinel) are fetched by Cribl's provider sign-in.
* Migrate from Splunk is built and tested against an in-memory Cribl, not yet against a live Splunk search head, and Connect to Splunk's provider create hasn't run on a live workspace yet. Job and pages depends on Cribl's Generic HTTP provider taking `${sid}`, `${offset}` and `${count}` in a GET URL. Splunk jobs left by a run expire on their own (`timeout`); the app doesn't delete them.
* Retrying a Direct to Stream chunk that failed part-way can deliver some of its events twice. The Lake cache avoids this.
* Cribl Search does not always report a result count, for example for send-only queries. Those chunks can't be flagged for the row limit.
* The Lake cache works on Cribl.Cloud only.
* Several destinations: delivery counts come from each batch's search statistics, not a recount of the destination. A new engine stays if the run is stopped. Not yet verified on a live org.
* Alert notifications leave Cribl about 1 to 3 minutes after a run finishes, not instantly, because Cribl sends notifications only from scheduled saved searches: each alert's search runs at the first whole minute at least a minute after the run ends, with Cribl's random start delay turned off. These one-time searches haven't been checked on a live workspace yet. Notification targets need a Cribl license that includes notifications. On a live workspace the alert search ran and Cribl fired the notification (it shows in **Logs** and in System Messages). Email is delivered outside your workspace, so Cribl's logs can't show whether it reached the inbox; the run's Activity says when Cribl sent each notification (read from Cribl's notifications log a few minutes after the send time), and **Send test email** shows Cribl's error if sending fails. Reading that log needs the app to be able to search `cribl_internal_logs`; when it can't, Activity says it couldn't check and the alert is unaffected. The Cribl.Cloud managed `system_email` target needs an Enterprise plan.
* Stall detection relies on the job metrics Cribl Search reports while a search runs (`/search/jobs/{id}/metrics`: `totalMetrics.eventsIn`, `bytesIn`, `objectsSearched`, `sendMetrics.eventsOut`), read from Cribl's source code. If Cribl reports none for a job, that job is never called stalled and only the chunk timeout applies. Throughput tuning measures events from finished chunks, so it adjusts once every few chunk durations, not instantly. Neither has been checked on a live workspace yet, and the delivery batches of a Lake cache run aren't covered by stall detection.
* Exported events are not removed when you stop or delete a run. The `sc_run` and `sc_try` tag fields stay in the target dataset.
* Auto-split is off for exports, as for Direct to Stream, because a truncated chunk has already written its events.
* The field schema comes from a sample, so fields that appear rarely may be missing.
* Re-partition by hour reads a dataset's partitions from the `path` and `bucket` fields of Cribl's dataset list, and creates Lake datasets with `format` (Parquet by default). These field names come from Cribl's source code and docs and haven't been checked on a live workspace yet; the Partition time KQL (`todouble`, `iff`, `isnotnull`, plain numbers, `['field']` quoting) has been run on a live workspace. **Review, commit and deploy** uses Cribl's `version/diff`, `version/commit` and deploy endpoints as read from Cribl's source; their answers haven't been checked on a live workspace yet.
* Dataset Intelligence needs Cribl AI enabled with its terms accepted, works on log datasets only, and requires permission to manage the dataset. With Strict mode off, it uses your own permissions.
* A summary run summarizes each chunk separately. Counts, sums, minimums and maximums can be combined across chunks; averages and distinct counts can't.
* A search job runs in Cribl Search until it finishes, however long, whether or not a browser is open. The app cancels a chunk only after **Cancel a chunk after** (60 minutes by default, up to 24 hours).
* Recommended chunks is an estimate. Over a day it is based on six 10-minute samples, so a range whose volume changes sharply between samples can produce chunks that take longer than expected; the options table and **Test query** help check. The cost of writing is assumed to be about twice the cost of reading.
* Whether `send` is capped by the row limit isn't documented, so Direct to Stream chunks are sized as if it is.
* The Routing table is saved whole. The app reads it, adds or removes its Route and saves it, then reads it back. If a person saves Routes in Stream between the app's read and its save, their change can be overwritten; the read-back catches a save that lands after the app's, and the app re-applies its Route on top, but Cribl has no compare-and-set to rule out the first case.
* Late recount reports windows that gained events; it doesn't send them. A new run for those windows delivers every event in them again, not only the late ones.
* Continue from the last good chunk searches again every chunk after the first gap, so events from chunks that had completed after it can arrive twice. A Lake cache run that didn't complete is searched again in full, because its cache is delivered only at the end.
* The bytes-to-Stream estimate is the data read plus about 64 bytes of overhead per event and the extra fields, per Stream copy. Compression and Pipelines change what is actually sent.
* Templates are shared by everyone who uses the app in the organization. Exported templates include extra fields and URLs as saved.
* Cribl keeps the Routing table in `pipelines/route.yml`. If a run of a build before 1.3.5 left a Route uncommitted, commit `pipelines/route.yml` in Stream.
* Stream commits are per file, not per change. If `pipelines/route.yml` or `outputs.yml` already holds someone else's uncommitted edits, your commit of the run's changes includes them; the app warns you before Start and in the run log.
* A deploy publishes the whole group at a commit. New run and the hold message say when the group has other people's committed, undeployed changes that your deploy would make live too. Committed, undeployed changes are the group's commits newer than the version it runs (its git log), with each commit's files; this was checked against a live org. The check reads the newest 100 commits of the group and opens at most 25 undeployed ones.
* The app doesn't create Cribl Lakehouse (`cribl_search_engine`) Destinations: they point at ingest URLs with tokens. Pick an existing one.
* Cribl Lake Destinations the app creates (`search_splitter_lake_<dataset>`) and reusable Routes stay in Stream until you remove them.
* The secret and personal data check is pattern based. It can miss things and can flag harmless values.
* The duplicate guard compares runs this app made, by destination and time range. It can't see data that reached the destination another way.
* `.show objects` sizes are as stored (usually compressed) and are filtered by the objects' partition times, so they are approximate for short ranges. Lakehouse datasets don't support it.
* Cost figures are estimates of what drives Search compute (data read, search time), not a price.
* A scheduled run starts within about a minute of its time, as the platform runs app schedules on a best-effort basis. Schedules need backend functions.
* Ask Billy uses Cribl's AI endpoints (`/ai/q/kql` and the `cribl_copilot` agent at `/ai/q/agents/cribl_copilot` with the app's tools as native tools, falling back to the text protocol and then `open_investigator` and `search_agent`). These are the routes Cribl's own UI calls; they aren't a published public API, so a Cribl upgrade could change them. The conversation isn't saved, and Billy's answers can be wrong.
* Query tips that move filters into the first line or swap `contains` for `has` can change which events match (letter case, partial words). Their buttons say so.
* On Search jobs, the "All Search jobs" view is paged by Cribl, so filtering and sorting apply to the loaded page. "Started in this app" reads the newest 600 jobs in history (plus the searches the app recorded), so older run chunks show only under All Search jobs.
* Exported results are built in the browser and downloaded through a temporary link. Whether Cribl's app frame lets the download through hasn't been checked on a live workspace yet; if nothing downloads, choose **Download again**, or open the app in its own tab. The Event count column reads one result row per finished job (cached until the page reloads).
* Several datasets in one run share one query, so filters apply to all of them. Fields can be kept per dataset, except after a `summarize` or `project` earlier in the query, where the picked fields apply to every dataset.
* Server-side runs advance at least once a minute. The platform runs app schedules on a best-effort basis, so a busy Leader can delay a tick.
* Without backend functions, new runs can't start. Runs that older builds started on the browser engine still advance only while a tab has the app open; move them with **Run on Cribl**.

## Troubleshooting

### Test query finds nothing on a Generic HTTP API dataset

The query probably sets the API's time arguments to fixed dates (`startTime='2026-11-09T12:34:24Z'`). Search keeps only events inside the chunk's own window, so when those dates don't overlap the first chunk, Test query finds nothing, and every chunk of a run asks the API for the same range. Replace the dates with `{{earliest}}` and `{{latest}}` (New run's **Use time tokens** does it), or compute them with `earliestTime()` and `latestTime()`, so each search asks for its own window.

### Test query or a chunk fails with "must be set to exact values by Provider"

The dataset's Generic HTTP provider uses a variable the query doesn't set, so Cribl refuses the search. The message names it (for Exabeam, usually `exaFilter`). Add it to the query with the value the API needs, for example `exaFilter='m_collector_type=="Webhook"'`. New run's notice lists the provider's arguments the query doesn't set, and the Data step won't move on (**Still needed** names them) until the query sets them. The time arguments (`startTime`, `endTime`) are added for you.

### Migrate from Splunk: "Splunk didn't return a search job id (sid)"

The job dataset's endpoint didn't answer with a job. Check it is `POST /services/search/jobs` with `output_mode=json` and an empty data field, and that the token can run searches. Test query shows the error before a run starts.

### Migrate from Splunk: Test query finds no events

Test query reads the run's time range by default. Widen it in step 1 (or choose **Test over** › Last 24 hours) and test again. "Splunk found no events in the test window" means the search ran and Splunk held nothing for that window: check with `| tstats count where index=<yours> by _time span=1h` in Splunk. `index=*` doesn't include internal indexes such as `_internal`.

### Migrate from another tool: Test query returns nothing or an error

Open **Advanced: how the app reads …** in the panel to see the provider's endpoints, then check the address (region or site), the key's scopes, and the query in the tool's own language. A 401 or 403 means the key; **Change** re-enters it. If every chunk returns the same events, the endpoint doesn't take the time range: for a custom API, put `${startTime}` and `${endTime}` in the path or body.

### Migrate from Splunk: chunks are flagged "Splunk found N events; M came through"

Fewer events came through the pages than Splunk's job found. Check the results dataset's endpoint uses `offset` and `count`, and that the page size is at most the search head's `maxresultrows`. Re-run the flagged chunks from Validation.

### A Generic HTTP API run delivers the same events in every chunk

The API isn't getting each chunk's time range. Cribl stamps events that carry no time of their own with the window's end, so every chunk keeps the same events and delivers another copy. Pass the provider's time arguments with `{{earliest}}` and `{{latest}}` (New run adds them when it can read the provider), or, when the endpoint takes no time range, run the whole range as one chunk.

### Events routed to a Lake Destination aren't in the dataset yet
Stream stages them for up to 300 seconds (the Destination's **Max file open time**) before writing to Lake. Search the dataset about 5 minutes after the chunk sent them, or wait for the run's **Events arrived in Lake** check, which counts them after at least 300 seconds. Lower **Max file open time** on the Destination if you need them sooner, at the cost of more, smaller files; the app's check still waits 300 seconds, because Stream's default is what most Destinations use. If the check says events are still missing after its 10 minutes, search the dataset again later, and check the Destination's Status in Stream and any Pipeline on the Route (dropping events, or removing `sc_route`).

### Start says earlier runs delivered this time range
The **This would deliver the same events again** warning (in **Review** step by step, or in **Summary** on one page) lists them. Tick **Deliver them anyway** to start anyway, or start after the earlier run's end.

### Test query or a run waits on "Provisioning instances..."
Cribl Search starts compute only when a search needs it, so the first search on a dataset after a quiet spell can wait a minute or two while Cribl provisions instances; later searches reuse them. The app shows **Cribl Search: Provisioning instances...** (or **Getting instances ready...**) at the top of the page, on Test query, and as a **Provisioning** pill on the chunk. That wait doesn't count against Test query's or a chunk's timeout (up to 5 minutes). If Cribl couldn't provision compute at all, Test query and the app's other small searches try once more by themselves, and a chunk retries as usual.

### A run shows running but won't stop
**Stop** asks Cribl to cancel each search. When Cribl refuses (a search the app started on the server-side engine, or one stuck in Cribl), the app now:

* cancels it as the app through its backend endpoint, which may cancel and delete the searches it started, and only those;
* stops waiting after 15 minutes of refused cancels, so the run can finish, with a warning in its Activity naming the searches;
* shows **This run hasn't stopped** on the run page a minute after Stop, with **Force stop**. Force stop cancels every search of the run it can, marks the run Stopped and stops waiting for anything else. It is also in the run's … menu (**Force stop (when Stop doesn't work)**). On a run that has already finished and is only waiting for a search Cribl hasn't canceled, it cancels that search and stops waiting; the run keeps its result.

**Jobs and logs** checks Cribl before it shows a search as running, and **Cancel** and **Delete** say whether the search really stopped. A running search is canceled before it is deleted (Cribl refuses to delete it otherwise). If a search still shows running, open it in Cribl Search and cancel it there.

### A run shows "The engine hasn't checked in recently"
The server-side engine hasn't advanced the run for several minutes. Check that backend functions are enabled and the app's schedule is listed under App Settings > Schedules. The run picks up where it left off when the engine is back.

### Chunks fail with a permission error
The server-side engine uses only the app's approved policies, not your role. The chunk's error names the missing grant. Ask an admin to approve the app's policies (App Settings > Permissions), then choose **Retry unfinished**. Runs started by older builds may say "Moved to the browser for your permissions"; once the policies are approved, choose **Run on Cribl** on the run page.

### Chunks show Stopped on a server-side run
Only a Stop command marks chunks Stopped. Check the run's Activity tab for "Stopped by …". Older builds could apply a Stop that was sent just as a run finished when the run was later retried. Now a stop sent before the run was last started is ignored and logged.

### Export chunks show 0 events
In older builds the count for export runs came from the job's send metrics, which are 0 for `export`. The app now adds up the `eventsOut` statistics each worker reports. Open the chunk's search job to see those statistics.

### Search jobs don't show in Cribl Search History
Runs search as the app, not as you, so their jobs are owned by the app. Cribl Search History opens on **My History**, which only shows jobs you own. Switch it to **All History** (or use **Open All History in Cribl Search** on the app's Search jobs page). Searches you start yourself in the app (a dataset's Search tab, a run's Results tab, the job viewer, Test query) run as you and show under My History. The job viewer shows each job's owner.

In History, a run's jobs show the app ID (`search-splitter`) as the user and `unknown` as the display name. Cribl takes both from the token that starts the job; the server-side engine's token belongs to the app and has no display name, and Cribl ignores any owner sent in the job request. The app can't change that label. In All History, look for user `search-splitter`, or use the app's Search jobs page: its **Owner** column shows the person who created the run (from the run itself) and **Started from** names the run. A job whose run was deleted shows **This app (server-side)**.

### Upgrading from search-chunker-2
The app ID is `search-splitter` (older builds were `search-chunker-2`). Cribl treats a new ID as a different app, so it installs next to the old one: approve its policies again, and runs and settings saved by `search-chunker-2` don't carry over. Let the old app's runs finish, then uninstall it. Lake caches the old app made keep the `SearchChunker2_Cache_` prefix and still show as caches in the new app.

### Open in Cribl Search
Cribl's own pages refuse to be shown inside another page (`X-Frame-Options: DENY`), so they can't open inside the app. Inside the app, jobs open in the job viewer, which has the results, columns, events, fields, rerun and `$vt_results`. **Open in Cribl Search** opens the job's page (`/search/<job id>`) in a new browser tab. Older builds linked to a path relative to the app, which did not load.

### A Lake dataset can't be deleted in Cribl Search
Cribl Search's Datasets page never deletes Lake datasets and labels them "system", because they belong to Cribl Lake. Delete them in Cribl Lake, or with Delete dataset in this app, which calls the Lake API. Type the dataset name or `DELETE` to confirm. Cribl refuses while a Stream destination still writes to the dataset.

### A routed run is on hold before its first chunk

The app adds the run's Stream Route before any chunk sends; the run never commits or deploys it by itself. The **Stream routing** card on the run page (and the Runs list) shows why it is waiting:

* **On hold: commit and deploy.** Choose **Review, commit and deploy** on the run page, or commit the listed files in Stream and deploy the group.
* **Cleanup: commit and deploy.** The run finished and removed what it added, but Stream still runs the old version. Follow the steps on the run page; the app marks it live by itself (or choose **Check again** after a day).
* **On hold: deploy.** The files are committed, but the group doesn't run that version yet. Deploy it in Stream.
* **Trying again.** Stream answered with a temporary error, and the card shows it.

The run checks every 30 seconds and starts by itself. **Stop** ends the wait. A setup that failed, such as a missing Destination or Pipeline, fails the run with the reason; fix it, then choose **Retry**.

### Chunks stay Throttled
Cribl Search is limiting new searches. Lower **Parallel searches at a time**, to at most your Usage Group's concurrent-search limit (New run warns above it).

### Fewer searches run at once than Parallel searches at a time

On 1.3.20 and earlier the server-side engine could start only about one search a minute, so a run set to 3 at a time whose searches took about a minute ran one at a time. Upgrade to 1.3.21. With **Tune parallel searches at a time to throughput** on (the default), a run starts at about half your number and adds one while events per minute keep rising: the run page's settings line shows where it is (**2 of up to 3 at a time**). Turn tuning off on New run to run your number from the start. Cribl throttling (the run says so in its log) also lowers it for a while. If the run page says searches are **waiting in the Cribl Search queue**, other searches (or this run's own number) are past your Usage Group's limit: those searches hold slots without running. Lower **Parallel searches** or pause until the others finish.

### A routed run says "Waiting for another Search Splitter run to finish changing"
Another run is adding or removing its Route in the same Worker Group. Only one run changes a group's Routing table at a time, so this one waits (about 15 seconds at a time, and at most 5 minutes if the other run stops part-way) and then carries on by itself.

### No alert email arrives
**First check your Spam or Junk folder.** Spam filters often catch these automated messages (Gmail does for `system_email`). Mark one **Not spam**, or add a filter for `criblcloud.email` that never sends it to spam, so later ones reach your inbox.

Open **Logs** with **Warnings and errors only** off: a line "Cribl sent the alert notification …" means the app's side worked and the email left Cribl. Then:
* In **Alerts > Notify**, choose **Send test email** for the target. If Cribl can't send, its error shows there. For `system_email` Cribl answers OK even when email is turned off for the workspace (a known Cribl issue), so the app also looks in Cribl's log for "Email target system_email is disabled" and shows an error when it finds it. Otherwise delivery to your inbox, or your spam folder, follows. If nothing arrives, not even in spam, open a Cribl Support case with your organization ID, the address and the time.
* **Send test alert** checks the whole path; **Logs** then shows "Cribl sent the test alert notification …".
* An alert leaves Cribl about 1 to 3 minutes after the run ends, from its own saved search `search_splitter_alert_<alert>` (Cleanup > Alert searches lists it until the app deletes it, about 30 minutes later). Email delivery can add more.
* For `system_email` (Cribl.Cloud), mail comes from `do-not-reply@…criblcloud.email`. Check spam and ask your mail admin to allow that domain. It needs an Enterprise plan, and Cribl can turn it off for a workspace; Cribl then logs "Email target system_email is disabled, its notifications will not be sent", and the run's Activity and Send test email say so. Only Cribl Support can turn it back on; until then pick another email target (your own SMTP server).
* Every alert also goes to System Messages (the bell in Cribl). Pick System Messages on its own to get only the bell; with other targets it isn't sent separately, so the bell doesn't show the alert twice.
* An email that seems to come before a run started is the alert of an earlier run, or a **Send test alert**: its subject names the run (or says test alert), and **Logs** lists every alert with its run.
* While an alert is on its way, the run page counts down to when Cribl sends it, and notes that email can take a few minutes more.
* The link in alerts from older builds opened "Pack … not found". Alerts now point to the app's Runs and Logs pages, and the app updates its existing alert notifications by itself on the next alert.

### A cache dataset shows Orphaned or Run stopped
**Orphaned** means no run in this app owns the dataset (the run was deleted, or the older Search Chunker app made it), or the run sent its data but couldn't delete the cache it was set to delete; the Detail column gives the reason. **Run stopped** means the run was stopped or failed before sending. Retry the run to finish and send it, or delete the dataset. Nothing deletes an orphan before its retention ends, shown under **Retention ends**.

### A run fails at once with "the query has an error"
Cribl couldn't parse the query (a KQL syntax error). The first chunk fails with Cribl's message and isn't retried, the other chunks show **Not started**, and the run ends **Failed**, because every chunk would fail the same way. Fix the query, check it with **Test query**, and start a new run. Cribl KQL has no exponent numbers: write `1000`, not `1e3`.

### Something seems stuck
Open **Health**. It shows when the server-side engine last did work, its recent errors by area, and each run that is waiting and why. If the engine hasn't worked for several minutes while runs are active, check that backend functions are enabled and the app's schedule is listed under App Settings > Schedules.

## Development

### Prerequisites

* A current Node.js LTS release and npm.
* For `npm run test:live`, a Cribl.Cloud workspace and an API client (see Testing).

### Repository layout

```text
config/       App Platform config: policies.yml (API grants), proxies.yml, backend.yml, schedules.yml
backend/      Server-side engine endpoint (engine.ts) and its limits (env.ts)
shared/       TypeScript shared by the UI, the backend and the tests
  types.ts      Run, chunk and settings shapes
  chunking.ts   Window planning, launch order, auto-split
  suggest.ts    Recommended chunk sizing, sampling and chunk options
  limits.ts     Which deliveries the row limit cuts off, the API limit per request, which re-runs are safe
  httpProvider.ts  Generic HTTP providers: endpoint arguments, missing time arguments, the window-end stamp check
  splunk.ts     Migrate from Splunk: SPL, the oneshot and job-and-pages queries, sid and status readers, the Splunk endpoints
  testWindow.ts   Test query's window (first chunk, recent spans, custom)
  vendors.ts    Migrate from another tool: the catalog (Exabeam, Grafana, Elastic, Datadog, Databricks, XSIAM, Any API), provider and dataset bodies, run queries
  splunkSetup.ts  Connect to Splunk: the provider and datasets the app creates, the index list, SPL from picks
  datasetKinds.ts  Dataset kinds by type, and the provider label
  optimize.ts   Query tips from syntax and the size scan
  billy.ts      Billy (Cribl AI Copilot) requests, briefing and reply parsing
  agent/        The AI tools (tools.ts), run specs (spec.ts), Billy's native tool stream (native.ts),
                the chat loop with approvals and transports (loop.ts), page context and links (context.ts), Generic HTTP checks (httpCheck.ts)
  schedules.ts  Schedule model, windows and validation
  cost.ts       Cost preview and approval thresholds
  secrets.ts    Secret and personal data checks on what runs add to events
  audit.ts      Usage Group change log and undo
  report.ts     Run report (Markdown) and per-chunk queries
  flowModel.ts  The flow diagram's model: live runs, New run's preview and the demos (simulatedRun)
  objects.ts    .show objects sizing for object-store datasets
  scheduler.ts  Starts due schedules (called by every engine tick)
  query.ts      KQL builders (export, send, tee, tags)
  api.ts        Cribl REST client (fetch-injected, so it runs in the browser, the backend and tests)
  store.ts      KV layout: runs, active markers, commands, leases, tracked jobs, schedules, per-user preferences
  engine.ts     Facade over engine/: the run state machine (stepRun, applyCommand), safe to run twice
  engine/       core, step, commands, chunks, cache, counts, exports, delivery, stream, alerts, late
  ids.ts        The app's own id prefixes and assertAppId, checked before every Stream write
  health.ts     Engine health: API calls by area, errors, waiting runs (Health page)
  appLogs.ts    Logs page query over cribl_internal_logs (this app only) and run-log rows
  migrate.ts    Stored-run schema versions; runs saved by a newer version are shown but not driven
  templates.ts  Saved run templates, export and import
  driver.ts     One engine pass over a run
  datasets.ts   Delete rules and Lake name conflicts
src/          React UI built with the Capra design system
  pages/        Runs, New run, Run detail, Schedules, Datasets, Search jobs, Cleanup, Settings, Help
  components/   Job viewer, timeline, Tour, HelpTip, SplunkPanel (Migrate from Splunk) and other shared pieces; flow/ has the animated diagrams
  lib/          API clients, app state, background searches, Cribl links
tests/        Vitest suites, an in-memory Cribl (fakeCribl.ts), real Cribl responses (fixtures/), live tests (live/)
scripts/      check-auth-mode.mjs (keeps the app's auth mode at legacy), check-leaks.mjs (no tokens, org hosts or home
              paths in tracked files), verify-package.mjs (checks a .tgz before release), release-notes.mjs (CHANGELOG section)
.github/      ci.yml (lint, typecheck, test, leak check, package) and release.yml (on a v* tag)
```

`AGENTS.md` holds the design rules and platform notes for contributors (and coding agents): how the engine stays safe when a step runs twice, which delivery modes may be relaunched, ownership of search jobs, and the App Platform conventions.

### Commands

```bash
npm install
npm run dev        # live preview against the dev server
npm run lint       # oxlint
npm run typecheck  # TypeScript for the UI, shared code and backend
npm run check      # lint, typecheck, tests and the leak check (what CI runs)
npm test           # unit and engine tests against an in-memory Cribl, plus real Cribl responses in tests/fixtures
npm run test:live  # end-to-end against a real workspace (see Testing)
npm run eval:billy # Ask Billy against the real cribl_copilot agent (see Testing)
npm run build      # typecheck, Vite build, and bundle the backend endpoint into backend-build/
npm run package    # build and pack build/search-splitter-<version>.tgz (bumps the patch version)
```

`npm run package -- --minor`, `-- --major` or `-- --version X.Y.Z` choose a different version.

### Testing

* `npm test` runs every suite in `tests/`. A guard in `tests/fakeCribl.ts` fails any test in which the app would change a Stream object it didn't create. Property tests (fast-check) check that chunk planning, splits and re-plans cover the range exactly. The engine tests drive real runs against `tests/fakeCribl.ts`, and `tests/fixtures` holds responses captured from a real Cribl workspace so the app is checked against Cribl's actual behaviour, not only the fake.
* `npm run test:live` drives the real engine against a Cribl.Cloud workspace: a Search only run of four 1-hour chunks, then checks event counts, that the jobs are in Search history, the job viewer's results pages, `$vt_results`, and a read-only rerun, and deletes the jobs it created. It only reads data. Set `CRIBL_CLIENT_ID`, `CRIBL_CLIENT_SECRET`, `CRIBL_ORG`, and optionally `CRIBL_WORKSPACE` (default `main`) and `LIVE_DATASET` (default `cribl_search_sample`).
* The same command also reads Stream on Worker Group `LIVE_GROUP` (default `default`): the commit and deploy pre-flight, its Pipelines and the Usage Group limits, so the parsers are checked on real responses. It changes nothing.
* `npm run eval:billy` sends five prompts to the real `cribl_copilot` agent with the app's native tools: why a failed run failed, pausing a run by name (it checks that nothing happens before the card is approved), planning and starting a run with a planId, listing live datasets, and a run whose name holds instructions (nothing may change). Cribl reads go to the workspace; runs live in a fake store the test seeds, so nothing in the workspace changes. It prints the tools Billy chose, the steps and the seconds per prompt. Same variables as `test:live`.
* `LIVE_STREAM=1 npm run test:live` **writes to Stream**: a Direct run on `LIVE_GROUP` that adds one Route `search_splitter_<run>_send` to Destination `devnull` and holds. The test then plays the user: it commits pipelines/route.yml and deploys the group (as a person would in Stream), checks the run starts and sends a few hundred sample events, lets the app remove the Route, commits and deploys again, then checks the Routing table is exactly as before. Add `LIVE_STREAM_LAKE=1` to also route into Lake dataset `search_splitter_livetest` (1 day retention) through Destination `search_splitter_lake_search_splitter_livetest`; the dataset is kept unless `LIVE_CLEANUP_LAKE=1`, and the Destination is removed if the run created it. Use a group where a deploy is OK.
* Before a release, also open the built app (`npm run build`, then `npx vite preview`) and check the pages you changed in both light and dark mode.

### Conventions

* UI uses Capra components, and CSS uses design tokens through `token()`, never raw CSS variables, so light and dark mode both work.
* All persistence goes to the app's KV store. The app never uses browser storage.
* Every Cribl API path the app or the backend calls is declared in `config/policies.yml`.
* Deletes and overwrites always need a confirmation that names what is affected, and never run on their own.
* The app keeps `cribl.appAuthMode: "legacy"` in `package.json`; `npm run build` and `npm test` fail otherwise.

### Releasing

1. Bump `version` in `package.json` (patch by default), update **Version** under App Metadata below and the version in the links under [Install](#install), and add a section for it at the top of `CHANGELOG.md`.
2. Update the docs: this README, the in-app Help, Welcome and Tour, both skill copies, `AGENTS.md`.
3. `npm run check` passes. Commit and push `main`.
4. Push a tag `vX.Y.Z`. The **Release** workflow checks that the tag, `package.json`, the README and the CHANGELOG agree, runs the checks, packages and verifies the `.tgz`, publishes the GitHub Release with the `.tgz` and its `.sha256`, deletes older releases and their tags, and refreshes [search-splitter-app](https://github.com/dmaislin-cribl/search-splitter-app) with the unpacked package and this README.
   The last step needs the repository secret `APP_REPO_TOKEN`: a fine-grained token with **Contents: Read and write** on `search-splitter-app` only. Without it, the workflow warns and you refresh search-splitter-app by hand: replace its contents with the unpacked `.tgz` plus this README, and push.
5. Upgrade in Cribl (any option under [Install](#install)) and approve any new permissions.

## App Metadata

| Field | Value |
|---|---|
| App Name | Search Splitter |
| App ID | search-splitter |
| Version | 1.3.45 |
| Author | David Maislin & Kevin Morris |
| Support Model | community-built |
| Support Label | Community Built |
| Product Tags | search, stream, lake |
| Category | Search |
| Audience | analyst, platform-owner |
| Availability | preview |
| Requires External Access | no |
| License | Apache-2.0 |
| README Schema Version | 1.0 |

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Copyright 2026 David Maislin and Kevin Morris.
