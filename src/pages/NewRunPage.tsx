import {
  Alert,
  Breadcrumb,
  Breadcrumbs,
  Button,
  Card,
  Checkbox,
  Collapse,
  IconButton,
  Modal,
  NumberField,
  PageHeader,
  Radio,
  RadioGroup,
  RadioTile,
  SelectField,
  Step,
  Table,
  Stepper,
  Text,
  TextArea,
  TextField,
  Toast,
  defineColumns,
  ToggleButtonGroup,
  type Key,
} from '@capra/core';
import { Bookmark, ClockOutlined, Copilot, Database, Lakehouse, Lightbulb, Play, Plus, Search, Stream, Table as TableIcon, Trash, Upload } from '@capra/icons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { HISTORY_LIMITS_TEXT, asHistoryRun, historyChunks, historySummary } from '../../shared/historySource';
import { PROVISIONING_TEXT, ProvisioningError, type LakeDataset, type LakehouseEngine, type Provisioning, type SearchDataset, type WorkerGroup } from '../../shared/api';
import { chunkLabel, countChunks, planChunks, toSeconds, type ChunkUnit } from '../../shared/chunking';
import { CUSTOM_URL_GROUP, checkQuery, fillTimeTokens, hasTimeTokens, httpTimeAdvice, HTTP_DATASET_TYPE, previewQuery, trimTrailingPipe, validateExportTarget, validateSendTarget, withDatasets, datasetsInQuery } from '../../shared/query';
import { DEFAULT_WRITE_FACTOR, FULL_COUNT_MAX_SECONDS, chunkOptions, chunkPresets, estimateFromSamples, fmtBytes, sizeForEvents, fmtEstimate, sampleWindows, sizeAdjective, stepChunkSize, suggestChunking, type Estimate, type PresetId, type Sample, type SuggestInput } from '../../shared/suggest';
import { measureWindow } from '../lib/measure';
import StreamChangesList from '../components/newrun/StreamChangesList';
import StreamSteps from '../components/StreamSteps';
import { LATE_RECOUNT_MAX_MINUTES } from '../../shared/countCheck';
import { LAKE_ARRIVAL_MAX_SECONDS, LAKE_ARRIVAL_MIN_SECONDS, arrivalDelayText, arrivalWaitSeconds, stagedLakeOutputs, waitText } from '../../shared/arrival';
import { rowLimitApplies } from '../../shared/limits';
import { lakeNameConflict } from '../../shared/datasets';
import { cacheDatasetId, newRunId, validateSetup, withDatasetSuffix, type SetupIssue } from '../../shared/runs';
import { CACHE_DATASET_PREFIX, ENGINE_SIZE_INFO, type AlertEvent, type CacheDestination, type ChunkOrder, type EngineSize, type DeliveryMode, type EngineKind, type ExportKind, type EventTimeUnit, type ExtraField, type LakeFormat, type LakeSearchVersion, type HistorySource, type NotifyTarget, type RunAlert, type RunConfig, type StreamRouting, type TimeZoneMode } from '../../shared/types';
import EngineBanner from '../components/EngineBanner';
import LakehouseTarget, { NEW_ENGINE } from '../components/LakehouseTarget';
import FieldsDrawer from '../components/FieldsDrawer';
import ScheduleModal from '../components/ScheduleModal';
import SaveTemplateModal from '../components/SaveTemplateModal';
import type { RunTemplate } from '../../shared/templates';
import ResultsLimitPanel from '../components/ResultsLimitPanel';
import EventTagsPanel from '../components/EventTagsPanel';
import EventTimePanel from '../components/newrun/EventTimePanel';
import LakeLayoutFields from '../components/newrun/LakeLayoutFields';
import StillNeeded from '../components/newrun/StillNeeded';
import { PendingEntries } from '../components/newrun/pending';
import { partitionAdvice, partitionSeconds } from '../../shared/partitions';
import RunAlertPanel, { alertFrom } from '../components/RunAlertPanel';
import { alertEvents, alertWhenText, describeTarget } from '../../shared/notify';
import ChunkQueriesDrawer from '../components/ChunkQueriesDrawer';
import DestinationsPanel from '../components/newrun/DestinationsPanel';
import { describeDestination, validateDestinations } from '../../shared/deliver';
import { lakeDestinationsOf, lakeStagingText, plannedSetups, planStreamChanges, routedTargets, type StreamChangePlan } from '../../shared/streamRouting';
import StreamTargetPanel, { DEFAULT_ROUTING, loadedRouting } from '../components/newrun/StreamTargetPanel';
import { OverlapWarning, SecretFindings } from '../components/newrun/Safeguards';
import { scanConfig } from '../../shared/secrets';
import { approvalReasons, costPreview, fmtHours, fmtTB, streamCopies } from '../../shared/cost';
import { findOverlaps, splitIntoParts } from '../../shared/runs';
import { deliveryTarget } from '../../shared/store';
import { describeObjects, objectsQuery, parseObjects, type ObjectsSummary } from '../../shared/objects';
import type { RunSummary } from '../../shared/types';
import type { Schedule } from '../../shared/schedules';
import { DEFAULT_TAG_FIELD, suggestTags } from '../../shared/tags';
import { capacityOf } from '../../shared/stagger';
import { effectiveResultsLimit, groupFor, type UsageGroup } from '../../shared/usageGroups';
import BillyDrawer from '../components/BillyDrawer';
import { cachedFieldNames } from '../components/FieldsDrawer';
import { queryTips } from '../../shared/optimize';
import { chunkToSeconds, type AdvisorContext, type Recommendation } from '../../shared/billy';
import { projectedFields } from '../../shared/schema';
import { datasetSource } from '../../shared/datasetKinds';
import { providerAdvice, stampedWithWindowEnd, type HttpProvider } from '../../shared/httpProvider';
import { startPartRuns, startRun } from '../lib/actions';
import { api, store } from '../lib/clients';
import { LOAD_CHECK_JOBS, otherSearches } from '../../shared/searchLoad';
import { currentUser } from '../lib/env';
import { approachAdvice, type Advice } from '../../shared/advice';
import ApproachAdvice from '../components/newrun/ApproachAdvice';
import { DEFAULT_LAUNCH_GAP_SECONDS, DEFAULT_STALL_MINUTES, flowStartLimit } from '../../shared/flow';
import { floorToHour, quickRange, fmtDuration, fmtNum, fmtTime, fromInputValue, isNowText, parseEnd, toInputValue, tzLabel } from '../lib/format';
import { useAppState } from '../lib/hooks';
import { TEMPLATES, choiceFor, templateRunState, type NewRunState, type TemplateId } from '../lib/templates';
import DeliveryExplainer from '../components/DeliveryExplainer';
import HelpTip, { HelpHeading, WithHelp } from '../components/HelpTip';
import EasyChunks, { ExplainSteps } from '../components/newrun/EasyChunks';
import { explainChunking, type ExplainSource } from '../../shared/chunkExplain';
import { useMode } from '../lib/mode';
import { defaultRunBase, defaultRunName } from '../../shared/runName';
import SplunkPanel, { draftFromConfig, draftQuery, draftSpl, draftToConfig, type SplunkDraft } from '../components/SplunkPanel';
import { SPLUNK_ONESHOT_LIMIT, jobTool, oneshotQuery, splunkSizeQuery, testPaged } from '../../shared/splunk';
import { TEST_OVER_ITEMS, testWindow, type TestOver } from '../../shared/testWindow';
import GoalTiles from '../components/GoalTiles';
import VendorPanel, { vendorDraftFrom, vendorDraftParts, type VendorDraft } from '../components/VendorPanel';
import { CUSTOM_ID, resolve as resolveVendor, vendorById } from '../../shared/vendors';
import DraftPreview from '../components/flow/DraftPreview';
import { flowSources, type FlowStepId } from '../../shared/flowModel';
import StartOptions, { DEFAULT_START, REFRESH_SECONDS, runStartOf, startLine, type StartChoice } from '../components/newrun/StartOptions';
import { usePageNote } from '../lib/pageNote';
import { PlanRow, EstimateSummary, ChunkOptionsTable, destinationText, LakeVersionField, QueryTips, DELIVERY_LABEL, type DeliveryChoice } from '../components/newrun/parts';
import { shownInPreview } from '../lib/preview';

const nowSec = () => Math.floor(Date.now() / 1000);
/** A range ending closer to now than this gets a late-data warning. */
const SETTLE_SECONDS = 5 * 60;

/** Expresses a saved chunk size in the largest unit that divides it evenly. */
function splitChunkSize(seconds: number): { amount: number; unit: ChunkUnit } {
  if (seconds % 86_400 === 0) return { amount: seconds / 86_400, unit: 'days' };
  if (seconds % 3600 === 0) return { amount: seconds / 3600, unit: 'hours' };
  return { amount: Math.max(1, Math.round(seconds / 60)), unit: 'minutes' };
}

const UNITS = [
  { id: 'minutes', label: 'Minutes' },
  { id: 'hours', label: 'Hours' },
  { id: 'days', label: 'Days' },
];

const QUICK = [
  { label: 'Last 5 minutes', sec: 300 },
  { label: 'Last 15 minutes', sec: 900 },
  { label: 'Last hour', sec: 3600 },
  { label: 'Last 4 hours', sec: 4 * 3600 },
  { label: 'Last 24 hours', sec: 86_400 },
  { label: 'Last 7 days', sec: 7 * 86_400 },
  { label: 'Last 30 days', sec: 30 * 86_400 },
];

export type { NewRunState } from '../lib/templates';

/** The Delivery radio: four modes, with export split by destination. */

interface TestResult {
  state: 'running' | 'done' | 'error';
  message?: string;
  rows?: Record<string, unknown>[];
  total?: number;
  ms?: number;
  /** The window searched and, with {{earliest}}/{{latest}}, the query as it ran. */
  window?: string;
  filled?: string;
  /** Generic HTTP: every event came back stamped with the window's end (no time of its own). */
  stamped?: boolean;
  /** While running: Cribl Search is provisioning compute for the test. */
  provisioning?: Provisioning;
}

type HistoryRow = { id: string; chunk: string; window: string; from: string; remove?: () => void };
const HISTORY_COLUMNS = defineColumns<HistoryRow>([
  { id: 'chunk', label: 'Chunk' },
  { id: 'id', label: 'Search job', render: (v) => <code>{String(v)}</code> },
  { id: 'window', label: 'Window' },
  { id: 'from', label: 'From' },
  { id: 'remove', label: '', render: (v) => (typeof v === 'function' ? <Button size="sm" variant="secondary" onClick={v as () => void}>Remove</Button> : null) },
]);

