import { AsyncLocalStorage } from 'node:async_hooks';
import diagnostics from 'node:diagnostics_channel';

// Whether a request that failed with no answer may be sent again. A provider bills a request
// once it has the whole of it, even when the connection then drops before any answer (an
// idle-timeout proxy in between, say): sending it again could bill it twice. So a request is
// sent again only when none of it was written: the connection failed first. Node's own HTTP
// client (undici, behind fetch) says on its diagnostics channels when it takes a request, when
// it writes its first bytes and when it has written all of it; those are matched to the
// attempt that sent the request through the async context.

/** What became of one attempt's request on its connection. */
export interface Wire {
  /** Node's HTTP client took the request, so `started` and `whole` can be believed. */
  seen: boolean;
  /** Its first bytes, the headers, were written to the connection. */
  started: boolean;
  /** The whole request, headers and body, was handed to the connection. */
  whole: boolean;
}

export const newWire = (): Wire => ({ seen: false, started: false, whole: false });

const current = new AsyncLocalStorage<Wire>();
const wires = new WeakMap<object, Wire>();

const requestOf = (message: unknown): object | undefined => {
  const request = typeof message === 'object' && message !== null ? (message as { request?: unknown }).request : undefined;
  return typeof request === 'object' && request !== null ? request : undefined;
};

// published synchronously from inside fetch, so in the attempt's own async context
diagnostics.subscribe('undici:request:create', (message) => {
  const wire = current.getStore();
  const request = requestOf(message);
  if (!wire || !request) return;
  wire.seen = true;
  wires.set(request, wire);
});
diagnostics.subscribe('undici:client:sendHeaders', (message) => {
  const request = requestOf(message);
  const wire = request ? wires.get(request) : undefined;
  if (wire) wire.started = true;
});
diagnostics.subscribe('undici:request:bodySent', (message) => {
  const request = requestOf(message);
  const wire = request ? wires.get(request) : undefined;
  if (wire) wire.whole = true;
});

/** fetch, with what becomes of the request noted in `wire`. */
export function watchedFetch(wire: Wire, input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
  return current.run(wire, () => globalThis.fetch(input, init));
}

/** Errors that come before a request is written at all: no connection was made. */
const BEFORE_WRITING = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** The error codes along an error's chain of causes. */
function codesOf(err: unknown): string[] {
  const codes: string[] = [];
  for (let at = err, depth = 0; typeof at === 'object' && at !== null && depth < 8; at = (at as { cause?: unknown }).cause, depth += 1) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === 'string') codes.push(code);
  }
  return codes;
}

/**
 * Whether a request that got no answer at all may be sent again: only when none of it was
 * written. When the client said nothing about it (another HTTP client stands in for Node's),
 * only after an error that comes before anything is written.
 */
export function mayResend(wire: Wire, err: unknown): boolean {
  if (wire.seen) return !wire.started;
  return codesOf(err).some((code) => BEFORE_WRITING.has(code));
}
