import { Alert, Breadcrumb, Breadcrumbs, Button, Card, Drawer, EmptyState, IconButton, Link, PageHeader, Pill, Spinner, Table, Text, defineColumns } from '@capra/core';
import { Reload } from '@capra/icons';
import { useCallback, useEffect, useState } from 'react';
import { explainApiError, HEALTH_KEY, type ApiError, type EndpointClass, type EndpointStats, type EngineHealth } from '../../shared/health';
import HelpTip from '../components/HelpTip';
import { store } from '../lib/clients';
import { fmtNum } from '../lib/format';
import { useAppState } from '../lib/hooks';

const CLASS_LABEL: Record<EndpointClass, string> = {
  search: 'Search jobs',
  stream: 'Stream (Routes, Destinations, Git status)',
  lake: 'Cribl Lake',
  lakehouse: 'Lakehouse engines and Search datasets',
  kv: "The app's KV store",
  alerts: 'Notification targets and saved searches',
  ai: 'Copilot and Dataset Intelligence',
  other: 'Other',
};

type Row = { id: EndpointClass; area: string; calls: number; errors: number; throttled: number; last: string; s: EndpointStats };

/** The errors to show for an area: the recent list, or (health written before 1.3.12) just the last one. */
function errorsOf(s: EndpointStats): ApiError[] {
  return s.recent?.length ? s.recent : s.last ? [{ ...s.last, method: '' }] : [];
}

const ago = (ms: number, now: number) => {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 90 ? `${s} seconds ago` : s < 5400 ? `${Math.round(s / 60)} minutes ago` : `${Math.round(s / 3600)} hours ago`;
};
const utc = (ms: number) => `${new Date(ms).toISOString().replace('T', ' ').slice(0, 19)} UTC`;

/**
 * Health: is the server-side engine alive, how did Cribl's API answer its last busy tick, and which
 * runs are waiting on something outside the app. Read-only; written by backend/engine.ts.
 */
