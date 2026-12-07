import { Alert, Button, Checkbox, Radio, RadioGroup, SelectField, Text, Toast, type Key } from '@capra/core';
import { Copy, Reload } from '@capra/icons';
import { useEffect, useState } from 'react';
import { CUSTOM_URL_GROUP, lakeOutputId, MAX_ROUTED_OUTPUTS, targetMarker } from '../../../shared/query';
import { checkCriblHttp, CRIBL_HTTP_ID, lakeDestinationsOf, lakeStagingText, MARKER_FIELD, PASSTHRU, pickableOutputs, preflightAdvice, readPreflight, routeFilter, type Preflight, type SourceCheck } from '../../../shared/streamRouting';
import type { StreamRouting } from '../../../shared/types';
import { api } from '../../lib/clients';
import { HelpHeading } from '../HelpTip';
import LakeRouteTargets from './LakeRouteTargets';

export const DEFAULT_ROUTING: StreamRouting = { mode: 'route', outputs: [], cleanup: 'remove' };

interface Props {
  group: string;
  routing: StreamRouting;
  onChange: (r: StreamRouting) => void;
  /** The run id New run will use and this target's key ('send' or the destination id), for the marker. */
  runId: string;
  targetKey: string;
  showErr: (bad: boolean) => boolean;
}

interface GroupInfo {
  check?: SourceCheck;
  outputs?: Array<{ id: string; type: string }>;
  /** Uncommitted and undeployed changes in the group; undefined if it couldn't be read. */
  preflight?: Preflight;
  /** Pipeline ids in the group; undefined if they couldn't be listed. */
  pipelines?: string[];
  error?: string;
}

const cache = new Map<string, Promise<GroupInfo>>();

/** The group's Cribl HTTP Source and Destinations, read once per group per page load (Reload re-reads). */
function loadGroup(group: string, fresh = false): Promise<GroupInfo> {
  if (fresh) cache.delete(group);
  let p = cache.get(group);
  if (!p) {
    p = Promise.all([api.streamInput(group, CRIBL_HTTP_ID), api.streamOutputs(group), readPreflight(api, group).catch(() => undefined), api.streamPipelines(group).catch(() => undefined)])
      .then(([input, outputs, preflight, pipelines]) => ({ check: checkCriblHttp(input), outputs: pickableOutputs(outputs), preflight, pipelines }))
      .catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
    cache.set(group, p);
  }
  return p;
}

/**
 * Where Stream sends what the run delivers to a Worker Group. Checks the group's Cribl HTTP Source
 * (send lands there), then either routes the events to chosen Destinations through one Route
 * (passthru or a chosen Pipeline) the run adds and later removes, or leaves Stream to the user and shows the filter to use.
 */
