import type { IncomingHttpHeaders } from 'node:http';
import type { Grouper } from '../group/grouper.js';
import type { Exchange } from '../proxy/forward.js';
import { splitRequestUrl } from '../proxy/upstream.js';
import type { EventHub } from '../server/events.js';
import { writeProblem, type ProblemKind } from '../server/problems.js';
import type { Recording } from '../shared/types.js';
import { newRecordingId } from '../store/paths.js';
import { DATA_FILE_BYTES } from '../store/safeRead.js';
import { TooLargeToStoreError, type Store } from '../store/store.js';
import { assembleStream, isStreamComplete } from './assemble.js';
import { decodeBody } from './decode.js';
import { detectKind } from './detect.js';
import { createSecrets, credentialsIn, redactBody, redactPath, safeUpstream, scrubbed, type Secrets } from './redact.js';
import { SseParser } from './sse.js';
import { estimateUsage, extractUsage } from './usage.js';

/** The only request headers that are ever written to disk. Credentials are not among them. */
export const STORED_REQUEST_HEADERS = [
  'content-type',
  'accept',
  'user-agent',
  'anthropic-version',
  'anthropic-beta',
  'openai-beta',
] as const;

const MAX_TEXT_CHARS = 100_000;

/** A size as a notice says it: "25 MB", "195 KB". */
const sizeOf = (bytes: number) => (bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.round(bytes / 1024)} KB`);
const MAX_PROMPT_NAME_CHARS = 80;

export interface Recorder {
  /** Never throws: a failure becomes a notice, and the app's request is unaffected. */
  handle(e: Exchange): Promise<Recording | null>;
  setPaused(paused: boolean): void;
  isPaused(): boolean;
}

const header = (headers: IncomingHttpHeaders, name: string): string | undefined => {
  const value = headers[name];
  return Array.isArray(value) ? value.join(', ') : value;
};

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Node reads a header's bytes one character each (Latin-1). A client sending a non-ASCII
 * name sends its UTF-8 bytes, so they are read as UTF-8 when they are valid UTF-8.
 */
function decodedHeader(raw: string): string {
  try {
    return utf8.decode(Buffer.from(raw, 'latin1'));
  } catch {
    return raw;
  }
}

/** The prompt's name as the app sent it, whole: cut to MAX_PROMPT_NAME_CHARS by `withinLimits`, once scrubbed. */
function promptNameOf(headers: IncomingHttpHeaders): string | undefined {
  // the name 0.1.0 gave the header, for apps still sending it
  const raw = header(headers, 'x-depthchart-prompt') ?? header(headers, 'x-sapphire-prompt') ?? '';
  // C1 controls too: \u009b starts an escape sequence on some terminals
  // eslint-disable-next-line no-control-regex
  return decodedHeader(raw).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim() || undefined;
}

/**
 * A scrubbed recording cut to what is kept of it: the prompt's name, and the text of a request
 * or answer that is not JSON. Cut only after scrubbing, so no part of a key across a cut stays.
 */
function withinLimits(rec: Recording, requestAsText: boolean): Recording {
  // cut by characters, not UTF-16 units, so no emoji is left half
  const out: Recording = { ...rec };
  if (rec.promptName !== undefined) {
    const promptName = [...rec.promptName].slice(0, MAX_PROMPT_NAME_CHARS).join('').trim();
    if (promptName) out.promptName = promptName;
    else delete out.promptName;
  }
  if (requestAsText && typeof rec.request.body === 'string') {
    out.request = { ...rec.request, body: rec.request.body.slice(0, MAX_TEXT_CHARS) };
  }
  if (rec.response.text !== undefined) out.response = { ...rec.response, text: rec.response.text.slice(0, MAX_TEXT_CHARS) };
  return out;
}

/** An event that can be read: the end marker, or JSON that is an object, as every API's events are. */
function readableEvent(event: { data: string }): boolean {
  if (event.data === '[DONE]') return true;
  try {
    const parsed: unknown = JSON.parse(event.data);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

export function createRecorder(deps: {
  store: Store;
  grouper: Grouper;
  events: EventHub;
  /** The keys the server holds for replays, and where the credentials apps send are remembered. */
  secrets?: Secrets;
  /** Where the terminal hears of a call that could not be recorded because the folder cannot be written. */
  problem?: (kind: ProblemKind, line: string) => void;
  now?: () => Date;
}): Recorder {
  const { store, grouper, events } = deps;
  const secrets = deps.secrets ?? createSecrets();
  const now = deps.now ?? (() => new Date());
  let paused = false;

  const notice = (level: 'error' | 'info', message: string) => events.emit({ type: 'notice', level, message });

  async function record(e: Exchange): Promise<Recording | null> {
    if (paused) return null;
    const kind = detectKind(e.route.provider, e.method, splitRequestUrl(e.path).pathname);

    if (e.outcome === 'upstream-error') {
      const origin = e.route.upstream.origin;
      const neverAnswered = e.firstByteAt === null && Object.keys(e.responseHeaders).length === 0;
      notice(
        'error',
        neverAnswered
          ? `Could not reach ${origin}; the call was not recorded.`
          : `The connection to ${origin} broke mid-response; the call was not recorded.`,
      );
      return null;
    }
    if (!kind) return null;

    // The app hung up before the provider finished. That is a cancelled call,
    // unless the stream had already delivered its final event (see below).
    const aborted = e.outcome === 'client-aborted';
    const cancelled = () => {
      notice('info', 'A call was cancelled before it finished and was not recorded.');
      return null;
    };
    if (e.responseBody === null) {
      if (aborted) return cancelled();
      notice('error', `A call whose answer is over ${sizeOf(e.maxCaptureBytes)} was not recorded.`);
      return null;
    }

    const notes: string[] = [];

    const requestText = e.requestBody.toString('utf8');
    let requestBody: unknown;
    /** A request that is not JSON is stored as its text, cut to MAX_TEXT_CHARS only once it is scrubbed. */
    let requestAsText = false;
    try {
      requestBody = JSON.parse(requestText);
    } catch {
      requestBody = requestText.slice(0, MAX_TEXT_CHARS);
      requestAsText = true;
      notes.push('request body was not JSON');
    }
    const model =
      typeof requestBody === 'object' && requestBody !== null && typeof (requestBody as any).model === 'string'
        ? ((requestBody as any).model as string)
        : null;
    // What is stored, as opposed to what was sent: an app can put credentials in the body too.
    const stored = redactBody(requestBody);
    if (stored.redacted) notes.push('credentials in the request body were replaced with REDACTED');

    const streamed = (header(e.responseHeaders, 'content-type') ?? '').toLowerCase().startsWith('text/event-stream');
    let responseBody: unknown | null = null;
    let responseText: string | undefined;
    /** How many events a stream had, when it is kept as text: one that could not be assembled, or an error sent as a stream. */
    let streamEvents: number | null = null;
    /** The provider closed the response before the stream's final event. */
    let cutShort = false;
    let decoded: Buffer | null = null;
    try {
      // after a hang-up a compressed stream has no end marker yet; read what arrived
      decoded = decodeBody(e.responseBody, header(e.responseHeaders, 'content-encoding'), { partial: aborted });
    } catch (err) {
      if (aborted) return cancelled();
      notes.push(`response could not be decoded: ${(err as Error).message}`);
    }
    if (decoded && streamed && e.status < 400) {
      const parser = new SseParser();
      const events = [...parser.push(decoded), ...parser.end()];
      // The OpenAI SDK disconnects as soon as it reads [DONE]: a whole answer, not a cancellation.
      if (aborted && !isStreamComplete(kind, events)) return cancelled();
      try {
        responseBody = assembleStream(kind, events);
        if (!isStreamComplete(kind, events)) {
          cutShort = true;
          notes.push('the stream ended before its final event; the answer may be incomplete');
        }
      } catch (err) {
        responseText = decoded.toString('utf8');
        streamEvents = events.length;
        notes.push(`stream could not be assembled: ${(err as Error).message}`);
        // what the events that can be read say: the answer, put together from them alone
        const readable = events.filter(readableEvent);
        try {
          if (readable.length > 0) {
            responseBody = assembleStream(kind, readable);
            notes.push(`the answer was put together from the ${readable.length} of its ${events.length} events that could be read`);
          }
        } catch {
          // nothing of it can be read
        }
      }
    } else if (decoded) {
      // without a stream's final event there is no telling whether a cut-off body is whole
      if (aborted) return cancelled();
      const asText = decoded.toString('utf8');
      try {
        responseBody = JSON.parse(asText);
      } catch {
        responseText = asText;
        if (streamed) {
          const parser = new SseParser();
          streamEvents = [...parser.push(decoded), ...parser.end()].length;
        }
      }
    }

    // A provider or gateway can quote the app's key back, in an error or an answer. The key
    // must not reach disk however it arrived: this request's credentials (its headers and
    // query, and every value blanked from its body), the replay keys, and the credentials
    // apps sent earlier this session are scrubbed from every field.
    const carried = [...credentialsIn(e.requestHeaders, e.path), ...stored.removed];
    secrets.remember(carried);
    const known = [...carried, ...secrets.values()];
    // An event stream that cannot be read (it could not be assembled, or it is an error sent as a
    // stream) is not kept as raw text while any key is known: a key streamed a few characters at a
    // time, in any arrangement of events, shows in no one place a scrubber can find it. Only the
    // answer put together from the events that can be read is kept, scrubbed with the rest.
    if (streamEvents !== null && known.length > 0) {
      responseText = undefined;
      const counted = streamEvents === 1 ? '1 event' : `${streamEvents} events`;
      notes.push(`the stream could not be read, so its raw text was not kept: it may hold a key in pieces (status ${e.status}, ${counted})`);
    }

    const headers: Record<string, string> = {};
    for (const name of STORED_REQUEST_HEADERS) {
      const value = header(e.requestHeaders, name);
      if (value !== undefined) headers[name] = value;
    }

    const at = now();
    const promptName = promptNameOf(e.requestHeaders);
    const draft: Recording = {
      version: 1,
      id: newRecordingId(at),
      recordedAt: at.toISOString(),
      provider: e.route.provider,
      kind,
      // cleaned: a key can ride in the query string or in the upstream URL
      upstream: safeUpstream(e.route.upstream),
      path: redactPath(e.path),
      model,
      ...(promptName ? { promptName } : {}),
      request: { headers, body: requestAsText ? requestText : stored.body },
      response: {
        status: e.status,
        streamed,
        body: responseBody,
        ...(responseText !== undefined ? { text: responseText } : {}),
      },
      timing: {
        firstByteMs: e.firstByteAt === null ? null : e.firstByteAt - e.startedAt,
        totalMs: e.endedAt - e.startedAt,
      },
      // a stream that was cut short never got to report its final counts
      usage:
        e.status < 400 && responseBody !== null
          ? ((cutShort ? null : extractUsage(kind, responseBody)) ?? estimateUsage(kind, requestBody, responseBody))
          : null,
      ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
    };
    // Scrubbed whole, then cut: a key across the cut would otherwise leave its first part behind.
    const rec = withinLimits(scrubbed(draft, known), requestAsText);

    await store.saveRecording(rec);
    const call = await grouper.assign(rec);
    events.emit({ type: 'call', call });
    events.emit({ type: 'groups' });
    return rec;
  }

  return {
    async handle(e) {
      try {
        return await record(e);
      } catch (err) {
        if (err instanceof TooLargeToStoreError) {
          notice('error', `A call over ${sizeOf(DATA_FILE_BYTES)} was not recorded.`);
          return null;
        }
        notice('error', `Recording failed: ${err instanceof Error ? err.message : String(err)}`);
        const why = writeProblem(err);
        if (why) {
          const code = (err as NodeJS.ErrnoException).code;
          deps.problem?.(
            'disk',
            why === 'full'
              ? `could not record a call: the disk is full (${code}). Calls are still forwarded; recording goes on once there is space.`
              : `could not record a call: .depthchart cannot be written (${code}). Calls are still forwarded, but not recorded.`,
          );
        }
        return null;
      }
    },
    setPaused(value) {
      paused = value;
    },
    isPaused() {
      return paused;
    },
  };
}
