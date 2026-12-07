import { RouterProvider, Toast, VerticalNavigation } from '@capra/core';
import { ClockOutlined, Cog, Database, HomeOutlined, Lightbulb, Plus, CircleInfo, QuestionCircleOutlined, Search, Copilot, Table, MonitoringOutlined, Bookmark, FileTextOutlined } from '@capra/icons';
import { forwardRef, useState, type AnchorHTMLAttributes } from 'react';
import { Link as RouterLink, Navigate, Route, Routes, useHref, useLocation, useNavigate, type NavigateOptions } from 'react-router-dom';
import AssistantDrawer from './components/AssistantDrawer';
import ErrorBoundary from './components/ErrorBoundary';
import StreamActionBanner from './components/StreamActionBanner';
import { JobViewerProvider } from './components/JobViewer';
import { TourProvider, useTour } from './components/Tour';
import WelcomePage, { useWelcomeOnStart } from './pages/WelcomePage';
import { AppStateProvider } from './lib/hooks';
import DatasetDetailPage from './pages/DatasetDetailPage';
import CleanupPage from './pages/CleanupPage';
import ExplorePage from './pages/ExplorePage';
import DocsPage from './pages/DocsPage';
import NewRunPage from './pages/NewRunPage';
import RunDetailPage from './pages/RunDetailPage';
import RunsPage from './pages/RunsPage';
import HealthPage from './pages/HealthPage';
import LogsPage from './pages/LogsPage';
import JobsPage from './pages/JobsPage';
import SchedulesPage from './pages/SchedulesPage';
import TemplatesPage from './pages/TemplatesPage';
import SettingsPage from './pages/SettingsPage';

declare module '@capra/core' {
  interface RouterConfig {
    routerOptions: NavigateOptions;
  }
}

/**
 * Navigation items render a plain <a>, which reloads the whole iframe; inside Cribl that load
 * misses the app's files and leaves a blank frame. This routes the click through React Router.
 */
const NavLink = forwardRef<HTMLAnchorElement, AnchorHTMLAttributes<HTMLAnchorElement> & { href?: string }>(
  ({ href = '/', ...rest }, ref) => <RouterLink ref={ref} to={href} {...rest} />,
);

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Router hrefs for Capra links. Absolute URLs (links into the Cribl UI, docs) pass through as they
 * are; react-router would otherwise treat them as app paths ("/http:/host/..."). */
function useAppHref(to: string): string {
  const routed = useHref(ABSOLUTE_URL.test(to) ? '.' : to);
  return ABSOLUTE_URL.test(to) ? to : routed;
}

/** Opens the one-minute tour from the navigation. */
function TourNavItem() {
  const { open } = useTour();
  return <VerticalNavigation.Item label="Tour" icon={<Lightbulb />} onClick={open} />;
}

export default function App() {
  const navigate = useNavigate();
  const location = useLocation();
  const { pathname } = location;
  const [askOpen, setAskOpen] = useState(false);
  useWelcomeOnStart();
  const page = pathname === '/runs/new' ? 'New run' : pathname.startsWith('/runs/') ? `run ${pathname.split('/')[2]}` : pathname === '/' ? 'Runs' : pathname === '/welcome' ? 'Welcome' : pathname.slice(1).split('/')[0];
  const is = (p: string) => (p === '/' ? pathname === '/' || pathname.startsWith('/runs/') && pathname !== '/runs/new' : pathname.startsWith(p));

  return (
    <RouterProvider navigate={navigate} useHref={useAppHref}>
      <Toast.Provider />
      <AppStateProvider>
        <TourProvider>
        <div className="shell">
          <div className="shell-nav">
          <VerticalNavigation aria-label="Search Splitter navigation">
            <VerticalNavigation.ItemList>
              <VerticalNavigation.Item as={NavLink} label="Runs" icon={<HomeOutlined />} href="/" isActive={is('/')} />
              <VerticalNavigation.Item as={NavLink} label="New run" icon={<Plus />} href="/runs/new" isActive={pathname === '/runs/new'} />
              <VerticalNavigation.Item as={NavLink} label="Schedules" icon={<ClockOutlined />} href="/schedules" isActive={is('/schedules')} />
              <VerticalNavigation.Item as={NavLink} label="Templates" icon={<Bookmark />} href="/templates" isActive={is('/templates')} />
              <VerticalNavigation.Item as={NavLink} label="Datasets" icon={<Table />} href="/explore" isActive={is('/explore')} />
              <VerticalNavigation.Item as={NavLink} label="Search jobs" icon={<Search />} href="/jobs" isActive={is('/jobs')} />
              <VerticalNavigation.Item as={NavLink} label="Logs" icon={<FileTextOutlined />} href="/logs" isActive={is('/logs')} />
              <VerticalNavigation.Item as={NavLink} label="Cleanup" icon={<Database />} href="/cleanup/stream" isActive={is('/cleanup')} />
            </VerticalNavigation.ItemList>
            <VerticalNavigation.Footer>
              <VerticalNavigation.Item as={NavLink} label="Welcome" icon={<CircleInfo />} href="/welcome" isActive={is('/welcome')} />
              <VerticalNavigation.Item label="Ask Billy" icon={<Copilot />} onClick={() => setAskOpen(true)} />
              <VerticalNavigation.Item as={NavLink} label="Health" icon={<MonitoringOutlined />} href="/health" isActive={is('/health')} />
              <VerticalNavigation.Item as={NavLink} label="Settings" icon={<Cog />} href="/settings" isActive={is('/settings')} />
              <VerticalNavigation.Item as={NavLink} label="Help" icon={<QuestionCircleOutlined />} href="/docs" isActive={is('/docs')} />
              <TourNavItem />
            </VerticalNavigation.Footer>
          </VerticalNavigation>
          </div>
          <main className="main">
            <JobViewerProvider>
            <ErrorBoundary resetKey={pathname}>
            {pathname !== '/welcome' && <StreamActionBanner />}
            <Routes>
              <Route path="/" element={<RunsPage />} />
              {/* keyed by location: picking a template or "Run again" while on New run loads its settings */}
              <Route path="/runs/new" element={<NewRunPage key={location.key} />} />
              <Route path="/runs/:id/*" element={<RunDetailPage />} />
              <Route path="/datasets" element={<Navigate to="/cleanup/cache" replace />} />
              <Route path="/cleanup" element={<Navigate to="/cleanup/stream" replace />} />
              <Route path="/cleanup/:tab" element={<CleanupPage />} />
              <Route path="/explore" element={<ExplorePage />} />
              <Route path="/explore/:id/*" element={<DatasetDetailPage />} />
              <Route path="/jobs" element={<JobsPage />} />
              <Route path="/schedules" element={<SchedulesPage />} />
              <Route path="/templates" element={<TemplatesPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/health" element={<HealthPage />} />
              <Route path="/logs" element={<LogsPage />} />
              <Route path="/welcome" element={<WelcomePage onAsk={() => setAskOpen(true)} />} />
              <Route path="/docs" element={<DocsPage />} />
              <Route path="/help" element={<DocsPage />} />
              <Route path="*" element={<RunsPage />} />
            </Routes>
            </ErrorBoundary>
            </JobViewerProvider>
          </main>
          <AssistantDrawer isOpen={askOpen} onClose={() => setAskOpen(false)} page={page} />
        </div>
        </TourProvider>
      </AppStateProvider>
    </RouterProvider>
  );
}