export default function StreamTargetPanel({ group, routing, onChange, runId, targetKey, showErr }: Props) {
  const custom = group === CUSTOM_URL_GROUP;
  const [info, setInfo] = useState<GroupInfo>();
  const [gen, setGen] = useState(0);

  useEffect(() => {
    if (custom) return;
    let live = true;
    setInfo(undefined);
    void loadGroup(group || 'default', gen > 0).then((i) => live && setInfo(i));
    return () => {
      live = false;
    };
  }, [group, custom, gen]);

  // A custom URL can't be routed by the app: Stream behind it is the user's to configure.
  useEffect(() => {
    if (custom && routing.mode === 'route') onChange({ ...routing, mode: 'manual' });
  }, [custom, routing, onChange]);

  const marker = targetMarker({ group: group || 'default', tee: false, routing }, runId, targetKey);
  const reuse = routing.mode === 'route' && !!routing.reuse;
  const filter = routeFilter(marker);
  const set = (patch: Partial<StreamRouting>) => onChange({ ...routing, ...patch });
  const planned = (routing.lakeOutputs ?? []).map((l) => l.datasetId);
  const outputItems = [
    ...(info?.outputs ?? []).map((o) => ({ id: o.id, label: o.id, description: o.type === 'cribl_search_engine' ? 'cribl_search_engine (Lakehouse)' : o.type })),
    ...planned
      .map((d) => lakeOutputId(d))
      .filter((id) => !(info?.outputs ?? []).some((o) => o.id === id))
      .map((id) => ({ id, label: id, description: 'cribl_lake (added when the run starts)' })),
  ];
  const chosen = routing.outputs;
  // Remember which picked Destinations are Cribl Lake, so the run can explain Lake's staging delay.
  const lakeTyped = (info?.outputs ?? []).filter((o) => o.type === 'cribl_lake' && chosen.includes(o.id)).map((o) => o.id);
  const lakeKey = lakeTyped.join(',');
  useEffect(() => {
    if (!info?.outputs || (routing.lakeDestinations ?? []).join(',') === lakeKey) return;
    onChange({ ...routing, lakeDestinations: lakeKey ? lakeKey.split(',') : undefined });
  }, [lakeKey, info?.outputs]); // eslint-disable-line react-hooks/exhaustive-deps
  const toLake = lakeDestinationsOf({ ...routing, lakeDestinations: lakeTyped });
  const pipeline = routing.pipeline || PASSTHRU;
  const via = pipeline === PASSTHRU ? 'passthru' : `Pipeline ${pipeline}`;
  const pipelineItems = [...new Set([PASSTHRU, ...(info?.pipelines ?? []), pipeline])].map((id) => ({
    id,
    label: id,
    description: id === PASSTHRU ? 'Events unchanged (recommended)' : undefined,
  }));
  const pipelineMissing = !!info?.pipelines && !info.pipelines.includes(pipeline);
  const forbidden = info?.error && /HTTP 403|forbidden|not authori/i.test(info.error);

  const status = custom ? (
    <Alert appearance="info" layout="inline">
      The app can&apos;t check a custom URL. Make sure a Cribl HTTP Source listens there and that Cribl Search can reach it.
    </Alert>
  ) : !info ? (
    <Text variant="body-sm-normal" color="subtle">{`Checking the Cribl HTTP Source in ${group || 'default'}…`}</Text>
  ) : info.error ? (
    <Alert appearance="warning" layout="inline" title="Could not check the Worker Group">
      {`${info.error}${forbidden ? ' Reading Stream Sources and Destinations needs Stream access to this group (an admin role on it, or the app\'s policies approved).' : ''} The run checks again when it starts.`}
    </Alert>
  ) : (
    <Alert appearance={info.check!.state === 'ok' ? 'success' : info.check!.state === 'disabled' && routing.mode === 'route' && routing.enableSource ? 'info' : 'danger'} layout="inline">
      {info.check!.text}
    </Alert>
  );

  return (
    <div className="stack-sm">
      <div className="row-between">
        <HelpHeading help={`send delivers to the Worker Group's Cribl HTTP Source (${CRIBL_HTTP_ID}, port 10200). From there Stream's Routes decide where the events go. Route to Destinations adds one Route for this run (through passthru unless you pick a Pipeline), matching only its events, and removes it when the run ends.`}>
          Stream delivery
        </HelpHeading>
        {!custom && (
          <Button size="sm" variant="tertiary" leadingIcon={Reload} onClick={() => setGen((g) => g + 1)}>Check again</Button>
        )}
      </div>
      {status}
      {info?.check?.state === 'disabled' && routing.mode === 'route' && (
        <Checkbox checked={!!routing.enableSource} onChange={(e) => set({ enableSource: e.target.checked })}>
          {`Turn ${CRIBL_HTTP_ID} on when the run starts (the app commits and deploys that change too)`}
        </Checkbox>
      )}
      <RadioGroup
        name={`routing-${targetKey}`}
        aria-label="How Stream handles the events"
        layout="horizontal"
        value={routing.mode}
        onChange={(e) => set({ mode: e.target.value as StreamRouting['mode'] })}
      >
        <Radio value="route" disabled={custom}>Route to Destinations (recommended)</Radio>
        <Radio value="manual">I&apos;ll set up Stream myself</Radio>
      </RadioGroup>

      {routing.mode === 'route' && !custom && (
        <div className="stack-sm">
          <SelectField
            label="Stream Destinations"
            selectionMode="multiple"
            canSearch
            showSelectAllButton={false}
            required
            items={outputItems}
            value={chosen.filter((o) => !info?.outputs || outputItems.some((x) => x.id === o))}
            placeholder={info ? (info.error ? 'Could not list Destinations' : outputItems.length ? 'Choose one or more Destinations' : 'No Destinations in this group') : 'Loading Destinations…'}
            appearance={showErr(!chosen.length) ? 'danger' : chosen.length > MAX_ROUTED_OUTPUTS ? 'warning' : 'default'}
            helperText={chosen.length > MAX_ROUTED_OUTPUTS ? `Choose at most ${MAX_ROUTED_OUTPUTS}.` : undefined}
            onChange={(keys: Set<Key>) => {
              const next = [...keys].map(String);
              // Unpicking a planned Lake Destination drops its dataset too.
              const lake = (routing.lakeOutputs ?? []).filter((l) => next.includes(lakeOutputId(l.datasetId)));
              set({ outputs: next, lakeOutputs: lake.length ? lake : undefined });
            }}
          />
          <LakeRouteTargets group={group} routing={routing} onChange={onChange} />
          {toLake.length > 0 && <Alert appearance="info" layout="inline" title="Lake data arrives about 5 minutes later">{lakeStagingText(toLake)}</Alert>}
          <SelectField
            label="Pipeline"
            canSearch
            items={pipelineItems}
            value={pipeline}
            appearance={pipelineMissing ? 'warning' : 'default'}
            helperText={pipelineMissing
              ? `${group || 'default'} has no Pipeline ${pipeline}; the run stops at setup unless it exists by then.`
              : pipeline === PASSTHRU
                ? 'The Route sends the events through passthru, so they arrive as Search sent them.'
                : `The Route sends the events through ${pipeline} before the Destinations. Check with Test that it keeps what you need.${reuse ? ' A reusable Route is one per Destination set and Pipeline.' : ''}`}
            onChange={(k: Key | null) => set({ pipeline: k && String(k) !== PASSTHRU ? String(k) : undefined })}
          />
          <RadioGroup
            name={`reuse-${targetKey}`}
            aria-label="Which Route"
            layout="horizontal"
            value={reuse ? 'shared' : 'run'}
            onChange={(e) => set({ reuse: e.target.value === 'shared' || undefined })}
          >
            <Radio value="run">A Route just for this run</Radio>
            <Radio value="shared">A reusable Route for every run to these Destinations</Radio>
          </RadioGroup>
          <Text variant="body-sm-normal" color="subtle">
            {reuse
              ? `The first run that needs it adds the Route (one commit and deploy). Later runs to the same Destinations in ${group || 'default'} find it in place and start without changing Stream or deploying. It is never removed automatically, because other runs and schedules use it; remove it in Stream when you no longer need it.`
              : 'The run adds its own Route at the start and cleans it up at the end: two commits and deploys per run. Best for one-off runs.'}
          </Text>
          <Text variant="body-sm-normal" color="subtle">
            {chosen.length === 0
              ? `Pick where the events should land. The run adds one ${via} Route that matches only its own events and leaves every other Route as it is.`
              : chosen.length === 1
                ? `One ${via} Route at the top of ${group || 'default'}'s Routing table sends ${reuse ? 'the' : "this run's"} events${pipeline === PASSTHRU ? ', unchanged,' : ''} to ${chosen[0]}.`
                : `One ${via} Route at the top of ${group || 'default'}'s Routing table sends ${reuse ? 'the' : "this run's"} events to one Output Router, which copies every event to all ${chosen.length}: ${chosen.join(', ')}.`}
            {reuse
              ? ` The events carry ${MARKER_FIELD}="${marker}" (the same for every run to these Destinations) so the Route can find them. ${routing.deploy === 'manual' ? `When the Route is added, you commit the Routes file${chosen.length > 1 ? ' and the Destinations file' : ''} and deploy ${group || 'default'} in Stream.` : `When the Route is added, the app commits only the Routes file${chosen.length > 1 ? ' and the Destinations file' : ''} and deploys ${group || 'default'}.`}`
              : ` The events carry ${MARKER_FIELD}="${marker}" so the Route can find them. ${routing.deploy === 'manual' ? `When the Route is added and removed, you commit the Routes file${chosen.length > 1 ? ' and the Destinations file' : ''} and deploy ${group || 'default'} in Stream.` : `When the Route is added and removed, the app commits only the Routes file${chosen.length > 1 ? ' and the Destinations file' : ''} and deploys ${group || 'default'}.`}`}
          </Text>
          <RadioGroup
            name={`deploy-${targetKey}`}
            aria-label="Commit and deploy"
            layout="horizontal"
            value={routing.deploy ?? 'auto'}
            onChange={(e) => set({ deploy: e.target.value === 'manual' ? 'manual' : undefined })}
          >
            <Radio value="auto">The app commits its files and deploys</Radio>
            <Radio value="manual">I&apos;ll commit and deploy in Stream</Radio>
          </RadioGroup>
          {info?.preflight ? (() => {
            const advice = preflightAdvice(info.preflight, { group: group || 'default', routerId: chosen.length > 1 ? 'router' : undefined }, routing);
            return (
              <div className="stack-sm">
                <Alert appearance={advice.level === 'ok' ? 'info' : advice.level} layout="inline">{advice.text}</Alert>
                {(routing.deploy ?? 'auto') === 'auto' && info.preflight.undeployed.length > 0 && (
                  <Checkbox checked={!!routing.deployOthers} onChange={(e) => set({ deployOthers: e.target.checked || undefined })}>
                    {`Deploy them too (they go live on ${group || 'default'}'s Workers with the Route)`}
                  </Checkbox>
                )}
              </div>
            );
          })() : info && !info.error ? (
            <Text variant="body-sm-normal" color="subtle">
              {(routing.deploy ?? 'auto') === 'manual'
                ? `The run adds the Route and waits until ${group || 'default'} is committed and deployed in Stream.`
                : `The app commits only its files and deploys. It couldn't check ${group || 'default'} for other changes waiting to deploy; when it starts, it checks again and waits for you to deploy if there are any.`}
            </Text>
          ) : null}
          {!reuse && (<>
          <RadioGroup
            name={`cleanup-${targetKey}`}
            aria-label="When the run ends"
            layout="horizontal"
            value={routing.cleanup}
            onChange={(e) => set({ cleanup: e.target.value as StreamRouting['cleanup'] })}
          >
            <Radio value="remove">{chosen.length > 1 ? 'Remove the Route and Output Router' : 'Remove the Route'}</Radio>
            <Radio value="disable">Disable the Route</Radio>
            <Radio value="keep">Keep it</Radio>
          </RadioGroup>
          <Text variant="body-sm-normal" color="subtle">
            {routing.cleanup === 'keep'
              ? 'The Route stays after the run. Remove it in Stream, or with Clean up now on the run page.'
              : 'Cleanup runs when the run finishes, fails or is stopped, even with the browser closed. Retry puts the Route back.'}
          </Text>
          </>)}
        </div>
      )}

      {routing.mode === 'manual' && (
        <div className="stack-sm">
          <Text variant="body-sm-normal" color="subtle">
            {`The app sends the events and changes nothing in Stream. Every event carries ${MARKER_FIELD}="${marker}", so you can match exactly this run's events with a Route (or a QuickConnect on a Source of your own) using this filter:`}
          </Text>
          <div className="row-tight">
            <code className="mono route-filter">{filter}</code>
            <Button
              size="sm"
              variant="tertiary"
              leadingIcon={Copy}
              onClick={() => void navigator.clipboard.writeText(filter).then(() => Toast.success('Filter copied.'), () => Toast.error('Could not copy; select the text instead.'))}
            >
              Copy
            </Button>
          </div>
          <Text variant="body-sm-normal" color="subtle">
            Put the Route above any Route that would catch the events first, use the passthru Pipeline to send them unchanged, and an Output Router as its Destination to deliver to several places.
          </Text>
        </div>
      )}
    </div>
  );
}
