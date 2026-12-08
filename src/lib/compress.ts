// Compression for downloads, with the browser's CompressionStream (no dependency). Returns
// undefined where the browser has no CompressionStream, so callers can fall back to storing.

type Format = 'gzip' | 'deflate-raw';

async function run(parts: BlobPart[], format: Format): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (typeof CompressionStream === 'undefined') return undefined;
  try {
    const stream = new Blob(parts).stream().pipeThrough(new CompressionStream(format));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return undefined;
  }
}

/** gzip of the pieces (for .tgz). */
export const gzip = (parts: BlobPart[]) => run(parts, 'gzip');
/** Raw DEFLATE of one file's bytes (for a compressed .zip entry). */
export const deflateRaw = (data: Uint8Array<ArrayBuffer>) => run([data], 'deflate-raw');
