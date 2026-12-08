import type { Chunk, ChunkOrder } from './types.js';

export type ChunkUnit = 'minutes' | 'hours' | 'days';

const UNIT_SECONDS: Record<ChunkUnit, number> = { minutes: 60, hours: 3600, days: 86400 };

export function toSeconds(amount: number, unit: ChunkUnit): number {
  return Math.round(amount * UNIT_SECONDS[unit]);
}

export function chunkLabel(amount: number, unit: ChunkUnit): string {
  const singular = unit.slice(0, -1);
  return `${amount} ${amount === 1 ? singular : unit}`;
}

/** Number of windows `[earliest, latest)` splits into. 0 when the inputs are unusable. */
export function countChunks(earliest: number, latest: number, size: number): number {
  if (!(size > 0) || !(latest > earliest)) return 0;
  return Math.ceil((latest - earliest) / size);
}

/**
 * Splits `[earliest, latest)` into back-to-back windows of `size` seconds. The last window is
 * clipped to `latest`, so windows never overlap and never leave a gap. Chunks are stored oldest
 * first; `order` only decides which end is launched first (see `launchOrder`).
 */
export function planChunks(earliest: number, latest: number, size: number): Chunk[] {
  const n = countChunks(earliest, latest, size);
  const chunks: Chunk[] = [];
  for (let i = 0; i < n; i++) {
    const start = earliest + i * size;
    chunks.push({
      id: `c${i + 1}`,
      earliest: start,
      latest: Math.min(start + size, latest),
      status: 'pending',
      attempts: 0,
    });
  }
  return chunks;
}

/** Chunks sorted by when they should be launched. */
export function launchOrder(chunks: Chunk[], order: ChunkOrder): Chunk[] {
  const sorted = [...chunks].sort((a, b) => a.earliest - b.earliest);
  return order === 'newest' ? sorted.reverse() : sorted;
}

/**
 * Halves a chunk that hit the row limit. Returns undefined when either half would be shorter than
 * `minSeconds`, so splitting always terminates.
 */
export function splitChunk(chunk: Chunk, minSeconds: number): [Chunk, Chunk] | undefined {
  // A history chunk reads a whole stored search ($vt_results ignores time): halves would each send it all.
  if (chunk.sourceJobId) return undefined;
  const width = chunk.latest - chunk.earliest;
  const mid = chunk.earliest + Math.floor(width / 2);
  if (mid - chunk.earliest < minSeconds || chunk.latest - mid < minSeconds) return undefined;
  const base = { status: 'pending' as const, attempts: 0, splitFrom: chunk.id };
  return [
    { ...base, id: `${chunk.id}a`, earliest: chunk.earliest, latest: mid },
    { ...base, id: `${chunk.id}b`, earliest: mid, latest: chunk.latest },
  ];
}

/** Chunks that represent data (not replaced by a split), oldest first. */
export function leafChunks(chunks: Chunk[]): Chunk[] {
  return chunks.filter((c) => c.status !== 'split').sort((a, b) => a.earliest - b.earliest);
}

/** A chunk that has never been launched, so it can be re-planned without redoing or losing work. */
export function isUnstarted(c: Chunk): boolean {
  return c.status === 'pending' && c.attempts === 0 && !c.jobId && !c.lastJobId;
}

/**
 * Re-plans every chunk that has not started at a new size. Finished, running and retried chunks
 * are kept as they are; each back-to-back stretch of unstarted chunks is replaced by windows of
 * `size` seconds over exactly the same time, so nothing is skipped or covered twice.
 * New chunk ids are `<prefix><n>` and never repeat an existing id.
 */
export function replanUnstarted(chunks: Chunk[], size: number, prefix: string): { chunks: Chunk[]; removed: number; added: number } {
  if (!(size > 0) || chunks.some((c) => c.sourceJobId)) return { chunks, removed: 0, added: 0 };
  const leaves = leafChunks(chunks);
  const stretches: { earliest: number; latest: number; ids: Set<string> }[] = [];
  let cur: (typeof stretches)[number] | undefined;
  for (const c of leaves) {
    if (isUnstarted(c) && cur && cur.latest === c.earliest) {
      cur.latest = c.latest;
      cur.ids.add(c.id);
    } else if (isUnstarted(c)) {
      cur = { earliest: c.earliest, latest: c.latest, ids: new Set([c.id]) };
      stretches.push(cur);
    } else cur = undefined;
  }
  const drop = new Set(stretches.flatMap((s) => [...s.ids]));
  const taken = new Set(chunks.map((c) => c.id));
  let n = 0;
  const nextId = () => {
    let id: string;
    do id = `${prefix}${++n}`;
    while (taken.has(id));
    taken.add(id);
    return id;
  };
  const added: Chunk[] = [];
  for (const s of stretches) for (const c of planChunks(s.earliest, s.latest, size)) added.push({ ...c, id: nextId() });
  const out = [...chunks.filter((c) => !drop.has(c.id)), ...added].sort((a, b) => a.earliest - b.earliest || (a.status === 'split' ? -1 : 0));
  return { chunks: out, removed: drop.size, added: added.length };
}
