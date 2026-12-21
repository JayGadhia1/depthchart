// A replay's answer comes from a provider, or from whatever the configured upstream is, and is
// held in memory to be scored and written. It is read only up to the size a recording may have:
// past that the read stops, the connection is let go, and that answer fails.
import { DATA_FILE_BYTES } from '../store/safeRead.js';

/** The most of one answer that is read: the size a recording or run file may have. */
export const MAX_ANSWER_BYTES = DATA_FILE_BYTES;

/** Why an answer over the cap failed. Not retried: the provider had already answered, and may have billed it. */
export const ANSWER_TOO_LARGE = `the answer was larger than ${Math.round(MAX_ANSWER_BYTES / (1024 * 1024))} MB, so it was not read; it was not tried again, because the provider had already answered`;

/** An answer that ran past MAX_ANSWER_BYTES; the rest of it was not read. */
export class AnswerTooLargeError extends Error {
  name = 'AnswerTooLargeError';
  constructor() {
    super(ANSWER_TOO_LARGE);
  }
}

/** Whether `err`, or any error it was caused by, is an AnswerTooLargeError: a library may wrap it. */
export function isAnswerTooLarge(err: unknown): boolean {
  for (let current = err, depth = 0; current instanceof Error && depth < 10; current = current.cause, depth += 1) {
    if (current instanceof AnswerTooLargeError) return true;
  }
  return false;
}

/** The answer says, before any of it is read, that it is over the cap. */
function declaredTooLarge(res: Response, max: number): boolean {
  const length = Number(res.headers.get('content-length'));
  return Number.isFinite(length) && length > max;
}

/**
 * The answer's text, read up to `max` bytes. Past that, or when its Content-Length says it is
 * longer, the body is cancelled (its connection let go) and AnswerTooLargeError is thrown.
 */
export async function readAnswer(res: Response, max = MAX_ANSWER_BYTES): Promise<string> {
  if (!res.body) return '';
  if (declaredTooLarge(res, max)) {
    await res.body.cancel().catch(() => undefined);
    throw new AnswerTooLargeError();
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new AnswerTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

/**
 * The same response, its body read through the cap: what a provider's package is handed, so that
 * however it reads the body, it never gets more than `max` bytes. Past them the body errors with
 * AnswerTooLargeError and the connection is let go.
 */
export function limitedResponse(res: Response, max = MAX_ANSWER_BYTES): Response {
  if (!res.body) return res;
  let body: ReadableStream<Uint8Array>;
  if (declaredTooLarge(res, max)) {
    void res.body.cancel().catch(() => undefined);
    body = new ReadableStream({ start: (controller) => controller.error(new AnswerTooLargeError()) });
  } else {
    let size = 0;
    body = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          // erroring here cancels the body it reads from
          if (size > max) controller.error(new AnswerTooLargeError());
          else controller.enqueue(chunk);
        },
      }),
    );
  }
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}
