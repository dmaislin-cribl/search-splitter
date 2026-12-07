// Lakehouse engine sizing guide. An engine's size is the raw data it can take in a day
// (ENGINE_SIZE_INFO). A backfill or migration counts as ingest while it runs, so the load is the
// larger of the ongoing daily ingest and the run's data spread over how long the run takes.
// 25% headroom is kept for bursts and for searching while data arrives. Above 2X-Large, Cribl Sales
// sizes the engine.

import { ENGINE_SIZES, ENGINE_SIZE_INFO, type EngineSize } from './types.js';

/** Raw GB per day each size takes in (decimal GB), matching ENGINE_SIZE_INFO.perDay. */
export const ENGINE_GB_PER_DAY: Record<EngineSize, number> = {
  '3xsmall': 75,
  '2xsmall': 150,
  xsmall: 300,
  small: 600,
  medium: 1200,
  large: 2400,
  xlarge: 4800,
  '2xlarge': 9600,
};

export const ENGINE_HEADROOM = 1.25;

/** Typical fits, for the guide table. */
const FITS: Record<EngineSize, string> = {
  '3xsmall': 'Trials, a single source, or a small one-off migration.',
  '2xsmall': 'A few low-volume sources; migrating up to about 1 TB over a week.',
  xsmall: 'One team\'s security or ops data; a few TB migrated over a week or two.',
  small: 'Several busy sources, e.g. firewall plus endpoint logs.',
  medium: 'A department\'s main log volume, or a fast multi-TB backfill.',
  large: 'Most of a mid-size organization\'s logs.',
  xlarge: 'Large estates; tens of TB backfilled in days.',
  '2xlarge': 'The biggest standard size. Beyond this, talk to Cribl.',
};

export interface GuideRow {
  size: EngineSize;
  label: string;
  perDay: string;
  gbPerDay: number;
  fits: string;
}

export function engineSizingGuide(): GuideRow[] {
  return ENGINE_SIZES.map((s) => ({ size: s, label: ENGINE_SIZE_INFO[s].label, perDay: ENGINE_SIZE_INFO[s].perDay, gbPerDay: ENGINE_GB_PER_DAY[s], fits: FITS[s] }));
}

export interface SizingInput {
  /** New data the engine takes in every day once the backfill is done, in GB. */
  ongoingGbPerDay?: number;
  /** Raw bytes the run writes into the engine. */
  runBytes?: number;
  /** How long the run is expected to take, in seconds (its writes are spread over this). */
  runSeconds?: number;
  /** The run's time range, in seconds: used when the duration is unknown (as if replayed at its original pace). */
  rangeSeconds?: number;
  /** How to describe the load: a run being planned, or data the user says they will load. */
  subject?: 'run' | 'load';
}

/** Loads shorter than this are averaged over it: an engine evens out a short burst (an assumption). */
export const MIN_LOAD_SPREAD_SECONDS = 6 * 3600;

export interface SizingAdvice {
  size: EngineSize;
  /** GB per day the advice is sized for, before headroom. */
  loadGbPerDay: number;
  /** Larger than 2X-Large even with the biggest size. */
  overLargest: boolean;
  reasons: string[];
}

const gb = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)} TB` : `${n >= 10 ? Math.round(n) : n.toFixed(1)} GB`);

/** The smallest size that takes the load with headroom; undefined when there is nothing to size from. */
export function recommendEngineSize(input: SizingInput): SizingAdvice | undefined {
  const reasons: string[] = [];
  let load = 0;
  const ongoing = input.ongoingGbPerDay && input.ongoingGbPerDay > 0 ? input.ongoingGbPerDay : 0;
  if (ongoing) {
    load = ongoing;
    reasons.push(`Ongoing ingest of about ${gb(ongoing)} a day.`);
  }
  if (input.runBytes && input.runBytes > 0) {
    const runGb = input.runBytes / 1e9;
    const spread = input.runSeconds && input.runSeconds > 0 ? input.runSeconds : input.rangeSeconds;
    if (spread && spread > 0) {
      const days = Math.max(spread, MIN_LOAD_SPREAD_SECONDS) / 86_400;
      const perDay = runGb / days;
      const short = spread < MIN_LOAD_SPREAD_SECONDS ? ` (short loads are averaged over ${MIN_LOAD_SPREAD_SECONDS / 3600} hours)` : '';
      const what = input.subject === 'load' ? `Loading about ${gb(runGb)}` : `This run writes about ${gb(runGb)}`;
      reasons.push(
        input.runSeconds
          ? `${what} in about ${fmtSpan(spread)}: ${gb(perDay)} a day while it ${input.subject === 'load' ? 'loads' : 'runs'}${short}.`
          : `${what} covering ${fmtSpan(spread)} of data: ${gb(perDay)} a day at its original pace (faster runs need more)${short}.`,
      );
      // While the run goes, it adds to the ongoing ingest.
      load = perDay + ongoing;
    }
  }
  if (!(load > 0)) return undefined;
  const need = load * ENGINE_HEADROOM;
  const size = ENGINE_SIZES.find((s) => ENGINE_GB_PER_DAY[s] >= need) ?? '2xlarge';
  const overLargest = ENGINE_GB_PER_DAY['2xlarge'] < need;
  reasons.push(
    overLargest
      ? `That is more than a 2X-Large engine takes (${ENGINE_SIZE_INFO['2xlarge'].perDay} a day). Run fewer parallel searches at a time so it takes longer, split the range, or ask Cribl about a larger engine.`
      : `${ENGINE_SIZE_INFO[size].label} takes up to ${ENGINE_SIZE_INFO[size].perDay} a day, leaving 25% headroom for bursts and searches.`,
  );
  return { size, loadGbPerDay: load, overLargest, reasons };
}

function fmtSpan(sec: number): string {
  const h = sec / 3600;
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (h < 1) return plural(Math.max(1, Math.round(sec / 60)), 'minute');
  if (h < 48) return plural(Math.round(h), 'hour');
  return plural(Math.round(h / 24), 'day');
}