export default function NewRunPage() {
  const navigate = useNavigate();
  const initial = (useLocation().state ?? {}) as NewRunState;
  const from = initial.from;
  const template = TEMPLATES.find((t) => t.id === initial.template);
  const { settings, backend } = useAppState();
  const fromChunk = from ? splitChunkSize(from.chunkSeconds) : undefined;
  const initialTz = from?.timeZone ?? settings.defaultTimeZone;

  const [name, setName] = useState(initial.name ?? from?.name ?? '');
  // Until you type a name, New run fills one in: <goal or dataset>_<YYYYMMDDHHmm> (shared/runName.ts).
  const [nameTyped, setNameTyped] = useState(!!(initial.name ?? from?.name));
  const nameStamp = useMemo(() => new Date(), []);
  const [query, setQuery] = useState(initial.query ?? from?.query ?? template?.query ?? '');
  const [tz, setTz] = useState<TimeZoneMode>(initialTz);
  // New runs default to -2h@h to -1h@h: one whole hour that ended at least an hour ago, so its
  // events have arrived (no near-now warning). Both stay editable.
  const [startText, setStartText] = useState(() => toInputValue(from?.earliest ?? floorToHour(nowSec(), initialTz) - 7_200, initialTz));
  const [endText, setEndText] = useState(() => toInputValue(from?.latest ?? floorToHour(nowSec(), initialTz) - 3_600, initialTz));
  /** The end was moved back SETTLE_SECONDS for the user (quick range or End 5 minutes ago): say so. */
  const [settledNote, setSettledNote] = useState(false);
  const [chunkAmount, setChunkAmount] = useState(fromChunk?.amount ?? 1);
  const [unit, setUnit] = useState<ChunkUnit>(fromChunk?.unit ?? 'hours');
  const [order, setOrder] = useState<ChunkOrder>(from?.order ?? 'oldest');
  const [concurrency, setConcurrency] = useState(from?.concurrency ?? settings.defaultConcurrency);
  const [startChoice, setStartChoice] = useState<StartChoice>(DEFAULT_START);
  // The goal picked under "Start from a goal" (two goals can share a delivery, so track the goal itself).
  const [goalId, setGoalId] = useState<TemplateId | undefined>(template?.id);
  // Send history results (Export results > Send to a destination, or Run again of such a run).
  const [hist, setHist] = useState<HistorySource | undefined>(initial.history ?? (from?.source?.kind === 'history' ? from.source : undefined));
  const [choice, setChoice] = useState<DeliveryChoice>(() => {
    const c: DeliveryChoice = initial.exportTo ? `export-${initial.exportTo.kind}` : from ? choiceFor(from) : template?.delivery ?? 'direct';
    return hist && c === 'search' ? 'export-lake' : c;
  });
  // A goal stays picked only while the delivery is still the one it chose. A migration stays picked
  // whatever the delivery: it chooses where the data comes from, and you choose where it goes.
  const goal = TEMPLATES.find((t) => t.id === goalId && (t.migrate || t.delivery === choice));
  /** The goal tiles collapse to one line once a goal is picked; Change opens them again. */
  const goalPicked = TEMPLATES.find((t) => t.id === goalId);
  const [goalOpen, setGoalOpen] = useState(false);
  /** Splunk: the SPL built from What to copy shows as one line until Edit SPL. */
  const [splEdit, setSplEdit] = useState(false);
  /** Delivery collapses to one line while it is still what the goal picked; Change shows every method. */
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const delivery: DeliveryMode = choice.startsWith('export-') ? 'export' : (choice as DeliveryMode);
  const exportKind: ExportKind = choice === 'export-search' ? 'search' : 'lake';
  const [exportDataset, setExportDataset] = useState(initial.exportTo?.datasetId ?? from?.export?.create?.baseId ?? from?.export?.datasetId ?? '');
  // New export datasets get _YYYYmmddHH (UTC) by default; Run again keeps the old run's choice.
  const [exportSuffix, setExportSuffix] = useState(from?.export?.create ? !!from.export.create.suffix : true);
  const repartition = initial.template === 'repartition';
  const [exportCreate, setExportCreate] = useState(repartition);
  const [exportRetention, setExportRetention] = useState(from?.export?.create?.retentionDays ?? 30);
  const [exportTag, setExportTag] = useState(from?.export?.tag ?? true);
  // tee=true by default so each chunk's events show in its search job; older runs without it were off.
  const [exportTee, setExportTee] = useState(from?.export ? from.export.tee ?? false : true);
  // New Lake datasets are Search v2 unless the user picks v1.
  const [lakeVersion, setLakeVersion] = useState<LakeSearchVersion>(from?.export?.create?.searchVersion ?? from?.lake?.searchVersion ?? 'v2');
  // Lakehouse exports: an existing dataset, or a new one on an existing or new engine.
  const fromCreate = from?.export?.kind === 'search' ? from.export.create : undefined;
  const [lhMode, setLhMode] = useState<'existing' | 'new'>(fromCreate ? 'new' : 'existing');
  const [engineChoice, setEngineChoice] = useState<string>(fromCreate?.engineId ?? '');
  const [newEngineId, setNewEngineId] = useState(fromCreate?.newEngine ? fromCreate.engineId ?? '' : '');
  const [newEngineSize, setNewEngineSize] = useState<EngineSize>(fromCreate?.newEngine?.tierSize ?? '3xsmall');
  const [engines, setEngines] = useState<LakehouseEngine[]>();
  const [enginesError, setEnginesError] = useState<string>();
  const [lakeDatasets, setLakeDatasets] = useState<LakeDataset[]>();
  const [searchDatasets, setSearchDatasets] = useState<SearchDataset[]>();
  const [datasetsError, setDatasetsError] = useState<string>();
  const [groups, setGroups] = useState<WorkerGroup[]>();
  const [groupsError, setGroupsError] = useState<string>();
  const [group, setGroup] = useState<string>(from?.send?.group ?? settings.sendGroup);
  const [url, setUrl] = useState(from?.send?.url ?? '');
  // How Stream handles a direct run's events (shared/streamRouting.ts). Copied runs keep their choice.
  const [routing, setRouting] = useState<StreamRouting>(() => loadedRouting(from?.send?.routing));
  const [tee, setTee] = useState(from?.send?.tee ?? true);
  const [deleteAfter, setDeleteAfter] = useState(from?.lake?.deleteAfterSend ?? true);
  const [autoSend, setAutoSend] = useState(from?.lake?.autoSend ?? false);
  // Lake cache: where the verified cache goes. Older runs had one Stream target.
  const [destinations, setDestinations] = useState<CacheDestination[]>(
    from?.lake?.destinations ?? [{ id: 'd1', kind: 'stream', send: { group: from?.send?.group ?? settings.sendGroup, url: from?.send?.url, tee: false, routing: { ...DEFAULT_ROUTING } } }],
  );
  const [rowLimit, setRowLimit] = useState(from?.rowLimit ?? settings.defaultRowLimit);
  // Generic HTTP API sources: most events the API returns per call (Exabeam: 3,000, no paging). 0 = none.
  const [sourceLimit, setSourceLimit] = useState(from?.sourceLimit ?? 0);
  const [autoSplit, setAutoSplit] = useState(from?.autoSplit ?? true);
  const [retries, setRetries] = useState(from?.retries ?? settings.retries);
  const [timeoutMin, setTimeoutMin] = useState(from?.jobTimeoutMinutes ?? settings.jobTimeoutMinutes);
  const [verifyCounts, setVerifyCounts] = useState(!!from?.verifyCounts);
  const [lateRecount, setLateRecount] = useState(from?.lateRecountMinutes ?? 0);
  // Lake arrival check (routed Lake Destinations only): on unless Run again turned it off.
  const [lakeArrival, setLakeArrival] = useState(from?.lakeArrivalCheck !== false);
  const [lakeWait, setLakeWait] = useState(arrivalWaitSeconds({ lakeArrivalWaitSeconds: from?.lakeArrivalWaitSeconds }));
  const [fields, setFields] = useState<ExtraField[]>(from?.extraFields ?? []);
  // Event tags (off unless Run again had them) and the run's own results limit.
  const [tagsOn, setTagsOn] = useState(!!from?.tags?.templates.length);
  // Re-partition by hour: _time from the event's own field, and the new Lake dataset's layout.
  const [eventTimeOn, setEventTimeOn] = useState(!!from?.eventTime || repartition);
  const [eventField, setEventField] = useState(from?.eventTime?.field ?? '');
  const [eventUnit, setEventUnit] = useState<EventTimeUnit>(from?.eventTime?.unit ?? 'auto');
  const [lakeFormat, setLakeFormat] = useState<LakeFormat | undefined>(from?.export?.create?.format ?? 'parquet');
  const [tagField, setTagField] = useState(from?.tags?.field ?? DEFAULT_TAG_FIELD);
  const [tagTemplates, setTagTemplates] = useState<string[]>(from?.tags?.templates ?? ['ss_{YYmmddHH}']);
  const [maxResults, setMaxResults] = useState<number | undefined>(from?.maxResults);
  const [sizeBy, setSizeBy] = useState<'time' | 'events'>(from?.targetEvents ? 'events' : 'time');
  const [targetEvents, setTargetEvents] = useState(from?.targetEvents ?? 100_000);
  const [adaptive, setAdaptive] = useState(from ? !!from.adaptive : true);
  // Coordinator safeguards (shared/flow.ts): on for new runs; Run again keeps the earlier run's choice.
  const [stallMin, setStallMin] = useState(from ? from.stallMinutes ?? 0 : DEFAULT_STALL_MINUTES);
  const [tune, setTune] = useState(from ? !!from.tuneConcurrency : true);
  const [launchGap, setLaunchGap] = useState(from ? from.launchGapSeconds ?? 0 : DEFAULT_LAUNCH_GAP_SECONDS);
  const [alertEvs, setAlertEvs] = useState<AlertEvent[]>(alertEvents(from?.alert));
  const [alertCadence, setAlertCadence] = useState<Pick<RunAlert, 'progressEveryJobs' | 'progressEveryMinutes'>>({ progressEveryJobs: from?.alert?.progressEveryJobs, progressEveryMinutes: from?.alert?.progressEveryMinutes });
  const [stageMsgs, setStageMsgs] = useState(from?.stageMessages ?? true);
  const [alertNotify, setAlertNotify] = useState<NotifyTarget[]>(from?.alert?.notify ?? []);
  const [ackSecrets, setAckSecrets] = useState(false);
  const [ackOverlap, setAckOverlap] = useState(false);
  const [summaries, setSummaries] = useState<RunSummary[]>();
  const [queriesOpen, setQueriesOpen] = useState(false);
  const [storage, setStorage] = useState<{ key: string; s?: ObjectsSummary; error?: string }>();
  const [editing, setEditing] = useState<Schedule>();
  // The Start dialog: plain confirm, or Approve and start when the run is over the approval thresholds.
  const [approve, setApprove] = useState<{ lines: string[]; changes: StreamChangePlan[]; splitParts: boolean; typed: string }>();
  const [usageGroups, setUsageGroups] = useState<UsageGroup[]>();
  const [usageError, setUsageError] = useState<string>();
  const [rowLimitTouched, setRowLimitTouched] = useState(!!from);
  // Runs always execute on Cribl (server-side). The browser engine only finishes older runs.
  const engine: EngineKind = 'backend';
  const [submitted, setSubmitted] = useState(false);
  /** Next was pressed on this step while it still had problems: show them as errors there. */
  const [triedStep, setTriedStep] = useState<number>();
  /** Entries filled in but not added (PendingEntries): block Next until added or cleared. */
  const [pendingEntries, setPendingEntries] = useState<Record<string, string>>({});
  const reportPending = useCallback((key: string, message: string | undefined) => {
    setPendingEntries((p) => {
      if ((p[key] ?? undefined) === message) return p;
      const next = { ...p };
      if (message) next[key] = message;
      else delete next[key];
      return next;
    });
  }, []);
  const [starting, setStarting] = useState(false);
  const [test, setTest] = useState<TestResult>();
  /** What the count or the samples found; sizing is worked out from it below. */
  const [estimate, setEstimate] = useState<{ est?: Estimate; note?: string; sampled: boolean; key: string }>();
  const [suggesting, setSuggesting] = useState(false);
  /** You set tee yourself, so recommendations leave it alone. */
  const [teeTouched, setTeeTouched] = useState(!!from);
  const [teeNote, setTeeNote] = useState<string>();
  // Recommended chunks are on by default for a new run. Run again keeps the earlier run's sizing until
  // you turn them back on. Changing the size, unit or parallel searches at a time yourself turns them off.
  const [autoSize, setAutoSize] = useState(!from);
  const [preset, setPreset] = useState<PresetId>('balanced');
  const sizeGen = useRef(0);
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [saved, setSaved] = useState<RunTemplate[]>([]);
  const [billyOpen, setBillyOpen] = useState(false);
  const [allTips, setAllTips] = useState(false);
  // Step by step (the default) or every setting on one page.
  const [view, setView] = useState<'wizard' | 'form'>('wizard');
  // Easy (the default) chooses the chunks and shows why; Expert shows every chunk setting. Saved per user.
  const [mode, setMode] = useMode();
  const [wstep, setWstep] = useState(0);
  // The furthest wizard step reached: the preview draws later steps as not chosen yet.
  const [reached, setReached] = useState(0);
  useEffect(() => setReached((r) => Math.max(r, wstep)), [wstep]);
  const wizardTop = useRef<HTMLDivElement>(null);
  const fresh = !from && !initial.template && !initial.exportTo && !initial.query;
  useEffect(() => {
    if (!fresh) return;
    let live = true;
    store.templates().then((t) => live && setSaved(t), () => undefined);
    return () => {
      live = false;
    };
  }, [fresh]);


  // Search datasets feed the Dataset picker (and the Lakehouse export targets).
  const [sourceError, setSourceError] = useState<string>();
  useEffect(() => {
    api.searchDatasets().then(setSearchDatasets, (e: unknown) => setSourceError(e instanceof Error ? e.message : String(e)));
  }, []);
  const sourceItems = useMemo(
    () =>
      (searchDatasets ?? [])
        .filter((d) => !d.id.startsWith(CACHE_DATASET_PREFIX) && shownInPreview(d.id))
        .map((d) => ({ id: d.id, label: d.id, description: [datasetSource(d), d.description].filter(Boolean).join(' · ') })),
    [searchDatasets],
  );

  // Load export targets the first time an export option is chosen.
  useEffect(() => {
    if (delivery !== 'export' && delivery !== 'lake') return;
    const fail = (e: unknown) => setDatasetsError(e instanceof Error ? e.message : String(e));
    if (delivery === 'lake') {
      if (!lakeDatasets && destinations.some((d) => d.kind === 'lake')) api.listDatasets(settings.lakeId).then(setLakeDatasets).catch(fail);
      if (destinations.some((d) => d.kind === 'search')) {
        if (!searchDatasets) api.searchDatasets().then(setSearchDatasets).catch(fail);
        if (!engines && !enginesError) api.listEngines().then(setEngines, (e: unknown) => setEnginesError(e instanceof Error ? e.message : String(e)));
      }
      return;
    }
    if (exportKind === 'lake' && !lakeDatasets) api.listDatasets(settings.lakeId).then(setLakeDatasets).catch(fail);
    if (exportKind === 'search' && !searchDatasets) api.searchDatasets().then(setSearchDatasets).catch(fail);
    if (exportKind === 'search' && !engines && !enginesError)
      api.listEngines().then(setEngines, (e: unknown) => setEnginesError(e instanceof Error ? e.message : String(e)));
  }, [delivery, exportKind, lakeDatasets, searchDatasets, settings.lakeId, engines, enginesError, destinations]);

  // Running runs, for How it runs: read again every REFRESH_SECONDS while that step shows, and on Refresh.
  const [summariesAt, setSummariesAt] = useState<number>();
  const [summariesBusy, setSummariesBusy] = useState(false);
  // And what else Cribl Search is running (Search history, newest LOAD_CHECK_JOBS): searches not this
  // app's, less those of this app's runs that run in the browser (they are the user's own searches).
  const [outside, setOutside] = useState<number>();
  const refreshSummaries = () => {
    setSummariesBusy(true);
    Promise.all([store.summaries(), api.listJobs({ limit: LOAD_CHECK_JOBS }).catch(() => undefined)])
      .then(([s, jobs]) => {
        setSummaries(s);
        setSummariesAt(Date.now());
        if (jobs) {
          const inBrowser = s.filter((x) => x.status === 'running' && x.engine === 'browser').reduce((n, x) => n + (x.running ?? 0), 0);
          setOutside(Math.max(0, otherSearches(jobs.items, new Set()).outside - inBrowser));
        }
      })
      .catch(() => setSummaries((s) => s ?? []))
      .finally(() => setSummariesBusy(false));
  };
  const watchingRuns = view === 'form' || wstep === 1;
  useEffect(() => {
    if (!watchingRuns) return;
    const t = window.setInterval(() => { if (document.visibilityState === 'visible') refreshSummaries(); }, REFRESH_SECONDS * 1000);
    return () => window.clearInterval(t);
  }, [watchingRuns]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    refreshSummaries();
    if (initial.scheduleId) store.getSchedule(initial.scheduleId).then(setEditing, () => undefined);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    api.workerGroups().then(setGroups).catch((e) => setGroupsError(e instanceof Error ? e.message : String(e)));
    api.listUsageGroups().then(setUsageGroups, (e: unknown) => setUsageError(e instanceof Error ? e.message : String(e)));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // The row limit follows the results limit chunks really run under, until you set it yourself.
  // Concurrent-search limit from the Usage Group, when it is a plain count (shared/stagger.ts).
  const searchCap = useMemo(() => (usageGroups ? capacityOf(usageGroups, [window.CRIBL_APP_ID ?? 'search-splitter']) : undefined), [usageGroups]);
  const usageLimit = usageGroups ? effectiveResultsLimit(usageGroups, groupFor(usageGroups, [window.CRIBL_APP_ID ?? 'search-splitter'])).effective : undefined;
  useEffect(() => {
    if (rowLimitTouched) return;
    const n = maxResults ?? usageLimit;
    if (n) setRowLimit(n);
  }, [usageLimit, maxResults, rowLimitTouched]);

  // Re-express the times when the zone changes so the instants stay the same.
  const changeTz = (next: TimeZoneMode) => {
    const s = fromInputValue(startText, tz);
    const e = isNowText(endText) ? undefined : fromInputValue(endText, tz);
    if (s !== undefined) setStartText(toInputValue(s, next));
    if (e !== undefined) setEndText(toInputValue(e, next));
    setTz(next);
  };

  const earliest = fromInputValue(startText, tz);
  const endsNow = isNowText(endText);
  const latest = parseEnd(endText, tz, nowSec());
  const chunkSeconds = toSeconds(chunkAmount || 0, unit);
  const runIdPreview = useMemo(() => newRunId(), []);

  // Migrate from Splunk: the goal's panel builds the query and RunConfig.splunk (components/SplunkPanel).
  const [splunkDraft, setSplunkDraft] = useState<SplunkDraft>(() => draftFromConfig(from?.splunk));
  const splunkOn = !hist && (goalId === 'splunk' || (goalId === undefined && !!from?.splunk));
  // Migrate from another tool (Exabeam, Grafana, … or any API): components/VendorPanel and shared/vendors.ts.
  const goalVendor = TEMPLATES.find((t) => t.id === goalId)?.vendor;
  const [vendorDraft, setVendorDraft] = useState<VendorDraft>(() => vendorDraftFrom(from?.vendor, goalVendor));
  const vendorOn = !hist && !splunkOn && (!!goalVendor || (goalId === undefined && !!from?.vendor));
  useEffect(() => {
    // A different tool's goal: start its panel afresh (any API keeps the tool picked inside it).
    if (goalVendor && goalVendor !== 'api' && vendorDraft.vendor !== goalVendor) setVendorDraft(vendorDraftFrom(undefined, goalVendor));
    if (goalVendor === 'api' && !vendorById(vendorDraft.vendor)?.generic) setVendorDraft(vendorDraftFrom(undefined, 'api'));
  }, [goalVendor]); // eslint-disable-line react-hooks/exhaustive-deps
  const vendorParts = useMemo(() => (vendorOn ? vendorDraftParts(vendorDraft, (searchDatasets ?? []).map((d) => d.id)) : undefined), [vendorOn, vendorDraft, searchDatasets]);
  const vendorName = vendorOn ? vendorById(vendorDraft.vendor)?.name : undefined;
  /** The tool whose panel builds the query (it is read-only then). */
  const builtBy = splunkOn ? 'Splunk' : vendorName;
  const splunkCfg = splunkOn ? draftToConfig(splunkDraft) : vendorParts?.splunk;
  const splunkPaged = splunkCfg?.mode === 'paged';
  // Migrating: the Search box shows the tool's own query (Simple) and the KQL built around it (Advanced).
  const [queryView, setQueryView] = useState<'simple' | 'advanced'>('simple');
  const vendorStream = vendorOn ? resolveVendor({ vendor: vendorDraft.vendor, backend: vendorDraft.backend, stream: vendorDraft.stream, custom: vendorDraft.vendor === CUSTOM_ID ? vendorDraft.custom : undefined }).stream : undefined;
  const sourceQuery: { label: string; value: string; placeholder: string; help: string; required: boolean; set: (v: string) => void } | undefined =
    splunkOn && splunkDraft.source !== 'archive'
      ? {
          label: 'Splunk search (SPL)', value: draftSpl(splunkDraft), placeholder: 'index=main sourcetype=access_combined status>=500', required: true,
          help: 'Type it as in Splunk\'s search bar: index=…, sourcetype=…, | stats … Leave out earliest= and latest=: each chunk sends Splunk its own window. Advanced shows the KQL the app wraps around it.',
          set: (v: string) => setSplunkDraft((d) => ({ ...d, ownSpl: true, spl: v })),
        }
      : vendorOn && vendorStream?.query
        ? {
            label: vendorStream.query.label, value: vendorDraft.query, placeholder: vendorStream.query.placeholder, required: !vendorStream.query.default,
            help: `${vendorStream.query.help}${vendorStream.query.default ? ` Empty means ${vendorStream.query.default}.` : ''} No time range: each chunk sends its own window. Advanced shows the KQL the app wraps around it.`,
            set: (v: string) => setVendorDraft((d) => ({ ...d, query: v })),
          }
        : undefined;
  const simpleQuery = !!builtBy && !!sourceQuery && queryView === 'simple';
  // Test query's window (Step 1): the first chunk's by default, or a recent span, or one you type.
  const [testOver, setTestOver] = useState<TestOver>('range');
  const nameBase = defaultRunBase(TEMPLATES.find((t) => t.id === goalId)?.title, query);
  useEffect(() => {
    if (!nameTyped) setName(defaultRunName(nameBase, nameStamp));
  }, [nameTyped, nameBase, nameStamp]);
  useEffect(() => {
    if (!splunkOn) return;
    const q = draftQuery(splunkDraft);
    if (q !== undefined) setQuery((old) => (old === q ? old : q));
    if (splunkDraft.source === 'oneshot') setSourceLimit((v) => v || SPLUNK_ONESHOT_LIMIT);
  }, [splunkOn, splunkDraft]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!vendorParts) return;
    setQuery((old) => (old === vendorParts.query ? old : vendorParts.query));
    setSourceLimit(vendorParts.sourceLimit ?? 0);
  }, [vendorParts?.query, vendorParts?.sourceLimit]); // eslint-disable-line react-hooks/exhaustive-deps

  // A Generic HTTP API dataset in the query: its time arguments and limit per call need care (SEARCH-15283).
  const httpSource = !hist && datasetsInQuery(query).some((id) => searchDatasets?.find((d) => d.id === id)?.type === HTTP_DATASET_TYPE);
  const baseConfig: RunConfig = {
    name: name.trim() || `Run ${new Date().toLocaleString()}`,
    query,
    earliest: earliest ?? 0,
    latest: latest ?? 0,
    chunkSeconds,
    chunkLabel: chunkLabel(chunkAmount, unit),
    order,
    concurrency,
    delivery,
    send: delivery === 'direct' ? { group, url: group === CUSTOM_URL_GROUP ? url : undefined, tee, routing } : undefined,
    export:
      delivery === 'export'
        ? {
            kind: exportKind,
            datasetId: exportDataset.trim(),
            lakeId: exportKind === 'lake' ? settings.lakeId : undefined,
            create:
              exportKind === 'lake'
                ? exportCreate
                  ? { retentionDays: exportRetention, searchVersion: lakeVersion, suffix: exportSuffix || undefined, format: lakeFormat }
                  : undefined
                : lhMode === 'new'
                  ? {
                      retentionDays: exportRetention,
                      engineId: (engineChoice === NEW_ENGINE ? newEngineId : engineChoice).trim(),
                      newEngine: engineChoice === NEW_ENGINE ? { tierSize: newEngineSize } : undefined,
                      suffix: exportSuffix || undefined,
                    }
                  : undefined,
            tag: exportTag,
            tee: exportTee,
          }
        : undefined,
    lake:
      delivery === 'lake'
        ? {
            lakeId: settings.lakeId,
            datasetId: cacheDatasetId(runIdPreview),
            retentionDays: settings.cacheRetentionDays,
            exportClause: settings.exportClause,
            tee,
            searchVersion: lakeVersion,
            deleteAfterSend: deleteAfter,
            autoSend,
            destinations: destinations.map((d) => (d.kind === 'stream' && d.send?.group !== CUSTOM_URL_GROUP ? { ...d, send: { group: d.send?.group ?? 'default', tee: false, routing: d.send?.routing } } : d)),
          }
        : undefined,
    rowLimit,
    sourceLimit: httpSource && !splunkPaged && sourceLimit > 0 ? sourceLimit : undefined,
    ...(splunkCfg ? { splunk: splunkCfg } : {}),
    ...(vendorParts ? { vendor: vendorParts.config } : {}),
    autoSplit: autoSplit && delivery === 'search',
    minChunkSeconds: 60,
    retries,
    jobTimeoutMinutes: timeoutMin,
    timeZone: tz,
    extraFields: fields.filter((f) => f.name.trim()),
    tags: tagsOn && tagTemplates.length ? { field: tagField.trim(), templates: tagTemplates, values: [] } : undefined,
    eventTime: eventTimeOn && eventField.trim() ? { field: eventField.trim(), unit: eventUnit } : undefined,
    maxResults,
    targetEvents: sizeBy === 'events' ? targetEvents : undefined,
    adaptive: adaptive || undefined,
    stallMinutes: stallMin > 0 ? stallMin : undefined,
    tuneConcurrency: tune || undefined,
    launchGapSeconds: launchGap > 0 ? launchGap : undefined,
    alert: alertFrom(alertEvs, delivery === 'lake', alertNotify, alertCadence),
    stageMessages: stageMsgs,
    verifyCounts: verifyCounts || undefined,
    lateRecountMinutes: lateRecount > 0 ? lateRecount : undefined,
  };
  const config = hist ? asHistoryRun(baseConfig, hist.jobs, hist.from) : baseConfig;
  // Only runs routed to a Cribl Lake Destination carry the Lake arrival settings.
  const stagedLake = stagedLakeOutputs(config);
  if (stagedLake.length) {
    if (!lakeArrival) config.lakeArrivalCheck = false;
    else if (lakeWait !== LAKE_ARRIVAL_MIN_SECONDS) config.lakeArrivalWaitSeconds = lakeWait;
  }

  const issues = hist || (builtBy && !query.trim()) ? [] : checkQuery(query, delivery);
  // Each problem with the step it is fixed on, so Still needed can say where (no step: not yours to fix).
  const queryDatasets = useMemo(() => datasetsInQuery(query), [query]);
  const queryDataset = queryDatasets[0];
  // How the source is partitioned (shared/partitions.ts): a day-partitioned source is offered Event
  // time once, and chunks are aligned to whole days. New Lake datasets are Parquet by default.
  const srcDataset = searchDatasets?.find((d) => d.id === queryDataset);
  // Generic HTTP API datasets don't get the time range (SEARCH-15283); others need no advice.
  const queryHttp = useMemo(() => (hist ? [] : (searchDatasets ?? []).filter((d) => d.type === HTTP_DATASET_TYPE && queryDatasets.includes(d.id))), [hist, searchDatasets, queryDatasets]);
  // Generic HTTP providers' endpoints, read once each, so the advice can name the API's own arguments.
  const [providers, setProviders] = useState<Record<string, HttpProvider | null>>({});
  useEffect(() => {
    for (const d of queryHttp) {
      if (!d.provider || d.provider in providers) continue;
      const id = d.provider;
      setProviders((p) => ({ ...p, [id]: null }));
      api.httpProvider(id).then((pv) => pv && setProviders((p) => ({ ...p, [id]: pv })), () => undefined);
    }
  }, [queryHttp]); // eslint-disable-line react-hooks/exhaustive-deps
  const provAdvice = useMemo(() => {
    for (const d of queryHttp) {
      const pv = d.provider ? providers[d.provider] : undefined;
      if (pv) return { ...providerAdvice(query, d, pv), datasetId: d.id };
    }
    return undefined;
  }, [queryHttp, providers, query]);
  // The provider takes time arguments the query doesn't pass: add them as {{earliest}}/{{latest}} by
  // itself, once per dataset (removing them again is the user's call), with Undo in the advice.
  const autoTimeArgs = useRef(new Set<string>());
  const [timeArgsUndo, setTimeArgsUndo] = useState<{ before: string; after: string }>();
  useEffect(() => {
    if (!provAdvice?.fix || autoTimeArgs.current.has(provAdvice.datasetId)) return;
    autoTimeArgs.current.add(provAdvice.datasetId);
    setTimeArgsUndo({ before: query, after: provAdvice.fix });
    setQuery(provAdvice.fix);
  }, [provAdvice]); // eslint-disable-line react-hooks/exhaustive-deps
  const undoable = timeArgsUndo && timeArgsUndo.after === query ? timeArgsUndo : undefined;
  const setupIssues: Array<Omit<SetupIssue, 'step'> & { step?: SetupIssue['step'] }> = validateSetup(config, settings);
  // Every other variable the provider uses must be set in the query: Cribl fails the search otherwise
  // ("must be set to exact values by Provider", live 2026-12-09). Only the user knows the value.
  // (A Splunk job + pages run fills sid, offset and count itself.)
  const unsetProviderArgs = provAdvice && !splunkPaged ? provAdvice.missing.filter((m) => !provAdvice.params.some((x) => x.name === m && x.time)) : [];
  if (unsetProviderArgs.length) setupIssues.push({ step: 0, message: `Set ${unsetProviderArgs.join(' and ')} in the query (for example ${unsetProviderArgs.map((n) => `${n}='…'`).join(' ')}): the ${provAdvice?.datasetId} provider uses ${unsetProviderArgs.length > 1 ? 'them' : 'it'}, and Cribl fails the search without ${unsetProviderArgs.length > 1 ? 'them' : 'it'}.` });
  if (eventTimeOn && !eventField.trim()) setupIssues.push({ step: 2, message: 'Partition time: choose the event\'s time field (Load an example event lists them), or use _time.' });
  if (earliest === undefined && !hist) setupIssues.unshift({ step: 1, message: 'Enter a valid start date and time.' });
  if (latest === undefined && !hist) setupIssues.unshift({ step: 1, message: 'Enter a valid end date and time.' });
  // The name the new dataset gets if the run starts now (with the suffix, the current UTC hour).
  const newDatasetName = withDatasetSuffix(config, Date.now()).export?.datasetId ?? exportDataset.trim();
  const creatingDataset = delivery === 'export' && (exportKind === 'lake' ? exportCreate : lhMode === 'new');
  const nameConflict =
    delivery === 'export' && exportKind === 'lake' && exportCreate && lakeDatasets && exportDataset.trim()
      ? lakeNameConflict(newDatasetName, lakeDatasets)
      : undefined;
  if (nameConflict) setupIssues.push({ step: 2, message: nameConflict });
  for (const m of Object.values(pendingEntries)) setupIssues.push({ step: 2, message: m });
  const engineBlockers = !backend
    ? ['Checking that the server-side engine is available…']
    : !backend.available
      ? [`Runs execute on Cribl, and the server-side engine is not available: ${backend.reason}`]
      : [];
  setupIssues.push(...engineBlockers.map((message) => ({ message })));
  const findings = useMemo(() => scanConfig(config), [JSON.stringify(config.extraFields), JSON.stringify(config.tags?.templates), config.send?.url, config.alert?.send?.url]); // eslint-disable-line react-hooks/exhaustive-deps
  if (findings.length && !ackSecrets) setupIssues.push({ step: 3, message: 'Check the possible secrets or personal data in that warning, then tick its box.' });
  const target = deliveryTarget(config);
  const overlaps = useMemo(
    () => (summaries && earliest !== undefined && latest !== undefined ? findOverlaps(config, summaries, target) : []),
    [summaries, target, earliest, latest, query, delivery], // eslint-disable-line react-hooks/exhaustive-deps
  );
  if (overlaps.length && !ackOverlap) setupIssues.push({ step: 3, message: 'Earlier runs delivered this time range to the same destination. To deliver it again, tick "Deliver them anyway" in that warning.' });
  const errors = setupIssues.map((i) => i.message);
  const n = hist ? historyChunks(hist).length : earliest !== undefined && latest !== undefined ? countChunks(earliest, latest, chunkSeconds) : 0;
  const parts = n > settings.maxChunks ? splitIntoParts(config, settings.maxChunks) : undefined;
  const plan = useMemo(
    () => (hist ? historyChunks(hist).slice(0, settings.maxChunks) : n > 0 && n <= settings.maxChunks ? planChunks(earliest!, latest!, chunkSeconds) : []),
    [earliest, latest, chunkSeconds, n, settings.maxChunks, hist],
  );

  // Section status for the progress stepper and the summary.
  const queryOk = hist ? hist.jobs.length > 0 : !!query.trim() && !issues.some((i) => i.level === 'error');
  const timeOk = hist ? n > 0 : earliest !== undefined && latest !== undefined && latest > earliest && n > 0 && n <= settings.maxChunks;
  const deliveryOk =
    delivery === 'export'
      ? !!config.export && !validateExportTarget(config.export)
      : delivery === 'search'
        ? true
        : delivery === 'lake'
          ? !validateDestinations(config.lake?.destinations ?? []).length
          : !!config.send && !validateSendTarget(config.send);
  const timeAdvice = hist || splunkPaged ? undefined : (provAdvice ?? httpTimeAdvice(query, queryDatasets.map((id) => ({ id, type: searchDatasets?.find((d) => d.id === id)?.type }))));
  const srcAdvice = useMemo(() => (srcDataset ? partitionAdvice(srcDataset) : undefined), [srcDataset]);
  const prefilledFor = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!srcAdvice?.coarse || !srcDataset || prefilledFor.current === srcDataset.id || from) return;
    prefilledFor.current = srcDataset.id;
    if (!eventField.trim() && srcAdvice.eventTime) { setEventField(srcAdvice.eventTime.field); setEventUnit(srcAdvice.eventTime.unit); }
  }, [srcAdvice, srcDataset]); // eslint-disable-line react-hooks/exhaustive-deps
  const tagSuggestions = useMemo(
    () => suggestTags({ datasets: queryDatasets, delivery, exportKind, sourceKinds: queryDatasets.map((d) => searchDatasets?.find((x) => x.id === d)?.type ?? '') }),
    [queryDatasets, delivery, exportKind, searchDatasets],
  );
  const tips = useMemo(
    () => queryTips({ query, delivery, tee: delivery === 'direct' ? tee : undefined, estimate: estimate?.est, rangeSeconds: earliest !== undefined && latest !== undefined ? latest - earliest : undefined }),
    [query, delivery, tee, estimate?.est, earliest, latest],
  );
  const projected = useMemo(() => projectedFields(query), [query]);
  const waves = Math.ceil(n / Math.max(1, concurrency));
  const estimateMs = test?.state === 'done' && test.ms ? waves * test.ms : undefined;
  const stepVariant = (ok: boolean, touched: boolean) => (ok ? 'complete' : touched || submitted ? 'current' : 'waiting');

  function countBy(field: string) {
    setQuery((q) => `${trimTrailingPipe(q)} | summarize count() by ${/^[A-Za-z_][A-Za-z0-9_]*$/.test(field) ? field : `["${field}"]`}`);
    setFieldsOpen(false);
  }

  // Ctrl/Cmd+Enter starts the run from anywhere on the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('start-run')?.click();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const exportItems =
    exportKind === 'lake'
      ? (lakeDatasets ?? []).filter((d) => !d.id.startsWith(CACHE_DATASET_PREFIX) && !d.deletionStartedAt).map((d) => ({ id: d.id, label: d.id, description: d.description }))
      : (searchDatasets ?? []).filter((d) => d.lakehouse).map((d) => ({ id: d.id, label: d.id, description: d.description }));
  if (exportDataset && !exportItems.some((i) => i.id === exportDataset)) exportItems.unshift({ id: exportDataset, label: exportDataset, description: undefined });

  const groupItems = [
    { id: 'default', label: 'default' },
    ...(groups ?? []).filter((g) => g.id !== 'default').map((g) => ({ id: g.id, label: g.name === g.id ? g.id : `${g.name} (${g.id})` })),
    { id: CUSTOM_URL_GROUP, label: 'Custom URL (IP or DNS name of an HTTP Source)…' },
  ];

  function currentTestWindow() {
    const firstChunk = plan.length ? (order === 'newest' ? plan[plan.length - 1] : plan[0]) : undefined;
    return testWindow(testOver, firstChunk, Math.floor(Date.now() / 1000), { earliest, latest });
  }
  const testLabel = testOver === 'first' ? "the first chunk's window" : testOver === 'range' ? "the run's time range" : (TEST_OVER_ITEMS.find((i) => i.id === testOver)?.label ?? '').toLowerCase();
  // The Fields panel: a dataset whose provider needs arguments is sampled through the built query.
  const fieldsSample = (() => {
    if (!builtBy || splunkPaged || !query.trim()) return undefined;
    const w = currentTestWindow();
    if ('error' in w) return undefined;
    const q = splunkOn && splunkCfg ? oneshotQuery({ ...splunkCfg, spl: `${splunkCfg.spl} | head 500` }) : `${query} | limit 500`;
    return { query: q, earliest: w.earliest, latest: w.latest, label: `in ${testLabel}` };
  })();

  async function runTest() {
    if (!query.trim()) return;
    const w = currentTestWindow();
    if ('error' in w) return setTest({ state: 'error', message: w.error });
    const first = w;
    setTest({ state: 'running' });
    const t0 = Date.now();
    try {
      if (splunkCfg?.mode === 'paged') {
        // Job + pages: start the Splunk job for the first window, wait for it, read the first 20 events.
        const window = `${fmtTime(first.earliest, tz)} to ${fmtTime(first.latest, tz)} (${tzLabel(tz)})`;
        const r = await testPaged(api, splunkCfg, first.earliest, first.latest, 20);
        setTest({ state: 'done', rows: r.rows, total: r.expected ?? r.rows.length, ms: Date.now() - t0, window: `${window}; ${jobTool(splunkCfg)} ${splunkCfg.api === 'xsiam' ? 'query' : 'job'} ${r.sid}${r.expected !== undefined ? `, ${r.expected.toLocaleString()} events in this window` : ''}` });
        return;
      }
      const q = previewQuery(query, 'first', 20);
      const filled = hasTimeTokens(q) ? fillTimeTokens(q, first.earliest, first.latest) : undefined;
      const window = `${fmtTime(first.earliest, tz)} to ${fmtTime(first.latest, tz)} (${tzLabel(tz)})`;
      let id = '';
      // A test that failed because Cribl couldn't provision compute never read anything: run it once more.
      for (let attempt = 1; ; attempt++) {
        id = await api.createJob(q, first.earliest, first.latest);
        await store.trackJob({ id, query: filled ?? q, source: 'New run · Test query', at: Date.now(), earliest: first.earliest, latest: first.latest }).catch(() => undefined);
        try {
          await api.waitForJob(id, {
            timeoutMs: 120_000,
            timeoutMessage: `The test search is taking longer than 2 minutes. It keeps running in the background as job ${id}; open it from Jobs and logs.`,
            onProvisioning: (p) => setTest((t) => (t?.state === 'running' ? { state: 'running', provisioning: p } : t)),
          });
          break;
        } catch (e) {
          if (e instanceof ProvisioningError && attempt < 2) continue;
          throw e;
        }
      }
      const res = await api.results(id, 20);
      setTest({ state: 'done', rows: res.rows, total: res.total, ms: Date.now() - t0, window, ...(filled ? { filled } : {}), ...(httpSource && stampedWithWindowEnd(res.rows, first.latest) ? { stamped: true } : {}) });
    } catch (e) {
      setTest({ state: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  // Migrate from Splunk, oneshot: Splunk counts the window (a oneshot call stops at 50,000).
  const measure = (e: number, l: number, my: number): Promise<Sample> => measureWindow(api, query, e, l, () => my === sizeGen.current, splunkCfg?.mode === 'oneshot' ? splunkSizeQuery(splunkCfg) : undefined);

  /**
   * Estimates the data cheaply. Ranges up to a day are counted in full (one search). Longer ranges are
   * sampled: six 10-minute windows spread across the range, three at a time, scaled up to the whole
   * range. The samples also time the searches, which says how hard the data is to search.
   * A newer estimate supersedes an older one; its searches are canceled and its answer ignored.
   */
  async function recommend() {
    if (earliest === undefined || latest === undefined || latest <= earliest) return;
    const my = ++sizeGen.current;
    const key = `${query}|${earliest}|${latest}`;
    // Job + pages: a results page needs a Splunk job first, so nothing can be counted up front.
    if (!query.trim() || splunkPaged || checkQuery(query, delivery).some((i) => i.level === 'error')) {
      setSuggesting(false);
      return setEstimate({ sampled: false, key });
    }
    setSuggesting(true);
    const range = latest - earliest;
    const sampled = range > FULL_COUNT_MAX_SECONDS;
    // Storage objects (Lake, S3 and other object stores): a listing, no data read, so run it alongside.
    const dsIds = splunkCfg || vendorOn ? [] : datasetsInQuery(query).filter((d) => !d.includes('*'));
    if (dsIds.length) {
      setStorage({ key });
      api
        .runAndWait(objectsQuery(dsIds), earliest, latest, 100, 60_000)
        .then((r) => my === sizeGen.current && setStorage({ key, s: parseObjects(r.rows, dsIds) }))
        .catch((e: unknown) => my === sizeGen.current && setStorage({ key, error: e instanceof Error ? e.message : String(e) }));
    } else setStorage(undefined);
    try {
      const windows = sampled ? sampleWindows(earliest, latest) : [{ earliest, latest }];
      const samples: Sample[] = [];
      const errors: string[] = [];
      const queue = [...windows];
      await Promise.all(
        Array.from({ length: Math.min(3, queue.length) }, async () => {
          for (let w = queue.shift(); w; w = queue.shift()) {
            try {
              samples.push(await measure(w.earliest, w.latest, my));
            } catch (e) {
              errors.push(e instanceof Error ? e.message : String(e));
            }
          }
        }),
      );
      if (my !== sizeGen.current) return;
      const enough = sampled ? samples.length >= 2 : samples.length === 1;
      const est = enough ? estimateFromSamples(samples, range) : undefined;
      setEstimate({
        est,
        sampled,
        key,
        note: est
          ? errors.length ? `${errors.length} of ${windows.length} samples failed, so the estimate is less certain.` : undefined
          : `Couldn't count events (${errors[0] ?? 'no result'}), so this is based on the time range only.`,
      });
    } finally {
      if (my === sizeGen.current) setSuggesting(false);
    }
  }

  // Keep the estimate current: re-estimate once you stop editing the query or range.
  useEffect(() => {
    if (!autoSize && sizeBy !== 'events') return;
    if (estimate?.key === `${query}|${earliest}|${latest}`) return;
    const t = setTimeout(() => void recommend(), 1500);
    return () => clearTimeout(t);
  }, [autoSize, sizeBy, query, earliest, latest]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sizing from the estimate. The row limit only matters where Cribl can cut events off
  // (shared/limits.ts); writing chunks are assumed to take twice as long as a count.
  const writes = delivery !== 'search';
  const sizingInput = useMemo<SuggestInput | undefined>(() => {
    if (earliest === undefined || latest === undefined || latest <= earliest) return undefined;
    const est = estimate?.est;
    return {
      earliest,
      latest,
      rowLimit,
      maxChunks: settings.maxChunks,
      maxConcurrency: settings.maxConcurrency,
      estimatedEvents: est?.events,
      rowBound: rowLimitApplies({ delivery, export: delivery === 'export' ? { kind: exportKind, datasetId: '', tag: false, tee: exportTee } : undefined }),
      peakFactor: est?.peak,
      // An API call's time follows what it returns, not the window, so the sampled cost per second of
      // data doesn't scale for Generic HTTP sources: no time estimate for them.
      searchCost: httpSource ? undefined : est?.cost,
      writeFactor: writes ? DEFAULT_WRITE_FACTOR : 1,
      timeoutSeconds: timeoutMin * 60,
      ...(httpSource && sourceLimit > 0 ? { sourceLimit } : {}),
      partitionSeconds: srcAdvice?.coarse ? (srcAdvice.layout ? partitionSeconds(srcAdvice.layout.timeUnit) : 86_400) : undefined,
    };
  }, [earliest, latest, rowLimit, settings.maxChunks, settings.maxConcurrency, estimate, delivery, exportKind, exportTee, writes, timeoutMin, srcAdvice, httpSource, sourceLimit]);
  const presets = useMemo(() => (sizingInput ? chunkPresets(sizingInput) : []), [sizingInput]);
  const suggestion = useMemo(
    () => presets.find((p) => p.id === preset)?.suggestion ?? presets.find((p) => p.id === 'balanced')?.suggestion ?? (sizingInput ? suggestChunking(sizingInput) : undefined),
    [presets, preset, sizingInput],
  );
  const options = useMemo(() => (sizingInput && suggestion && estimate ? chunkOptions(sizingInput, concurrency, suggestion) : []), [sizingInput, suggestion, estimate, concurrency]);

  // How the chunks were chosen, in plain words (Easy shows it; Expert has it under the estimate).
  const explainSource: ExplainSource = splunkCfg?.mode === 'paged'
    ? { kind: 'paged', name: jobTool(splunkCfg) }
    : splunkCfg?.mode === 'oneshot' ? { kind: 'splunk-oneshot' } : httpSource ? { kind: 'http', name: vendorName } : { kind: 'cribl' };
  const explanation = useMemo(
    () => (sizingInput ? explainChunking({ input: sizingInput, suggestion: estimate || splunkPaged ? suggestion : undefined, source: explainSource, concurrency, events: estimate?.est?.events, sampled: estimate?.sampled }) : { headline: 'Set a time range first.', steps: [] }),
    [sizingInput, suggestion, estimate, splunkPaged, explainSource.kind, vendorName, concurrency], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // Easy mode keeps a new run on the recommended, Balanced, time-sized chunks. A copied run keeps its own.
  const easy = mode === 'easy' && !hist;
  useEffect(() => {
    if (!easy || from) return;
    setSizeBy('time');
    setPreset('balanced');
    setAutoSize(true);
  }, [easy]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sized by events per chunk: the chunk size follows the estimated event rate.
  const bySize = useMemo(
    () => (sizeBy === 'events' && estimate?.est && earliest !== undefined && latest !== undefined ? sizeForEvents(targetEvents, estimate.est.rate, latest - earliest, estimate.est.peak) : undefined),
    [sizeBy, targetEvents, estimate, earliest, latest],
  );
  useEffect(() => {
    if (!bySize) return;
    setAutoSize(false);
    setChunkAmount(bySize.amount);
    setUnit(bySize.unit);
  }, [bySize?.seconds]); // eslint-disable-line react-hooks/exhaustive-deps

  // Apply the recommendation while Recommended chunks is on.
  useEffect(() => {
    if (!autoSize || !suggestion || suggesting) return;
    setChunkAmount(suggestion.amount);
    setUnit(suggestion.unit);
    setConcurrency(suggestion.concurrency);
  }, [autoSize, suggestion?.seconds, suggestion?.concurrency, suggesting]); // eslint-disable-line react-hooks/exhaustive-deps

  // Big chunks and tee don't mix: the job keeps at most the row limit of results (so counts become
  // minimums), and a Lakehouse export with tee is cut off there. Turn tee off unless you chose it.
  const perChunkNow = estimate?.est ? Math.ceil(estimate.est.rate * chunkSeconds) : undefined;
  useEffect(() => {
    if (teeTouched || perChunkNow === undefined || rowLimit <= 0 || perChunkNow <= rowLimit * 0.5) return;
    if (delivery === 'export' && exportTee) {
      setExportTee(false);
      setTeeNote(`Turned off tee: each chunk averages ${fmtNum(perChunkNow)} events, more than a search job keeps (${fmtNum(rowLimit)}). ${exportKind === 'search' ? 'A Lakehouse export with tee is cut off at that limit.' : 'With tee the counts would stop at that limit.'}`);
    } else if (delivery === 'lake' && tee) {
      setTee(false);
      setTeeNote(`Turned off tee: each chunk averages ${fmtNum(perChunkNow)} events, more than a search job keeps (${fmtNum(rowLimit)}).`);
    }
  }, [perChunkNow, delivery, exportKind, rowLimit, teeTouched]); // eslint-disable-line react-hooks/exhaustive-deps

  const advisorContext: AdvisorContext = {
    query,
    datasets: queryDatasets,
    availableDatasets: sourceItems.map((i) => String(i.id)),
    fields: cachedFieldNames(queryDataset),
    earliestIso: earliest !== undefined ? new Date(earliest * 1000).toISOString() : undefined,
    latestIso: latest !== undefined ? new Date(latest * 1000).toISOString() : undefined,
    delivery: choice,
    destination: destinationText(config),
    chunk: config.chunkLabel,
    chunks: n,
    rowLimit,
    estimate: estimate?.est,
    tips,
  };

  usePageNote(
    `Their New run draft (not started): query ${query.trim() ? `\`${query.trim().slice(0, 300)}\`` : '(empty)'}; ${advisorContext.earliestIso && advisorContext.latestIso ? `${advisorContext.earliestIso} to ${advisorContext.latestIso}` : 'no time range yet'}; ${DELIVERY_LABEL[choice] ?? choice} (${advisorContext.destination}); ${n} chunks of ${config.chunkLabel}, ${concurrency} at a time.`,
  );

  /** Applies settings Billy recommended. Each change is one the user could make by hand. */
  function applyRecommendation(rec: Recommendation) {
    const changed: string[] = [];
    if (rec.query) {
      setQuery(rec.datasets?.length ? withDatasets(rec.query, rec.datasets) : rec.query);
      changed.push('query');
    } else if (rec.datasets?.length) {
      setQuery((q) => withDatasets(q, rec.datasets!));
      changed.push('datasets');
    }
    if (rec.delivery) {
      setChoice(rec.delivery);
      changed.push('delivery');
    }
    const sec = rec.chunk ? chunkToSeconds(rec.chunk) : undefined;
    if (sec) {
      if (sec % 86_400 === 0) applySize(sec / 86_400, 'days');
      else if (sec % 3600 === 0) applySize(sec / 3600, 'hours');
      else applySize(Math.max(1, Math.round(sec / 60)), 'minutes');
      changed.push('chunk size');
    }
    if (rec.tee !== undefined) {
      setTeeTouched(true);
      setTeeNote(undefined);
      if ((rec.delivery ?? choice).startsWith('export-')) setExportTee(rec.tee);
      else setTee(rec.tee);
      changed.push('tee');
    }
    if (changed.length) Toast.success(`Applied Billy's ${changed.join(', ')}. Check them, then use Test query.`);
  }

  /** You chose a size yourself, so stop replacing it. */
  function manualSize() {
    if (sizeBy === 'events') setSizeBy('time');
    if (!autoSize) return;
    setAutoSize(false);
  }

  function applySize(amount: number, u: ChunkUnit) {
    manualSize();
    setChunkAmount(amount);
    setUnit(u);
  }

  // What the run is expected to cost, and whether Settings require an approval for it.
  const cost = costPreview(config, {
    events: estimate?.est?.events,
    bytes: estimate?.est?.bytes ?? (storage?.s?.bytes || undefined),
    searchCost: estimate?.est?.cost,
    writeFactor: writes ? DEFAULT_WRITE_FACTOR : 1,
    chunks: n,
    streamCopies: streamCopies(config),
    extraFields: config.extraFields,
    totalSeconds: suggestion && suggestion.seconds === chunkSeconds ? suggestion.totalSeconds : options.find((o) => o.seconds === chunkSeconds)?.totalSeconds,
  });
  const approval = approvalReasons(cost, settings);

  // Recommended approach (shared/advice.ts): suggested from the size and the query, applied only
  // when the user chooses it. "Keep my choice" is remembered for this form only.
  const advice = useMemo(
    () => approachAdvice({
      delivery, exportKind, query, events: estimate?.est?.events, bytes: estimate?.est?.bytes,
      rangeSeconds: earliest !== undefined && latest !== undefined ? latest - earliest : undefined,
      concurrency, tuneConcurrency: tune, destinations: delivery === 'lake' ? destinations.length : undefined,
      partition: srcAdvice?.coarse
        ? { summary: srcAdvice.summary, daySeconds: srcAdvice.layout ? partitionSeconds(srcAdvice.layout.timeUnit) : 86_400, eventTimeSet: eventTimeOn && !!eventField.trim(), field: srcAdvice.eventTime?.field }
        : undefined,
      chunkSeconds, earliest,
    }),
    [delivery, exportKind, query, estimate?.est?.events, estimate?.est?.bytes, earliest, latest, concurrency, tune, destinations.length, srcAdvice, eventTimeOn, eventField, chunkSeconds],
  );
  const [keptAdvice, setKeptAdvice] = useState<Set<string>>(new Set());
  const applyAdvice = (a: Advice) => {
    if (a.action?.kind === 'use-send') {
      setChoice('direct');
      Toast.info('Switched to Direct to Stream. Pick the Worker Group, and check it has a route to where the events should land.');
    } else if (a.action?.kind === 'drop-sort' && a.action.query) {
      setQuery(a.action.query);
      Toast.info('Removed the stage that kept send on one node. Check the results with Test query.');
    } else if (a.action?.kind === 'event-time') {
      setEventTimeOn(true);
      if (!eventField.trim() && srcAdvice?.eventTime) { setEventField(srcAdvice.eventTime.field); setEventUnit(srcAdvice.eventTime.unit); }
      Toast.info('Event time is on. Use Check event time to see the hours the events land in.');
    } else if (a.action?.kind === 'align-day') {
      setChunkAmount(1);
      setUnit('days');
      Toast.info('Chunks are one day each.');
    } else if (a.action?.kind === 'tune-on') {
      setTune(true);
      Toast.info('Throughput tuning is on.');
    }
  };
  const costLine = [
    cost.events !== undefined ? `about ${fmtNum(cost.events)} events` : undefined,
    cost.bytes !== undefined ? `${fmtTB(cost.bytes)} read` : undefined,
    cost.chunks ? `${fmtNum(cost.chunks)} ${cost.chunks === 1 ? 'search' : 'searches'}` : undefined,
    cost.searchSeconds !== undefined ? `${fmtHours(cost.searchSeconds)} of search time in total` : undefined,
    cost.streamBytes !== undefined ? `about ${fmtTB(cost.streamBytes)} sent to Stream (estimate)` : undefined,
    cost.totalSeconds !== undefined ? `about ${fmtEstimate(cost.totalSeconds)} start to finish` : undefined,
  ].filter(Boolean).join(', ');

  async function doStart(approvedBy?: string) {
    setStarting(true);
    try {
      const extras = {
        estimate: { totalSeconds: cost.totalSeconds, events: cost.events, bytes: cost.bytes, searchSeconds: cost.searchSeconds, searches: cost.chunks, streamBytes: cost.streamBytes },
        approval: approval.length ? { by: approvedBy, at: Date.now(), reasons: approval } : undefined,
        start: parts ? undefined : runStartOf(startChoice),
        partsMode: startChoice.partsMode,
        staggerMinutes: startChoice.staggerMinutes,
      };
      if (parts) {
        const ids = await startPartRuns(parts, engine, extras);
        Toast.success(`${parts.length} runs created. ${startLine(startChoice, parts.length, () => undefined)}`);
        navigate(`/runs/${ids[0]}`);
        return;
      }
      const id = await startRun(config, engine, runIdPreview, extras);
      Toast.success(`Run "${config.name}" started on Cribl. You can close the app; it keeps going.`);
      navigate(`/runs/${id}`);
    } catch (e) {
      Toast.error(`Could not start the run: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setStarting(false);
    }
  }

  function onStart(splitParts = false) {
    setSubmitted(true);
    const blocking = splitParts ? errors.filter((e) => !/chunks\. The limit is/.test(e)) : errors;
    if (blocking.length) return;
    if (!splitParts && parts) return;
    const lines = [
      ...(splitParts && parts ? [`${parts.length} runs of up to ${fmtNum(settings.maxChunks)} chunks each, covering the whole range with no gaps or overlaps.`] : []),
      ...[startLine(startChoice, splitParts ? parts?.length : undefined, (id) => summaries?.find((x) => x.id === id)?.name)].filter((l): l is string => !!l),
      ...(costLine ? [`Expected: ${costLine}.`] : []),
      hist ? `${fmtNum(n)} saved ${n === 1 ? 'search' : 'searches'} from Search history, each read with $vt_results (not searched again) and delivered as one chunk, ${concurrency} at a time, run by Cribl (you can close the browser).` : `${fmtNum(n)} ${n === 1 ? 'search' : 'searches'} of ${config.chunkLabel}, ${concurrency} at a time, run by Cribl (you can close the browser).`,
    ];
    if (delivery === 'direct') lines.push(`Each chunk sends its events to Stream with: ${config.send && group === CUSTOM_URL_GROUP ? `send "${url}"` : `send${tee ? ' tee=true' : ''}${group !== 'default' ? ` group=${group}` : ''}`}.`);
    if (delivery === 'lake') {
      lines.push(`A temporary Lake dataset "${config.lake!.datasetId}" will be created (kept for up to ${settings.cacheRetentionDays} days if not deleted).`);
      lines.push(`Then it delivers the cache to ${destinations.map(describeDestination).join(', ')}, in batches of chunks, ${concurrency} ${concurrency === 1 ? 'search' : 'searches'} at a time. The source is read only once.`);
      for (const d of destinations) {
        const c = d.export?.create;
        if (!c?.newEngine) continue;
        const info = ENGINE_SIZE_INFO[c.newEngine.tierSize];
        lines.push(`The run first asks for the lakehouse engine "${c.engineId}" (${info.label}, up to ${info.perDay} a day) for ${describeDestination(d)}. Engines are billed by size until you delete them; the app never deletes one. It provisions while the chunks run, and delivery to that destination waits until it is Ready.`);
      }
      const created = destinations.filter((d) => d.export?.create);
      if (created.length) lines.push(`${created.map((d) => `${describeDestination(d)}${d.kind === 'search' ? ` (on engine ${d.export!.create!.engineId})` : ''}`).join(', ')} ${created.length === 1 ? 'is' : 'are'} created before the first batch if missing.`);
      lines.push(autoSend ? 'Deliver automatically is on: delivery starts once the cache is complete and its totals check out, with no further confirmation.' : 'Deliver automatically is off: when the cache is complete the run waits, and the run page asks you to confirm before anything is delivered.');
    }
    if (delivery === 'search') lines.push('Results stay in Cribl Search; nothing is sent.');
    if (config.eventTime) lines.push(`Each event's _time is set from ${config.eventTime.field} before it is written, so it is filed under its own hour.`);
    if (delivery === 'export') {
      const c = config.export?.create;
      if (c?.newEngine) {
        const info = ENGINE_SIZE_INFO[c.newEngine.tierSize];
        lines.push(`The run first creates the lakehouse engine "${c.engineId}" (${info.label}, up to ${info.perDay} a day). Engines are billed by size until you delete them, and provisioning can take several minutes; the run waits for it to be Ready.`);
      }
      const created = exportKind === 'lake' ? exportCreate : !!c;
      lines.push(`Each chunk writes its events to the ${exportKind === 'lake' ? 'Lake' : 'Search'} dataset "${created ? newDatasetName : exportDataset}"${created ? `, which is created first${c?.engineId ? ` on engine ${c.engineId}` : ''} with ${exportRetention} days retention if it does not exist` : ''}. Written events are not removed if you stop the run.`);
      if (created && exportKind === 'lake' && (c?.format || c?.partitions?.length)) lines.push(`The new Lake dataset is stored as ${c.format === 'parquet' ? 'Parquet' : 'JSON'}, partitioned by hour.`);
      if (exportTag) lines.push('Every event gets sc_run and sc_try fields, so the app can count each chunk exactly afterwards.');
    }
    const changes = planStreamChanges(plannedSetups(runIdPreview, config), (x) => routedTargets(config).find((t) => t.key === x.key)?.send.routing);
    if (changes.length && splitParts) lines.push('Each part adds and cleans up its own Route; a reusable Route is shared by every part.');
    if (changes.length) {
      const groups = [...new Set(changes.map((c) => c.group))].join(', ');
      lines.push(`The app adds these to Stream, then the run waits on hold until Worker Group ${groups} is committed and deployed: on the run page, Review, commit and deploy shows the exact files and diff and commits only the app's files after you confirm (or do it in Stream). It starts sending by itself once ${groups} runs that version. The cleanup at the end needs another commit and deploy.`);
    }
    const toLake = routedTargets(config).flatMap((t) => (t.send.routing ? lakeDestinationsOf(t.send.routing) : []));
    if (toLake.length) lines.push(lakeStagingText(toLake));
    if (toLake.length) lines.push(lakeArrival ? arrivalDelayText(config) : `The Lake arrival check is off, so nothing confirms the events reached Lake; search the dataset ${waitText(LAKE_ARRIVAL_MIN_SECONDS)} or more after the run ends. The Stream cleanup still waits ${waitText(LAKE_ARRIVAL_MIN_SECONDS)} after the last send.`);
    if (verifyCounts) lines.push(`Afterwards it counts the source for each chunk (${fmtNum(n)} count searches) and compares with what was delivered. That takes a while; the run page shows a dialog while it checks.`);
    if (lateRecount > 0) lines.push(`${lateRecount} minutes after it finishes, it counts each chunk again (${fmtNum(n)} more count searches) and reports any data that arrived late. Nothing is resent.`);
    if (delivery === 'export') {
      lines.push(exportTee ? 'Each chunk keeps its events in its search job (tee=true), so you can open them in the job viewer or Cribl Search.' : 'Each chunk keeps only export statistics in its search job (tee=false).');
    }
    setApprove({ lines, changes, splitParts, typed: '' });
  }

  // Warnings that need a tick or a choice before Start. The wizard shows them in its Review step,
  // next to the list of what still blocks Start; otherwise they are in the Summary card.
  const safeguards = (
    <>
      {approval.length > 0 && (
        <Alert appearance="warning" layout="inline" title="Needs approval to start">
          <ul className="tight-list">{approval.map((a) => <li key={a}>{a}</li>)}</ul>
          <Text variant="body-sm-normal">Start asks you to confirm by typing the run name, and the run records who approved it. Change the thresholds in Settings.</Text>
        </Alert>
      )}
      <SecretFindings findings={findings} ack={ackSecrets} setAck={setAckSecrets} />
      <OverlapWarning overlaps={overlaps} tz={tz} ack={ackOverlap} setAck={setAckOverlap} />
      {parts && (
        <Alert appearance="info" layout="inline" title={`Too many chunks for one run: split it into ${parts.length} runs`}
          action={{ label: `Start ${parts.length} runs`, onClick: () => onStart(true) }}>
          {`${fmtNum(n)} chunks is over the ${fmtNum(settings.maxChunks)} allowed per run. The app can create ${parts.length} runs of about ${fmtNum(Math.ceil(n / parts.length))} chunks each, with no gaps or overlaps, started as chosen in "How the runs start". Or use a larger chunk size.`}
        </Alert>
      )}
    </>
  );

  const showErr = (cond: boolean) => (submitted || triedStep === wstep) && cond;

  // Sections of the page. The step-by-step wizard and the one-page form show the same blocks, so
  // both edit one draft and follow the same rules.
  // Start, End and quick ranges: set in step 1 (Data), above the query, for Test query and the run; step 2 shows it as one line.
  const rangePicker = (
    <>
            <div className="row-between">
              <HelpHeading help="The whole range the run covers, split into back-to-back chunks with no gaps or overlaps. Use Local or UTC, or a quick range.">Time range</HelpHeading>
              <ToggleButtonGroup
                aria-label="Time zone"
                size="sm"
                disallowEmptySelection
                selectedKeys={new Set([tz])}
                onSelectionChange={(k) => changeTz(([...k][0] as TimeZoneMode) ?? tz)}
                items={[{ key: 'local', text: 'Local' }, { key: 'utc', text: 'UTC' }]}
              />
            </div>
            <div className="field-pair">
              <TextField label={`Start (${tzLabel(tz)})`} type="datetime-local" value={startText} onChange={setStartText}
                appearance={showErr(earliest === undefined) ? 'danger' : 'default'} />
              <TextField label={`End (${tzLabel(tz)})`} value={endText.replace('T', ' ')} onChange={(v) => { setEndText(v); setSettledNote(false); }}
                placeholder="2026-12-10 11:00 or now"
                appearance={showErr(latest === undefined || (earliest !== undefined && latest <= earliest)) ? 'danger' : 'default'}
                helperText={earliest !== undefined && latest !== undefined && latest <= earliest ? 'The end must be after the start.'
                  : latest === undefined && endText.trim() ? 'Type a date and time (2026-12-10 11:00) or now.'
                  : endsNow ? `now: the run ends at the minute you press Start (now ${toInputValue(latest!, tz).replace('T', ' ')}).` : 'A date and time, like 2026-12-10 11:00, or now.'} />
            </div>
            <div className="row">
              {QUICK.map((q) => (
                <Button key={q.label} size="sm" variant="secondary" onClick={() => {
                  // Quick ranges end SETTLE_SECONDS ago (the newest minutes are still arriving); the note below says so.
                  const now = nowSec();
                  const r = quickRange(q.sec, now, tz);
                  const settled = Math.floor((now - SETTLE_SECONDS) / 60) * 60;
                  const shift = Math.max(0, r.latest - settled);
                  setEndText(toInputValue(r.latest - shift, tz));
                  setStartText(toInputValue(r.earliest - shift, tz));
                  setSettledNote(shift > 0);
                }}>
                  {q.label}
                </Button>
              ))}
            </div>
            {latest !== undefined && earliest !== undefined && latest > earliest && latest > nowSec() - SETTLE_SECONDS ? (
              <Alert appearance="warning" layout="inline" title="The range ends at or near now">
                {`Events indexed after a chunk runs are missed, and the newest minutes are often still arriving. Ending the range ${SETTLE_SECONDS / 60} minutes ago avoids most of that; Recount late data (Delivery and checks) reports what was missed.`}
                <div className="row-tight">
                  <Button size="sm" variant="primary" onClick={() => {
                    const end = Math.floor((nowSec() - SETTLE_SECONDS) / 60) * 60;
                    setEndText(toInputValue(end, tz));
                    setSettledNote(true);
                  }}>{`End ${SETTLE_SECONDS / 60} minutes ago`}</Button>
                </div>
              </Alert>
            ) : settledNote && latest !== undefined ? (
              <Alert appearance="info" layout="inline" title={`Ends ${SETTLE_SECONDS / 60} minutes ago`}>
                {`The range now ends at ${endText.replace('T', ' ')}, ${SETTLE_SECONDS / 60} minutes before you set it, because the newest events are often still arriving and a chunk that runs before they land misses them. To see anything that arrives later anyway, turn on Recount late data (Delivery and checks).`}
                <div className="row-tight">
                  <Button size="sm" variant="tertiary" onClick={() => { setEndText(toInputValue(Math.floor(nowSec() / 60) * 60, tz)); setSettledNote(false); }}>End now instead</Button>
                </div>
              </Alert>
            ) : null}
    </>
  );

  const searchBody = (
    <>
            {splunkOn ? <Text variant="body-md-semibold">Time range, name and search</Text> : <HelpHeading help="The KQL query each chunk runs. Pick a dataset to set dataset=, open Fields to keep only some fields, and Test query to check results before starting. Don't add export or send yourself; Delivery adds them.">Search</HelpHeading>}
            {view === 'wizard' && <div className="stack-sm">{rangePicker}</div>}
            <TextField label="Run name" value={name} onChange={(v) => { setName(v); setNameTyped(true); }} placeholder="Backfill firewall logs" helperText={nameTyped ? 'Shown in Runs and in the cache dataset description.' : 'Filled in for you (what it does, then YYYYMMDDHHmm). Type over it to rename.'} />
            {!builtBy && <SelectField
              label="Datasets"
              selectionMode="multiple"
              canSearch
              showSelectAllButton={false}
              placeholder={searchDatasets ? 'Choose one or more datasets' : sourceError ? 'Type it in the query instead' : 'Loading datasets…'}
              items={sourceItems}
              value={queryDatasets.filter((d) => sourceItems.some((i) => i.id === d))}
              onChange={(keys: Set<Key>) => setQuery((q) => withDatasets(q, [...keys].map(String)))}
              helperText={
                sourceError
                  ? `Could not list datasets: ${sourceError}`
                  : queryDatasets.length > 1
                    ? `Reads all ${queryDatasets.length} in one search, to the same destination.`
                    : 'Sets dataset="…" in the query. Pick several to read them together.'
              }
            />}
            {sourceQuery && (
              <div className="row-between">
                <Text variant="body-sm-semibold">Query</Text>
                <ToggleButtonGroup aria-label="Query view" size="sm" disallowEmptySelection selectedKeys={new Set([queryView])}
                  onSelectionChange={(k) => setQueryView(([...k][0] as 'simple' | 'advanced') ?? queryView)}
                  items={[{ key: 'simple', text: builtBy === 'Splunk' ? 'Simple (SPL)' : 'Simple' }, { key: 'advanced', text: 'Advanced (KQL)' }]} />
              </div>
            )}
            {simpleQuery && splunkOn && !splunkDraft.ownSpl && !splEdit && sourceQuery!.value.trim() ? (
              <div className="row-between">
                <div className="stack-xs grow">
                  <Text variant="body-sm-semibold">Splunk search (SPL)</Text>
                  <div className="mono">{sourceQuery!.value}</div>
                  <Text variant="body-sm-normal" color="subtle">Built from What to copy.</Text>
                </div>
                <Button size="sm" variant="secondary" onClick={() => setSplEdit(true)}>Edit SPL</Button>
              </div>
            ) : simpleQuery ? (
              <TextArea
                label={sourceQuery!.label}
                required={sourceQuery!.required}
                autoSize={{ minRows: 3, maxRows: 14 }}
                value={sourceQuery!.value}
                onChange={sourceQuery!.set}
                placeholder={sourceQuery!.placeholder}
                appearance={showErr(sourceQuery!.required && !sourceQuery!.value.trim()) ? 'danger' : 'default'}
                helperText={sourceQuery!.help}
              />
            ) : (
              <TextArea
              label="KQL query"
              required
              autoSize={{ minRows: 4, maxRows: 14 }}
              value={query}
              onChange={setQuery}
              readOnly={!!builtBy}
              placeholder={builtBy ? `Built from the ${builtBy} settings above${vendorOn && !vendorParts?.connected ? ', once you connect' : ''}` : 'dataset="my_dataset" | where status >= 500'}
              appearance={showErr(!query.trim()) && !builtBy ? 'danger' : 'default'}
              helperText={splunkOn
                ? (sourceQuery ? 'Read-only: built from your SPL (Simple) and the Splunk connection. It passes the SPL and each chunk\'s window to Splunk, gives each event its own time and drops Splunk\'s internal fields.' : 'Built from the Splunk settings above (change them there). It passes your SPL to Splunk, gives each event its own time and drops Splunk\'s internal fields.')
                : builtBy
                ? `Built from the ${builtBy} settings above (change them there). It passes your query and each chunk's window to ${builtBy}'s API, gives each event its own time and drops the call's arguments.`
                : "Don't add a time range (each chunk supplies its own) or a send operator (Delivery adds it). For a Generic HTTP API dataset, pass the range as arguments with startTime='{{earliest}}' endTime='{{latest}}': each search fills in its own window."}
            />
            )}
            {issues.map((i) => (
              <Alert key={i.message} layout="inline" appearance={i.level === 'error' ? 'danger' : 'warning'}>{i.message}</Alert>
            ))}
            {httpSource && !splunkPaged && !vendorOn && !simpleQuery && (
              <div className="field-pair">
                <NumberField label="API limit per request (optional)" min={0} value={sourceLimit}
                  onChange={(v) => setSourceLimit(Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0)}
                  helperText="Most events per call when the API can't page (Exabeam: 3,000). Chunks stay at half of it; 0 = no limit." />
              </div>
            )}
            {timeAdvice && !builtBy && (
              <Alert layout="inline" appearance={timeAdvice.level}
                {...(undoable && !timeAdvice.fix ? { action: { label: 'Undo', onClick: () => { setQuery(undoable.before); setTimeArgsUndo(undefined); } } } : {})}
                {...(timeAdvice.fix ? { action: { label: provAdvice ? 'Add the time arguments' : 'Use time tokens', onClick: () => { setQuery(timeAdvice.fix!); Toast.success(provAdvice ? 'Added the API\'s time arguments with {{earliest}} and {{latest}}. Check it with Test query.' : 'Replaced the fixed dates with {{earliest}} and {{latest}}. Check it with Test query.'); } } } : {})}>
                {undoable ? `Added ${provAdvice?.params.filter((x) => x.time && !x.reserved).map((x) => x.name).join(' and ') ?? 'the time arguments'} to the query, so each chunk asks the API for its own window. ` : ''}{timeAdvice.message}
              </Alert>
            )}
            {tips.length > 0 && (
              <QueryTips tips={allTips ? tips : tips.slice(0, 3)} more={allTips ? 0 : Math.max(0, tips.length - 3)} onMore={() => setAllTips(true)} onFix={(q) => setQuery(q)} />
            )}
            <div className="row">
              <Button leadingIcon={Search} onClick={runTest} disabled={!query.trim() || (testOver === 'first' && !plan.length) || (testOver === 'range' && (earliest === undefined || latest === undefined || latest <= earliest))} pending={test?.state === 'running'}>
                Test query
              </Button>
              <Button variant="secondary" leadingIcon={Copilot} onClick={() => setBillyOpen(true)}>Ask Billy</Button>
              <Button variant="secondary" leadingIcon={TableIcon} onClick={() => setFieldsOpen(true)} disabled={!queryDataset || (!!builtBy && !fieldsSample)}>
                {builtBy ? (projected ? `Fields: ${projected.length} kept` : 'Fields') : queryDataset ? (projected ? `Fields: ${projected.length} kept` : queryDatasets.length > 1 ? `Fields in ${queryDatasets.length} datasets` : `Fields in ${queryDataset}`) : 'Fields'}
              </Button>
            </div>
            <div className="row">
              <SelectField label="Test over" items={TEST_OVER_ITEMS} value={testOver} onChange={(k: Key | null) => setTestOver((k ?? 'range') as TestOver)} />
            </div>
            <Text variant="body-sm-normal" color="subtle">{`Test query runs it with | limit 20 over ${testLabel}${builtBy ? `, asking ${builtBy} for that window` : ", with {{earliest}} and {{latest}} filled from it"}. Nothing is sent or copied. ${testOver === 'range' ? (view === 'wizard' ? 'That is the Time range above, which the run covers too.' : 'The time range is set below.') : 'The run itself covers the Time range above.'}${builtBy && !splunkPaged ? ' Fields samples the same window.' : ''}`}</Text>
            <FieldsDrawer datasetIds={queryDatasets} query={query} isOpen={fieldsOpen} onClose={() => setFieldsOpen(false)} onCountBy={countBy} {...(fieldsSample ? { sample: fieldsSample } : {})}
              onProject={(q) => setQuery(q)} />
            <BillyDrawer
              isOpen={billyOpen}
              onClose={() => setBillyOpen(false)}
              context={advisorContext}
              delivery={delivery}
              onApplyQuery={(q) => { setQuery(q); Toast.success('Query updated. Check it with Test query.'); }}
              onApply={applyRecommendation}
            />
            {test?.state === 'running' && test.provisioning && (
              <Text variant="body-sm-normal" color="subtle">{`Cribl Search: ${PROVISIONING_TEXT[test.provisioning]} The first search on a dataset after a quiet spell waits for compute to start; the test carries on by itself.`}</Text>
            )}
            {test?.state === 'error' && <Alert appearance="danger" title="Test search failed">{test.message ?? 'Unknown error'}</Alert>}
            {test?.state === 'done' && (
              <div className="stack-sm">
                <Text variant="body-sm-semibold">
                  {test.rows?.length ? `${test.rows.length} sample events` : builtBy ? `${builtBy} found no events in the test window` : 'No events matched in the test window'} · {fmtDuration(test.ms)}
                </Text>
                {test.window && <Text variant="body-sm-normal" color="subtle">Window: {test.window}</Text>}
                {!test.rows?.length && builtBy && <Text variant="body-sm-normal" color="subtle">{`The search ran and ${builtBy} answered; it holds nothing for that window. Try a wider Test over (for example Last 24 hours) or check the query.`}</Text>}
                {simpleQuery && sourceQuery && <div className="mono">{sourceQuery.value}</div>}
                {test.filled && (simpleQuery ? <Collapse title="The full query Cribl ran" headingLevel={4}><div className="mono">{test.filled}</div></Collapse> : <div className="mono">{test.filled}</div>)}
                {test.stamped && (
                  <Alert layout="inline" appearance="warning">
                    These events carry no time of their own: Cribl stamped each with the window&apos;s end. Unless the API gets each chunk&apos;s time range, every chunk returns these same events again and delivers another copy.
                  </Alert>
                )}
                {!!test.rows?.length && (
                  <>
                    <div className="mono sample-events" tabIndex={0} role="region" aria-label="Sample events">{test.rows.map((r) => JSON.stringify(r)).join('\n\n')}</div>
                    {test.rows.length > 3 && <Text variant="body-sm-normal" color="subtle">{`All ${test.rows.length} events, one after another: scroll inside the box to see them.`}</Text>}
                  </>
                )}
              </div>
            )}
    </>
  );
  const searchPanel = (
        <>
          {vendorOn ? (
            <VendorPanel
              goal={goalVendor ?? (vendorById(vendorDraft.vendor)?.generic ? 'api' : vendorDraft.vendor)}
              draft={vendorDraft}
              onChange={setVendorDraft}
              datasets={searchDatasets}
              showErrors={submitted || triedStep === 0}
              onDatasetsChanged={() => api.searchDatasets().then(setSearchDatasets)}
            />
          ) : null}
          {splunkOn && (
            <SplunkPanel
              draft={splunkDraft}
              onChange={setSplunkDraft}
              datasets={searchDatasets}
              showErrors={submitted || triedStep === 0}
              onDatasetsChanged={() => api.searchDatasets().then(setSearchDatasets)}
              onUseRange={(e, l) => { setStartText(toInputValue(e, tz)); setEndText(toInputValue(l, tz)); }}
              range={{ earliest, latest }}
            >
              <div className="stack-md">{searchBody}</div>
            </SplunkPanel>
          )}
          {!splunkOn && <div className="panel stack-md">{searchBody}</div>}
        </>
  );
  const timeA = (
    <>
            <div className="row">
              <Checkbox checked={autoSize} onChange={(e) => { setAutoSize(e.target.checked); if (!e.target.checked) { sizeGen.current++; setSuggesting(false); } }}>
                Recommended chunks
              </Checkbox>
              <HelpTip label="Recommended chunks" text="Counts matching events (or samples them over a long range) and picks a chunk size that keeps each chunk well under the row limit and under about 1,000,000 events, so a failure never redoes a huge search. Choose Safer, Balanced or Faster below. It updates when the query, range or row limit change. Set the size yourself to turn it off." />
              {!autoSize && (
                <Button size="sm" variant="secondary" leadingIcon={Lightbulb} onClick={() => setAutoSize(true)}
                  disabled={earliest === undefined || latest === undefined || latest <= earliest}>
                  Use recommended chunks
                </Button>
              )}
              <Text variant="body-sm-normal" color="subtle">
                {autoSize
                  ? query.trim()
                    ? 'Measures your data when the query or range changes.'
                    : 'Enter a query to size chunks from your data.'
                  : 'You are setting the chunk size yourself.'}
              </Text>
            </div>
            {suggesting && <Text variant="body-sm-normal" color="subtle">{earliest !== undefined && latest !== undefined && latest - earliest > FULL_COUNT_MAX_SECONDS ? 'Sampling six 10-minute windows across the range to estimate the data…' : 'Counting events over the range…'}</Text>}
            {estimate && !suggesting && presets.length > 1 && (
              <div className="stack-sm">
                <WithHelp label="Recommended chunk sizes" help="Three recommendations from the same estimate. Safer uses small chunks, so a failed chunk redoes little. Faster uses fewer, larger chunks with less overhead, still inside the results limit. Balanced sits between. Choosing one turns on Recommended chunks.">
                  <Text variant="body-sm-semibold">Recommended chunk sizes</Text>
                </WithHelp>
                <RadioGroup name="preset" layout="horizontal" FORCE__className="tile-grid tile-grid-3" value={autoSize ? preset : ''} onChange={(e) => { setPreset(e.target.value as PresetId); setSizeBy('time'); setAutoSize(true); }}>
                  {presets.map((p) => (
                    <RadioTile key={p.id} value={p.id} description={p.blurb} FORCE__className="tile-even">
                      {`${p.title}: ${sizeAdjective(p.suggestion)} chunks, ${fmtNum(p.suggestion.chunks)} ${p.suggestion.chunks === 1 ? 'search' : 'searches'}${p.suggestion.totalSeconds !== undefined ? `, about ${fmtEstimate(p.suggestion.totalSeconds)}` : ''}`}
                    </RadioTile>
                  ))}
                </RadioGroup>
              </div>
            )}
            {estimate && !suggesting && suggestion && (
              <EstimateSummary
                estimate={estimate}
                suggestion={suggestion}
                auto={autoSize}
                rowLimit={rowLimit}
                input={sizingInput!}
                selected={{ amount: chunkAmount, unit, seconds: chunkSeconds }}
                concurrency={concurrency}
                onUseRecommended={() => setAutoSize(true)}
                storage={storage?.s && storage.key === estimate.key && earliest !== undefined && latest !== undefined ? describeObjects(storage.s, latest - earliest, chunkSeconds, fmtBytes) : undefined}
              />
            )}
            {estimate && !suggesting && suggestion && (
              <Collapse title="How the app chose the recommended chunks" headingLevel={3}>
                <ExplainSteps explanation={explanation} />
              </Collapse>
            )}
            <div className="stack-sm">
              <RadioGroup name="size-by" aria-label="Size chunks by" layout="horizontal" value={sizeBy} onChange={(e) => setSizeBy(e.target.value as 'time' | 'events')}>
                <Radio value="time">Size chunks by time</Radio>
                <Radio value="events">Size chunks by events per search</Radio>
              </RadioGroup>
              {sizeBy === 'events' && (
                <div className="field-pair">
                  <NumberField label="Events per search, about" min={1} value={targetEvents}
                    onChange={(v) => setTargetEvents(Number.isFinite(v) ? Math.max(1, Math.round(v)) : 100_000)}
                    helperText="The app picks the chunk length that holds about this many events, from the estimated event rate, so a larger number means fewer, bigger searches. Nothing is dropped." />
                  <Text variant="body-sm-normal">
                    {bySize
                      ? `${sizeAdjective(bySize)} chunks hold about ${fmtNum(bySize.perChunk)} events on average${bySize.busiestPerChunk > bySize.perChunk * 1.2 ? ` (up to about ${fmtNum(bySize.busiestPerChunk)} in the busiest period)` : ''}: ${fmtNum(bySize.chunks)} ${bySize.chunks === 1 ? 'search' : 'searches'}.${bySize.chunks > settings.maxChunks ? ` That is over the ${fmtNum(settings.maxChunks)} allowed per run; use more events per search, or split the run.` : ''}${rowLimit > 0 && sizingInput?.rowBound && bySize.busiestPerChunk > rowLimit ? ` The busiest chunks would pass the ${fmtNum(rowLimit)} results limit and be cut off.` : ''}${httpSource && sourceLimit > 0 && bySize.busiestPerChunk >= sourceLimit ? ` The busiest chunks would reach the API's ${fmtNum(sourceLimit)} per request and be cut off: use about ${fmtNum(Math.floor(sourceLimit / 2 / Math.max(1, estimate?.est?.peak ?? 1)))} events per search or fewer.` : ''}${adaptive ? ' Adaptive sizing halves chunks that turn out to hold well over this.' : ''}`
                      : suggesting
                        ? 'Waiting for the estimate…'
                        : query.trim()
                          ? 'Counts the events once you stop editing the query or range.'
                          : 'Enter a query and a time range first.'}
                  </Text>
                </div>
              )}
            </div>
            <div className="field-triple">
              <NumberField label="Chunk size" min={1} value={chunkAmount} onChange={(v) => { const n = Number.isFinite(v) ? v : 1; if (n !== chunkAmount) manualSize(); setChunkAmount(n); }} />
              <SelectField label="Unit" items={UNITS} value={unit} onChange={(k: Key | null) => { if (k && k !== unit) { manualSize(); setUnit(k as ChunkUnit); } }} />
              <SelectField
                label="Run order"
                items={[{ id: 'oldest', label: 'Oldest first' }, { id: 'newest', label: 'Newest first' }]}
                value={order}
                onChange={(k: Key | null) => k && setOrder(k as ChunkOrder)}
              />
            </div>
    </>
  );
  const histJobs = hist ? historyChunks(hist) : [];
  const historyPanel = hist && (
    <div className="panel stack-md">
      <HelpHeading help={`${HISTORY_LIMITS_TEXT} Users and Editors can only read searches they ran or that were shared with them; the server-side engine reads as the app.`}>Searches from Search history</HelpHeading>
      <Text variant="body-sm-normal">{historySummary(hist)}</Text>
      <div className="table-scroll">
        <Table
          aria-label="Saved searches to send"
          columns={HISTORY_COLUMNS}
          items={histJobs.slice(0, 200).map((c) => ({
            id: c.sourceJobId!,
            chunk: c.id,
            window: `${fmtTime(c.earliest, tz)} to ${fmtTime(c.latest, tz).slice(11)}`,
            from: hist.jobs.find((x) => x.jobId === c.sourceJobId)?.label ?? '—',
            remove: histJobs.length > 1 ? () => setHist({ ...hist, jobs: hist.jobs.filter((x) => x.jobId !== c.sourceJobId) }) : undefined,
          }))}
          visibleColumns={['chunk', 'id', 'window', 'from', 'remove']}
          density="compact"
        />
      </div>
      {histJobs.length > 200 && <Text variant="body-sm-normal" color="subtle">{`And ${fmtNum(histJobs.length - 200)} more.`}</Text>}
      <Alert appearance="info" layout="inline" title="Nothing is searched again">{HISTORY_LIMITS_TEXT}</Alert>
      <div className="row-tight">
        <Button size="sm" variant="secondary" onClick={() => { setHist(undefined); if (choice === 'search') setChoice('direct'); }}>Search the data instead</Button>
        <Text variant="body-sm-normal" color="subtle">Drops these searches and lets you write a query and time range.</Text>
      </div>
    </div>
  );
  const historyTimePanel = hist && (
    <div className="panel stack-md">
      <HelpHeading help="$vt_results ignores the time range, so each chunk is one whole saved search and is never split or resized.">Time and chunks</HelpHeading>
      <Text variant="body-sm-normal">{`${fmtNum(n)} ${n === 1 ? 'chunk' : 'chunks'}, one per saved search. Each keeps its own search's window as a label; nothing to set here.`}</Text>
    </div>
  );
  const runControls = (
    <>
            <NumberField
              label="Parallel searches at a time"
              min={1}
              max={settings.maxConcurrency}
              value={concurrency}
              onChange={(v) => { const n = Number.isFinite(v) ? v : 1; if (n !== concurrency) manualSize(); setConcurrency(n); }}
              appearance={searchCap !== undefined && concurrency > searchCap ? 'warning' : 'default'}
              helperText={searchCap !== undefined && concurrency > searchCap
                ? `Your Usage Group allows ${searchCap} searches at a time, so Cribl queues or refuses the rest and the run slows down to match. ${searchCap} or fewer is better.`
                : `Up to ${settings.maxConcurrency}${searchCap !== undefined ? ` (your Usage Group allows ${searchCap} searches at a time)` : ''}. Lower this if Cribl Search throttles new searches.`}
            />
            <StartOptions
              value={startChoice}
              onChange={setStartChoice}
              parts={parts?.length}
              concurrency={concurrency}
              summaries={summaries}
              onRefresh={refreshSummaries}
              refreshedAt={summariesAt}
              refreshing={summariesBusy}
              outside={outside}
              usageGroups={usageGroups}
              memberIds={[window.CRIBL_APP_ID ?? 'search-splitter']}
              settingsMax={settings.maxConcurrency}
            />
    </>
  );
  const timeB = (
    <>
            <div className="row">
              <Button size="sm" variant="secondary" disabled={chunkSeconds <= 60} onClick={() => { const x = stepChunkSize(chunkSeconds, -1); applySize(x.amount, x.unit); }}>Smaller chunks</Button>
              <Button size="sm" variant="secondary" onClick={() => { const x = stepChunkSize(chunkSeconds, 1); applySize(x.amount, x.unit); }}>Larger chunks</Button>
              <Text variant="body-sm-normal" color="subtle">{`${fmtNum(n)} ${n === 1 ? 'search' : 'searches'}${perChunkNow !== undefined ? `, about ${fmtNum(perChunkNow)} events each` : ''}${estimate?.est?.cost ? `, about ${fmtEstimate(chunkSeconds * estimate.est.cost * (writes ? DEFAULT_WRITE_FACTOR : 1))} per search` : ''}.`}</Text>
            </div>
            {options.length > 1 && (
              <ChunkOptionsTable options={options} selected={chunkSeconds} onUse={(o) => applySize(o.amount, o.unit)} />
            )}
            <ResultsLimitPanel
              groups={usageGroups}
              error={usageError}
              onGroups={setUsageGroups}
              perChunk={perChunkNow}
              peak={estimate?.est?.peak}
              applies={sizingInput?.rowBound ?? true}
              maxResults={maxResults}
              setMaxResults={(v) => { setMaxResults(v); setRowLimitTouched(false); }}
            />
    </>
  );
  const deliveryPanel = (
          <div className="panel stack-md">
            <HelpHeading help="Where each chunk's events go: straight to Stream, a Lake cache you send from once, a Lake or Lakehouse dataset you keep, or nowhere (Search only).">Delivery</HelpHeading>
            {teeNote && <Alert appearance="info" layout="inline">{teeNote}</Alert>}
            {goal?.migrate && <Text variant="body-sm-normal" color="subtle">{`Choose where the data from ${builtBy ?? 'the other tool'} goes. Export to a Lake dataset is selected to start with; every method below works for a migration.`}</Text>}
            {goal && !goal.migrate && !deliveryOpen && view === 'wizard' ? (
              <div className="row-between">
                <div className="row-tight">
                  <Text variant="body-sm-semibold">{DELIVERY_LABEL[choice]}</Text>
                  <Text variant="body-sm-normal" color="subtle">{`Picked by the goal (${goal.title}).`}</Text>
                  <HelpTip label={DELIVERY_LABEL[choice]} text="Change shows every delivery method with what each is for." />
                </div>
                <Button size="sm" variant="tertiary" onClick={() => setDeliveryOpen(true)}>Change</Button>
              </div>
            ) : (<>
            <RadioGroup name="delivery" value={choice} onChange={(e) => setChoice(e.target.value as DeliveryChoice)} layout="vertical" FORCE__className="tile-stack">
              <RadioTile value="direct" icon={<Stream />} description="Each chunk sends its events to a Stream Worker Group as it finishes.">Direct to Stream</RadioTile>
              <RadioTile value="lake" icon={<Database />} description="Collect every chunk in a temporary Lake dataset, check the totals, then deliver once to one or more destinations (Stream, Lake, Lakehouse). Cribl.Cloud only.">Cribl Lake cache</RadioTile>
              <RadioTile value="export-lake" icon={<Upload />} description="Each chunk writes its events to a Cribl Lake dataset that you keep.">Export to a Lake dataset</RadioTile>
              <RadioTile value="export-search" icon={<Lakehouse />} description="Each chunk writes its events to a Search dataset on a lakehouse engine. Use this to migrate Lake or S3 data into Lakehouse.">Export to a Search dataset (Lakehouse)</RadioTile>
              {!hist && <RadioTile value="search" icon={<Search />} description="Run the searches only. Results stay in Cribl Search history.">Search only</RadioTile>}
            </RadioGroup>
            <DeliveryExplainer method={choice} />
            </>)}
            <ApproachAdvice
              advice={advice}
              kept={keptAdvice}
              onApply={applyAdvice}
              onKeep={(id) => setKeptAdvice((k) => new Set(k).add(id))}
              onReconsider={(id) => setKeptAdvice((k) => { const n = new Set(k); n.delete(id); return n; })}
            />

            {delivery === 'export' && (
              <div className="stack-md">
                {exportKind === 'search' ? (
                  <LakehouseTarget
                    mode={lhMode} setMode={setLhMode}
                    engines={engines} enginesError={enginesError}
                    datasets={searchDatasets} datasetsError={datasetsError}
                    engineChoice={engineChoice} setEngineChoice={setEngineChoice}
                    newEngineId={newEngineId} setNewEngineId={setNewEngineId}
                    newEngineSize={newEngineSize} setNewEngineSize={setNewEngineSize}
                    dataset={exportDataset} setDataset={setExportDataset} createName={newDatasetName}
                    retention={exportRetention} setRetention={setExportRetention}
                    showErr={showErr}
                    onReload={() => { setEngines(undefined); setEnginesError(undefined); setSearchDatasets(undefined); }}
                    sizing={{ runBytes: cost.bytes, runSeconds: cost.totalSeconds, rangeSeconds: earliest !== undefined && latest !== undefined ? latest - earliest : undefined }}
                  />
                ) : (
                  <>
                {exportKind === 'lake' && (
                    <Checkbox checked={exportCreate} onChange={(e) => setExportCreate(e.target.checked)}>Create a new Lake dataset</Checkbox>
                  )}
                  {exportKind === 'lake' && exportCreate ? (
                    <div className="field-pair">
                      <TextField label="New dataset ID" required value={exportDataset} onChange={setExportDataset} placeholder="firewall_backfill"
                        appearance={nameConflict || showErr(!exportDataset.trim()) ? 'danger' : 'default'}
                        helperText={nameConflict ?? `Created in Lake ${settings.lakeId}. If it already exists, the run exports into it.`} />
                      <NumberField label="Retention (days)" min={1} max={3650} value={exportRetention} onChange={(v) => setExportRetention(Number.isFinite(v) ? v : 30)} />
                      <LakeVersionField value={lakeVersion} onChange={setLakeVersion} />
                    </div>
                  ) : null}
                  {exportKind === 'lake' && exportCreate && (
                    <LakeLayoutFields format={lakeFormat} setFormat={setLakeFormat} />
                  )}
                  {exportKind === 'lake' && exportCreate ? null : (
                    <SelectField
                      label={`Lake dataset (Lake ${settings.lakeId})`}
                      required
                      canSearch
                      items={exportItems}
                      value={exportDataset || null}
                      onChange={(k: Key | null) => setExportDataset(k ? String(k) : '')}
                      placeholder={exportItems.length ? 'Choose a dataset' : 'No datasets found'}
                      appearance={datasetsError ? 'warning' : showErr(!exportDataset) ? 'danger' : 'default'}
                      helperText={datasetsError ? `Could not list datasets (${datasetsError}).` : undefined}
                    />
                  )}
                  </>
                )}
                {creatingDataset && (
                  <div className="stack-xs">
                    <Checkbox checked={exportSuffix} onChange={(e) => setExportSuffix(e.target.checked)}>
                      Add the date and hour to the new dataset&apos;s name (_YYYYmmddHH, UTC)
                    </Checkbox>
                    <Text variant="body-sm-normal" color="subtle">
                      {exportSuffix
                        ? `${exportDataset.trim() ? `Created as ${newDatasetName} if the run starts now.` : 'For example firewall_backfill_2026120509.'} The hour is when the run starts, so each run, including each scheduled run, writes to its own dataset.`
                        : 'The dataset is created with exactly the name above. A later run with the same name exports into the same dataset.'}
                    </Text>
                  </div>
                )}
                <Checkbox checked={exportTag} onChange={(e) => setExportTag(e.target.checked)}>
                  Tag events with sc_run and sc_try (recommended)
                </Checkbox>
                <Text variant="body-sm-normal" color="subtle">
                  {exportTag
                    ? 'After the run, the app counts each chunk exactly in the dataset and reports events left behind by retried attempts, with a query that excludes them. The two fields stay in the dataset.'
                    : 'Without tags, counts come from export statistics and duplicates from retried chunks cannot be found later.'}
                </Text>
                <Checkbox checked={exportTee} onChange={(e) => { setTeeTouched(true); setTeeNote(undefined); setExportTee(e.target.checked); }}>
                  Keep the results in Cribl Search history (tee=true)
                </Checkbox>
                <Text variant="body-sm-normal" color="subtle">
                  {exportTee
                    ? 'Each chunk\'s search job keeps the events it wrote, so you can open them in the job viewer or Cribl Search. Large chunks take longer and use more Search capacity.'
                    : 'Each chunk\'s search job keeps only the export statistics (two events per worker), not the events.'}
                </Text>
                {exportTee && exportKind === 'search' && (
                  <Alert appearance="warning" layout="inline">
                    Cribl Search can cap what a Lakehouse export writes at the "max results per search" limit when tee=true. For chunks bigger than that limit, turn tee off, or keep tagging on so the app counts what each chunk really wrote.
                  </Alert>
                )}
                <Text variant="body-sm-normal" color="subtle">
                  Exporting needs the Search Admin or Editor role. A retried chunk that failed part-way can write some events twice.
                </Text>
              </div>
            )}

            {(delivery === 'direct' || delivery === 'lake') && (
              <div className="stack-md">
                {delivery === 'direct' && (<>
                <SelectField
                  label="Send to Worker Group"
                  items={groupItems}
                  value={group}
                  onChange={(k: Key | null) => {
                    if (!k || String(k) === group) return;
                    setGroup(String(k));
                    // Destinations belong to a group: choose them again for the new one.
                    setRouting((r) => ({ ...r, outputs: [] }));
                  }}
                  canSearch
                  helperText={groupsError ? `Could not list Worker Groups (${groupsError}). default is still available.` : undefined}
                  appearance={groupsError ? 'warning' : 'default'}
                />
                {group === CUSTOM_URL_GROUP && (
                  <TextField label="Ingest URL" required value={url} onChange={setUrl} placeholder="https://10.0.0.5:10200 or https://stream.example.com:10200"
                    helperText="A Cribl HTTP Source on Stream (port 10200), not Splunk HEC: Search sends NDJSON with no auth header. Needs Search Admin."
                    appearance={showErr(!url.trim()) ? 'danger' : 'default'} />
                )}
                <StreamTargetPanel group={group} routing={routing} onChange={setRouting} runId={runIdPreview} targetKey="send" showErr={showErr} />
                </>)}
                <Checkbox checked={tee} onChange={(e) => { setTeeTouched(true); setTeeNote(undefined); setTee(e.target.checked); }}>Keep the results in Cribl Search history (tee=true)</Checkbox>
                <Text variant="body-sm-normal" color="subtle">
                  {delivery === 'lake'
                    ? 'Each chunk\'s export to the cache keeps its events in its search job, so you can open them in the job viewer or Cribl Search. Delivery batches keep only statistics.'
                    : 'Each chunk keeps its events with its search job. Large results take longer and use more Search capacity.'}
                </Text>
              </div>
            )}
            {delivery === 'lake' && (
              <div className="stack-sm">
                <HelpHeading help="Deliver the cache to one or more places at once: Stream groups or URLs, Lake datasets and Lakehouse datasets. Each is fed from the cache, so the source is searched only once.">Destinations</HelpHeading>
                <DestinationsPanel
                  value={destinations}
                  onChange={setDestinations}
                  groupItems={groupItems}
                  runId={runIdPreview}
                  lakeId={settings.lakeId}
                  lakeDatasets={lakeDatasets}
                  searchDatasets={searchDatasets}
                  datasetsError={datasetsError}
                  engines={engines}
                  enginesError={enginesError}
                  onReloadLakehouse={() => { setEngines(undefined); setEnginesError(undefined); setSearchDatasets(undefined); }}
                  sizing={{ runBytes: cost.bytes, runSeconds: cost.totalSeconds, rangeSeconds: earliest !== undefined && latest !== undefined ? latest - earliest : undefined }}
                  showErr={showErr}
                />
                <Checkbox checked={deleteAfter} onChange={(e) => setDeleteAfter(e.target.checked)}>Delete the cache dataset once every destination has its data</Checkbox>
                <Checkbox checked={autoSend} onChange={(e) => setAutoSend(e.target.checked)}>Deliver automatically when the cache is complete (no confirmation)</Checkbox>
                <Text variant="body-sm-normal" color="subtle">{autoSend
                  ? 'Delivery starts as soon as the cache is complete and its totals check out, with no pop-up. It never starts on its own for an empty cache or one whose counts differ from the source.'
                  : 'Off: the run stops when the cache is complete and waits for you. The run page asks "The cache is complete: deliver it now?" with what will be delivered where, and nothing is delivered until you confirm. Add an alert on "When the cache is complete" below to hear about it.'}</Text>
                <LakeVersionField value={lakeVersion} onChange={setLakeVersion} />
                <Text variant="body-sm-normal" color="subtle">Dataset: {config.lake?.datasetId} in Lake {settings.lakeId}, Search {lakeVersion}, retention {settings.cacheRetentionDays} days.</Text>
              </div>
            )}
          </div>
  );
  const eventTimePanel = (
          <EventTimePanel
            on={eventTimeOn} setOn={setEventTimeOn}
            field={eventField} setField={setEventField}
            unit={eventUnit} setUnit={setEventUnit}
            advice={srcAdvice} writes={delivery !== 'search'}
            query={query} earliest={earliest} latest={latest}
          />
  );
  const tagsPanel = (
          <EventTagsPanel
            on={tagsOn} setOn={setTagsOn}
            field={tagField} setField={setTagField}
            templates={tagTemplates} setTemplates={setTagTemplates}
            suggestions={tagSuggestions}
          />
  );
  const alertPanel = (
          <RunAlertPanel events={alertEvs} setEvents={setAlertEvs} cadence={alertCadence} setCadence={setAlertCadence} lakeCache={delivery === 'lake'} stageMessages={stageMsgs} setStageMessages={setStageMsgs} notify={alertNotify} setNotify={setAlertNotify} legacySend={!!from?.alert?.send} sample={{ runId: runIdPreview, name: name.trim() || 'New run', config: { delivery, export: delivery === 'export' ? { kind: exportKind } as RunConfig['export'] : undefined }, chunks: n }} />
  );
  const verifyControl = (
                <div className="stack-xs">
                  <Checkbox checked={verifyCounts} onChange={(e) => setVerifyCounts(e.target.checked)}>Verify counts against the source</Checkbox>
                  <Text variant="body-sm-normal" color="subtle">
                    {`After the chunks finish, the app counts what the query matches in each chunk's window and compares it with what the chunk ${
                      delivery === 'direct' ? 'sent to Stream' : delivery === 'lake' ? 'saved in the cache' : delivery === 'export' ? (exportTag ? 'wrote to the dataset (exact, from the event tags)' : 'reported writing (turn on event tags for an exact count from the dataset)') : 'returned'
                    }. Adds one count search per chunk (${fmtNum(n)}), run ${concurrency} at a time.${delivery === 'lake' ? ' It runs before delivery, and a mismatch stops automatic delivery.' : ''} Results are on the Validation tab and in the chunk table.`}
                  </Text>
                  {verifyCounts && (
                    <Alert appearance="info" layout="inline" title="Validation adds a wait after the chunks">
                      {`Each count is a search over that chunk's whole window, so it takes about as long as the chunk's own search: ${fmtNum(n)} ${n === 1 ? 'count' : 'counts'}, ${concurrency} at a time, is about ${fmtNum(Math.ceil(n / Math.max(1, concurrency)))} ${Math.ceil(n / Math.max(1, concurrency)) === 1 ? 'round' : 'rounds'} of searches.${
                        delivery === 'lake' || (delivery === 'export' && exportKind === 'lake')
                          ? ' Before counting what was written, the run waits for Lake to make the events searchable: it counts every 30 seconds until two totals match, usually under 5 minutes, at most 15.'
                          : stagedLake.length
                            ? ` This compares the source with what Stream accepted. Whether the events reached Lake is the separate Lake arrival check below, which waits ${waitText(lakeWait)} or more after the last send.`
                            : ''
                      } The run page shows a progress bar and the time left while this runs, so a long wait is not a stall.`}
                    </Alert>
                  )}
                  <div className="field-pair">
                    <NumberField
                      label="Recount late data after (minutes)"
                      min={0}
                      max={LATE_RECOUNT_MAX_MINUTES}
                      value={lateRecount}
                      onChange={(v) => setLateRecount(Number.isFinite(v) ? Math.max(0, Math.min(LATE_RECOUNT_MAX_MINUTES, Math.round(v))) : 0)}
                      helperText={lateRecount > 0
                        ? `${lateRecount} minutes after the run finishes, each chunk is counted again (${fmtNum(n)} count searches). Chunks that gained events are listed on the run page; nothing is resent.`
                        : '0 = off. Data indexed after a chunk ran is missed; a recount later says which windows gained events.'}
                    />
                  </div>
                  {stagedLake.length > 0 && (
                    <div className="stack-xs">
                      <Checkbox checked={lakeArrival} onChange={(e) => setLakeArrival(e.target.checked)}>Check that the events arrived in Lake</Checkbox>
                      <Text variant="body-sm-normal" color="subtle">
                        {`After the last send, the app waits for Stream to close its staged files, then counts the run's events (by sc_route) in each Lake dataset and compares them with what was sent. Adds one count search per Lake dataset (${fmtNum(stagedLake.length)}), repeated once a minute until the events are all there.`}
                      </Text>
                      {lakeArrival ? (
                        <>
                          <div className="field-pair">
                            <NumberField
                              label="Wait after the last send (seconds)"
                              min={LAKE_ARRIVAL_MIN_SECONDS}
                              max={LAKE_ARRIVAL_MAX_SECONDS}
                              step={30}
                              value={lakeWait}
                              onChange={(v) => setLakeWait(arrivalWaitSeconds({ lakeArrivalWaitSeconds: Number.isFinite(v) ? v : LAKE_ARRIVAL_MIN_SECONDS }))}
                              helperText={`At least ${LAKE_ARRIVAL_MIN_SECONDS} (Stream's default Max file open time for a Lake Destination). Raise it if your Destination keeps files open longer; the app also waits longer by itself when it reads a longer Max file open time.`}
                            />
                          </div>
                          <Alert appearance="info" layout="inline" title={`Validation waits at least ${waitText(lakeWait)} after the last send`}>
                            {arrivalDelayText({ ...config, lakeArrivalWaitSeconds: lakeWait, lakeArrivalCheck: true })}
                          </Alert>
                        </>
                      ) : (
                        <Alert appearance="warning" layout="inline" title="Nothing checks that the events reached Lake">
                          {`The run's counts stop at what Stream accepted. Search the Lake dataset yourself ${waitText(LAKE_ARRIVAL_MIN_SECONDS)} or more after the run ends. The Stream cleanup still waits ${waitText(LAKE_ARRIVAL_MIN_SECONDS)} after the last send, so the Lake Destination isn't removed while it holds staged files.`}
                        </Alert>
                      )}
                    </div>
                  )}
                </div>
  );
  const limitsPanel = (
          <div className="panel">
            <Collapse title="Limits, retries and extra fields" headingLevel={2}>
              <div className="stack-md">
                <div className="field-pair">
                  <NumberField label="Row limit to watch for" min={0} value={rowLimit} onChange={(v) => { setRowLimitTouched(true); setRowLimit(Number.isFinite(v) ? v : 0); }}
                    helperText="Search only and Direct to Stream chunks reaching this are flagged as possibly truncated. Exports write every event; only tee'd Lakehouse exports are capped." />
                  <div className="stack-sm">
                    <Checkbox checked={autoSplit && delivery === 'search'} disabled={delivery !== 'search'} onChange={(e) => setAutoSplit(e.target.checked)}>
                      Split chunks that hit the limit and run the halves
                    </Checkbox>
                    <Text variant="body-sm-normal" color="subtle">
                      {delivery === 'search'
                        ? 'Down to one-minute chunks.'
                        : delivery === 'direct'
                          ? 'Not available when sending directly: the truncated chunk has already sent its events.'
                          : 'Not needed: export writes every event. The row limit only caps the results a search job keeps.'}
                    </Text>
                  </div>
                </div>
                <div className="field-pair">
                  <div className="stack-sm">
                    <Checkbox checked={adaptive} onChange={(e) => setAdaptive(e.target.checked)}>Adaptive chunk sizing</Checkbox>
                    <Text variant="body-sm-normal" color="subtle">
                      Once a few chunks finish, chunks that have not started are halved when the finished ones show they would come close to the row limit or the chunk timeout. Only unstarted chunks change, so nothing is redone.{delivery === 'search' ? ' A Search only chunk that times out is split in two instead of retried whole.' : ''}
                    </Text>
                  </div>
                </div>
                <div className="field-pair">
                  <div className="stack-sm">
                    <Checkbox checked={tune} onChange={(e) => setTune(e.target.checked)}>Tune parallel searches at a time to throughput</Checkbox>
                    <Text variant="body-sm-normal" color="subtle">
                      {`Starts at ${flowStartLimit(concurrency)} of your ${concurrency} and adds one at a time while events per minute keep rising. When one more chunk stops helping (often because every export goes through the Search coordinator), it steps back and tries again later. Never runs more than ${concurrency}.`}
                    </Text>
                  </div>
                  <NumberField label="Start chunks at least (seconds) apart" min={0} max={600} value={launchGap} onChange={(v) => setLaunchGap(Number.isFinite(v) ? v : 0)}
                    helperText="So their searches, and their delivery, don't all begin together. 0 starts them together." />
                </div>
                <div className="field-pair">
                  <NumberField label="Restart a chunk with no progress after (minutes)" min={0} max={1440} value={stallMin} onChange={(v) => setStallMin(Number.isFinite(v) ? v : 0)}
                    appearance={stallMin > 0 && stallMin >= timeoutMin ? 'warning' : 'default'}
                    helperText={stallMin > 0 && stallMin >= timeoutMin
                      ? `Set it below the ${timeoutMin}-minute chunk timeout, or the timeout cancels the chunk first.`
                      : 'A running search whose read and send counters stop moving is canceled and retried where that cannot duplicate data, and split in half if it stalls again. 0 turns it off.'} />
                </div>
                <div className="field-pair">
                  <NumberField label="Automatic retries per chunk" min={0} max={10} value={retries} onChange={(v) => setRetries(Number.isFinite(v) ? v : 0)} />
                  <NumberField label="Cancel a chunk after (minutes)" min={1} max={1440} value={timeoutMin} onChange={(v) => setTimeoutMin(Number.isFinite(v) ? v : 60)} />
                </div>
                {view === 'form' && verifyControl}
                <Text variant="body-sm-semibold">Extra fields added to every event</Text>
                {fields.map((f, i) => (
                  <div className="row" key={i}>
                    <div className="grow"><TextField label="Field" value={f.name} onChange={(v) => setFields(fields.map((x, j) => (j === i ? { ...x, name: v } : x)))} /></div>
                    <div className="grow"><TextField label="Value" value={f.value} onChange={(v) => setFields(fields.map((x, j) => (j === i ? { ...x, value: v } : x)))} /></div>
                    <IconButton icon={Trash} aria-label="Remove field" variant="tertiary" onClick={() => setFields(fields.filter((_, j) => j !== i))} />
                  </div>
                ))}
                <div>
                  <Button size="sm" leadingIcon={Plus} onClick={() => setFields([...fields, { name: 'chunker_run', value: config.name }])}>Add field</Button>
                </div>
              </div>
            </Collapse>
          </div>
  );

  // ---- Step-by-step wizard (Capra Setup template: Stepper, then one section per step).
  const WIZARD: Array<{ title: string; flow: FlowStepId; intro: string }> = [
    { title: 'Data', flow: 'data', intro: splunkOn ? 'Connect to Splunk once, pick the indexes to copy and the time range, then check it with Test query.' : vendorOn ? `Connect to ${vendorName ?? 'the tool'} once, write the query in its own language and pick the time range, then check it with Test query.` : 'Pick the datasets, the time range and the query each chunk runs, then check it with Test query.' },
    { title: 'Chunks and timing', flow: 'plan', intro: 'How to split the range, how many searches run at once, and when the run starts.' },
    { title: 'Delivery and checks', flow: 'deliver', intro: 'Where the events go, and how the app proves they all arrived.' },
    { title: 'Notify and review', flow: 'notify', intro: 'Who hears when the run ends, then check everything and start.' },
  ];
  const stepOfFlow: Record<FlowStepId, number> = { data: 0, plan: 1, run: 1, check: 2, deliver: 2, notify: 3 };
  const goStep = (i: number) => {
    // Forward only past steps that are filled in properly: stop at the first one that isn't.
    if (i > wstep) {
      const stuck = Array.from({ length: i - wstep }, (_, k) => wstep + k).find((k) => stepBlocked(k));
      if (stuck !== undefined) {
        setWstep(stuck);
        setTriedStep(stuck);
        requestAnimationFrame(() => document.querySelector('.still-needed')?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
        return;
      }
    }
    setWstep(Math.max(0, Math.min(WIZARD.length - 1, i)));
    requestAnimationFrame(() => wizardTop.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  };
  // Stable, so the memoized preview doesn't redraw on every page render.
  const onPreviewSelect = useCallback((f: FlowStepId) => {
    setWstep(stepOfFlow[f]);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const stepOk = [queryOk, timeOk, deliveryOk, !errors.length];
  /** Step k still has something to fill in (its own problems, or its section isn't complete). */
  function stepBlocked(k: number): boolean {
    return setupIssues.some((x) => x.step === k) || (k < WIZARD.length - 1 && !stepOk[k]);
  }
  // Migrations name the source (Splunk: index=fw), not the app's connection dataset.
  const sourceSub = splunkOn || vendorOn ? flowSources(config) : undefined;
  const stepSub = [
    hist ? `${fmtNum(n)} saved ${n === 1 ? 'search' : 'searches'}` : queryOk ? (sourceSub ? (config.splunk && config.splunk.api !== 'xsiam' && !config.vendor ? `Splunk: ${sourceSub.sources.join(', ')}` : sourceSub.detail ?? sourceSub.sources.join(', ')) : queryDatasets.length > 1 ? `${queryDatasets.length} datasets` : queryDataset ?? 'Query ready') : splunkOn || vendorOn ? 'Connect and pick the data' : 'Pick datasets and a query',
    timeOk ? `${fmtNum(n)} ${n === 1 ? 'chunk' : 'chunks'} of ${config.chunkLabel}, ${concurrency} at a time` : 'Set a range and size',
    DELIVERY_LABEL[choice],
    errors.length ? `${errors.length} to fix` : 'Ready to start',
  ];
  const wizardStepper = (
    <Stepper aria-label="Run setup">
      {WIZARD.map((w, i) => (
        <Step key={w.title} title={w.title} subtitle={stepSub[i]}
          variant={i === wstep ? 'current' : stepOk[i] && (i < wstep || submitted) ? 'complete' : submitted && !stepOk[i] ? 'blocked' : i < wstep ? 'complete' : 'waiting'} />
      ))}
    </Stepper>
  );
  const howItRuns = `${fmtNum(n)} ${n === 1 ? 'search' : 'searches'} run on Cribl, ${concurrency} at a time${tune ? ' (tuned to throughput, starting at ' + flowStartLimit(concurrency) + ')' : ''}. Failed chunks retry ${retries} ${retries === 1 ? 'time' : 'times'}${stallMin > 0 ? `, a chunk with no progress for ${stallMin} minutes restarts` : ''}, and you can pause, resume or resize the run while it goes.`;
  const runIntro = (
    <div className="stack-sm">
      <HelpHeading help="Parallel searches at a time, when the run starts, and the safeguards that keep it moving.">How it runs</HelpHeading>
      <Text variant="body-sm-normal" color="subtle">{howItRuns}</Text>
    </div>
  );
  // Easy mode's whole Chunks step: what was chosen and why, and a way into Expert mode.
  const easyChunks = (
    <EasyChunks
      explanation={query.trim() || splunkPaged ? explanation : { ...explanation, headline: 'Enter a query in step 1, and the app sizes the chunks from your data.' }}
      measuring={suggesting}
      howItRuns={howItRuns}
      kept={!autoSize ? `Keeps the chunks you copied: ${fmtNum(n)} ${n === 1 ? 'chunk' : 'chunks'} of ${config.chunkLabel}, ${concurrency} at a time. Expert mode can change them or turn Recommended chunks back on.` : undefined}
      onExpert={() => setMode('expert')}
    />
  );
  /** The wizard's last step: its Review lists everything, so the Summary card doesn't repeat it. */
  const reviewing = view === 'wizard' && wstep === WIZARD.length - 1;
  // Wizard steps not reached yet (fresh runs only: a copied run has every choice made already).
  const previewPending = useMemo(() => {
    if (view !== 'wizard' || !fresh) return undefined;
    const out: Partial<Record<FlowStepId, string>> = {};
    for (const [s, k] of Object.entries(stepOfFlow) as Array<[FlowStepId, number]>) if (k > reached) out[s] = `Chosen in step ${k + 1}, ${WIZARD[k].title}`;
    return out;
  }, [view, fresh, reached]); // eslint-disable-line react-hooks/exhaustive-deps
  // The goal and template pickers belong to step 1 (Data); later steps show only the stepper.
  const onFirst = view === 'form' || wstep === 0;
  const reviewRows: Array<{ step: number; label: string; value: string }> = [
    { step: 0, label: 'Data', value: `${queryDatasets.length ? queryDatasets.join(', ') : 'Your query'}: ${query.trim().slice(0, 140)}${query.trim().length > 140 ? '…' : ''}` },
    { step: 1, label: 'Chunks', value: timeOk ? `${fmtNum(n)} chunks of ${config.chunkLabel}, ${tzLabel(tz)}${costLine ? `; ${costLine}` : ''}` : 'Not set yet' },
    { step: 1, label: 'How it runs', value: `${concurrency} at a time${tune ? ', throughput tuning on' : ''}, ${retries} ${retries === 1 ? 'retry' : 'retries'} per chunk, timeout ${timeoutMin} minutes${stallMin > 0 ? `, restart after ${stallMin} minutes without progress` : ''}` },
    { step: 2, label: 'Delivery and checks', value: `${destinationText(config)}${verifyCounts ? '; counts verified against the source' : ''}${lateRecount > 0 ? `; late data recounted after ${lateRecount} minutes` : ''}${stagedLake.length ? (lakeArrival ? `; Lake arrival checked ${waitText(lakeWait)}+ after the last send` : '; Lake arrival not checked') : ''}${tagsOn ? `; tags in ${tagField}` : ''}` },
    { step: 1, label: 'Estimate', value: costLine ? `${costLine.charAt(0).toUpperCase()}${costLine.slice(1)}` : estimateMs !== undefined ? `At least ${fmtDuration(estimateMs)}, from the test search` : 'Run Test query for an estimate' },
    { step: 3, label: 'Notify', value: config.alert ? `${alertWhenText(config.alert, !!config.lake)}, ${config.alert.notify?.length ? `in the app and to ${config.alert.notify.map(describeTarget).join(', ')}` : 'in the app'}` : 'In the app only' },
  ];
  // Step 2 shows the range set in step 1 as one line, instead of a second set of fields.
  const rangeLine = (
    <div className="row-between">
      <div className="row-tight">
        <Text variant="body-sm-semibold">Time range</Text>
        <Text variant="body-sm-normal">{earliest !== undefined && latest !== undefined && latest > earliest
          ? `${fmtTime(earliest, tz)} to ${endsNow ? 'now' : fmtTime(latest, tz)} (${tzLabel(tz)})`
          : 'Not set yet'}</Text>
      </div>
      <Button size="sm" variant="tertiary" onClick={() => goStep(0)}>Change</Button>
    </div>
  );
  // Partition time matters for day-partitioned sources and the re-partition goal; otherwise it waits under Advanced.
  const showEventTime = view === 'form' || goalId === 'repartition' || eventTimeOn || !!srcAdvice?.coarse;
  const wizardBody = (
    <div className="stack-lg">
      {wstep === 0 && (hist ? historyPanel : searchPanel)}
      {wstep === 1 && (
        <>
          {hist ? historyTimePanel : <div className="panel stack-md">{rangeLine}{easy ? easyChunks : <>{timeA}{timeB}</>}</div>}
          {!easy && <div className="panel stack-md">{runIntro}{runControls}</div>}
          {!easy && limitsPanel}
        </>
      )}
      {wstep === 2 && (
        <>
          {deliveryPanel}
          <div className="panel stack-md">
            <HelpHeading help="How the app proves every event arrived.">Validate</HelpHeading>
            <Text variant="body-sm-normal" color="subtle">
              {delivery === 'lake'
                ? 'The Lake cache is counted and compared with what the chunks wrote before anything is delivered.'
                : delivery === 'export'
                  ? exportTag ? 'Tagged events are counted exactly in the dataset after the run.' : 'Counts come from each chunk\'s export statistics.'
                  : delivery === 'direct' ? 'Each chunk reports what it sent and dropped.' : 'Each chunk is counted, and chunks that reach the row limit are flagged.'}
            </Text>
            {verifyControl}
          </div>
          {showEventTime && eventTimePanel}
          <div className="panel">
            <Collapse title={`Advanced: event tags${tagsOn ? ` (on, in ${tagField})` : ''}${showEventTime ? '' : ', partition time'}`} headingLevel={2}>
              <div className="stack-md">
                {tagsPanel}
                {!showEventTime && eventTimePanel}
              </div>
            </Collapse>
          </div>
        </>
      )}
      {wstep === 3 && (
        <>
          {alertPanel}
          <div className="panel stack-md">
            <HelpHeading help="Everything this run will do. Change any step, then start it or save it as a schedule.">Review</HelpHeading>
            <dl className="review-list">
              {reviewRows.map((r) => (
                <div key={r.label} className="review-row">
                  <dt><span className={`flow-steps-n fs-${WIZARD[r.step].flow}`} aria-hidden="true">{r.step + 1}</span>{r.label}</dt>
                  <dd>{r.value}</dd>
                  <dd><Button size="sm" variant="tertiary" onClick={() => goStep(r.step)}>Change</Button></dd>
                </div>
              ))}
            </dl>
            {safeguards}
            <StillNeeded issues={setupIssues} steps={WIZARD} current={wstep} onGo={goStep} submitted={submitted} />
          </div>
        </>
      )}
      <div className="wizard-nav">
        <div>{wstep > 0 && <Button variant="secondary" onClick={() => goStep(wstep - 1)}>Previous</Button>}</div>
        <div className="row-end">
          <Button variant="secondary" onClick={() => navigate('/')}>Cancel</Button>
          {wstep < WIZARD.length - 1 ? (
            <Button variant="primary" onClick={() => goStep(wstep + 1)}>{`Next: ${WIZARD[wstep + 1].title}`}</Button>
          ) : (
            <>
              <Button variant="tertiary" leadingIcon={Bookmark} onClick={() => setTemplateOpen(true)} disabled={!query.trim()}>Save as template</Button>
              <Button variant="secondary" leadingIcon={ClockOutlined} onClick={() => setScheduleOpen(true)} disabled={!query.trim()}>{editing ? 'Update schedule…' : 'Schedule…'}</Button>
              <Button id="start-run" variant="primary" leadingIcon={Play} onClick={() => onStart()} pending={starting}>Start run</Button>
            </>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <PendingEntries.Provider value={reportPending}>
      <PageHeader breadcrumbs={<Breadcrumbs><Breadcrumb href="/">Runs</Breadcrumb><Breadcrumb>New run</Breadcrumb></Breadcrumbs>} actions={
        <div className="row-tight">
          <ToggleButtonGroup aria-label="Mode" size="sm" disallowEmptySelection selectedKeys={new Set([mode])}
            onSelectionChange={(k) => setMode(([...k][0] as 'easy' | 'expert') ?? mode)}
            items={[{ key: 'easy', text: 'Easy' }, { key: 'expert', text: 'Expert' }]} />
          <HelpTip placement="bottom" label="Easy and Expert" text="Easy (the default) picks the chunks for you from your data, shows why, and hides the chunk, retry and limit settings. Expert shows every setting: Safer, Balanced or Faster, sizing by time or by events per search, parallel searches, when to start, retries, timeouts and limits. Your choice is saved for you, and Settings has it too." />
          <ToggleButtonGroup aria-label="Layout" size="sm" disallowEmptySelection selectedKeys={new Set([view])}
            onSelectionChange={(k) => setView(([...k][0] as 'wizard' | 'form') ?? view)}
            items={[{ key: 'wizard', text: 'Step by step' }, { key: 'form', text: 'All on one page' }]} />
          <HelpTip placement="bottom" label="New run" text="Step by step walks through the data, the chunks, how it runs, delivery and notification, with a preview of the run that updates as you go; click any box in the preview to jump to that step. All on one page shows every setting at once. Both edit the same run. Ctrl+Enter (Cmd+Enter) starts the run." />
        </div>
      } />
      <div className="content">
        <div className="span-12"><EngineBanner /></div>
        <div className="span-12 panel stack-md">
          <div className="stepper-fit">{view === 'wizard' ? wizardStepper : (
          <Stepper aria-label="Run setup">
            <Step title="Query" subtitle={queryOk ? (queryDatasets.length > 1 ? `${queryDatasets.length} datasets` : (queryDataset ?? 'Ready')) : 'Enter a KQL query'} variant={stepVariant(queryOk, !!query)} />
            <Step title="Time and chunks" subtitle={timeOk ? `${fmtNum(n)} chunks of ${config.chunkLabel}` : 'Set a range and size'} variant={stepVariant(timeOk, true)} />
            <Step title="Delivery" subtitle={DELIVERY_LABEL[choice]} variant={stepVariant(deliveryOk, delivery !== 'direct')} />
            <Step title="Start" subtitle={errors.length ? `${errors.length} to fix` : 'Ready'} variant={!errors.length ? 'current' : 'waiting'} />
          </Stepper>
          )}</div>
          {view === 'wizard' && <Text variant="body-sm-normal" color="subtle">{WIZARD[wstep].intro}</Text>}
          {fresh && onFirst && goalPicked && !goalOpen && (
            <div className="row-between">
              <div className="row-tight">
                <Text variant="body-sm-semibold" color="subtle">Goal</Text>
                <Text variant="body-sm-normal">{goalPicked.title}</Text>
                <HelpTip label={goalPicked.title} text={goalPicked.migrate ? `${goalPicked.description} Choose where the data goes in step 3, Delivery and checks: a Lake dataset (selected to start with), Lakehouse, Stream, a Lake cache or Search only.` : `${goalPicked.description} It chose ${DELIVERY_LABEL[goalPicked.delivery]} for delivery (step 3); you can change anything.`} />
              </div>
              <Button size="sm" variant="tertiary" onClick={() => setGoalOpen(true)}>Change</Button>
            </div>
          )}
          {fresh && onFirst && (!goalPicked || goalOpen) && (
            <>
              <div className="row">
                <WithHelp label="Start from a goal" help="Pick a common job to choose its delivery for you. You can change anything afterwards."><Text variant="body-sm-semibold" color="subtle">Start from a goal</Text></WithHelp>
              </div>
              <GoalTiles value={goal?.id ?? ''} startMigrating={!!initial.migrate} onChange={(t) => {
                setGoalId(t.id);
                setGoalOpen(false);
                setDeliveryOpen(false);
                setChoice(t.delivery);
                if (t.id === 'repartition') { setExportCreate(true); setEventTimeOn(true); if (!lakeFormat) setLakeFormat('parquet'); }
                if (t.query && !query.trim()) setQuery(t.query);
              }} />
              {goal && !goal.migrate && <DeliveryExplainer method={goal.delivery} goal={goal} />}
              <div className="row">
                <WithHelp label="Start from a template" help="Templates you saved with Save as template. Picking one fills in every setting; the range becomes the same length of time, ending now. Manage templates imports, exports and deletes them."><Text variant="body-sm-semibold" color="subtle">Start from a template</Text></WithHelp>
                {saved.slice(0, 8).map((t) => (
                  <Button key={t.id} size="sm" variant="secondary" leadingIcon={Bookmark} onClick={() => navigate('/runs/new', { replace: true, state: templateRunState(t, Math.floor(Date.now() / 1000)) })}>{t.name}</Button>
                ))}
                {!saved.length && <Text variant="body-sm-normal" color="subtle">None saved yet (Save as template is on the last step).</Text>}
                <Button size="sm" variant="tertiary" onClick={() => navigate('/templates')}>{saved.length > 8 ? `All ${saved.length} templates` : 'Manage templates'}</Button>
              </div>
            </>
          )}
          {from && <Alert appearance="info" layout="inline">{`Settings copied from "${from.name.replace(/ \(again\)$/, '')}". Change anything before starting.`}</Alert>}
        </div>

        <div className="span-8 stack-lg" ref={wizardTop}>
          {view === 'form' ? (
            <>
              {hist ? historyPanel : searchPanel}
              <div className="panel stack-md">
                {!hist && rangePicker}
                {easy ? easyChunks : <>
                  {!hist && timeA}
                  {runControls}
                  {!hist && timeB}
                </>}
              </div>
              {deliveryPanel}
              {eventTimePanel}
              {tagsPanel}
              {alertPanel}
              {!easy && limitsPanel}
            </>
          ) : (
            wizardBody
          )}
        </div>

        <div className="span-4 stack-lg sticky">
          {(view === 'form' || wstep === 1) && <Card>
            <Card.Header>
              <WithHelp label="Chunk plan" help="Every window the run will search, in the order chunks start."><Card.Title>Chunk plan</Card.Title></WithHelp>
              <Card.Description>{tzLabel(tz)}</Card.Description>
            </Card.Header>
            <Card.Content>
              {n > 0 && n <= settings.maxChunks ? (
                <div className="stack-md">
                  <Text variant="metric-md">{fmtNum(n)} {n === 1 ? 'chunk' : 'chunks'}</Text>
                  <div className="plan-list">
                    {(plan.length <= 6 ? plan : [...plan.slice(0, 3), ...plan.slice(-3)]).map((c, i) => (
                      <PlanRow key={c.id} index={plan.indexOf(c) + 1} from={c.earliest} to={c.latest} tz={tz} gap={plan.length > 6 && i === 3} />
                    ))}
                  </div>
                  <Text variant="body-sm-normal" color="subtle">
                    Each window starts where the previous one ends: no gaps, no overlaps.
                  </Text>
                </div>
              ) : (
                <Text color="subtle">{n > settings.maxChunks ? `${fmtNum(n)} chunks is over the limit of ${fmtNum(settings.maxChunks)}.` : 'Set a time range and chunk size.'}</Text>
              )}
            </Card.Content>
          </Card>}

          <Card>
            <Card.Header>
              <WithHelp label="Summary" help="What the run will do when you choose Start, and anything that still needs fixing."><Card.Title>Summary</Card.Title></WithHelp>
            </Card.Header>
            <Card.Content>
              <div className="stack-md">
                {reviewing && <Text variant="body-sm-normal" color="subtle">Review, on the left, lists every setting with a Change button for its step.</Text>}
                {!reviewing && <dl className="summary">
                  <dt>Searches</dt>
                  <dd>{timeOk ? `${fmtNum(n)} × ${config.chunkLabel}, ${concurrency} at a time` : '—'}</dd>
                  <dt>Destination</dt>
                  <dd>{destinationText(config)}</dd>
                  <dt>Fields</dt>
                  <dd>{projected ? `${fmtNum(projected.length)}: ${projected.slice(0, 4).join(', ')}${projected.length > 4 ? '…' : ''}` : 'All fields'}</dd>
                  <dt>Runs on</dt>
                  <dd>Cribl (server-side), with the app&apos;s approved permissions. You can close the app.</dd>
                  <dt>Estimate</dt>
                  <dd>
                    {costLine
                      ? `${costLine.charAt(0).toUpperCase()}${costLine.slice(1)}`
                      : estimateMs !== undefined
                        ? `At least ${fmtDuration(estimateMs)}, from the test search`
                        : 'Run Test query for an estimate'}
                  </dd>
                  {advice.some((a) => a.action) && (
                    <>
                      <dt>Recommended</dt>
                      <dd>{advice.filter((a) => a.action).map((a) => `${a.action!.label}${keptAdvice.has(a.id) ? ' (you kept your choice)' : ''}`).join('; ')}. See Delivery for why.</dd>
                    </>
                  )}
                  {config.alert && (<><dt>Alert</dt><dd>{`${alertWhenText(config.alert, !!config.lake)}, ${config.alert.notify?.length ? `in the app and to ${config.alert.notify.map(describeTarget).join(', ')}` : 'in the app'}`}</dd></>)}
                </dl>}
                {!reviewing && safeguards}
                {!reviewing && <StillNeeded issues={setupIssues} steps={WIZARD} current={view === 'wizard' ? wstep : undefined} onGo={view === 'wizard' ? goStep : undefined} submitted={submitted} blocking={view === 'wizard' && triedStep === wstep && stepBlocked(wstep)} />}
                {view === 'form' && (
                <div className="row-end">
                  <Button variant="secondary" onClick={() => navigate('/')}>Cancel</Button>
                  <Button variant="tertiary" leadingIcon={Bookmark} onClick={() => setTemplateOpen(true)} disabled={!query.trim()}>Save as template</Button>
              <Button variant="secondary" leadingIcon={ClockOutlined} onClick={() => setScheduleOpen(true)} disabled={!query.trim()}>{editing ? 'Update schedule…' : 'Schedule…'}</Button>
                  <Button id="start-run" variant="primary" leadingIcon={Play} onClick={() => onStart()} pending={starting}>Start run</Button>
                </div>
                )}
                {timeOk && (
                  <div><Button size="sm" variant="tertiary" onClick={() => setQueriesOpen(true)}>{`Show the query each chunk runs (${fmtNum(n)})`}</Button></div>
                )}
                <ChunkQueriesDrawer isOpen={queriesOpen} onClose={() => setQueriesOpen(false)} config={config} runId={runIdPreview} chunks={plan} tz={tz} />
                <Modal
                  isOpen={!!approve}
                  size="lg"
                  title={approval.length ? 'Approve this run' : approve?.splitParts ? `Start ${parts?.length} runs?` : 'Start this run?'}
                  onIsOpenChange={(o) => !o && setApprove(undefined)}
                  onClose={() => setApprove(undefined)}
                  footer={
                    <Modal.FooterActions>
                      <Button variant="secondary" onClick={() => setApprove(undefined)}>Cancel</Button>
                      {approval.length ? (
                        <Button variant="primary" disabled={approve?.typed.trim() !== config.name} pending={starting}
                          onClick={() => void currentUser().then((by) => { setApprove(undefined); return doStart(by); })}>Approve and start</Button>
                      ) : (
                        <Button variant="primary" pending={starting} onClick={() => { setApprove(undefined); void doStart(); }}>
                          {approve?.splitParts ? 'Start runs' : 'Start run'}
                        </Button>
                      )}
                    </Modal.FooterActions>
                  }
                >
                  <div className="stack-md">
                    {approval.length > 0 && (
                      <Alert appearance="warning" layout="inline" title="This run is over the approval thresholds">
                        <ul className="tight-list">{approval.map((a) => <li key={a}>{a}</li>)}</ul>
                      </Alert>
                    )}
                    {approve?.lines.map((l, i) => <Text key={i} variant="body-sm-normal">{l}</Text>)}
                    {approve && <StreamChangesList plans={approve.changes} runId={runIdPreview} placeholder={approve.splitParts ? '<each part>' : undefined} />}
                    {approve && approve.changes.length > 0 && (
                      <Alert appearance="info" layout="inline" title="After you start: your turn in Stream">
                        <div className="stack-sm">
                          {[...new Map(approve.changes.map((c) => [c.group, c])).values()].map((c) => (
                            <StreamSteps key={c.group} group={c.group} variant="preview" runName={config.name} files={[...new Set(approve.changes.filter((x) => x.group === c.group).flatMap((x) => x.commitFiles))]} />
                          ))}
                          <Text variant="body-sm-normal" color="subtle">{approve.changes.every((c) => c.route.reusable)
                            ? 'Reusable Route: you commit and deploy only the first time. If it is already in place, the run starts at once with nothing to commit, and it stays for later runs (nothing to clean up).'
                            : approve.changes.some((c) => c.route.reusable)
                              ? 'The reusable Routes need this only the first time and stay for later runs. For each Route just for this run, the app takes it out when the run ends and you commit and deploy once more to make that cleanup live. The run page shows the steps.'
                              : 'A Route just for this run: when the run ends the app takes out what it added, and you commit and deploy once more to make that cleanup live (two commits and deploys in all). The run page shows the steps both times.'}</Text>
                        </div>
                      </Alert>
                    )}
                    {approval.length > 0 && (
                      <>
                        <TextField label={`Type the run name to approve: ${config.name}`} value={approve?.typed ?? ''} onChange={(v) => setApprove((a) => (a ? { ...a, typed: v } : a))} />
                        <Text variant="body-sm-normal" color="subtle">Your name, the time and these reasons are saved with the run and shown in its report.</Text>
                      </>
                    )}
                  </div>
                </Modal>
                <SaveTemplateModal isOpen={templateOpen} config={config} onClose={() => setTemplateOpen(false)} />
                <ScheduleModal
                  isOpen={scheduleOpen}
                  onClose={() => setScheduleOpen(false)}
                  config={config}
                  settings={settings}
                  blockers={engineBlockers}
                  existing={editing}
                  onSaved={() => { setScheduleOpen(false); navigate('/schedules'); }}
                />
                <Text variant="body-sm-normal" color="subtle">{view === 'form' || wstep === WIZARD.length - 1 ? 'Press Ctrl+Enter (⌘+Enter on Mac) to start.' : 'Start is on the last step, after Notify and review.'}</Text>
              </div>
            </Card.Content>
          </Card>
        </div>

        {/* The run preview, under the step: it matters most once the run starts. */}
        <div className="span-12 panel">
          {view === 'wizard' ? (
            <DraftPreview config={config} eventsPerChunk={perChunkNow} selected={WIZARD[wstep].flow} onSelect={onPreviewSelect} pending={previewPending} />
          ) : (
            <Collapse title="Preview how this run moves the data" headingLevel={2}>
              <DraftPreview config={config} eventsPerChunk={perChunkNow} />
            </Collapse>
          )}
        </div>
      </div>
    </PendingEntries.Provider>
  );
}
