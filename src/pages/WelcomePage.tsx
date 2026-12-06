import { Breadcrumb, Breadcrumbs, Button, ButtonLink, Card, Checkbox, PageHeader, Text } from '@capra/core';
import { Copilot, Lightbulb, Plus } from '@capra/icons';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import ArchitectureDiagram from '../components/ArchitectureDiagram';
import { useTour } from '../components/Tour';
import { store } from '../lib/clients';
import { WELCOME_LEAD, WELCOME_STEPS, WELCOME_WHY } from '../lib/welcome';
import { currentUserKey } from '../lib/env';
import { showWelcomeOnStart, type UserPrefs } from '../../shared/store';

async function readPrefs(): Promise<{ user: string; prefs: UserPrefs }> {
  const user = await currentUserKey();
  return { user, prefs: await store.userPrefs(user).catch(() => ({})) };
}

/**
 * Opens the welcome page the first time a user starts the app, and on every start after that if they
 * ticked "Show this page when the app starts". Saved per Cribl user in the KV store (prefs/<user>),
 * never in the browser. Only redirects from the Runs page, so links into a run or a page still open.
 */
export function useWelcomeOnStart() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const first = useRef(pathname);
  useEffect(() => {
    if (first.current !== '/') return;
    const path = first.current;
    let live = true;
    void readPrefs()
      .then(({ prefs }) => {
        if (live && showWelcomeOnStart(prefs, path)) navigate('/welcome', { replace: true });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [navigate]);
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
            <h1 id="welcome-title" className="welcome-title">Search a year of data in one run, without the timeouts.</h1>
            <Text FORCE__className="welcome-lead">{WELCOME_LEAD}</Text>
            <div className="row">
              <ButtonLink href="/runs/new" variant="primary" leadingIcon={Plus}>Start a run</ButtonLink>
              <Button variant="secondary" leadingIcon={Copilot} onClick={onAsk}>Ask Billy how</Button>
              <Button variant="tertiary" leadingIcon={Lightbulb} onClick={openTour}>Take the one-minute tour</Button>
            </div>
          </div>
        </section>

        <div className="span-12"><Card>
          <Card.Header>
            <Card.Title>How it works</Card.Title>
            <Card.Description>One large search in, many small verified searches out, delivered where you choose.</Card.Description>
          </Card.Header>
          <Card.Content>
            <div className="stack-lg">
              <ArchitectureDiagram />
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
