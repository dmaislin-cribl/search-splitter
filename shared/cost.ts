// What a run is expected to cost before it starts, and whether it needs an explicit approval.
// Cribl bills Search by compute, so the app reports what drives it (data read, total search time,
// number of searches) rather than a price it can't know.

import type { RunConfig, Settings } from './types.js';

export interface CostInput {
  events?: number;
  bytes?: number;
  /** Seconds of searching per second of data (from the count or samples). */
  searchCost?: number;
  writeFactor?: number;
  chunks: number;
  totalSeconds?: number;
}

export interface CostPreview {
  events?: number;
  bytes?: number;
  /** Total search time across every chunk, in seconds. */
  searchSeconds?: number;
  chunks: number;
  /** Wall-clock estimate for the whole run, in seconds. */
  totalSeconds?: number;
}

export function costPreview(config: Pick<RunConfig, 'earliest' | 'latest'>, input: CostInput): CostPreview {
  const range = Math.max(0, config.latest - config.earliest);
  return {
    events: input.events,
    bytes: input.bytes,
    searchSeconds: input.searchCost !== undefined ? input.searchCost * range * (input.writeFactor ?? 1) : undefined,
    chunks: input.chunks,
    totalSeconds: input.totalSeconds,
  };
}

const TB = 1e12;

/** Why a run needs approval under the Settings thresholds; empty when it doesn't. */
export function approvalReasons(p: CostPreview, s: Pick<Settings, 'approvalBytes' | 'approvalSearchHours'>): string[] {
  const out: string[] = [];
  if (s.approvalBytes > 0 && p.bytes !== undefined && p.bytes > s.approvalBytes) {
    out.push(`It reads about ${fmtTB(p.bytes)}, more than the ${fmtTB(s.approvalBytes)} that needs approval.`);
  }
  if (s.approvalSearchHours > 0 && p.searchSeconds !== undefined && p.searchSeconds > s.approvalSearchHours * 3600) {
    out.push(`It searches for about ${fmtHours(p.searchSeconds)} in total, more than the ${s.approvalSearchHours} hours that needs approval.`);
  }
  return out;
}

export function fmtTB(bytes: number): string {
  if (bytes >= TB) return `${(bytes / TB).toFixed(bytes >= 10 * TB ? 0 : 1)} TB`;
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(bytes >= 1e10 ? 0 : 1)} GB`;
  return `${Math.round(bytes / 1e6)} MB`;
}

export function fmtHours(seconds: number): string {
  const h = seconds / 3600;
  if (h >= 48) return `${Math.round(h / 24)} days`;
  if (h >= 1) return `${h.toFixed(h >= 10 ? 0 : 1).replace(/\.0$/, '')} ${h < 1.05 ? 'hour' : 'hours'}`;
  const m = Math.max(1, Math.round(seconds / 60));
  return `${m} ${m === 1 ? 'minute' : 'minutes'}`;
}
