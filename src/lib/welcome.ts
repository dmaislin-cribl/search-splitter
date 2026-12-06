// Copy for the welcome page (src/pages/WelcomePage.tsx): what the app does and why it matters.
// Plain data so tests can read it without a browser.

/** The one-paragraph answer to "what does this app do?", shown first on the page. */
export const WELCOME_LEAD =
  'Teams want to search a year or more of data, often petabytes spread across federated sources, and send the results wherever they choose. A single search that size runs for hours and can time out before it returns. Search Splitter splits it into many small searches (a year becomes 365 one-day searches), runs them on Cribl, and delivers every result to Cribl Stream, a Cribl Lake dataset or a Lakehouse dataset.';

export const WELCOME_WHY: Array<{ title: string; body: string }> = [
  {
    title: 'Finishes what one big search cannot',
    body: 'Each chunk is small enough to finish quickly and stay under the row limit. Chunks sit back to back, so nothing is missed and nothing is read twice. Size them by time window, or by how many results each should return.',
  },
  {
    title: 'Runs on its own',
    body: 'Chunks run several at a time, failures are retried, and runs can start on a schedule. Everything runs on Cribl, so closing the browser does not stop a run. It finds how many chunks at a time actually move the most data, restarts searches that stall, and recommends a faster approach (with the reasons) when an export is big. When it finishes, a Cribl notification target (Slack, email, PagerDuty, a webhook) is told.',
  },
  {
    title: 'Proves the data arrived',
    body: 'Every chunk\'s count is checked. Stage the results in a Lake cache first, compare its totals with the source, then deliver once to up to five destinations in any mix. Several datasets can go into one run.',
  },
];

export const WELCOME_STEPS: Array<{ title: string; body: string }> = [
  { title: 'Pick the data', body: 'Write one query, or pick one or more datasets: Lake, Lakehouse, S3 or any federated source Cribl Search can read.' },
  { title: 'Plan the chunks', body: 'Recommended chunks measures the data and picks a size, or you set a time window or a target number of results.' },
  { title: 'Run the searches', body: 'Chunks run in parallel on Cribl Search, now or on a schedule, with retries, pause, resume and resize.' },
  { title: 'Check the counts', body: 'Optionally collect everything in a temporary Lake cache and compare its totals with the source before anything is delivered.' },
  { title: 'Deliver and notify', body: 'Send to Stream, export to Lake or Lakehouse, or deliver the cache to several destinations. A notification goes out when the run ends.' },
];