export default function HealthPage() {
  const { backend, recheckBackend } = useAppState();
  const [health, setHealth] = useState<EngineHealth | null>();
  const [error, setError] = useState<string>();
  const [now, setNow] = useState(() => Date.now());
  const [open, setOpen] = useState<Row>();

  const load = useCallback(async () => {
    setError(undefined);
    try {
      setHealth((await store.kv.get<EngineHealth>(HEALTH_KEY)) ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setNow(Date.now());
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);

  const rows: Row[] = Object.entries(health?.api ?? {})
    .map(([id, s]) => ({ id: id as EndpointClass, area: CLASS_LABEL[id as EndpointClass] ?? id, calls: s.calls, errors: s.errors, throttled: s.throttled, last: s.last ? `HTTP ${s.last.status || 'network error'} on ${s.last.path}, ${ago(s.last.at, now)}${explainApiError({ ...s.last, method: s.recent?.[0]?.method ?? '' }).expected ? ' (expected)' : ''}` : '—', s }))
    .sort((a, b) => b.errors - a.errors || b.calls - a.calls);
  const columns = defineColumns<Row>([
    { id: 'area', label: 'Cribl API', allowsHiding: false },
    { id: 'calls', label: 'Calls', render: (v) => fmtNum(Number(v)) },
    {
      id: 'errors',
      label: 'Errors',
      render: (v, r) => {
        if (!Number(v)) return '0';
        const list = errorsOf(r.s);
        const real = list.filter((e) => !explainApiError(e).expected).length;
        const label = real ? `${fmtNum(Number(v))}${real < list.length ? `, ${fmtNum(list.length - real)} expected` : ''}` : `${fmtNum(Number(v))} expected`;
        return (
          <Button size="sm" variant="tertiary" appearance={real ? 'danger' : undefined} onClick={() => setOpen(r)} aria-label={`Show the ${r.area} errors`}>
            {`${label} · Details`}
          </Button>
        );
      },
    },
    { id: 'throttled', label: 'Throttled (429/503)', render: (v) => (Number(v) ? <Pill appearance="warning" variant="muted" inline>{fmtNum(Number(v))}</Pill> : '0') },
    { id: 'last', label: 'Last error' },
  ]);
  const stale = health && now - health.at > 10 * 60_000;

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb>Health</Breadcrumb></Breadcrumbs>}
        actions={
          <div className="row-tight">
            <HelpTip placement="bottom" label="Health" text="What the server-side engine did on its last minute with work to do: Cribl API calls by area, errors and throttling, and runs waiting on something outside the app. Idle minutes are not recorded, to keep them to one API call." />
            <Link href="/logs?errors=1">Warnings and errors in Logs</Link>
            <IconButton icon={Reload} aria-label="Refresh" variant="tertiary" onClick={() => { recheckBackend(); void load(); }} />
          </div>
        }
      />
      <div className="content">
        <div className="span-4">
          <Card>
            <Card.Header><Text variant="body-md-semibold">Server-side engine</Text></Card.Header>
            <Card.Content>
              <div className="stack-xs">
                {backend === undefined ? <Spinner title="Checking the engine" /> : backend.available
                  ? <Pill appearance="success" variant="muted" inline>Reachable</Pill>
                  : <Pill appearance="danger" variant="muted" inline>Not reachable</Pill>}
                <Text variant="body-sm-normal" color="subtle">
                  {backend && !backend.available ? backend.reason : 'Cribl runs it every minute; runs keep going with the browser closed.'}
                </Text>
              </div>
            </Card.Content>
          </Card>
        </div>
        <div className="span-4">
          <Card>
            <Card.Header><Text variant="body-md-semibold">Last busy minute</Text></Card.Header>
            <Card.Content>
              <div className="stack-xs">
                <Text variant="heading-sm">{health ? ago(health.at, now) : '—'}</Text>
                <Text variant="body-sm-normal" color="subtle">
                  {health ? `${utc(health.at)}: drove ${fmtNum(health.tick.driven)} runs in ${fmtNum(health.tick.passes)} passes, ${fmtNum(health.tick.calls)} API calls, ${(health.tick.ms / 1000).toFixed(1)} s.` : 'No run has been driven by the server-side engine yet.'}
                </Text>
              </div>
            </Card.Content>
          </Card>
        </div>
        <div className="span-4">
          <Card>
            <Card.Header><Text variant="body-md-semibold">Waiting on something</Text></Card.Header>
            <Card.Content>
              <div className="stack-xs">
                <Text variant="heading-sm">{health ? fmtNum(health.waiting.length) : '—'}</Text>
                <Text variant="body-sm-normal" color="subtle">Runs on hold until you commit and deploy in Stream, waiting for another run, or slowed by Cribl&apos;s throttling.</Text>
              </div>
            </Card.Content>
          </Card>
        </div>
        {error && <div className="span-12"><Alert appearance="danger" title="Could not read the health record">{error}</Alert></div>}
        {stale && <div className="span-12"><Alert appearance="info" layout="inline">The last busy minute was a while ago. That is normal when no runs are going; start a run and this page fills in within a minute.</Alert></div>}
        {health === undefined && !error ? (
          <div className="span-12"><Spinner title="Loading health" /></div>
        ) : health === null ? (
          <div className="span-12">
            <EmptyState illustration="EmptyFolder" title="Nothing recorded yet" description="The server-side engine records its health on each minute it drives a run. Start a run that runs on Cribl, and this page fills in." />
          </div>
        ) : health ? (
          <>
            {health.waiting.length > 0 && (
              <div className="span-12">
                <Card>
                  <Card.Header><Text variant="body-md-semibold">Runs waiting</Text></Card.Header>
                  <Card.Content>
                    <div className="stack-sm">
                      {health.waiting.map((w) => (
                        <div key={w.id} className="stack-xs">
                          <Link href={`/runs/${w.id}`}>{w.name}</Link>
                          <Text variant="body-sm-normal" color="subtle">{w.why}</Text>
                        </div>
                      ))}
                    </div>
                  </Card.Content>
                </Card>
              </div>
            )}
            <div className="span-12">
              <Table aria-label="Cribl API calls by area" columns={columns} items={rows} visibleColumns={['area', 'calls', 'errors', 'throttled', 'last']} density="compact" />
            </div>
            <div className="span-12">
              <Card>
                <Card.Header><Text variant="body-md-semibold">Recent engine errors</Text></Card.Header>
                <Card.Content>
                  {health.errors.length ? (
                    <div className="stack-xs">
                      {health.errors.map((e, i) => (
                        <div key={`${e.at}-${i}`} className="row-between">
                          <Text variant="body-sm-normal">{`${utc(e.at)}: ${e.message}`}</Text>
                          <Link href={`/logs?errors=1&q=${encodeURIComponent(e.message.slice(0, 60))}`}>In Logs</Link>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <Text variant="body-sm-normal" color="subtle">None recorded.</Text>
                  )}
                </Card.Content>
              </Card>
            </div>
          </>
        ) : null}
        <Drawer isOpen={!!open} onClose={() => setOpen(undefined)} width={720} mode="overlay" title={open ? `${open.area}: errors` : ''}>
          {open && (
            <div className="stack-md">
              <Text variant="body-sm-normal" color="subtle">
                {`${fmtNum(open.errors)} of ${fmtNum(open.calls)} calls failed on the engine's last busy minute${health ? ` (${utc(health.at)})` : ''}. The newest ${errorsOf(open.s).length === 1 ? 'one is' : `${errorsOf(open.s).length} are`} below, with what each means. Expected ones are handled by the app and need nothing from you.`}
              </Text>
              {errorsOf(open.s).map((e, i) => {
                const x = explainApiError(e);
                return (
                  <div key={`${e.at}-${i}`} className="health-error">
                    <div className="row-between">
                      <Text variant="body-sm-semibold">{`HTTP ${e.status || 'network error'}${e.method ? ` · ${e.method}` : ''} ${e.path}`}</Text>
                      <Pill variant="muted" inline appearance={x.expected ? 'default' : 'danger'}>{x.expected ? 'Expected' : 'Needs a look'}</Pill>
                    </div>
                    <Text variant="body-xs-normal" color="subtle">{`${utc(e.at)} (${ago(e.at, now)})`}</Text>
                    <Text variant="body-sm-normal">{x.meaning}</Text>
                    {e.message && <Text variant="body-sm-normal" color="subtle">{`Cribl said: ${e.message}`}</Text>}
                  </div>
                );
              })}
              <Link href="/logs?errors=1">All warnings and errors in Logs</Link>
            </div>
          )}
        </Drawer>
        <div className="span-12">
          <Text variant="body-sm-normal" color="subtle">
            {'The app\u2019s alert saved searches, its Stream Routes and Lake Destinations, and the datasets it created are on the '}
            <Link href="/cleanup/alerts">Cleanup page</Link>.
          </Text>
        </div>
      </div>
    </>
  );
}
