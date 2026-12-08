import { Alert, Button, Checkbox, Radio, RadioGroup, SelectField, Text, Toast, type Key } from '@capra/core';
import { Copy, Reload } from '@capra/icons';
import { useEffect, useState } from 'react';
import { CUSTOM_URL_GROUP, lakeOutputId, MAX_ROUTED_OUTPUTS, targetMarker } from '../../../shared/query';
import { checkCriblHttp, CRIBL_HTTP_ID, LAKE_OUTPUT_PREFIX, lakeDestinationsOf, lakeStagingText, MARKER_FIELD, OBJECT_FORMAT_LABEL, OBJECT_STORE_TYPES, objectFormatText, PASSTHRU, pickableOutputs, type ObjectFormat, preflightAdvice, readPreflight, routeFilter, type Preflight, type SourceCheck } from '../../../shared/streamRouting';
import type { StreamRouting } from '../../../shared/types';
import { api } from '../../lib/clients';
import { HelpHeading } from '../HelpTip';
import LakeRouteTargets from './LakeRouteTargets';

export { DEFAULT_ROUTING, loadedRouting } from '../../../shared/streamRouting';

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
  outputs?: Array<{ id: string; type: string; format?: ObjectFormat }>;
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
  // The app's own Lake Destinations (search_splitter_lake_*) are managed under Cribl Lake datasets
  // below, by dataset name, so they never show here as a second, oddly named way to pick the same thing.
  const isAppLake = (id: string) => id.startsWith(LAKE_OUTPUT_PREFIX);
  const outputItems = (info?.outputs ?? []).filter((o) => !isAppLake(o.id)).map((o) => ({ id: o.id, label: o.id, description: o.type === 'cribl_search_engine' ? 'cribl_search_engine (Lakehouse)' : o.format ? `${o.type}, writes ${OBJECT_FORMAT_LABEL[o.format]}` : o.type }));
  const appLakeInStream = (info?.outputs ?? []).filter((o) => isAppLake(o.id)).map((o) => o.id);
  const chosen = routing.outputs;
  const picked = chosen.filter((o) => !isAppLake(o));
  // Runs saved before 1.3.12 could pick an app Lake Destination in the list: show it as its dataset.
  useEffect(() => {
    const plans = routing.lakeOutputs ?? [];
    const orphan = chosen.filter((o) => isAppLake(o) && !plans.some((l) => lakeOutputId(l.datasetId) === o));
    const adopt = orphan.map((o) => o.slice(LAKE_OUTPUT_PREFIX.length)).filter((d) => d && lakeOutputId(d) === `${LAKE_OUTPUT_PREFIX}${d}`);
    if (adopt.length) onChange({ ...routing, lakeOutputs: [...plans, ...adopt.map((datasetId) => ({ datasetId }))] });
  }, [chosen.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  // Remember which picked Destinations are Cribl Lake, so the run can explain Lake's staging delay.
  const lakeTyped = (info?.outputs ?? []).filter((o) => o.type === 'cribl_lake' && chosen.includes(o.id)).map((o) => o.id);
  const lakeKey = lakeTyped.join(',');
  useEffect(() => {
    if (!info?.outputs || (routing.lakeDestinations ?? []).join(',') === lakeKey) return;
    onChange({ ...routing, lakeDestinations: lakeKey ? lakeKey.split(',') : undefined });
  }, [lakeKey, info?.outputs]); // eslint-disable-line react-hooks/exhaustive-deps
  const toLake = lakeDestinationsOf({ ...routing, lakeDestinations: lakeTyped });
  // Federated (S3, Blob, GCS) Destinations: their format is theirs; the app shows it and says where to change it.
  const objectOuts = (info?.outputs ?? []).filter((o) => o.format && OBJECT_STORE_TYPES[o.type] && chosen.includes(o.id));
  const [wantFormat, setWantFormat] = useState<ObjectFormat>();
  const want = wantFormat ?? objectOuts[0]?.format;
  const formatOff = !!want && objectOuts.some((o) => (o.format ?? 'json') !== want);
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
            value={picked.filter((o) => !info?.outputs || outputItems.some((x) => x.id === o))}
            placeholder={info ? (info.error ? 'Could not list Destinations' : outputItems.length ? 'Choose one or more Destinations (or add a Lake dataset below)' : 'No Destinations in this group') : 'Loading Destinations…'}
            appearance={showErr(!chosen.length) ? 'danger' : chosen.length > MAX_ROUTED_OUTPUTS ? 'warning' : 'default'}
            helperText={chosen.length > MAX_ROUTED_OUTPUTS ? `Choose at most ${MAX_ROUTED_OUTPUTS}.` : undefined}
            onChange={(keys: Set<Key>) => {
              // Lake datasets added below stay; they are listed and removed there.
              set({ outputs: [...[...keys].map(String), ...chosen.filter(isAppLake)] });
            }}
          />
          <LakeRouteTargets group={group} routing={routing} onChange={onChange} inStream={info?.outputs ? appLakeInStream : undefined} />
          {toLake.length > 0 && <Alert appearance="info" layout="inline" title="Lake data arrives about 5 minutes later">{lakeStagingText(toLake)}</Alert>}
          {objectOuts.length > 0 && (
            <div className="stack-xs">
              <Text variant="body-sm-semibold">Format that lands in object storage</Text>
              <RadioGroup name={`object-format-${group}`} aria-label="Format that lands in object storage" layout="horizontal" value={want ?? 'json'} onChange={(e) => setWantFormat(e.target.value as ObjectFormat)}>
                <Radio value="parquet">Parquet (fastest federated searches)</Radio>
                <Radio value="json">JSON</Radio>
                <Radio value="raw">Raw (_raw only)</Radio>
              </RadioGroup>
              <Alert appearance={formatOff ? 'warning' : 'info'} layout="inline" title={formatOff ? 'A Destination writes a different format' : 'Format set on the Destination'}>
                {objectFormatText(group, objectOuts, want)}
              </Alert>
            </div>
          )}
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
            onChange={(e) => set({ reuse: e.target.value === 'shared' })}
          >
            <Radio value="shared">A reusable Route for every run to these Destinations (recommended)</Radio>
            <Radio value="run">A Route just for this run</Radio>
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
            {` The events carry ${MARKER_FIELD}="${marker}"${reuse ? ' (the same for every run to these Destinations)' : ''} so the Route can find them.`}
          </Text>
          {(() => {
            const advice = info?.preflight ? preflightAdvice(info.preflight, { group: group || 'default', routerId: chosen.length > 1 ? 'router' : undefined, lakeOutputs: routing.lakeOutputs }, routing) : undefined;
            return (
              <Alert appearance={advice?.level === 'warning' ? 'warning' : 'info'} layout="inline" title="You commit and deploy in Stream">
                {advice?.text ?? `The app adds what the run needs in ${group || 'default'} but never commits or deploys. The run waits on hold until you commit and deploy ${group || 'default'} in Stream, then starts sending by itself.`}
              </Alert>
            );
          })()}
          {!reuse && (<>
          <RadioGroup
            name={`cleanup-${targetKey}`}
            aria-label="When the run ends"
            layout="horizontal"
            value={routing.cleanup}
            onChange={(e) => set({ cleanup: e.target.value as StreamRouting['cleanup'] })}
          >
            <Radio value="remove">Remove everything the run added</Radio>
            <Radio value="disable">Disable the Route</Radio>
            <Radio value="keep">Keep it</Radio>
          </RadioGroup>
          <Text variant="body-sm-normal" color="subtle">
            {routing.cleanup === 'keep'
              ? 'Everything stays in Stream after the run. Remove it in Stream, or with Clean up now on the run page.'
              : `${routing.cleanup === 'remove'
                ? `When the run finishes, fails or is stopped, the app removes the Route${chosen.length > 1 ? ', the Output Router' : ''}${(routing.lakeOutputs ?? []).length ? ' and the Lake Destinations it created (unless something else sends to them; Lake datasets and their events stay)' : ''}.`
                : 'When the run finishes, fails or is stopped, the app disables the Route.'} Like setup, cleanup doesn't commit or deploy: commit and deploy ${group || 'default'} again to finish. Retry puts the Route back.`}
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
