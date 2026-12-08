// Compression for downloads, with the browser's CompressionStream (no dependency). Works on Blobs
// as streams, so a multi-gigabyte export is never held in memory as one array. Returns undefined
// where the browser has no CompressionStream, so callers can fall back to storing.

type Format = 'gzip' | 'deflate-raw';

async function run(blob: Blob, format: Format): Promise<Blob | undefined> {
  if (typeof CompressionStream === 'undefined') return undefined;
  try {
    return await new Response(blob.stream().pipeThrough(new CompressionStream(format))).blob();
  } catch {
    return undefined;
  }
}

/** gzip of a Blob (for .tgz). */
export const gzipBlob = (blob: Blob) => run(blob, 'gzip');
/** Raw DEFLATE of one file (for a compressed .zip entry). */
export const deflateRawBlob = (blob: Blob) => run(blob, 'deflate-raw');
