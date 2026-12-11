import { Button, Modal, Progress, Text } from '@capra/core';
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';

interface TourStep {
  title: string;
  body: string[];
  /** Page the step describes; "Show me" opens it after the tour closes. */
  to?: string;
}

export const TOUR_STEPS: TourStep[] = [
  {
    title: 'Welcome to Search Splitter',
    body: [
      'Search Splitter runs one KQL query over a long time range as many smaller searches, called chunks. Each chunk stays under the row limit, so nothing is cut off, and chunks sit back to back with no gaps or overlaps.',
      'This tour takes about a minute. You can open it again from Tour in the menu, Welcome explains what the app is for, and every page has Help and small ? tips.',
    ],
  },
  {
    title: 'Runs: everything in one place',
    to: '/',
    body: [
      'The Runs page shows what is running, what needs attention, what is ready to send and how many events have moved.',
      'Start from a goal (for example, backfill to Stream or migrate to Lakehouse), or migrate from another tool (Splunk, Exabeam, Datadog, Elastic and more), to open New run with the delivery already chosen; New run explains what that delivery does, why to pick it and what it leaves behind. Select runs to delete them, or open one to follow it.',
    ],
  },
  {
    title: 'New run, step by step',
    to: '/runs/new',
    body: [
      'New run walks through four steps: Data, Chunks and timing, Delivery and checks, and Notify and review. Once you pick a goal it folds to one line with Change, and so does the delivery it chose. Show diagram, below the step, draws your run with your dates and destinations and plays it as an animation; it fills in as you go (steps you haven\'t reached are dashed, Not chosen yet), and click any box to jump to its step. Start from a goal, or Migrate from another tool, then pick the tool on the next step: Splunk, Exabeam, Grafana, Elastic, Datadog, Databricks, Cortex XSIAM or any API; you connect once and the app sets up the Cribl side. All on one page, at the top right, shows every setting at once.',
      'In the Data step, write the KQL query, or pick one or more datasets and the app sets dataset="…" for you. Pick several to send all their events to the same destination in one run. Open Fields to choose which fields to keep with | project.',
      'Query tips suggest faster syntax with one-click fixes, Ask Billy writes a query from plain English, and Test query checks the results over the window you pick in Test over: the run\'s time range by default, which comes first in step 1, above the query, and shows as one line in step 2 (End takes now). Migrating, the Search box\'s Simple tab takes the tool\'s own query, such as Splunk SPL; Advanced shows the KQL built around it. For a Generic HTTP API dataset, the app reads its provider and adds the API\'s time arguments as {{earliest}} and {{latest}} (Undo takes them out): every search fills in its own window.',
    ],
  },
  {
    title: 'Time range and chunks: Easy or Expert',
    to: '/runs/new',
    body: [
      'Set the start and end (they start on the hour), or use a quick range. Recommended chunks is on by default: the app measures the data (sampling long ranges, so even a year costs a few small searches) and picks a chunk size where each search takes about 10 minutes and stays clear of the row limit and timeout.',
      'Easy mode, the default, stops there: it shows one line with what it chose and How the app chose this, each limit it checked (the results limit, an API\'s most events per request, the size of a retry, search time), with Set the size on the one that decided.',
      'Expert, at the top right of New run (or in Settings), shows every setting: Safer, Balanced or Faster, a table of smaller and larger sizes, sizing by events per search, parallel searches, retries and limits. Use Smaller chunks, Larger chunks or Use to pick another; Use recommended chunks goes back.',
    ],
  },
  {
    title: 'Delivery: where the events go',
    to: '/runs/new',
    body: [
      'Direct to Stream sends each chunk to a Worker Group. Lake cache saves everything first and sends once you confirm. Export writes to a Lake or Lakehouse (Search) dataset you keep. Search only leaves the results in Cribl Search.',
      'For Stream, Route to Destinations uses a reusable Route by default (one commit and deploy the first time, none after), or a Route just for this run; either sends only the app\'s events, through passthru or a Pipeline you pick, to the Destinations or Cribl Lake datasets you pick. Start lists exactly what changes in each Worker Group. The run holds until its changes are committed and deployed: press Review, commit and deploy on the run page (it shows the exact files and diff and commits only the app\'s files) or do it in Stream. Then it starts by itself. A Route just for this run is taken out when the run ends, and you commit and deploy once more.',
      'Exports and sends keep their results in Cribl Search history (tee=true) by default. New Lake datasets are type v2 unless you choose v1. For big exports a Recommended approach card explains when Direct to Stream would be faster; nothing changes unless you choose it.',
    ],
  },
  {
    title: 'Runs execute on Cribl',
    body: [
      'A server-side engine runs every run on Cribl with the app\'s approved permissions. Close the browser and the run keeps going. You can run several at once; each keeps its own parallel searches at a time.',
      'Because the app starts the searches, Cribl Search History lists them under All History with the user search-splitter.',
    ],
  },
  {
    title: 'Following a run',
    body: [
      'Run status, at the top, shows the whole run on one screen: one line saying what is happening and what to do next (with its button, such as Deliver when the cache is ready), the progress, events, time and engine, and one tile per stage (Pick the data, Plan the chunks, Run the searches, Validate, Deliver, Notify, plus Stream and the latest activity). Slow steps such as counting the source show a progress bar and the time left. Click a tile for its detail. The timeline and the tab you open come next, so they are on screen without scrolling; How the data is moving, at the bottom, draws the same run as a live diagram, and its Notify box lists each alert target and what it gets. The timeline shows every chunk, so failures stand out. The Chunks tab has each chunk\'s status, events and search job. Results searches what the run wrote, Validation checks coverage and counts, and Activity has the log.',
      'Pause lets running chunks finish and starts no more until you Resume. Stop cancels running searches; if a run still hasn\'t stopped a minute later, Force stop ends it. Retry unfinished runs the failed or stopped chunks again and keeps the finished ones. Run again copies the settings to a new run. If a run is slow, Diagnose slowness in its … menu tells you whether reading or delivering the data is the slow part.',
    ],
  },
  {
    title: 'Schedules: runs that start themselves',
    to: '/schedules',
    body: [
      'In New run, choose Schedule… to start the run later, or repeat it every few hours, days or weeks. Each repeat covers the period that just ended, so the destination gets every event once.',
      'The Schedules page lists them all. Turn one off or on, open it in New run, or delete it; the runs it started stay. Continue from the last good chunk makes the next run cover what a failed run missed.',
    ],
  },
  {
    title: 'Templates, Health and Logs',
    to: '/templates',
    body: [
      'Save as template, in New run or a run\'s … menu, keeps every setting under a name. New run lists them under Start from a template; Manage templates exports and imports them as JSON.',
      'Health shows whether the server-side engine is working, its errors by area, and what each waiting run is waiting for. Jobs and logs has two tabs: Logs shows every search the app started, its errors and its alert notifications, and nothing else.',
    ],
  },
  {
    title: 'Datasets, search jobs and caches',
    to: '/explore',
    body: [
      'Datasets lists every Search dataset you can read: see its fields, build a summary, search it, set up Dataset Intelligence, migrate it to Lakehouse, re-partition a day-partitioned source (such as Amazon Security Lake) by hour, or delete one you made.',
      'Jobs and logs, Search jobs tab, lists the searches you started in the app. Cleanup gathers what the app may leave behind: its Stream Routes and Lake Destinations (delete left-over ones, then commit and deploy), the Lake datasets it created (with a link to delete each in Datasets), cache datasets, alert searches, and Sources a run turned on.',
    ],
  },
  {
    title: 'Help is always close',
    to: '/docs',
    body: [
      'Point at any ? to see what an area does. Preview mode, in the menu, lets you try everything with made-up data: nothing runs in Cribl or Splunk. Help, in the menu, explains every feature, setting and permission, with answers to common questions.',
      'Settings holds the defaults for new runs: parallel searches at a time, retries, the row limit, the time zone, the Worker Group and the Lake cache.',
    ],
  },
];

