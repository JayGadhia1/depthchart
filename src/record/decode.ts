import * as zlib from 'node:zlib';

/** Decoded bodies larger than this are refused rather than held in memory. */
const MAX_DECODED_BYTES = 64 * 1024 * 1024;

function decodeOne(body: Buffer, encoding: string, partial: boolean): Buffer {
  const options = { maxOutputLength: MAX_DECODED_BYTES };
  // With a "flush" finish the decoder returns what it has instead of failing on a missing end marker.
  const flush = (finishFlush: number | undefined) =>
    partial && finishFlush !== undefined ? { ...options, finishFlush } : options;
  switch (encoding) {
    case 'identity':
      return body;
    case 'gzip':
    case 'x-gzip':
      return zlib.gunzipSync(body, flush(zlib.constants.Z_SYNC_FLUSH));
    case 'deflate':
      return zlib.inflateSync(body, flush(zlib.constants.Z_SYNC_FLUSH));
    case 'br':
      return zlib.brotliDecompressSync(body, flush(zlib.constants.BROTLI_OPERATION_FLUSH));
    case 'zstd':
      // not in every Node 22 release
      if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('zstd is not supported by this Node version');
      return zlib.zstdDecompressSync(body, flush(zlib.constants.ZSTD_e_flush));
    default:
      throw new Error(`unknown content encoding: ${encoding}`);
  }
}

/**
 * Undoes a response's Content-Encoding. The proxy itself never decodes; only
 * the recorder does. `partial` accepts a body that stops before its end marker,
 * as happens when the client hangs up on a compressed stream.
 */
export function decodeBody(
  body: Buffer,
  contentEncoding: string | undefined,
  opts: { partial?: boolean } = {},
): Buffer {
  if (!contentEncoding || body.length === 0) return body;
  const encodings = contentEncoding
    .split(',')
    .map((encoding) => encoding.trim().toLowerCase())
    .filter(Boolean);
  // encodings are listed in the order they were applied
  return encodings.reduceRight((bytes, encoding) => decodeOne(bytes, encoding, opts.partial === true), body);
}
