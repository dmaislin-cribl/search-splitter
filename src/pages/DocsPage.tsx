import { Breadcrumb, Breadcrumbs, Button, PageHeader, Prose, TableOfContents, Toast } from '@capra/core';
import { Lightbulb } from '@capra/icons';
import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { useTour } from '../components/Tour';
import { CACHE_DATASET_PREFIX, ENGINE_SIZES } from '../../shared/types';
import SKILL from '../../skills/search-splitter/SKILL.md?raw';
import FlowDemo from '../components/flow/FlowDemo';
import DeliveryExplainer from '../components/DeliveryExplainer';
import { CoordinatorDiagram, RecoveryDiagram, TuningDiagram } from '../components/flow/ConceptDiagrams';

async function copySkill() {
  try {
    await navigator.clipboard.writeText(SKILL);
    Toast.success('Skill copied. Save it as SKILL.md in a search-splitter folder in your AI client\'s skills directory.');
  } catch {
    Toast.error('Could not copy (the browser blocked the clipboard). Use Download SKILL.md instead.');
  }
}

function downloadSkill() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([SKILL], { type: 'text/markdown' }));
  a.download = 'SKILL.md';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

/** Help: everything the app can do, page by page, with settings, permissions and common questions. */
export default function DocsPage() {
  const { open } = useTour();
  const article = useRef<HTMLElement>(null);
  // Contents links change the hash through the app's router, which doesn't scroll; do it here.
  const { hash } = useLocation();
  useEffect(() => {
    if (!hash) return;
    const el = document.getElementById(decodeURIComponent(hash.slice(1)));
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [hash]);
  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb>Help</Breadcrumb></Breadcrumbs>}
        actions={<Button size="sm" variant="secondary" leadingIcon={Lightbulb} onClick={open}>Take the tour</Button>}
      />
      <div className="content">
      <div className="span-9 doc">
      <Prose as="article" ref={article}>
        <h1>Search Splitter help</h1>
        <p>
          Search Splitter runs one KQL query over a long time range as many smaller searches, called chunks, so each search stays
          under a data source&apos;s row limit. Chunks are back-to-back windows with no gaps or overlaps. Runs execute on Cribl, keep
          going when you close the browser, and can deliver their events to Stream, a Lake cache, or a Lake or Lakehouse dataset.
        </p>
        <p>
          New here? <em>Welcome</em>, at the top of the menu, shows what the app is for (the app opens on it the first time, then on <em>New run</em>), with an interactive example run you can change. <a href="#how-it-flows">How each delivery moves data</a> below has an animated diagram for every delivery; pick its size (S, M, L, Full width), drag the width slider beside them for any size between, or choose <em>Minimize</em>, and the app remembers it. On New run, Welcome and a run's page, <em>Pop out</em> moves the diagram into its own window that keeps updating; <em>Back to the app</em>, or closing that window, puts it back (allow pop-ups for your Cribl page if nothing opens). Choose <em>Take the tour</em> above, or <em>Tour</em> in the menu, for a walkthrough of each page. Point at any small <strong>?</strong> in the app
          to see what that area does.
        </p>

        <h2>What you can do</h2>
        <ul>
          <li><strong>Search a long range without hitting limits.</strong> Split months of data into chunks that each fit the row limit, run a few at a time, and retry the ones that fail.</li>
          <li><strong>Backfill or replay to Stream.</strong> Send each chunk to a Stream Worker Group with <code>| send</code>.</li>
          <li><strong>Collect, check, then deliver.</strong> Stage every chunk in a temporary Cribl Lake dataset, verify the totals, then deliver once, with no duplicates, to one or more destinations at the same time.</li>
          <li><strong>Export to a dataset you keep.</strong> Write events to a Cribl Lake dataset or a Lakehouse (Search) dataset, existing or new, with exact per-chunk counts.</li>
          <li><strong>Migrate to Lakehouse.</strong> Copy a Cribl Lake or Amazon S3 dataset into a Lakehouse dataset, chunk by chunk, creating the engine and dataset if needed.</li>
          <li><strong>Migrate from Splunk.</strong> Copy data out of Splunk Cloud or Splunk Enterprise through Splunk&apos;s search API, one call per chunk or a search job read page by page, or from archived buckets on S3. On Splunk Cloud, data archived in DDAA can be restored first. See Migrating from Splunk.</li>
          <li><strong>Re-partition by hour.</strong> Rewrite a source partitioned only by day, such as Amazon Security Lake, into a Lake dataset partitioned by hour, with each event filed under its own time.</li>
          <li><strong>Summarize a long range.</strong> Run an aggregation over a long range as a chunked run, or build a summary from a dataset&apos;s fields.</li>
          <li><strong>Explore datasets.</strong> See every Search dataset&apos;s fields, types and top values, search it, set up Dataset Intelligence, and delete datasets you created.</li>
          <li><strong>Manage search jobs.</strong> Open any search job in the app: results, events, fields, rerun read-only, and search its results with <code>$vt_results</code>.</li>
          <li><strong>Send several datasets at once.</strong> Pick more than one dataset and every chunk reads them all in one search, so their events go to the same destination together.</li>
          <li><strong>Schedule runs.</strong> Start a run later, or repeat one every few hours, days or weeks over the period that just ended. Keep as many schedules as you need.</li>
          <li><strong>Get help with the query.</strong> Query tips flag slow or risky syntax and fix it in one click, and <em>Ask Billy</em> (Cribl AI Copilot) writes queries from plain English and recommends how to replay or export the data.</li>
          <li><strong>Pause and resume.</strong> Pause a run to stop new chunks starting, and resume it later from where it stopped.</li>
          <li><strong>Run on Cribl.</strong> A server-side engine drives every run once a minute with the app&apos;s approved permissions. Several runs can go at once.</li>
          <li><strong>Reuse a setup.</strong> <em>Save as template</em> keeps a run&apos;s settings under a name; start new runs from it on the Templates page or in New run.</li>
          <li><strong>Catch late data.</strong> Recount every chunk some minutes after the run ends and see which windows gained events.</li>
          <li><strong>See the engine&apos;s health.</strong> The Health page shows when the engine last worked, its API calls and errors by area, and what each waiting run is waiting for.</li>
        </ul>

        <h2 id="how-it-flows">How each delivery moves data</h2>
        <p>
          Every run goes through the same six steps: pick the data, plan the chunks, run the searches, validate (check the counts), deliver,
          and notify. What happens at the check and delivery steps depends on the delivery you choose. Each diagram below plays an
          example run with made-up data (nothing touches your Cribl data); click a step to read what it does. New run shows the
          same diagram for the run you are setting up, and every run page shows it live. The Notify box says when the run notifies and
          what each target gets: email to its recipients, a Slack message, a PagerDuty incident, a webhook call, an Amazon SNS message
          or a message in the Cribl bell.
        </p>
        <h3 id="flow-lake">Cribl Lake cache: collect, check, then deliver</h3>
        <p>Best when the totals must be proven before anything lands, or when one read should feed several destinations.</p>
        <DeliveryExplainer method="lake" />
        <div className="flow-demo-card"><FlowDemo method="lake" fixed /></div>
        <h3 id="flow-direct">Direct to Stream</h3>
        <p>Fastest for big replays: every Search executor sends in parallel, and Stream routes the events wherever they need to go.</p>
        <DeliveryExplainer method="direct" />
        <div className="flow-demo-card"><FlowDemo method="direct" fixed /></div>
        <h3 id="flow-export-lake">Export to a Lake dataset</h3>
        <p>Keeps the events in a Cribl Lake dataset, new or existing, with exact per-chunk counts from the event tags.</p>
        <DeliveryExplainer method="export-lake" />
        <div className="flow-demo-card"><FlowDemo method="export-lake" fixed /></div>
        <h3 id="flow-export-search">Export to a Lakehouse dataset</h3>
        <p>Migrates Lake or S3 data into Lakehouse, creating the engine and dataset if needed.</p>
        <DeliveryExplainer method="export-search" />
        <div className="flow-demo-card"><FlowDemo method="export-search" fixed /></div>
        <h3 id="flow-search">Search only</h3>
        <p>Runs the searches and keeps the results in Cribl Search history, for summaries and investigations that send nothing.</p>
        <DeliveryExplainer method="search" />
        <div className="flow-demo-card"><FlowDemo method="search" fixed /></div>

        <h2 id="preview-mode">Preview mode</h2>
        <p>
          <em>Preview mode</em> in the menu lets you try the whole app with made-up data. Nothing runs in Cribl or Splunk and nothing is
          saved in your workspace: every call the app would make goes to a pretend Cribl in your browser. Everything is set up as if it
          were perfect: Splunk Cloud is connected (with DDAA restores), so is every other tool, and there are sample Lake, S3 and
          Lakehouse datasets, a Stream Worker Group and notification targets. Test query, Recommended chunks, Splunk&apos;s index list and
          the restore steps answer with believable results, runs finish in a minute or two, a DDAA restore is ready in seconds, and counts
          always add up. Alerts are shown but never sent, and Ask Billy isn&apos;t available. The sample datasets have familiar names
          (<code>firewall_logs</code>, <code>web_access</code>, <code>dns_logs</code>, <code>windows_security</code>, <code>okta_auth</code>,
          <code>cloudtrail_archive</code>); the app&apos;s own connection datasets (<code>search_splitter_…</code>) are hidden from the lists.
          Cancel and Delete in Jobs and logs work, running searches too. A banner that stays at the top of every page,
          <strong>PREVIEW MODE: made-up data, nothing is real</strong>, and an orange frame around the app say you are in preview,
          with <em>Start over</em> (back to the sample setup) and <em>Leave preview</em>. Preview runs stay in that browser tab until you
          leave preview or close it; your real runs and settings are untouched.
        </p>
        <h2>Pages</h2>
        <h3 id="page-runs">Runs</h3>
        <p>
          The home page. Cards show runs going now (and chunks left), runs that need attention, Lake cache runs ready to send, and
          events moved. <em>Start from a goal</em> lists six common jobs, each opening New run with the delivery chosen, and <em>Migrate from another tool</em> is one tile (one button on the Runs list): pick it, then the tool on the next step (Splunk, Exabeam, Grafana, Elastic, Datadog, Databricks, Cortex XSIAM, Any API). A migration chooses where the data comes from, not where it goes: step 3 offers every delivery (a Lake dataset to start with, Lakehouse, Stream, a Lake cache or Search only). On New run, and in Welcome&apos;s How it works, the goals are tiles
          that say which delivery each one uses; picking one explains it underneath: what it does, why you&apos;d choose it, what to
          watch for and what is left afterwards. The Delivery choice and Welcome&apos;s example run show the same explanation. The table
          lists every run with status, progress, delivery, time range and events. Filter by text or status, open a run, use the row
          menu to run it again, use the trashcan on its row, or select runs and choose <em>Delete runs</em> (you can also delete their search jobs).
        </p>
        <h3 id="page-templates">Templates (from New run)</h3>
        <p>
          Opened from New run: <em>Start from a template</em> lists them under the goals, and <em>Manage templates</em> opens this page. Run settings you saved with <em>Save as template</em> (in New run, or on a run&apos;s <em>…</em> menu). <em>Start a run</em> opens New
          run with every setting filled in and a range of the same length, ending at the last whole hour; change anything before you
          start. New run also lists your templates under <em>Start from a template</em>. <em>Export</em> gives the templates as JSON
          (copy or download) and <em>Import</em> takes that JSON in another organization, adding each as a new template. Templates are
          shared by everyone who uses the app here, and an export includes extra fields and URLs as saved, so check them before sharing.
        </p>
        <h3 id="page-health">Health</h3>
        <p>
          Whether the server-side engine is working: when it last did work, how many runs are waiting, its Cribl API calls, errors and
          throttles by area (Search, Stream, Lake, Lakehouse, KV, alerts, AI), its 20 most recent errors, and each waiting run with why:
          your commit and deploy in Stream, another run changing the same Worker Group, Cribl throttling new searches, a setup error, or a run
          saved by a newer version of the app (shown, but not driven, until you upgrade). It refreshes every 30 seconds. Choose an area&apos;s
          <em>Errors</em> count to see its recent failed calls: the time, method, path and HTTP status, what it means, Cribl&apos;s message,
          and whether it is <em>Expected</em> (handled by the app, such as 404 on a KV key not saved yet or 409 on something that already
          exists) or <em>Needs a look</em>. Each engine error has an <em>In Logs</em> link. <em>Alert searches</em>
          lists the app&apos;s alert saved searches, when each last alerted and when the app deletes it, with <em>Delete</em>.
        </p>
        <h3 id="page-logs">Jobs and logs: Logs</h3>
        <p>
          The Logs tab of <em>Jobs and logs</em>. This app&apos;s lines only, and nothing else from Cribl: every search the app started (run chunks, deliveries, count checks
          and the alert searches) with how it ended, how long it took and how many events it found; each time Cribl sent an alert
          notification, with the alert rows; the app&apos;s server-side engine; and each run&apos;s own log. Pick a time range, turn on
          <em>Warnings and errors only</em>, filter by area or text, and choose <em>Details</em> for the full query or message. A run&apos;s
          … menu opens <em>Logs: searches, errors and alerts</em> for just that run, and Health links to the warnings and errors. Cribl&apos;s
          lines come from the <code>cribl_internal_logs</code> dataset, searched as you, so you need a role that can read it; they
          appear about a minute after they happen.
        </p>
        <h3 id="page-schedules">Schedules</h3>
        <p>
          Every scheduled run: what it repeats, whether it is on, when it starts next and what it started last (select the time to
          open that run). Turn a schedule off or on with its switch, open its settings in New run, or delete it. Deleting a schedule
          never touches the runs it already started.
        </p>
        <h3>New run</h3>
        <p>
          New run opens <strong>step by step</strong>: four steps (Data, Chunks and timing, Delivery and checks, Notify and
          review), one section at a time, with <em>Previous</em> and <em>Next</em> at the bottom. Each step&apos;s purpose is one line
          under the steps. Once you pick a goal, its tiles fold to one line (<em>Goal: Migrate from Splunk</em>, <em>Change</em>), and
          step 3 shows the delivery the goal chose as one line until you choose <em>Change</em>. <em>Start from a template</em> sits
          under the goal tiles, with <em>Manage templates</em> for importing, exporting and deleting them. Migrating from Splunk, step 1
          is one card: once connected, the connection is one line (<em>Splunk Cloud · host · data in Splunk</em>, <em>Change</em>), and
          the SPL built from What to copy is one line with <em>Edit SPL</em>. Step 2 shows the time range from step 1 as one line. Partition
          time shows in step 3 for day-partitioned sources and the re-partition goal; otherwise it waits, with Event tags, under
          <em> Advanced</em>. Below the step, a preview of the run (open to start with; <em>Minimize</em> folds it, and the app remembers)
          draws your datasets, chunk dates, parallel searches at a time and destinations, and plays the run as an animation, labelled
          <em> Preview</em> because nothing runs until you start it. Click any box in the preview to jump to its step. It fills in as you go: steps you haven&apos;t reached yet are drawn dashed, <em>Not chosen yet</em>, with the wizard step that sets them. <em>Pick the data</em> shows what the run reads: Splunk indexes from your SPL, or the tool and what it copies. The last step
          lists every choice with a <em>Change</em> link, then <em>Start run</em> or <em>Schedule…</em>. <em>Still needed</em>, in the
          Summary, groups what blocks Start by the step it is fixed on, each with the step&apos;s number and a <em>Go to step</em> link:
          the current step&apos;s first, then later steps, so a reminder about a later step (such as choosing a Stream Destination) says
          where it belongs. Choose
          <strong> All on one page</strong> at the top right to see every setting at once, as before; both layouts edit the same run.
          The sections:
        </p>
        <ul>
          <li><strong>Search.</strong> Name the run and write the KQL query. The dataset picker sets <code>dataset=&quot;…&quot;</code>; pick several to read them together (see Several datasets in one run). <em>Fields</em> chooses which fields reach the destination, renaming or combining them across datasets, or adds a count by a field. <em>Test query</em> runs the query with <code>| limit 20</code> over <em>Test over</em>: by default the run&apos;s time range, which comes first in step 1 (above the query) and shows as one line in step 2; or the first chunk&apos;s window or a recent span. Nothing is sent. It shows the window it used and the query as it ran, and the 20 sample events in a short box with its own scroll bar. For a <strong>Generic HTTP API</strong> dataset Cribl doesn't pass the time range on to the API, so pass it as arguments with time tokens: <code>startTime='{'{{earliest}}'}' endTime='{'{{latest}}'}'</code>. Every search the app starts fills in its own window (ISO 8601 in UTC; add <code>:ms</code>, <code>:epoch</code>, <code>:epoch_ms</code> or <code>:date</code> for other formats). Or compute them in KQL, which also works in Cribl Search: <code>let startISO = strftime(earliestTime(), '%Y-%m-%dT%H:%M:%SZ');</code> before the dataset, then <code>| where startTime == startISO</code>; <code>earliestTime()</code> and <code>latestTime()</code> follow each chunk&apos;s window. New run reads the dataset&apos;s provider: when its endpoint takes a start and end time the query doesn&apos;t pass, it adds them as <code>{'{{earliest}}'}</code> and <code>{'{{latest}}'}</code> by itself (<em>Undo</em> takes them out), so you keep setting the range above the query. It warns when the endpoint takes no time range (Cribl stamps events without a time of their own with the window&apos;s end, so every chunk would deliver them again; use one chunk), and Test query says when every event was stamped that way. Every other argument the provider uses must be set in the query (Exabeam: <code>exaFilter='…'</code>): Cribl fails the search otherwise (&quot;must be set to exact values by Provider&quot;), and the notice and the error name what&apos;s missing. Fixed dates get <em>Use time tokens</em>. <em>API limit per request</em> is for APIs that return at most N events per call and can&apos;t page (Exabeam: 3,000): chunks stay at half of it, and a chunk that returns N is marked cut off by the API. Other datasets (S3, Lake, Lakehouse) need nothing. Problems with the query (for example an <code>export</code> or <code>send</code> already in it) show under the query, followed by <em>Query tips</em>. <em>Ask Billy</em> opens a conversation with the Cribl AI Copilot.</li>
          <li><strong>Time range.</strong> Start and end in Local or UTC time, or a quick range: Last 5 minutes, 15 minutes, hour, 4 hours, 24 hours, 7 days or 30 days. New runs start with one whole hour that ended at least an hour ago (at 14:20, 12:00 to 13:00), so late events have arrived. Quick ranges end 5 minutes ago, because the newest events may still be arriving; a note says so and offers <em>End now instead</em>. An end within 5 minutes of now shows a warning with <em>End 5 minutes ago</em>. Edit either end to any minute, or type <code>now</code> (any case) in End to end the run at the minute you press Start. The goal and template pickers show on step 1 only. <em>Recommended chunks</em> (on by default) sizes the chunks for you and shows a table of other sizes with what to expect from each. <em>Smaller chunks</em> and <em>Larger chunks</em> step the size, and <em>Use</em> picks a size from the table. Run order (oldest or newest first) and parallel searches at a time can be set by hand.</li>
          <li><strong>Delivery.</strong> Direct to Stream, Cribl Lake cache, Export to a Lake dataset, Export to a Search (Lakehouse) dataset, or Search only. Each has its own options, described under Delivery below.</li>
          <li><strong>Limits, retries and extra fields.</strong> The row limit to watch for, automatic retries, how long before a chunk is canceled, auto-split, and extra fields added to every event.</li>
          <li><strong>Chunk plan and Summary.</strong> Every window, and a summary of what will happen. Start (or Ctrl+Enter, Cmd+Enter on a Mac) once nothing needs fixing, or choose <em>Schedule…</em> to start it later or on repeat.</li>
        </ul>
        <h3>Across all runs</h3>
        <p>
          The Runs page adds up the runs created in the last 24 hours, 7 days, 30 days or all time: runs by delivery, data searched
          (bytes and events read, from Cribl job metrics; the hint says how many chunks Cribl measured), events found, delivered and
          dropped, the source check for runs that counted the source again, time covered and chunks done, search time added up, and how
          many finished runs passed Validation.
        </p>
        <h3>A run</h3>
        <p>
          <strong>How the data is moving</strong> shows the run&apos;s diagram live: running chunks pulse, data moves along the arrows
          into the step that is working, the count check and each destination fill as they progress, and a bar under every step shows
          how far it has got, with events, events a minute, parallel searches at a time and time left beside the title. Click a step to open its
          detail (the Chunks, Validation, Activity or Results tab).
        </p>
        <p>
          <strong>Run status</strong>, at the top, shows the whole run on one screen. Its first line says what is happening and what, if
          anything, you need to do, with the button for it: <em>Deliver</em> when the cache is complete, <em>Show the steps</em> when Stream
          needs a commit and deploy, <em>Resume</em> or <em>Retry unfinished</em>. Under it are the progress, events, time left and engine
          heartbeat, then one tile per stage: the six steps (Pick the data, Plan the chunks, Run the searches, Validate, Deliver, Notify),
          then Stream for routed runs and the latest activity. A tile turns yellow when the run waits for you and red when a stage failed;
          click it for its detail. The header has Pause or Resume, Stop, Retry unfinished, Deliver (or Deliver N failed batches again; Send
          to Stream on older Lake cache runs) and Run again. Under Run status come the timeline (the whole range; select a segment to
          filter the chunks) and the tab you opened, so they are on screen without scrolling. The Stream routing card sits above them
          only while you need to commit and deploy. <em>How the data is moving</em>, the live diagram, is at the bottom.
        </p>
        <p>
          <strong>Slow steps show their progress.</strong> After the chunks, some steps take minutes: counting the source for every chunk
          (each count is a search over the chunk&apos;s window), Lake making the cache searchable, Stream staging events for a Lake
          Destination (files close after 5 minutes by default) and the alert (Cribl sends it at the next whole minute; email can take a
          few minutes more). The Validate, Deliver and Notify tiles, the diagram and the dialog show a bar and the time left: chunks counted
          and an estimate from the rate so far, the time so far against the usual few minutes (at most 15) and the next count, or a
          countdown. Time left in Run status uses it too. Tabs:
        </p>
        <ul>
          <li><strong>Chunks.</strong> Each chunk&apos;s window, status, attempts, events, sent and dropped, duration and search job. Filter by running, failed or waiting.</li>
          <li><strong>Results.</strong> Search what the run wrote, with example searches made for it.</li>
          <li><strong>Validation.</strong> One verdict for the run, the run-wide checks, and every chunk&apos;s own verdict with its evidence, <em>Details</em>, <em>Re-run</em>, <em>First and last events</em>, <em>Refresh counts from Cribl</em> and log download.</li>
          <li><strong>Activity.</strong> The run&apos;s log: launches, retries, splits, commands and errors.</li>
        </ul>
        <h3 id="page-datasets">Datasets</h3>
        <p>
          Every Search dataset you can read, with its kind (Lakehouse, Cribl Lake, S3 and others). Open one for tabs: <em>Fields</em>
          (inferred from a sample, with coverage, distinct values, top values and what each field is good for), <em>Summarize</em>
          (build a <code>summarize</code>, preview it, or run it as a chunked run), <em>Search</em>, and <em>Dataset Intelligence</em>.
          Lake and S3 datasets offer <em>Migrate to Lakehouse</em>; datasets you created can be deleted. The <em>Partitions</em>
          column shows how each one is partitioned; sources coarser than an hour are marked <em>By day</em> and offer <em>Re-partition by hour</em>.
        </p>
        <p>On Datasets, Search jobs and the Cleanup tabs, type in the filter box to show matching rows, use the pills to show one kind or status, and select a column header to sort by it (again to reverse).</p>
        <h3 id="page-search-jobs">Jobs and logs: Search jobs</h3>
        <p>
          The Search jobs tab of <em>Jobs and logs</em> (the menu item opens it; Logs is the other tab). <em>Started in this app</em> lists every search the app started: run chunks (the server-side engine&apos;s and your own),
          New run&apos;s estimates and searches from a Results tab, a dataset&apos;s Search tab or the job viewer. Cribl tags each with the
          app&apos;s id; the list reads the newest 600 jobs in your Search history plus the searches the app recorded. <em>All Search jobs I can
          see</em> lists every Search job you can see. Each row shows the status, query, where it was
          started, the owner, start time, duration and event count (<em>N of M (limit)</em> when the results limit cut it off). Open,
          cancel or delete a job, each after a confirmation. Before a search shows as running, the list checks it with Cribl. Cancel
          and Delete say whether the search really stopped; a running search is canceled before it is deleted, and one the app started
          on the server-side engine is canceled as the app.
        </p>
        <h3 id="export-results">Exporting results from Search history</h3>
        <p>
          A Search only run leaves one Search job per chunk. <em>Export results</em> on the run page lists every chunk&apos;s search
          (the server-side engine&apos;s jobs are owned by the app, so they show under All History in Cribl Search), with whether Cribl
          still has it and its count. On Search jobs, tick any searches you can see and choose <em>Export results of N</em>, or use a
          row&apos;s download icon; the job viewer has <em>Export results</em> beside <em>Open in Cribl Search</em>. Download CSV or
          NDJSON (one JSON object per line, nested fields kept), one file with every search or one per search, as is, as a .zip or as a .tgz, optionally with <code>job_id</code>, <code>chunk_start</code>,
          <code>chunk_end</code> and <code>time_utc</code> columns. Each job keeps at most its Results limit (50,000 by default) and
          history deletes jobs after its TTL (7 days by default): the export says when a search kept fewer events than it matched,
          and lists expired ones. There is no row limit: the file is built in your browser a page at a time; a .zip holds up to 4 GB, so choose the plain file or .tgz for more.
        </p>
        <p>
          <em>Send to a destination…</em> in the same dialog opens New run with the picked searches as its source instead of
          downloading them. Choose any delivery but Search only: Direct to Stream, a Lake cache delivered to up to five
          destinations, or an export to a Lake or Lakehouse dataset. Each search becomes one chunk that reads its stored results with{' '}
          <code>dataset=&quot;$vt_results&quot; jobId=&quot;…&quot;</code>, so nothing is searched again. <code>$vt_results</code> ignores the
          time range, so these chunks never split or resize, and late recount is off. Only completed searches that history still keeps can be
          read, and Users and Editors see only searches they ran or that were shared with them.
        </p>
        <h3 id="page-cleanup">Cleanup</h3>
        <p>
          Everything the app may leave behind, in tabs. <em>Stream items</em> lists every <code>search_splitter_*</code> Route, Output
          Router and Cribl Lake Destination in each Worker Group, with the run that added it and a status: <em>In use</em> (a running
          run needs it, or something else sends to it), <em>Left over</em> or <em>Reusable Route</em>. Delete a left-over one after a
          confirmation: the app changes only Stream&apos;s working config, then shows the commit and deploy steps for that group.
          <em> Lake datasets</em> lists the datasets the app created (behind Lake Destinations, export targets and{' '}
          <code>search_splitter_alerts</code>); the app never deletes them, and <em>Open in Datasets to delete</em> takes you to the
          dataset, where <em>Delete dataset</em> asks you to type its name. <em>Alert searches</em> lists the app&apos;s alert saved
          searches, <em>Other</em> the Cribl HTTP Sources runs turned on. The old Cache datasets page is the <em>Cache datasets</em> tab.
        </p>
        <h3>Cache datasets</h3>
        <p>
          The temporary Lake datasets made by Lake cache runs (<code>{CACHE_DATASET_PREFIX}&lt;run id&gt;</code>), and the ones the older
          Search Chunker app left behind (<code>SearchChunker_RunCache_&lt;run id&gt;</code>), with their run, when each was created, when
          Lake retention removes it, and a status: <em>In use</em>, <em>Waiting to send</em>, <em>Run stopped</em> (the run was stopped or
          failed before sending; retry it or delete the cache), <em>Kept</em>, <em>Orphaned</em> (no run owns it, it came from the older app,
          or the run sent its data but the cache it should have deleted is still there, with the reason) and <em>Deleting</em> (Cribl can
          take 24 hours or more). Delete one when you no longer need it; the app never deletes one on its own unless you left
          <em> delete after send</em> on.
        </p>
        <h3 id="page-settings">Settings</h3>
        <p><em>Easy or Expert mode</em> (yours only; see Easy and Expert mode below), then defaults for new runs, shared by everyone who uses the app, the approval thresholds for big runs, and the <em>Change log</em> of Usage Group changes made from the app, each with <em>Undo</em>. See Settings reference below.</p>

        <h2>Features in detail</h2>
        <h3>Following a run</h3>
        <p>
          The timeline shows the whole time range as one strip. Each segment is a chunk (or, for big runs, a group of chunks
          shown in its worst state), so failures stand out. Select a segment to see just those chunks. <em>Time left</em> is
          estimated from the typical chunk duration and how many waves of searches remain. Failures are grouped by cause, and
          the tab title shows the percent done. While a run is going, <em>Retry failed now</em> puts only the chunks that
          already failed back in the queue; running chunks are left alone.
        </p>

        <h3 id="easy-expert">Easy and Expert mode</h3>
        <p>
          New run starts in <strong>Easy</strong> mode: in step 2 the app picks the recommended Balanced chunks, the searches at a time and the
          usual safeguards, and shows one line with what it chose (searches, chunk size, events each, at a time, about how long) and
          <em>How the app chose this</em>: each limit it checked, with <em>Set the size</em> on the one that decided. Nothing to set. Choose
          <strong>Expert</strong> at the top right of New run, <em>Change the chunks (Expert mode)</em>, or Settings → <em>Easy or Expert mode</em> to
          see every setting described below. The choice is saved for you only. A run copied with Run again, a template or a schedule keeps
          its own chunks in Easy mode too. Expert mode shows the same reasons under the estimate, in <em>How the app chose the recommended chunks</em>.
        </p>
        <h3>Recommended chunks</h3>
        <p>
          <em>Recommended chunks</em> is on for every new run. When you stop editing the query or time range, the app measures the
          data, then picks a chunk size.
        </p>
        <ul>
          <li><strong>Up to a day:</strong> one search counts every matching event and its size.</li>
          <li><strong>Longer ranges:</strong> the app samples six 10-minute windows spread across the range, three at a time, so a year
          of petabytes costs six small searches, not one huge one. From the samples it works out the event rate (events ÷ seconds
          sampled), the total (rate × range), how much busier the busiest sample was than the average, and how long Cribl took to
          search each second of data.</li>
        </ul>
        <p>The chunk size is the largest common size (1 minute up to 7 days) that keeps every one of these true:</p>
        <ul>
          <li><strong>Rows:</strong> only when the row limit applies (Search only, Direct to Stream, and Lakehouse exports with tee on), a
          chunk holds at most half the row limit, even in the busiest period.</li>
          <li><strong>Retry size:</strong> the busiest chunk holds at most about 1,000,000 events, even when the results limit is far
          higher (up to 10,000,000), so a failed chunk never redoes a huge search.</li>
          <li><strong>Time:</strong> each search should take about 10 minutes, counting writing at about twice the cost of reading.</li>
          <li><strong>Timeout:</strong> each search stays under half of <em>Cancel a chunk after</em>.</li>
          <li><strong>Most events per request:</strong> for a Generic HTTP API source (a migration from Exabeam, Datadog, Elastic, Grafana
          and the other tools, or Any API) with <em>API limit per request</em> set, the busiest chunk holds at most half of it. The count
          goes through the same connection, so the API answers it the way it answers a chunk. A chunk that returns the full limit is
          marked cut off by the API and split where that can&apos;t copy anything twice. There&apos;s no time estimate for APIs, because a call&apos;s
          time follows what it returns. Splunk counts with <code>| stats count</code>; Splunk job-and-pages and Cortex XSIAM can&apos;t be
          counted up front, so the range is split into about 24 searches.</li>
          <li><strong>Partitions:</strong> a day-partitioned source reads the whole day anyway, so chunks grow to a day when nothing else stops them.</li>
          <li><strong>Count:</strong> the run stays under <em>Maximum chunks per run</em>. If no size fits, the app says how many runs to split
          the range into.</li>
        </ul>
        <p>
          With an estimate, three recommendations appear as tiles: <em>Safer</em> (smaller chunks, cheap retries, far from every
          limit), <em>Balanced</em> (the default) and <em>Faster</em> (fewer, larger chunks, still inside the results limit). Each says
          how many searches it makes, how long the run should take and how much a failed chunk redoes. Choosing a tile applies it
          and turns Recommended chunks on. A tile is left out when it would come out the same as Balanced or could not start.
        </p>
        <p>
          Below the recommendation, a table shows a few smaller and larger sizes. For each it gives the number of searches, the
          events in each, how long each search and the whole run should take, and an outcome: <em>Recommended</em>, <em>OK</em>,
          <em>Slower</em> (more, shorter searches), <em>Risky</em> (long searches, near the timeout or the row limit) or
          <em>Blocked</em> (too many chunks). These are estimates from the samples; <em>Test query</em> gives a
          measured time. Change the size yourself and the recommendation turns off; <em>Use recommended chunks</em> turns it back
          on. Run again keeps the earlier run&apos;s sizing.
        </p>
        <p>
          The blue estimate box always describes the size that is selected now. When you pick another size it says <em>Your choice</em>
          with that size&apos;s outcome, then what each chunk holds against the row limit (including busy periods), how long each search
          and the whole run should take, and how it compares with the recommended size. It turns amber for a risky or slow size and red
          when the run could not start. <em>Use recommended</em> in the box switches back.
        </p>

        <h3 id="storage-objects">Stored objects</h3>
        <p>
          For Lake, S3 and other object-store datasets, the estimate also runs <code>.show objects(&quot;dataset&quot;)</code> over the
          range. It lists the stored files and their sizes without reading them, so it costs almost nothing. The estimate box then says
          how many objects and bytes (as stored, usually compressed) the range holds, and about how much stored data each chunk reads.
          When objects cover much more time than a chunk, it suggests slightly larger chunks, because neighbouring chunks would read
          the same objects. Lakehouse datasets don&apos;t list objects and are left out.
        </p>

        <h3 id="cost-approval">Cost preview and approval</h3>
        <p>
          The Summary shows what the run is expected to take: events, data read, the number of searches, total search time across all
          chunks, an estimate of the bytes sent to Stream (for Direct to Stream and Stream destinations: the data read plus about 64
          bytes per event and the extra fields, once per Stream copy), and how long from start to finish. Cribl bills Search by compute, so these are the figures that drive cost. When a run is over the
          thresholds in <em>Settings &gt; Approval for big runs</em> (1 TB read or 24 hours of searching by default), Start asks you to
          approve it by typing the run name. The run records who approved it, when and why, in its Activity and its report.
        </p>

        <h3 id="split-runs">Splitting a run that is too big</h3>
        <p>
          When the chunks are over <em>Maximum chunks per run</em>, New run offers <em>Start N runs back to back</em>. It creates that
          many runs, cut on chunk boundaries so together they cover exactly the range, named &quot;(part n of m)&quot;. Each part waits
          for the one before it to finish (whatever the outcome), then starts on its own. Lake parts each get their own cache dataset.
        </p>

        <h3 id="verify-counts">Verify counts against the source</h3>
        <p>
          An option in New run. After the chunks finish, and after the app&apos;s own count of the destination settles, it runs
          one count search per chunk (<code>&lt;your query&gt; | summarize n=count()</code> over that chunk&apos;s window), as many
          at a time as the run&apos;s chunks, and compares each with what the chunk delivered. For a Lake cache and a tagged
          export, that is the exact number of events with that chunk&apos;s attempt tag in the dataset. For Direct to Stream it
          is what the send reported, and for an untagged export what the export reported writing. The chunk table gets a
          Source column and a <em>Differs from source</em> filter, and the Validation tab says how many events are missing or
          extra. A Lake run is checked before you deliver, and a mismatch stops automatic delivery. Missing events can also be late
          data that arrived after a chunk ran; extra events usually mean a retried attempt was delivered twice.
        </p>

        <h3 id="late-data">Late data</h3>
        <p>
          Events can reach a dataset minutes or hours after their time. With <em>Recount late data after (minutes)</em> under Delivery
          and checks, the app counts every chunk&apos;s window again that long after the run ends (up to 7 days), with your browser closed,
          and compares it with the count when the chunk ran. The run page&apos;s <em>Late data</em> card lists each window that gained
          events and how many. It only reports: <em>New run for these windows</em> opens New run over them, which delivers every event in
          those windows again, not only the late ones, so New run warns about the duplicates first. Retrying the run clears the recount.
          When the range ends at or near now, New run warns that the last minutes may still be filling in and offers <em>End 5 minutes ago</em>.
        </p>

        <h3 id="staggered-starts">Several runs at once: back to back, staggered or parallel</h3>
        <p>
          Many runs starting together all launch their first searches at the same moment, which can fill Cribl Search&apos;s queue.
          You can choose how runs start:
        </p>
        <ul>
          <li><strong>Back to back</strong> (cascade): each run waits for the one before it to finish. Gentlest; takes longest.</li>
          <li><strong>Staggered</strong>: each run starts a set number of minutes after the one before.</li>
          <li><strong>All at once</strong>: every run starts now. Fastest, if Cribl Search has room for all their searches.</li>
        </ul>
        <p>
          New run shows a recommendation. It adds up the searches the new runs and the runs already going would run at once, and
          compares that with your Usage Group&apos;s concurrent-search limit when the app can read it as a number (otherwise
          Settings&apos; <em>Most parallel searches at a time</em>). For a single run, <em>When to start</em> offers Now, In N minutes, or After
          another run finishes. Schedules have <em>Spread start by up to</em>: each start moves by a stable 0 to N minutes, so schedules
          due at the same time don&apos;t launch together, and the time range each run covers stays the same. Whatever you choose,
          the engine still slows down on its own when Cribl throttles or its search queue is full. <em>Room to start now</em> says what
          running runs are set to use and how many searches are running right now; it updates every 15 seconds while How it runs is open,
          and <em>Refresh</em> reads it at once. The server-side engine has 25 Cribl calls a minute and starts every free slot in one step,
          so a run set to N at a time runs N (before 1.3.21 it could run one when searches took about a minute).
        </p>

        <h3 id="results-limit">Results limit and Usage Groups</h3>
        <p>
          Every chunk is one Cribl Search search, and a search keeps at most its Usage Group&apos;s <em>Results limit</em> of events
          (50,000 by default, up to 10,000,000). Runs execute as the app, so New run reads the Usage Groups, finds the app&apos;s group
          (<code>default</code> unless an admin moved it), caps it by the <code>system</code> group, and shows that limit under the chunk
          options. The row limit under <em>Limits</em> follows it until you change that yourself.
        </p>
        <p>
          Where the limit can cut events off (Search only, Direct to Stream, and Lakehouse exports with tee on), the app compares it with the
          busiest chunk at the selected size. Near or over the limit, it suggests a round limit with room to spare and offers:
        </p>
        <ul>
          <li><strong>Use for this run only:</strong> adds <code>set max_results_per_search=N;</code> to every chunk. Cribl lets only Search
          Admins raise a limit this way.</li>
          <li><strong>Raise Usage Group &quot;…&quot;:</strong> changes the Results limit of the app&apos;s group for every member. The
          confirmation names the group, its member count and the old and new limit. Nothing else in the group changes.</li>
          <li><strong>Raise the system limit:</strong> only when the new limit is above the system cap. That changes the cap for every search
          in the workspace, so the confirmation says so.</li>
        </ul>
        <p>
          Changing a Usage Group needs the Search Admin permission, and the app never changes one without your confirmation. When even
          10,000,000 is not enough for the busiest chunk, use smaller chunks.
        </p>

        <h3 id="event-tags">Event tags</h3>
        <p>
          <em>Add tags to every event</em> writes one array field (<code>ss_tags</code> by default) to every event the run sends or writes,
          for example <code>ss_tags=[&quot;ss_26120514&quot;, &quot;replay&quot;]</code>. The suggested tag <code>ss_{'{YYmmddHH}'}</code> becomes the
          hour the run started in UTC. Recommended tags describe the data and where it goes: the run ID, <code>src_&lt;dataset&gt;</code> for each
          dataset read, and <code>replay</code>, <code>backfill</code> or <code>migrated</code>. Type your own too, up to 20. Tokens
          <code>{'{YYmmddHH}'}</code>, <code>{'{YYYYmmddHH}'}</code>, <code>{'{YYYYmmdd}'}</code> and <code>{'{run}'}</code> are filled in when each run
          starts, so every scheduled run gets its own values. To find a run&apos;s events later:
          <code>| where tostring(ss_tags) contains &quot;ss_26120514&quot;</code>.
        </p>

        <h3 id="dataset-suffix">Date suffix on new datasets</h3>
        <p>
          When a run exports to a new Lake or Lakehouse dataset, <em>Add the date and hour to the new dataset&apos;s name</em> is on by
          default. The dataset is created as the name you typed plus <code>_YYYYmmddHH</code> in UTC, for the hour the run starts (for
          example <code>fw_backfill_2026120514</code>). The hint under the checkbox and the Start confirmation show the exact name. Each
          run, including each run a schedule starts, writes to its own dataset; Run again stamps the typed name afresh rather than adding
          a second suffix. Turn it off to create, or keep exporting into, exactly the name you typed. Existing datasets are never renamed.
        </p>

        <h3 id="query-tips">Query tips</h3>
        <p>
          Under the query, the app lists ways to make it faster or safer, worked out from its syntax and from the size scan. They follow
          Cribl&apos;s <em>Optimize Log Searches</em> guidance. Where a change is safe to make for you, the tip has an <em>Apply</em> button;
          tips whose fix can change which events match say <em>Apply (check results)</em>, so run <em>Test query</em> afterwards.
        </p>
        <ul>
          <li><strong>From the syntax:</strong> name the datasets (no wildcards); move <code>| where field == &quot;value&quot;</code> filters into
          the first line so Cribl can skip data while reading; use <code>has</code> rather than <code>contains</code> for whole words; put
          <code> lookup</code>, <code>join</code> and <code>sort</code> after the filters; combine <code>extend</code>s with commas; and warnings
          that <code>sort</code>, <code>limit</code>, averages and distinct counts work per chunk, not across the run.</li>
          <li><strong>Coordinator:</strong> a <code>send</code> after <code>sort</code>, <code>summarize</code>, <code>join</code>, <code>limit</code>,
            <code>dedup</code> or <code>top</code> can&apos;t run in parallel on the executors, because Cribl gathers every event on the coordinator
            first; and a large export or Lake cache run (over 10 million events, or a week or more without a scan) is reminded that every export goes
            through the coordinator, so Direct to Stream is the fastest bulk path.</li>
          <li><strong>From the scan:</strong> nothing matched; events are large, so keep only the fields you need; reading is slow, so filter on
          partition fields; the data is bursty; and <code>send</code> is faster without tee for large replays.</li>
        </ul>

        <h3 id="ask-billy">Ask Billy</h3>
        <p>
          <em>Ask Billy</em> in New run opens a conversation with Billy, the Cribl AI Copilot. Billy is told what the app can do, the current
          query, datasets, time range, delivery and chunks, the size estimate and the query tips, so you can just describe the goal, for
          example &quot;replay last month of firewall denies to our SIEM without duplicates&quot;. Billy can ask questions back.
        </p>
        <ul>
          <li><code>/query</code> followed by a description writes KQL with Billy&apos;s KQL assistant. <em>Use this query</em> puts it in the query box.</li>
          <li><code>/optimize</code> rewrites the current query to read less data and explains each change.</li>
          <li><code>/explain</code> explains the query stage by stage.</li>
          <li><code>/plan</code> recommends the delivery (replay to Stream, collect then deliver once to one or more destinations, export to Lake or Lakehouse, or keep in Search),
          a chunk size and whether to keep results in Search history.</li>
          <li>The app asks Cribl&apos;s <code>cribl_copilot</code> agent first, then <code>open_investigator</code> and <code>search_agent</code>. If
          none answers, <em>Billy couldn&apos;t answer</em> lists each agent with its HTTP status and error.</li>
        </ul>
        <p>
          When Billy recommends settings, they appear as a card; <em>Apply these settings</em> changes only those fields in New run. Nothing
          starts until you choose Start run. Billy needs Cribl AI turned on for your organization with its terms accepted (Settings &gt;
          Global &gt; AI Settings). Billy can be wrong, so check its query with <em>Test query</em>. The conversation is not
          saved when you leave New run.
        </p>

        <h3>Several datasets in one run</h3>
        <p>
          Pick more than one dataset in New run and the query reads them together with
          {' '}<code>(dataset=&quot;a&quot; or dataset=&quot;b&quot;)</code>, which Cribl Search runs as one search. Every chunk then
          covers the same time window in all of them, so their events reach the same destination (a Worker Group, a Lake cache or an
          export dataset) in one run, with one set of chunks, retries and validation. The rest of the query (filters, <code>project</code>,
          extra fields) applies to all of them. Use <em>Test query</em> to check that events from each dataset look
          as you expect. <em>Fields</em> chooses exactly what the destination receives. Each row of
          <em>Fields to send</em> is one field the destination gets: type the name to send it as, and pick which field of each dataset fills
          it (or <em>Not sent</em>). Picking differently named fields combines them, so <code>src_ip</code> from one dataset and
          <code>source_ip</code> from another both arrive as <code>source_ip</code>; <em>Fields that look like the same thing</em> suggests such
          pairs. Add fields from the list underneath, filtered with <em>Show fields from</em>. The first field you add brings <code>_time</code> with it, first in the list, so events keep their original time; you can remove it. The footer shows how the query will end, for example
          <code>| extend source_ip=case(dataset==&quot;fw&quot;, src_ip, dataset==&quot;proxy&quot;, source_ip, dynamic(null)) | project _time, source_ip</code>.
          Every dataset needs at least one field. When the query summarizes or projects first, events no longer say which dataset they came from,
          so each row takes one field for every dataset.
        </p>

        <h3 id="schedules-in-detail">Scheduled runs</h3>
        <p>
          In New run, set up the run as usual, then choose <em>Schedule…</em>. Cribl checks for due schedules every minute, with no
          browser open, and starts each as an ordinary run you can follow, pause or stop in Runs.
        </p>
        <ul>
          <li><strong>Once:</strong> starts that exact run (its own time range) at the time you choose.</li>
          <li><strong>Repeat:</strong> every N hours, days or weeks, starts a run over the period that just ended. <em>Wait for late
          data</em> ends each run that many minutes before it starts. Each run begins exactly where the last one ended, so the
          destination gets every event once, with no gaps or overlaps.</li>
          <li>If Cribl misses starts (the app was off, or the schedule was turned off), it catches up one run a minute. Turning a
          schedule back on lets you catch up or skip the missed periods.</li>
          <li>If a start would fail (for example, the query no longer passes the checks), the app turns the schedule off and shows
          why on the Schedules page instead of starting a broken run.</li>
          <li><strong>Continue from the last good chunk:</strong> when a run ends without completing every chunk, the next run starts
          where its completed chunks stop, so the period it missed is searched again (at most 7 periods back, and never past
          <em>Maximum chunks per run</em>). Chunks after the first gap are searched again too, so their events can arrive twice. A Lake cache
          run that didn&apos;t complete is searched again in full, because its cache is delivered only at the end.</li>
          <li>Runs a repeat schedule starts can overlap if one takes longer than the period. Each run is independent, so this is
          safe, but they share Cribl Search capacity.</li>
        </ul>

        <p>
          To change a schedule, choose <em>Edit</em> on the Schedules page for its name, timing and alert, or <em>Edit run settings</em>
          to open it in New run, where <em>Update schedule…</em> saves the new settings into the same schedule. Editing keeps its history;
          the next start is the time in the form.
        </p>

        <h3 id="alerts">Alerts</h3>
        <p>
          <em>Post a short System Message at each stage</em> (on by default) puts one line in the Cribl notification bell when the run
          starts, goes on hold in Stream, has its cache ready to deliver, starts delivering, and finishes or fails, for example{' '}
          <code>&quot;fw replay&quot;: cache ready, 30,000 events. Choose Deliver in Search Splitter.</code> The app posts these itself, so they
          appear at once. Notifications to targets are one short line too.
          Under <em>Alerts</em> in New run (and in a schedule), tick any combination: <em>If it fails or finishes with errors</em>,{' '}
          <em>When it finishes with no errors</em>, <em>While it runs: a progress digest</em> and, for Lake cache runs, <em>When the cache is complete</em> (every chunk is in and the
          totals were checked, before anything is delivered). A progress digest lists the jobs finished since the last one (how many,
          the time they cover, their events, and how many of the run are done), every N jobs (25 by default) or N minutes (30 by
          default), whichever comes first, never closer than 5 minutes apart; New run estimates how many the run sends. A run routed to a
          Cribl Lake Destination sends its success alert after the Lake arrival check, with what it found; failures alert at once. A Lake cache run&apos;s success reads <em>When it is delivered to the
          destinations</em>, so ticking both gives two notifications: cache ready, then delivered. Nothing ticked means no alert. The Runs
          page shows a banner for finished runs that alerted until you dismiss it. Under <em>Notify</em>, also pick any of the
          notification targets set up in Cribl (System Messages, which is the Cribl notification bell; Webhook, Slack, PagerDuty, Amazon SNS,
          Email), the same ones Cribl Search alerts use. Email targets need recipients. Under <em>Test before the run</em>, <em>Send test email</em> sends one now and shows
          Cribl&apos;s error if it can&apos;t. <em>Send test message</em> puts a test message in System Messages now, and <em>Send test alert</em>
          sends a test through the same path as a run&apos;s alert to every picked target, within about 1 to 3 minutes. Each notification is
          a short summary written into the notification, with no Cribl template variables and no result table: one line, such as
          <code>Search Splitter: &quot;fw replay&quot; finished: 24 of 24 chunks.</code>, and for email a subject naming the run and its
          outcome plus a few lines (outcome, chunks, delivery, run id). Alerts go out only after the run ends (or when the cache is
          ready), never at the start; an email that seems early belongs to an earlier run or a test alert, and its subject says which.
          Email can take a few minutes more than other targets, and the run page counts down to when Cribl sends it. No target yet? Choose <em>New target…</em> to create a Slack, Webhook, PagerDuty, Amazon
          SNS or Email target without leaving the app. You review exactly what will be created before it is saved. Targets are shared
          across your Cribl org (Cribl Search alerts can use them too), creating one usually needs an admin role, and secrets such as
          webhook URLs and keys go straight to Cribl and are never saved in the app. The app never edits or deletes targets.
        </p>
        <p>
          Cribl only sends notifications from scheduled saved searches, so the app does it this way: when the run finishes, it writes
          one alert event to the Lake dataset <code>search_splitter_alerts</code> (kept 30 days), then creates a saved search for that
          alert, <code>search_splitter_alert_&lt;alert&gt;</code>, scheduled once for the next whole minute (at least a minute
          away). It reads only that alert&apos;s event and notifies every picked target once, with the run name, status and chunk counts.
          Cribl sends it about 1 to 3 minutes after the run finishes, whether it completed, failed or ended with errors, plus the
          target&apos;s own delivery time. The app deletes each alert search about 30 minutes later; <em>Health</em> lists them under
          <em>Alert searches</em>, with <em>Delete</em>. Older runs that sent their alert to Stream still do. Cribl copies every notification to System Messages, so when you pick
          System Messages with other targets the app doesn&apos;t send it separately and the bell shows each alert once.
        </p>
        <p>
          <strong>No email?</strong> First check your Spam or Junk folder: spam filters often catch these automated messages. Mark one
          <em>Not spam</em> (or add a filter for <code>criblcloud.email</code>) so later ones reach your inbox. Then open Logs: &quot;Cribl sent the alert notification …&quot; means it left Cribl, and delivery happens outside
          your workspace. Use <em>Send test email</em>. The Cribl.Cloud <code>system_email</code> target sends from
          <code>do-not-reply@…criblcloud.email</code>, so check spam and allow that domain; it needs an Enterprise plan. Cribl answers OK to a <code>system_email</code> test even
          when email is turned off for the workspace (a known Cribl issue), so the app also looks in Cribl&apos;s log for &quot;Email target system_email is disabled&quot; and shows an
          error when it finds it; only Cribl Support can turn it back on. If nothing arrives, not even in spam, open a Cribl Support case with your organization ID, the address and the time.
        </p>
        <p>
          <strong>Send it again.</strong> <em>Send alert</em> in the Runs table, or <em>Send the alert again…</em> in a run&apos;s … menu, opens a dialog that sends a finished run&apos;s
          alert again, with its results as they are now (outcome, chunks, events and delivery), whatever the run alerts on. It starts with the run&apos;s alert targets:
          pick others, change the email recipients or create a <em>New target…</em>, and test first if you like. What you send to becomes the run&apos;s alert targets,
          and a run with none can get some here (<em>Send an alert…</em>) without turning on its automatic alerts. The app&apos;s
          engine sends it about 1 to 3 minutes later, and Activity says when Cribl sent it. On Logs, Cribl&apos;s &quot;Parsing of value expression failed. Interpreting as a
          string literal.&quot; (<code>func:clone</code>) shows as Info with a note: Cribl logs it every time it builds an email notification, and it is harmless. So does
          &quot;Error deleting notification&quot;, which Cribl logs for each saved notification when its notification service restarts, just before it sets them all up again.
        </p>
        <p>
          <strong>Checks.</strong> When a run starts, scheduled ones too, the app checks that each alert target still exists in Cribl: a missing one is a warning in Activity, the
          alert still goes to the others, and with none left a System Message says so. A few minutes after an alert&apos;s send time it reads Cribl&apos;s notifications log, and
          Activity (and the flow diagram&apos;s Notify box) says <em>Cribl sent the alert notification to … at …</em>, that Cribl hadn&apos;t sent it 12 minutes later, or that Cribl reports the
          target turned off. Cribl doesn&apos;t report email delivery, so &quot;sent&quot; means it left Cribl. Each alert has its own one-time saved search, so deleting an old one can&apos;t stop later alerts.
        </p>

        <h3 id="safeguards">Duplicates, secrets and personal data</h3>
        <ul>
          <li><strong>Duplicates:</strong> for Direct to Stream, the Lake cache and exports, New run looks for earlier runs that
          delivered an overlapping time range to the same destination. Destinations don&apos;t remove duplicates, so Start waits until
          you confirm.</li>
          <li><strong>Secrets and personal data:</strong> extra fields, tags and send URLs are checked for things that look like keys,
          tokens, passwords, private keys, card numbers, email addresses and similar. They would be copied into every event, so Start
          waits until you confirm. The check is pattern based: a match is a reason to look, not proof.</li>
        </ul>

        <h3 id="report">Run report and chunk queries</h3>
        <p>
          <em>Show the query each chunk runs</em> (in New run, and in a run&apos;s menu) lists exactly what each chunk sends to Cribl Search
          and its time range. A run&apos;s menu also has <em>Download report</em>: a Markdown file with the settings, the outcome, counts,
          chunks that need attention, every chunk and the recent activity, ready to attach to a ticket.
        </p>

        <h3>Long searches</h3>
        <p>
          Each chunk's search runs in Cribl Search until it finishes. A server-side run keeps checking it every minute with no
          browser open, for as long as the run takes. A chunk is canceled only after <em>Cancel a chunk after</em> (60 minutes by
          default, up to 24 hours), which you can raise per run.
        </p>

        <h3>Delivery</h3>
        <ul>
          <li><strong>Direct to Stream.</strong> Each chunk ends with <code>| send</code> to the Worker Group you choose. Chunks are delivered as they finish. Pick a Worker Group from the list (the run can also route the events to chosen Destinations; see <em>Stream routing</em> below), or choose <strong>Custom URL</strong> and enter an IP or DNS name with port
            (for example <code>https://10.0.0.5:10200</code>) for an on-prem or hybrid Stream group. Cribl Search POSTs NDJSON with no auth
            header, so the URL must be a Cribl HTTP Source or HTTP/Raw HTTP Source, not Splunk HEC directly; to reach Splunk, route that
            Stream group to a Splunk HEC Destination. Custom URLs need the Search Admin role and an address Cribl Search can reach.</li>
          <li>
            <strong>Cribl Lake cache.</strong> Each chunk is tagged and saved to a temporary dataset (<code>{CACHE_DATASET_PREFIX}&lt;run id&gt;</code>).
            The app counts the cache until the totals settle, then waits for you to choose <em>Deliver</em> (unless <em>Deliver
            automatically when the cache is complete</em> is on). While it waits, the run page asks <em>The cache is complete: deliver it
            now?</em>, with what goes where; <em>Not yet</em> keeps it waiting. Tick the <em>When the cache is complete</em> alert to hear
            about it. Only the latest
            successful attempt of each chunk is counted and delivered, so retried and split chunks are never delivered twice, and the
            tag fields are removed first.
            <br />
            <strong>Destinations.</strong> Add up to five, in any mix: Stream groups or custom URLs, Lake datasets and Lakehouse
            datasets, new or existing. A new Lakehouse dataset can go on an existing engine or on a new one: the run asks for a new
            engine as soon as it starts, so it provisions while the chunks run, and only that destination waits for it to be Ready
            (engines are billed by size until you delete them). The source is searched once; every destination is fed from the cache in batches of up to
            24 chunks or about 5 million events, the run&apos;s chunks-at-a-time searches at once, so no single search carries the
            whole cache through the Search coordinator. The run page lists each destination with its batches, events and errors. A
            failed batch is not retried on its own, since it may have delivered part of its events: <em>Deliver again</em> reruns
            only the failed batches. Tagged Lake and Lakehouse destinations get a new <code>sc_try</code> per attempt, and the
            Destinations table shows a query that leaves out attempts that failed part-way. The cache is deleted, if you left that
            option on, only once every destination has its data.
          </li>
          <li>
            <strong>Export to a Lake or Search dataset.</strong> Each chunk writes its events with <code>export to lake</code> or{' '}
            <code>export to search</code> into a dataset you keep. With tags on, the app counts every chunk exactly afterwards and
            reports events left behind by retried attempts, with a query that excludes them. Needs the Search Admin or Editor role.
          </li>
          <li><strong>Search only.</strong> Results stay in Cribl Search history.</li>
        </ul>
        <p>
          <strong>Keep the results in Cribl Search history (tee=true)</strong> is on by default for exports, the Lake cache and
          sends. Each chunk&apos;s search job then holds the events it wrote, not just write statistics. A Lakehouse export with
          tee on is capped at the &quot;max results per search&quot; limit, so the app turns tee off by itself when chunks are larger than
          half that limit, and says so. A Lake export with tee on still writes every event; only the job keeps fewer, so its count
          can show as a minimum (≥). New Lake
          datasets are created as dataset type v2 unless you choose v1; v2 needs an Enterprise license with Search v2 turned on.
          Wherever the app creates a Lake dataset (Export to Lake, a Lake destination of a Lake cache run, a Lake dataset written
          through Stream), its format is Parquet (faster searches on structured events) unless you choose JSON. Lake Partitions aren&apos;t
          offered: they are cardinality settings that belong with the Stream Workers that write the data. An existing dataset keeps its own format. For S3, Azure Blob or Google Cloud Storage reached through a
          Stream Destination (federated), the format (JSON, Raw or Parquet) belongs to that Destination and the app never changes it:
          Route to Destinations shows what each picked one writes, and <em>Format that lands in object storage</em> says which to change
          in Stream (Data &gt; Destinations &gt; General Settings &gt; Data format) when it differs from the one you choose.
          The app won&apos;t create a Lake dataset whose name is still being deleted, or that differs from an existing one only in
          letter case.
        </p>

        <h3 id="stream-routing">Stream routing: Search → Cribl HTTP → Route → Destinations</h3>
        <p>
          <code>send</code> delivers to the Worker Group&apos;s Cribl HTTP Source (<code>in_cribl_http</code>, port 10200). From there,
          Stream&apos;s Routes decide where the events go. When you choose a Worker Group, New run checks that source: it must exist, be on,
          and send to Routes. If it is off, you can have the run turn it on. Workspaces with Access Control Lists turned on can&apos;t be
          reached by <code>send</code> at all.
        </p>
        <ul>
          <li>
            <strong>Route to Destinations (recommended).</strong> Choose one or more of the group&apos;s Destinations. When the run starts,
            before any chunk sends, it adds <strong>one</strong> Route at the top of the group&apos;s Routing table that matches only
            this run&apos;s events (<code>__inputId==&apos;cribl_http:in_cribl_http&apos; &amp;&amp; sc_route==&apos;&lt;run&gt;_&lt;target&gt;&apos;</code>). With one Destination the Route
            points straight at it; with several, at one Output Router whose rules copy every event to each of them. Every other Route, Route group and comment is sent back
            unchanged. While the run sends, every 5 minutes it checks that the Route is still there, on and unchanged, and that the Output Router, the Destinations and the
            Cribl HTTP Source are too. If one is gone, the run pauses (a Lake delivery holds) and alerts its targets; <em>Resume</em> sets the Route up again and waits for your commit and deploy.
          </li>
          <li>
            <strong>Commit and deploy, after you review; the run waits on hold.</strong> The run never commits or deploys by itself. Once it has added
            the Route (and any Output Router, Lake Destination or Source change), the run is <em>on hold</em>: a dialog and the run
            page&apos;s <em>Stream routing</em> card say exactly which files to commit (only the ones that changed: <code>pipelines/route.yml</code>,
            and <code>outputs.yml</code> or <code>inputs.yml</code> when needed) and which Worker Group to deploy. The run checks every 30 seconds
            and starts sending by itself once the group runs the new version; Stop ends the wait. <em>Review, commit and deploy</em> on the run
            page shows each file&apos;s diff, what the app added, the other uncommitted files it leaves alone and any undeployed changes a
            deploy would also make live (tick to confirm), then commits only the app&apos;s files with a message naming the run and deploys
            that commit. It refuses when a file also holds someone else&apos;s uncommitted edits. Or commit and deploy in Stream. If the files already had someone
            else&apos;s uncommitted edits, or the group has committed changes nobody deployed yet, the run log and New run warn you,
            because your commit or deploy includes them too.
          </li>
          <li>
            <strong>Pipeline.</strong> The Route uses passthru, so events arrive as Search sent them. Pick another of the group&apos;s
            Pipelines to change them on the way. A reusable Route is one per Destination set and Pipeline.
          </li>
          <li>
            <strong>What changes, before you start.</strong> Start&apos;s confirmation lists each Worker Group&apos;s changes: the Route with its
            filter and Pipeline, an Output Router, Lake datasets and Destinations it creates, the Source it turns on, the files you will commit
            and the group you will deploy, and what happens after the run.
          </li>
          <li>
            <strong>One run at a time per Worker Group.</strong> Two runs never change the same Routing table at once: the second shows
            &quot;Waiting for another Search Splitter run to finish changing …&quot; and carries on when the first is done. The table is saved
            whole, so after each save the app reads it back; if someone saved Routes at the same moment, it applies its Route again on top
            of their table, up to three times, then waits and tries later. A person saving in Stream in the second between the app&apos;s
            read and its save can still be overwritten, because Cribl has no compare-and-set for the Routing table.
          </li>
          <li>
            <strong>Cleanup.</strong> When the run finishes, fails or is stopped, the server-side engine takes out what the run added, even
            with your browser closed. <em>Remove everything the run added</em> (the default) removes the Route, the Output Router and the
            Cribl Lake Destinations the run created (unless another Route or Output Router still sends to one); Lake datasets and their
            events stay, and so does the Cribl HTTP Source if the run turned it on. You can instead only disable the Route, or keep
            everything. Stream keeps running the old version until you <strong>commit and deploy</strong> again: the run page shows a
            dialog and numbered steps with the files and the group, and checks every 30 seconds (for up to a day; <em>Check again</em> after that) until the cleanup is live. The Runs list shows <em>Cleanup: commit and deploy in Stream</em> until then. The card then lists what was removed and what was kept, with a link to open each Lake dataset the run created in Datasets to delete it. Retry puts the Route back. A cleanup that fails doesn&apos;t change the run&apos;s outcome; the run page&apos;s <em>Stream routing</em>
            card shows why and offers <strong>Clean up now</strong>, which can also remove a Route you kept.
          </li>
          <li>
            <strong>Steps and banner.</strong> Wherever you must act in Stream the app shows numbered steps: open Worker Group G in
            Stream (a link to its Routes page, where Commit &amp; Deploy is), commit the listed files (<em>Copy commit message</em>), deploy
            G, and the app carries on by itself. A banner on every page, <em>Stream needs you: commit and deploy</em>, names each group and
            the runs waiting on it.
          </li>
          <li>
            <strong>Dialogs.</strong> The run page shows <em>Commit and deploy in Stream to start sending</em> while the run is on hold, and
            <em>Commit and deploy in Stream to finish the cleanup</em> for an hour after the run ends. It also shows <em>Checking the
            counts</em> and <em>Checking the Lake cache</em> while those run, with a progress bar and the time left. Close them any time;
            the run keeps going. The waiting dialogs close by themselves after 15 seconds (the footer counts down); the commit-and-deploy
            ones stay until you close them. A wait that follows another (the counts, then the late recount) takes over the open dialog,
            and once you have closed a wait dialog, the run&apos;s later waits show only on the page.
          </li>
          <li>
            <strong>Lake data arrives about 5 minutes later.</strong> A Cribl Lake Destination stages events in files on the Worker
            Nodes and writes each file when it closes, after 300 seconds by default (<em>Max file open time</em>). The
            <em> Lake arrival check</em> (on by default, under Delivery and checks) waits for it: at least 300 seconds after the last send,
            longer if you set <em>Wait after the last send</em> higher or the Destination keeps files open longer. Then it counts the
            run&apos;s events in each Lake dataset (by <code>sc_route</code>) once a minute, for up to 10 minutes, and compares them with
            what was sent. The run finishes as before, but its verdict stays <em>Not fully verified</em> until the count is in, and the
            Stream cleanup waits too, so the Lake Destination isn&apos;t removed while it still holds staged files. Turning the check off
            leaves nothing confirming the events reached Lake; cleanup still waits 300 seconds.
          </li>
          <li>
            <strong>Check before you start.</strong> When you pick a Worker Group, New run checks it (read-only): which of the files you
            will commit already have someone else&apos;s uncommitted edits, and which changes are committed but not deployed yet. It
            says what your commit and deploy would bring along.
          </li>
          <li>
            <strong>Cribl Lake and Lakehouse.</strong> Under <em>Cribl Lake datasets (optional)</em>, pick a Lake dataset or name a new one,
            then choose <em>Add dataset</em>; it is listed under <em>This run writes to</em>. You create nothing in Stream: the run
            creates the dataset if it is new, adds a Cribl Lake Destination for it (<code>search_splitter_lake_&lt;dataset&gt;</code>, the same
            settings Cribl uses for one made in Stream) and routes to it, alone or with other Destinations. These app Destinations are
            not listed under <em>Stream Destinations</em>, so the dataset is chosen in one place only. A Lake Destination the run created is removed with
            the rest at cleanup (the dataset stays); one that was already there is reused and left alone. For a Lakehouse dataset, pick the group&apos;s Cribl Lakehouse Destination (type
            <code>cribl_search_engine</code>); the app doesn&apos;t create those.
          </li>
          <li>
            <strong>Reusable Route (the default).</strong> New runs use <em>A reusable Route for every run to these Destinations</em>
            unless you choose <em>A Route just for this run</em> (two commits and deploys, nothing left in Stream; runs, templates and
            schedules saved before 1.3.10 keep the Route they had). Its id and marker come from the Worker Group, the set of Destinations and the Pipeline
            (<code>search_splitter_shared_&lt;hash&gt;</code>), so every such run shares it. The first run adds it and waits for your commit and
            deploy; later runs find it in place and start at once, with nothing to commit. If someone changed or disabled it, the next run puts it
            back. New run previews the Route (position, id, name, filter, Pipeline, output, Final) and says whether it is already in Stream. <em>When the run ends</em>
            you choose to keep it (recommended, other runs and schedules use it), disable it or remove it; the app does so only when no other active
            run uses it, and otherwise keeps it and logs why. A finished run&apos;s page also offers Remove or Disable, and the Cleanup page lists it.
          </li>
          <li>
            <strong>Nothing is committed without you.</strong> The engine never commits or deploys; only your press after the review does. If you already committed the
            Route by hand, the run finds nothing to commit and starts at once (deploy the group if you haven&apos;t).
          </li>
          <li>
            <strong>I&apos;ll set up Stream myself.</strong> The app changes nothing in Stream. The events still carry <code>sc_route</code>, and
            New run and the run page show a filter you can copy into your own Route.
          </li>
          <li>
            <strong>Why not QuickConnect?</strong> QuickConnect is set on a whole Source and bypasses every Route, so switching the shared
            <code>in_cribl_http</code> to it would redirect everything any sender delivers there, not just this run. A Route that matches only
            the run&apos;s events is the safe equivalent.
          </li>
        </ul>

        <h3>Lakehouse engines and datasets</h3>
        <p>
          Export to a Search dataset can use an existing dataset (narrow the list by engine) or create a new one, on an
          existing engine or on a new engine whose ID and size you choose. A new engine is created when the run starts;
          the run waits for it to be Ready (up to an hour), creates the dataset, then starts the chunks. Engines are billed
          by size until you delete them, so Start names the engine and size before anything is created. The app never deletes
          or resizes engines.
        </p>

        <h3>Migrating to Lakehouse</h3>
        <p>
          On the Datasets page, choose <em>Migrate to Lakehouse</em> on a Cribl Lake or Amazon S3 dataset. New run opens with that
          dataset as the query and Export to a Search dataset selected; choose the Lakehouse target, the time range and the chunking.
          Add <code>| project-away _raw</code> if the target should not keep the raw event.
        </p>

        <h3 id="splunk">Migrating from Splunk</h3>
        <p>
          New run → Migrate from another tool → <em>Migrate from Splunk</em> copies Splunk data chunk by chunk without a Splunk migration
          service. First say which Splunk: <strong>Splunk Cloud Platform</strong> or <strong>Splunk Enterprise</strong> (guessed from the
          address; <code>*.splunkcloud.com</code> is Splunk Cloud). Then where the data is: <strong>In Splunk</strong> (hot, warm or cold
          buckets), <strong>Archived to S3</strong> (Splunk Cloud: DDSS; Splunk Enterprise: SmartStore or frozen buckets, read through an S3
          dataset with the Splunk partitioning type), or, on Splunk Cloud only, <strong>Archived in DDAA: restore it, then copy</strong>.
          Splunk Enterprise has no DDAA, so the panel shows none of it.
        </p>
        <p>
          <strong>Connect to Splunk</strong> (once): enter the search head (port 8089 unless you give another) and a Splunk token or a user
          and password, then Connect. The app lists what it will create and waits for you: one Generic HTTP API provider,
          <code> search_splitter_splunk</code>, and five datasets on it (oneshot, job, status, results, indexes); on Splunk Cloud also the
          four DDAA restore calls and their datasets (ddaa_size, ddaa_restore, ddaa_status, ddaa_clear). The token is stored in the
          provider&apos;s Authorization header in Cribl; the app keeps no copy. <em>Change</em> asks for the token again, since Cribl
          doesn&apos;t show it back. Your own providers and datasets are never changed.
        </p>
        <p>
          <strong>What to copy</strong>: type the SPL in the Search box (Simple tab), or pick indexes from Splunk&apos;s own list (with event
          counts and dates; internal ones such as <code>_internal</code> are shown unless you untick <em>Show internal indexes</em>), optionally a sourcetype and more search terms, to fill it (no <code>earliest=</code> or <code>latest=</code>). <em>Use their full range</em>
          sets the run&apos;s dates from the picked indexes. Where the copy lands is the delivery in step 3 (Export to a Lake dataset is
          selected). Each event keeps its own time; Splunk&apos;s internal fields are dropped.
        </p>
        <p>
          <em>Advanced: how the app reads Splunk</em>. <strong>One search call</strong> per chunk (default): oneshot, at most 50,000
          events (<code>maxresultrows</code>), so chunks are sized from Splunk&apos;s own count and a chunk that hits it is marked cut off.
          <strong> A Splunk search job read in pages</strong>, for large volumes: each chunk creates a job, waits for it, reads every page
          and is checked against Splunk&apos;s result count; a failed page starts a new job for Search only, Lake cache and tagged exports,
          and Direct to Stream reads the same page again. Pick the chunk size yourself in this mode. You can also use Generic HTTP datasets
          you set up yourself (the endpoints are listed). Keep parallel searches at a time within the Splunk role&apos;s search quota
          (<code>srchJobsQuota</code>); Splunk Cloud needs REST API access and Cribl Cloud&apos;s addresses allowed on port 8089.
        </p>

        <h3 id="ddaa">Restore from DDAA, then copy</h3>
        <p>
          Splunk Cloud only. DDAA data can&apos;t be searched until Splunk restores it into the index, for exactly 30 days (up to 24 hours,
          against your restore entitlement; Splunk refuses an overlapping range). Choose <em>Archived in DDAA</em>, pick the indexes and set
          the Time range, and <strong>Restore from DDAA</strong> walks Splunk Web&apos;s steps through the connection: sign in (the token needs{' '}
          <code>indexes_edit</code>), Settings › Indexes, the indexes, the date range, <em>Check size</em>, an optional email, then{' '}
          <em>Restore</em> after you confirm, and <em>Restore status</em>. Or choose <em>Me, in Splunk Web</em>, open Settings › Indexes there,
          and tick <em>I requested the restore</em> (also for data already restored). Splunk documents no restore API: the app sends the
          calls Splunk Web makes, which aren&apos;t yet tested against a live DDAA stack, so Splunk Web stays the fallback.
        </p>
        <p>
          The run waits before any chunk. Every few minutes it counts the indexes over the range (<code>| tstats count</code>) and reads the
          restore status. It copies once Splunk says Success, or the count rose above what was there when the restore was asked for and
          held twice. Then it sends a <em>restore ready</em> alert to the run&apos;s notification targets and copies with any delivery (Lake,
          Lakehouse, Search only, Direct to Stream, the Lake cache). It fails after the wait you set (48 hours by default) or on Failed,
          Expired or Cleared; Retry waits again. The run page&apos;s <em>Restore from DDAA</em> card has <em>Start copying now</em>,{' '}
          <em>Restore failed</em> and, when it ends, <em>Clear restore</em>. The run warns at day 25 of 30, reminds you to clear the restore
          at the end, and New run warns when another run restored the same indexes and range. Before the restore, Test query and
          Recommended chunks see only what is searchable now, so pick the chunk size yourself.
        </p>

        <h3 id="simple-query">Simple and Advanced query</h3>
        <p>
          When migrating, the Search box has two tabs. <strong>Simple</strong>: type the tool&apos;s own query, for Splunk the SPL as in
          Splunk&apos;s search bar (<code>index=_internal sourcetype=splunkd</code>). <strong>Advanced (KQL)</strong>: the full query the app
          builds around it, read-only. A run&apos;s page shows the same as <em>Basic</em> and <em>Advanced</em>. <em>Test over</em>, under Test
          query, picks the window to test (the run&apos;s time range, set in step 1 and carried to step 2; the first chunk&apos;s; or the last 15 minutes to 7 days); Fields samples the same
          window through the run&apos;s query.
        </p>

        <h3 id="vendors">Migrating from other tools</h3>
        <p>
          New run → <em>Migrate from another tool</em> has a tile for <strong>Exabeam</strong> (events, alerts, cases),
          <strong> Grafana</strong> (Loki logs with LogQL, Prometheus or Mimir metrics with PromQL, Tempo traces with TraceQL),
          <strong> Elastic</strong> (documents in an index, with a Lucene query), <strong>Datadog</strong> (logs, spans, metrics, events,
          audit), <strong>Databricks</strong> (rows of a table or SQL query) and <strong>Cortex XSIAM</strong> (XQL over any dataset;
          alerts, incidents, audit). <em>Any API</em> covers New Relic (NRQL), Microsoft Sentinel (Log Analytics KQL), Falcon LogScale,
          OpenSearch, Graylog, Jaeger, and <em>Another API (custom)</em> for any JSON API that takes a time range.
        </p>
        <p>
          Same three steps as Splunk. <strong>1. Connect</strong> (once): the address, region or site and a key. The app lists what it
          will create and waits for you: one Generic HTTP API provider, <code>search_splitter_&lt;tool&gt;</code>, and one dataset per kind
          of data. Keys stay in the provider in Cribl; the app keeps no copy. <strong>2. What to copy</strong>: the kind of data and a
          query in the tool&apos;s own language; the app builds the KQL query from it (read-only in the Data step). <strong>Where it lands</strong>
          is step 3. Each chunk asks for its own window and keeps each event&apos;s own time. Chunks are sized under each API&apos;s limit per
          call (Exabeam 3,000; Elastic 10,000; Datadog logs 5,000; XSIAM alerts 100) and a chunk that reaches it is flagged and split where
          that is safe.
        </p>
        <p>
          For a custom API give the endpoint path with <code>${'{'}startTime{'}'}</code>, <code>${'{'}endTime{'}'}</code> and optionally
          <code> ${'{'}query{'}'}</code>, the method and body, where the events are in the response, the time format, the event time field
          and the most events per call. XSIAM&apos;s XQL starts a query per chunk, waits for it and reads up to 1,000 results (chunks that find
          more are split first). Databricks statements must finish within 50 seconds. These connectors follow each vendor&apos;s API docs and
          haven&apos;t been run against the tools yet: use <em>Test query</em> before a long run. <em>Advanced: how the app reads …</em> lists the
          endpoints.
        </p>

        <h3>Re-partitioning by hour</h3>
        <p>
          A source partitioned only by day (Amazon Security Lake writes <code>…/eventDay=20230428/…</code>) makes every search list
          and read a whole day of objects, even for one hour. Choose <em>Re-partition by hour</em> on the dataset. New run exports it to
          a new Lake dataset; Cribl Lake partitions every dataset by <code>_time</code> down to the hour. <em>Partition time</em> is <code>_time</code> by
          default; choose <em>A time field from the event</em> to set each event&apos;s <code>_time</code> from its own field first (for Security
          Lake, <code>time</code> in milliseconds), so a day&apos;s events don&apos;t all land in one hour. <em>Load an example event</em> runs the query
          with <code>| limit 1</code> and lists its fields; <em>How the folders change</em> shows its folder as <code>%Y/%m/%d</code> and as
          <code>%Y/%m/%d/%H</code>. <em>Check event time</em> shows how many hours a sample spans. The new dataset is Parquet. Chunks are whole days,
          because shorter ones each list the whole day again. If Cribl refuses the format, the dataset is created with
          Cribl&apos;s defaults and the run log says so.
        </p>

        <h3>Datasets, fields and summaries</h3>
        <p>
          The Datasets page lists every Search dataset you can read, with its kind (Lakehouse, Cribl Lake, Amazon S3, Generic HTTP API, Snowflake, ClickHouse, Cribl Edge…) and a filter for each kind; Generic HTTP API datasets also name their provider, as New run&apos;s Datasets picker does. Open one to see its fields, inferred from a sample of recent
          events, with types, coverage, distinct values and top values. The Summarize tab builds a <code>summarize</code> from the
          fields you pick; preview it on the sample, or run it over a long range as a chunked run. Each chunk is summarized separately,
          so prefer count, sum, minimum and maximum, which can be added up across chunks.
        </p>

        <h3>Searching what a run wrote</h3>
        <p>
          A run that exported to a dataset has a Results tab. Run any search there, or pick an example made for the run: the
          latest events, events over time, a check that each field kept with <code>| project</code> arrived, top values, and
          events per chunk attempt. Exports tagged with <code>sc_run</code> keep the examples to that run's events. If the run did
          not keep <code>_time</code>, search &quot;Since the run started&quot;.
        </p>

        <h3 id="search-jobs-in-detail">Search jobs and the job viewer</h3>
        <p>
          Searches you start in the app run as background jobs in Cribl Search, so leaving the page or closing the app doesn&apos;t
          stop them. Choose Run in background to stop waiting for one; a search still running after 2 minutes moves to the
          background by itself. The Search jobs page lists them, or your whole Search history, and lets you open, cancel or delete
          each job. Runs keep their chunk jobs going too, with the app closed.
        </p>
        <p>
          Select a chunk's search job to open it in the app. You can see its query, status and results as a table, as events or as a
          field summary. Rerun read-only runs the query again without <code>export</code> or <code>send</code>, so nothing is
          written twice. Search these results reads the job's stored results with <code>$vt_results</code> without rerunning it.
          This only works on completed jobs. An export job run with tee off holds only its write statistics.
        </p>
        <p>
          Runs search as the app, so Cribl Search History lists their jobs under All History, not My History. Cribl&apos;s pages can&apos;t be shown inside the app, so Open in Cribl Search opens a new browser tab.
        </p>

        <h3>Deleting datasets and runs</h3>
        <p>
          On the Datasets page you can delete Lakehouse datasets and Cribl Lake datasets you created. The app asks you to type the
          dataset name or DELETE first. Cribl Search&apos;s own Datasets page never deletes Lake datasets (it calls them system
          datasets); the app deletes them in Cribl Lake. The dataset and all its events are removed. <code>main</code>, engine metrics datasets, built-in Lake
          datasets, federated datasets and datasets a run is still writing to can&apos;t be deleted. On the Runs page, select runs
          and choose Delete runs. You can also delete their search jobs from Cribl Search history. Data the runs wrote is not touched.
        </p>

        <h3>Dataset Intelligence</h3>
        <p>
          Dataset Intelligence has Cribl AI write a reference file for a log dataset, which Cribl Search investigations use to choose
          datasets and write queries. Enable, regenerate or turn it off on the dataset's Dataset Intelligence tab. It takes 2 to 3
          minutes and needs Cribl AI enabled for your organization.
        </p>

        <h3>Row limits and auto-split</h3>
        <p>
          The row limit (&quot;max results per search&quot;) caps how many results a search job keeps. It cuts off Search only runs,
          Direct to Stream sends and Lakehouse exports with tee on. It does not cut off Lake exports or the Lake cache, which write
          every event; with tee on, their job just keeps the first results, so the chunk&apos;s count is shown as at least that number.
          A chunk that may be cut off is flagged. For Search only runs, the app can split such a chunk in half and run both
          halves, down to one-minute windows. Direct to Stream chunks are flagged instead, because the events have already been sent.
        </p>

        <h3>Sizing chunks by events per search</h3>
        <p>
          Next to the chunk size, choose <em>Size chunks by events per search</em> and enter about how many events each search should
          handle. The app turns that into a chunk length from the estimated event rate (whole minutes, or hours and days when exact),
          and so sets how many searches the run makes: more events per search means fewer, bigger searches. Nothing is dropped. It
          says what the busiest chunks would hold and warns when they would pass the results limit. On a paused run,
          <em>Change chunk size</em> offers the same choice, using the rate the finished chunks actually saw. With adaptive sizing on,
          chunks that turn out to hold well over the number are halved before they start.
        </p>

        <h3>Adaptive chunk sizing</h3>
        <p>
          On by default. Once two chunks have finished, the app estimates each chunk that has not started from what they returned and how
          long they took, and halves any that would come close to the row limit or half the chunk timeout. Only chunks that have not
          started change, so nothing is redone. A Search only chunk that times out is split in two instead of retried whole.
        </p>

        <h3 id="coordinator">Throughput tuning, launch gap and stall detection</h3>
        <p>
          Cribl Search writes every <code>export</code> from its coordinator, and a <code>send</code> after <code>sort</code>,
          <code>summarize</code>, <code>join</code> or <code>limit</code> also gathers its events there first. So past a point, more chunks at a
          time only queue behind that one node. Three safeguards, under <em>Limits, retries and extra fields</em> in New run, are on for new runs:
        </p>
        <ul>
          <li><strong>Tune parallel searches at a time to throughput.</strong> The run starts at about half your setting and adds one chunk at a time while
            events delivered per minute rise by at least 10%. When one more stops helping, it steps back, holds for 15 minutes, then tries again.
            It never runs more than your setting. The run&apos;s settings line shows the current number, for example <em>2 of up to 4 at a time</em>.
            Turn it off to run your number from the start.</li>
          <li><strong>Start chunks at least N seconds apart</strong> (10 by default), so their searches and their delivery don&apos;t all begin
            together. It is an average: a step can start one chunk per N seconds since the last start, so the server-side engine, which steps
            about once a minute, fills every free slot at once.</li>
          <li><strong>Restart a chunk with no progress after N minutes</strong> (15 by default). The engine first reads a running search&apos;s
            metrics after 2 minutes, then about once a minute. If they stop moving, the search is canceled and retried where that can&apos;t duplicate data, and split
            in half if it stalls again. A Direct to Stream or untagged export chunk that may already have delivered events is left failed for
            you to check. Keep it below <em>Cancel a chunk after</em>.</li>
        </ul>
        <CoordinatorDiagram />
        <TuningDiagram />
        <h3 id="recommended-approach">Recommended approach</h3>
        <p>
          Under <em>Delivery</em> in New run, the app suggests a faster approach when the size or the query calls for one. It never changes
          anything by itself: each card explains why, lists what gets better and what you give up, and waits for you to choose.
        </p>
        <ul>
          <li><strong>Use Direct to Stream</strong> for a Lake or Lakehouse export or a Lake cache run of 100 million events or more, 1 TB or more,
            or a month or more without a size scan. Every export is written by the Search coordinator; <code>send</code> runs on every executor.
            Before you switch: the Worker Group needs a route to where the events should land, a chunk that fails part-way is not retried on
            its own, and a Lake cache run loses its cache check and its several destinations. If the query ends with <code>summarize</code>,
            <code>join</code> or similar, the card explains that send would gather on the coordinator too, without offering the switch.</li>
          <li><strong>Remove sort</strong> for Direct to Stream queries that sort: sorting is per chunk anyway and keeps send on one node.
            <code>summarize</code>, <code>join</code>, <code>limit</code> and similar are explained only, because removing them changes what is sent.</li>
          <li><strong>Turn on throughput tuning</strong> when it is off and 3 or more searches run in parallel.</li>
        </ul>
        <p>
          <em>Keep my choice</em> folds a card into a one-line note (<em>Show why</em> opens it again), and the Start summary still lists what
          was recommended. Billy&apos;s plans carry the same recommendations, and Billy asks before changing the run.
        </p>

        <h3 id="diagnose">Diagnose slowness</h3>
        <p>
          In a run&apos;s <strong>…</strong> menu once a chunk has finished. It reruns the slowest finished chunk&apos;s window as a count-only
          search, without its export or send, so nothing is written, and compares the two times. If reading alone is much faster, delivery is the
          slow part (for exports, the coordinator): try Direct to Stream, fewer parallel searches at a time, or throughput tuning. If it takes about as long,
          the source is: use smaller chunks, filter earlier, keep fewer fields. The result stays on the run&apos;s page. When delivery is the slow part of an export, <em>Open in New run with Direct to Stream</em> copies the settings with send instead; nothing starts until you choose Start, so cover only the time the run has not delivered. Keep the dialog open while
          it runs; one test can be skewed by other searches running at the same time.
        </p>

        <h3>Pausing and resuming</h3>
        <p>
          <em>Pause</em> stops new chunks from starting. Chunks already running finish and are counted, so nothing is cut off
          or written twice. The run shows Paused until you choose <em>Resume</em>, which starts the waiting chunks again. A paused run
          keeps its place for as long as you like; <em>Stop</em> still cancels it.
        </p>
        <p>
          <em>Parallel searches: N</em> at the top of a running or paused run changes how many searches run at a time. Running
          searches are never interrupted: lower it from 3 to 2 and the three running finish, then two run at a time; raise it and more
          start within about a minute. When the run's searches wait in the Cribl Search queue for more than a minute (searches past
          your Usage Group's limit, often because of searches outside the app), the run page says so, with how many other searches
          Search history shows running and who ran them. Lower the number, pause until they finish, or wait.
        </p>
        <p>
          While paused, <em>Change chunk size</em> re-plans the chunks that have not started at a new size (and can change how many run
          at a time). Finished, running and retried chunks keep their size, and the new chunks cover exactly the same time, so nothing
          is searched twice or skipped. Resume carries on from there. The run page shows the time left (after Resume, while paused)
          and the estimated total; before any chunk finishes, it uses the estimate New run made.
        </p>

        <h3>Retries, throttling and stopping</h3>
        <ul>
          <li>A failed chunk is retried automatically with a growing delay. When Cribl Search throttles new searches, the app waits and does not count it as a failed attempt. It also lowers how many chunks run at a time, and raises it by one every two minutes without another refusal, back to your setting.</li>
          <li>Pause lets running searches finish and starts no new ones; Resume carries on. Stop cancels running searches. Retry unfinished re-runs failed or stopped chunks and keeps the completed ones.</li>
          <li>When Cribl refuses a cancel, the app cancels the search as the app through its backend endpoint (which may act only on searches the app started). Refused cancels are retried for 15 minutes; then the run stops waiting for them and its Activity names the searches. A minute after Stop, a run that still hasn&apos;t stopped shows <em>This run hasn&apos;t stopped</em> with <strong>Force stop</strong> (also in the run&apos;s … menu): it cancels every search it can, marks the run Stopped and stops waiting. On a run that has already finished and is only waiting for those searches, it cancels them and stops waiting, and the run keeps its result.</li>
          <li><strong>Provisioning.</strong> Cribl Search starts compute only when a search needs it, so the first search on a dataset after a quiet spell can wait while Cribl shows <em>Provisioning instances...</em> or <em>Getting instances ready...</em>. The app shows the same notice at the top of the page, on Test query and as a <em>Provisioning</em> pill on the chunk, and that wait (up to 5 minutes) doesn&apos;t count against the timeout. When Cribl couldn&apos;t provision compute, Test query and the app&apos;s other small searches try once more.</li>
          <li>If an engine stops in the middle of launching a Direct to Stream chunk, the app marks that chunk failed instead of launching it again, because it may already have sent events.</li>
        </ul>
        <RecoveryDiagram />

        <h3>Validation</h3>
        <p>
          The Validation tab starts with one verdict for the run: <em>No dropped data found</em>, <em>Some evidence needs review</em> or
          <em> Not fully verified</em>, with tiles for chunks verified, events counted, sent and dropped. Under it, the checks for the whole run:
          the chunk windows cover the whole range with no gaps or overlaps, every chunk completed, none reached the row limit, send or
          export dropped nothing, and, when turned on, the source counts and the late-data recount (shown as <em>Off</em> otherwise, and
          left out of the verdict).
        </p>
        <p>
          <strong>Chunk by chunk</strong> gives each chunk a verdict (<em>Verified</em>, <em>Needs review</em> or <em>Not verified</em>) with
          its reason: the row limit, dropped events, a source count that differs, late data, or a count Cribl didn&apos;t report.
          <strong> First and last events</strong> on a row runs two read-only searches over that chunk&apos;s window (the run&apos;s query
          without its send or export, sorted by <code>_time</code> each way, 5 events each) and says whether the events fall inside the
          window, start included and end excluded. Events outside it point to a time-zone or <code>_time</code> problem. Nothing is sent.
        </p>
        <p>
          <strong>Refresh counts from Cribl</strong> appears when some completed chunks have no recorded figures (runs from older builds, or
          metrics Cribl hadn&apos;t published yet). It reads them from each chunk&apos;s search job again, without rerunning anything, and says
          how many it updated and how many Cribl no longer has. The figures come from Cribl Search, so they don&apos;t show what the destination received.
        </p>
        <p>
          <strong>Events arrived in Lake</strong>, for runs routed to a Cribl Lake Destination through Stream, waits at least 300
          seconds after the last send (Stream writes a staged file only when it closes), then counts the run&apos;s events in each Lake
          dataset once a minute for up to 10 minutes. It shows <em>Waiting</em> with a countdown until then, needs review when fewer
          events arrived than were sent, and shows <em>Off</em> when the check was turned off.
        </p>
        <p>
          <strong>Details</strong> on a row shows everything recorded about the chunk: its window, status, attempts and re-runs, counts,
          data read, search time, its search jobs, what Validation found and its own log lines, with <em>Download this chunk&apos;s log</em>.
          <em> Download the run&apos;s log</em> at the top saves the whole log as tab-separated text.
        </p>
        <p>
          <strong>Re-run</strong> is on chunks that aren&apos;t verified and have finished, failed or stopped; <em>Re-run the chunks that need
          review</em> does them all. The app first says what it does to the data. Search only: the new job replaces the old and nothing is
          sent. A Lake cache not yet sent: the window goes into the cache again with a new attempt tag, and only the new attempt is
          delivered. Direct to Stream and exports deliver the chunk&apos;s events again, so the destination gets the ones it already has
          twice, and the button says <em>Re-run and send duplicates</em>. A Lake cache that was already sent can&apos;t be re-run in place;
          <em> Run this window again</em> opens New run for just that window. The earlier job stays openable and exportable.
        </p>


        <h2>AI assistant and automation</h2>
        <p>
          <strong>Ask Billy</strong> (in the navigation) can use everything in the app from a prompt. It can:
        </p>
        <ul>
          <li>list and explain runs, and read their reports, chunk queries, single chunks, logs and Validation checks;</li>
          <li>plan a run with an estimate and the recommended chunk size, then start it, or run an earlier run again;</li>
          <li>
            pause, resume, resize, retry or stop a run, re-run chosen chunks (the card says when that sends duplicates), refresh counts, clean
            up a finished run&apos;s Stream Routes, and deliver a Lake cache (or redeliver only its failed batches);
          </li>
          <li>list Search history (this app&apos;s searches or everyone&apos;s), open a job and page through its results, run a quick read-only search, and cancel a job;</li>
          <li>
            search the app&apos;s logs, check its health, and sum up what happened while you were away. When you open Ask Billy after 30 minutes
            or more, it offers <strong>What happened since your last visit</strong>.
          </li>
          <li>size and create Lakehouse engines;</li>
          <li>create, change, or turn schedules and settings on and off.</li>
        </ul>
        <ul>
          <li>Billy looks things up on his own, several at once when he needs to. His answer appears as he writes it.</li>
          <li>
            Anything that changes something is shown as a card with exactly what will happen. It runs only when you choose{' '}
            <strong>Approve</strong>, and it runs exactly what the card shows. If Billy changes anything, a new card appears. Billy can&apos;t
            approve his own change, and text inside runs, logs or search results can&apos;t make him.
          </li>
          <li>Billy knows the page you&apos;re on: the run and tab you have open, or your New run draft.</li>
          <li>Each lookup and each finished change has <strong>Open</strong> links to the run, Schedules, Templates or Settings.</li>
          <li>
            For one message Billy takes up to 12 steps, then the app stops and asks you to say &quot;go on&quot;. Writing a new message
            while a card is open leaves that change undone.
          </li>
          <li>
            Billy uses Cribl&apos;s native tool calling. Where Cribl refuses it, the app switches on its own to the older way, where Billy
            asks for tools in his text.
          </li>
          <li>Billy cannot delete runs, datasets, caches or schedules, or change Usage Group limits; those stay on their own pages.</li>
        </ul>
        <h3>Claude, Cursor and other AI clients</h3>
        <p>
          The same tools are available to AI clients outside Cribl through the app&apos;s agent endpoint,{' '}
          <code>/api/v1/a/search-splitter/endpoints/agent</code>.
        </p>
        <ul>
          <li><code>GET</code> lists the tools in MCP shape.</li>
          <li><code>POST {'{"tool": "...", "args": {...}}'}</code> runs one.</li>
          <li>Changes return <code>needs_confirmation</code> first and run only when called again with <code>confirm: true</code>.</li>
        </ul>
        <p>
          Install the Search Splitter skill in your AI client, for example in <code>~/.claude/skills/search-splitter/SKILL.md</code> for Claude
          Code. It tells the client how to authenticate with a Cribl API token, which tools exist, and to ask you before every change. It works
          alongside the Cribl MCP server, which the client can use to explore data first.
        </p>
        <p>
          <Button size="sm" variant="secondary" onClick={() => void copySkill()}>Copy the skill</Button>{' '}
          <Button size="sm" variant="tertiary" onClick={downloadSkill}>Download SKILL.md</Button>
        </p>

        <h3>Lakehouse engine sizing</h3>
        <p>
          An engine&apos;s size is the raw data it takes in per day, from Nano (75 GB) to 2X-Large (9.6 TB). A backfill or migration counts as
          ingest while it runs, on top of any data that keeps arriving. The app spreads the run&apos;s estimated data over its expected duration
          and recommends the smallest size with 25% headroom. Loads shorter than 6 hours are averaged over 6 hours, on the assumption that an engine evens out a short burst. When New run creates an engine, and under <strong>Datasets → New engine</strong>,
          the sizing guide shows every size and the recommendation. Fewer parallel searches at a time spreads a big migration out, so it fits a smaller
          engine. Engines are billed by size plus storage until you delete them in Cribl Search; the app never deletes or resizes them.
        </p>

        <h2>Settings reference</h2>
        <ul>
          <li><strong>Server status check interval.</strong> Seconds between checks inside each one-minute engine tick. Lower is faster but uses more of the app&apos;s API budget.</li>
          <li><strong>Parallel searches at a time (default and maximum).</strong> How many chunk searches one run keeps going. Each run has its own; several runs add up.</li>
          <li><strong>Automatic retries per chunk.</strong> How many times a failed chunk is tried again, with a growing delay.</li>
          <li><strong>Cancel a chunk after.</strong> Minutes before a chunk search that hasn&apos;t finished is canceled (60 by default, up to 24 hours).</li>
          <li><strong>Row limit to watch for.</strong> A chunk returning at least this many rows may be incomplete. New runs use the Usage Group&apos;s results limit when Cribl reports one.</li>
          <li><strong>Maximum chunks per run.</strong> A guard against plans with too many searches.</li>
          <li><strong>Time zone.</strong> Local or UTC for new runs.</li>
          <li><strong>Default Worker Group.</strong> Where Direct to Stream sends, and the first Stream destination of a new Lake cache run, unless you choose another.</li>
          <li><strong>Lake ID, dataset retention and operator.</strong> Where Lake caches are created, how long Lake keeps them as a safety net, and the operator that saves results (<code>{'{dataset}'}</code> is replaced with the cache name).</li>
        </ul>

        <h2>Permissions</h2>
        <p>
          The app&apos;s policies list every Cribl API path it uses; an admin approves them when installing. Runs search as the app,
          not as you, so a run can only do what those policies allow. Exports and sends also need Search runtime permissions
          (export to Lake or Search, send to a Worker Group or URL). Creating a Lakehouse engine or dataset, deleting datasets and
          Dataset Intelligence each need their own grants. Routing to Stream Destinations reads each group&apos;s Sources, Destinations, the list of Pipelines,
          Routes, Git status and the files changed since its deployed version. It writes only the app&apos;s own objects (<code>search_splitter_*</code>): the
          run&apos;s Route, its Output Router and Cribl Lake Destinations, plus a new Lake dataset when you name one and the Cribl HTTP Source when you
          asked to turn it on. It commits and deploys only when you press <em>Commit and deploy</em> after reviewing the diff, with grants for <code>version/diff</code>, <code>version/commit</code> and the group deploy; the engine never calls them. Cribl policies can&apos;t limit a grant to an id prefix, so the Destinations grant covers the whole
          group; the app&apos;s code refuses to change any Destination it didn&apos;t create. Alerts to notification targets need the grants to list and create notification
          targets and to create saved searches and their notifications. If one is missing, the chunk or step fails and its error
          names the grant.
          Lakehouse engine sizes are {ENGINE_SIZES.join(', ')}; engines are billed by size until you delete them.
        </p>

        <h2>Common questions</h2>
        <h3>Can I run more than one run at once?</h3>
        <p>
          Yes. Start another run while one is going and both run side by side, each with its own parallel searches at a time. If Cribl Search
          limits new searches, chunks wait and try again (they show Throttled) without using up a retry.
        </p>
        <h3>Can I pause a run?</h3>
        <p>
          Yes. Choose <em>Pause</em> on the run. Chunks already running finish; no new ones start until you choose <em>Resume</em>.
          Nothing is canceled, so nothing is written twice.
        </p>
        <h3>Can I send several datasets to one destination?</h3>
        <p>Yes. Pick them all in the Datasets field of New run. One run reads them together and sends everything to the same place.</p>
        <h3>Can I have more than one schedule?</h3>
        <p>Yes, as many as you need, each with its own query, datasets, destination and cadence. They are listed on the Schedules page.</p>
        <h3>Why don&apos;t my run&apos;s searches show in Cribl Search History?</h3>
        <p>
          Runs search as the app, so History lists their jobs under All History (not My History), with the user
          <code> search-splitter</code> and the display name &quot;unknown&quot;. Cribl takes both from the token that starts the search,
          and the app can&apos;t change them there. The app&apos;s Search jobs page and Export results show the person who created the run as the Owner, and Started from names the run; a job whose run was deleted shows <em>This app (server-side)</em>.
        </p>
        <h3>Why does Open in Cribl Search open a new tab?</h3>
        <p>Cribl&apos;s pages refuse to be shown inside another page, so jobs open in the app&apos;s job viewer, and the Cribl page opens in a new tab.</p>
        <h3>Why can&apos;t a run start?</h3>
        <p>
          Runs need the server-side engine (Cribl 4.20 or later with backend functions). If it isn&apos;t available, a banner says why and
          New run won&apos;t start. Check again from Settings.
        </p>
        <h3>Why do export chunks show only 2 events in a search job?</h3>
        <p>With tee off, an export job holds only its write statistics. Leave <em>Keep the results in Cribl Search history</em> on to see the events.</p>

        <h2>Data stored by the app</h2>
        <p>
          Settings, runs (query, windows, chunk status, activity log), schedules, queued commands and each run&apos;s latest Diagnose slowness result are kept in the app's KV store. Search results
          are never stored by the app. Deleting a run removes it from the app only.
         Whether each user has seen the Welcome page, and whether they want it at every start, is kept under their Cribl user ID.
        </p>
      </Prose>
      </div>
      <div className="span-3 doc-toc">
        <TableOfContents contentRef={article} />
      </div>
      </div>
    </>
  );
}