interface TourState {
  open: () => void;
}

const TourCtx = createContext<TourState>({ open: () => undefined });

export const useTour = () => useContext(TourCtx);

/**
 * The one-minute tour. It opens from Take the tour on the welcome page (which is what a user sees the
 * first time they start the app) and from Tour in the menu.
 */
export function TourProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [isOpen, setOpen] = useState(false);
  const [step, setStep] = useState(0);

  const open = useCallback(() => {
    setStep(0);
    setOpen(true);
  }, []);

  const close = useCallback(
    (goTo?: string) => {
      setOpen(false);
      if (goTo) navigate(goTo);
    },
    [navigate],
  );

  const s = TOUR_STEPS[step];
  const last = step === TOUR_STEPS.length - 1;

  return (
    <TourCtx.Provider value={{ open }}>
      {children}
      <Modal
        isOpen={isOpen}
        size="md"
        title={s.title}
        onIsOpenChange={(o) => !o && close()}
        onClose={() => close()}
        footer={
          <Modal.FooterActions>
              {step > 0 ? (
                <Button variant="secondary" onClick={() => setStep(step - 1)}>Back</Button>
              ) : (
                <Button variant="tertiary" onClick={() => close()}>Skip tour</Button>
              )}
              {s.to && <Button variant="secondary" onClick={() => close(s.to)}>Show me</Button>}
              {last ? (
                <Button variant="primary" onClick={() => close()}>Finish</Button>
              ) : (
                <Button variant="primary" onClick={() => setStep(step + 1)}>Next</Button>
              )}
          </Modal.FooterActions>
        }
      >
        <div className="stack-md">
          <Progress aria-label="Tour progress" value={((step + 1) / TOUR_STEPS.length) * 100} />
          <Text variant="body-sm-normal" color="subtle">{`Step ${step + 1} of ${TOUR_STEPS.length}`}</Text>
          {s.body.map((p) => <Text key={p}>{p}</Text>)}
        </div>
      </Modal>
    </TourCtx.Provider>
  );
}
