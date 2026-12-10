import { Breadcrumb, Breadcrumbs, Button, ButtonLink, Card, Checkbox, PageHeader, Text } from '@capra/core';
import { Copilot, EyeOutlined, Lightbulb, Plus } from '@capra/icons';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import FlowDemo from '../components/flow/FlowDemo';
import { useTour } from '../components/Tour';
import { askStartPreview } from '../components/PreviewMode';
import { previewOn } from '../lib/preview';
import { store } from '../lib/clients';
import { WELCOME_LEAD, WELCOME_STEPS, WELCOME_TITLE, WELCOME_WHY } from '../lib/welcome';
import { currentUserKey } from '../lib/env';
import { startRedirect, type UserPrefs } from '../../shared/store';

/** The user's preferences. Throws if they can't be read, so nothing overwrites prefs it never saw. */
async function readPrefs(): Promise<{ user: string; prefs: UserPrefs }> {
  const user = await currentUserKey();
  return { user, prefs: await store.userPrefs(user) };
}

/** One decision per app load: later navigations (and React Router's changing navigate) never redirect. */
let decided = false;

/**
 * Where the app opens (shared/store.ts startRedirect): the welcome page the first time a user starts
 * it, New run on later starts, and the welcome page every time if they ticked "Show this page when the
 * app starts". Saved per Cribl user in the KV store (prefs/<user>), never in the browser. Decided once
 * per app load, only when it opened on its default page, and only if the user is still there when the
 * preferences arrive, so it never pulls anyone away from where they went.
 */
export function useWelcomeOnStart() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const startPath = useRef(pathname);
  const current = useRef(pathname);
  current.current = pathname;
  const nav = useRef(navigate);
  nav.current = navigate;
  useEffect(() => {
    if (decided) return;
    decided = true;
    if (startPath.current !== '/') return;
    const go = (prefs?: UserPrefs) => {
      const to = startRedirect(prefs, startPath.current, current.current);
      if (to) nav.current(to, { replace: true });
    };
    // Can't read the preference: treat the user as returning and open New run.
    void readPrefs().then(({ prefs }) => go(prefs), () => go(undefined));
  }, []);
}

export default function WelcomePage({ onAsk }: { onAsk: () => void }) {
  const { open: openTour } = useTour();
  const [atStart, setAtStart] = useState<boolean | undefined>(undefined);

  // Seeing the page once counts: it opens by itself only the first time unless the box is ticked.
  useEffect(() => {
    let live = true;
    void readPrefs()
      .then(async ({ user, prefs }) => {
        if (live) setAtStart(!!prefs.welcomeAtStart);
        if (!prefs.welcomeSeen) await store.saveUserPrefs(user, { ...prefs, welcomeSeen: true });
      })
      .catch(() => live && setAtStart(false));
    return () => {
      live = false;
    };
  }, []);

  const toggle = async (v: boolean) => {
    setAtStart(v);
    try {
      const { user, prefs } = await readPrefs();
      await store.saveUserPrefs(user, { ...prefs, welcomeSeen: true, welcomeAtStart: v });
    } catch {
      // Not saved; the page simply keeps its previous start-up behaviour.
    }
  };

  return (
    <>
      <PageHeader breadcrumbs={<Breadcrumbs><Breadcrumb>Welcome</Breadcrumb></Breadcrumbs>} />
      <div className="content">
        <section className="span-12 welcome-hero" aria-labelledby="welcome-title">
          <div className="stack-md">
            <Text variant="body-sm-semibold" color="subtle">SEARCH SPLITTER</Text>
            <h1 id="welcome-title" className="welcome-title">{WELCOME_TITLE}</h1>
            <Text FORCE__className="welcome-lead">{WELCOME_LEAD}</Text>
            <div className="row">
              <ButtonLink href="/runs/new" variant="primary" leadingIcon={Plus}>Start a run</ButtonLink>
              <Button variant="secondary" leadingIcon={Copilot} onClick={onAsk}>Ask Billy how</Button>
              <Button variant="tertiary" leadingIcon={Lightbulb} onClick={openTour}>Take the one-minute tour</Button>
              {!previewOn() && <Button variant="tertiary" leadingIcon={EyeOutlined} onClick={askStartPreview}>Try it in preview mode</Button>}
            </div>
          </div>
        </section>

        <div className="span-12"><Card>
          <Card.Header>
            <Card.Title>How it works: try it</Card.Title>
            <Card.Description>Pick a goal, the same ones New run starts from (including migrating from Splunk, Exabeam, Grafana, Elastic, Datadog, Databricks, Cortex XSIAM or any API), then datasets, a range and a chunk size, and watch an example run move the data. Click any step to see what it does. Nothing here touches your Cribl data.</Card.Description>
          </Card.Header>
          <Card.Content>
            <div className="stack-lg">
              <FlowDemo controls goals collapseKey="flow:welcome" />
              <ol className="welcome-steps">
                {WELCOME_STEPS.map((s, i) => (
                  <li key={s.title} className="stack-sm">
                    <span className="welcome-step-n" aria-hidden="true">{i + 1}</span>
                    <Text variant="body-md-semibold">{s.title}</Text>
                    <Text variant="body-sm-normal" color="subtle">{s.body}</Text>
                  </li>
                ))}
              </ol>
            </div>
          </Card.Content>
        </Card></div>

        {WELCOME_WHY.map((w) => (
          <div key={w.title} className="span-4 welcome-why"><Card>
            <Card.Header>
              <Card.Title>{w.title}</Card.Title>
            </Card.Header>
            <Card.Content>
              <Text>{w.body}</Text>
            </Card.Content>
          </Card></div>
        ))}

        <div className="span-12 row-between">
          <Checkbox disabled={atStart === undefined} checked={!!atStart} onChange={(e) => void toggle(e.target.checked)}>
            Show this page when the app starts
          </Checkbox>
          <Text variant="body-sm-normal" color="subtle">Open it again any time from Welcome in the menu. Help explains every feature in detail.</Text>
        </div>
      </div>
    </>
  );
}
