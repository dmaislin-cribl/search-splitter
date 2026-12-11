// Copy for the welcome page (src/pages/WelcomePage.tsx): what the app does and why it matters.
// Plain data so tests can read it without a browser.

/** The one-paragraph answer to "what does this app do?", shown first on the page. */
export const WELCOME_TITLE = 'Search any amount of data, over any time range, and deliver all of it.';

export const WELCOME_LEAD =
  'Backfilling a new tool, migrating to Cribl Lake or off Splunk, Exabeam, Datadog, Elastic and other tools, answering an audit or rebuilding a SIEM after an outage can mean searching months or years of data, often terabytes or petabytes spread across Lake, Lakehouse, S3 and other federated sources. One search that big runs for hours, hits row limits and can time out before it returns. Search Splitter turns it into many small searches that each finish quickly. You choose how to split it: by time window (minutes, hours, days or weeks) or by how many results each search should return, or let it measure the data and recommend a size. It runs them in parallel on Cribl, now or on a schedule, retries and re-splits what fails, checks every count, and delivers the results to Cribl Stream, Cribl Lake, Lakehouse or up to five destinations at once.';

export const WELCOME_WHY: Array<{ title: string; body: string }> = [
  {
    title: 'Finishes what one big search cannot',
    body: 'Each chunk is small enough to finish quickly and stay under the row limit. Chunks sit back to back, so nothing is missed and nothing is read twice. Size them by time window, or by how many results each should return.',
  },
  {
    title: 'Runs on its own',
    body: 'Chunks run several at a time, failures are retried, and runs can start on a schedule or from a saved template. Everything runs on Cribl, so closing the browser does not stop a run. It finds how many parallel searches at a time actually move the most data, restarts searches that stall, and recommends a faster approach (with the reasons) when an export is big. When it finishes, a Cribl notification target (System Messages, Slack, email, PagerDuty, a webhook) gets a short summary of the run a minute or two later, and Logs shows every search it ran and every alert it sent.',
  },
  {
    title: 'Proves the data arrived',
    body: 'Every chunk\'s count is checked. Stage the results in a Lake cache first, compare its totals with the source, then deliver once to up to five destinations in any mix. Several datasets can go into one run. Recount later to see which windows gained events that arrived late.',
  },
];

export const WELCOME_STEPS: Array<{ title: string; body: string }> = [
  { title: 'Pick the data', body: 'Start from a goal, or write one query over one or more datasets: Lake, Lakehouse, S3, a Generic HTTP API (the app passes each chunk\'s time range to the API) or any federated source Cribl Search can read. To migrate, pick the tool: Splunk (Cloud or Enterprise, or archived buckets on S3), Exabeam, Grafana (Loki, Prometheus, Tempo), Elastic, Datadog, Databricks, Cortex XSIAM, or any API (New Relic, Sentinel, LogScale, OpenSearch, Graylog, Jaeger, or your own endpoint). Connect once and the app sets up the Cribl side (the sign-in stays in Cribl\'s provider); then type the search in the tool\'s own language, such as SPL.' },
  { title: 'Plan the chunks', body: 'In Easy mode, the default, the app measures the data, picks the chunks and says why: the results limit, an API\'s most events per call, the size of a retry or the search time. Expert mode lets you set a time window or a target number of results yourself.' },
  { title: 'Run the searches', body: 'Chunks run in parallel on Cribl Search, now or on a schedule, with retries, pause, resume and resize.' },
  { title: 'Validate', body: 'Optionally collect everything in a temporary Lake cache and compare its totals with the source before anything is delivered.' },
  { title: 'Deliver and notify', body: 'Send to Stream, export to Lake or Lakehouse, or deliver the cache to several destinations. A source partitioned only by day, such as Amazon Security Lake, can be rewritten by hour, each event under its own time, so later searches read less. A notification goes out when the run ends.' },
];
