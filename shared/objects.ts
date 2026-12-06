// Storage objects behind object-store datasets (Cribl Lake, S3, Azure Blob, GCS), read with
// `.show objects(...)`. It lists files and their sizes without reading them, filtered by the time
// range, so it is a near-free view of how much stored data a run will read. Lakehouse datasets
// don't support it (Cribl reports success=false), and they are left out.

import { kqlString } from './query.js';

export interface DatasetObjects {
  id: string;
  type?: string;
  objects: number;
  /** Bytes as stored (usually compressed). */
  bytes: number;
  largest: number;
}

export interface ObjectsSummary {
  datasets: DatasetObjects[];
  /** Datasets that don't list objects (Lakehouse and others). */
  unsupported: string[];
  objects: number;
  bytes: number;
  largest: number;
}

export function objectsQuery(datasetIds: string[]): string {
  return `.show objects(${datasetIds.map(kqlString).join(', ')}) | summarize objects=countif(success != false), bytes=sum(size), largest=max(size), failed=countif(success == false) by dataset, datasetType`;
}

const num = (v: unknown) => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : 0;
};

export function parseObjects(rows: Record<string, unknown>[], asked: string[]): ObjectsSummary {
  const datasets: DatasetObjects[] = [];
  const unsupported = new Set<string>();
  for (const r of rows) {
    const id = String(r.dataset ?? '');
    if (!id) continue;
    if (num(r.objects) === 0 && num(r.failed) > 0) {
      unsupported.add(id);
      continue;
    }
    datasets.push({ id, type: r.datasetType ? String(r.datasetType) : undefined, objects: num(r.objects), bytes: num(r.bytes), largest: num(r.largest) });
  }
  // Datasets with no row at all either had no objects in range or don't list them.
  for (const id of asked) if (!datasets.some((d) => d.id === id) && !unsupported.has(id)) datasets.push({ id, objects: 0, bytes: 0, largest: 0 });
  return {
    datasets,
    unsupported: [...unsupported],
    objects: datasets.reduce((a, d) => a + d.objects, 0),
    bytes: datasets.reduce((a, d) => a + d.bytes, 0),
    largest: Math.max(0, ...datasets.map((d) => d.largest)),
  };
}

/** Plain-language lines for the estimate box: stored data overall and per chunk. */
export function describeObjects(s: ObjectsSummary, rangeSeconds: number, chunkSeconds: number, fmtBytes: (n: number) => string): string[] {
  if (!s.datasets.some((d) => d.objects > 0)) return s.unsupported.length ? [] : ['Storage: no stored objects found in this time range.'];
  const perChunk = rangeSeconds > 0 ? (s.bytes / rangeSeconds) * chunkSeconds : 0;
  const lines = [
    `Storage: ${s.objects.toLocaleString()} objects, ${fmtBytes(s.bytes)} as stored (largest ${fmtBytes(s.largest)}), so each chunk reads about ${fmtBytes(perChunk)} of stored objects.`,
  ];
  const perObjectSeconds = s.objects ? rangeSeconds / s.objects : 0;
  if (perObjectSeconds > chunkSeconds * 4) {
    lines.push(`Objects cover about ${Math.round(perObjectSeconds / 60).toLocaleString()} minutes each on average, much longer than a chunk, so neighbouring chunks may read the same objects; slightly larger chunks waste less.`);
  }
  return lines;
}
