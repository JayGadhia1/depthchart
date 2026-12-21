// What becomes of a replay request on its connection, and a guard on how many times it is sent.
//
// A provider bills a request once it has the whole of it, even when the connection then drops
// before any answer (an idle-timeout proxy in between, say): sending it again could bill it
// twice. So a request is sent again only when none of it was written: the connection failed
// first. And Node's own HTTP client (undici, behind fetch) must not send it again by itself: it
// does so after a 421, which would put a request on the wire that the run never counted.
//
// Each attempt hands fetch a dispatcher of its own. It passes the request to the dispatcher
// fetch would have used anyway, so connections and proxies are as they would be, and watches
// that one request through the handler fetch gives it: no async context or shared state is
// needed to tell concurrent requests apart. A second dispatch for the same attempt is refused
// before anything of it is written.

/** What became of one attempt's request on its connection. */
export interface Wire {
  /** The request went to Node's HTTP client through this attempt's dispatcher, so `started` can be believed. */
  seen: boolean;
  /** The client had a connection for it and began writing it: from here, the provider may have it. */
  started: boolean;
  /** The status of the answer, once its head arrived; null before. */
  status: number | null;
  /** The client tried to send the request a second time (after a 421), and the dispatcher refused. */
  resendRefused: boolean;
}

export const newWire = (): Wire => ({ seen: false, started: false, status: null, resendRefused: false });

/** The error a refused second dispatch fails with; fetch carries it as the cause of its own. */
export class ResendRefusedError extends Error {
  name = 'ResendRefusedError';
  code = 'DEPTHCHART_RESEND_REFUSED';
}

interface Dispatcher {
  dispatch(opts: unknown, handler: object): boolean;
}

/**
 * The dispatcher fetch uses when it is given none: Node keeps it on globalThis once fetch has
 * loaded (undici 8 under the `.2` name, with a `.1` wrapper for older handlers; undici 6 and 7
 * under `.1`). Read when a request is dispatched, so fetch has loaded by then.
 */
function globalDispatcher(): Dispatcher | undefined {
  for (const name of ['undici.globalDispatcher.2', 'undici.globalDispatcher.1']) {
    const dispatcher = (globalThis as Record<symbol, unknown>)[Symbol.for(name)];
    if (typeof dispatcher === 'object' && dispatcher !== null && typeof (dispatcher as Dispatcher).dispatch === 'function') return dispatcher as Dispatcher;
  }
  return undefined;
}

/**
 * The request's handler, watched: its first bytes are about to be written when the client calls
 * `onConnect` (undici 6 and 7) or `onRequestStart` (undici 8), and the status arrives with
 * `onHeaders` or `onResponseStart`. Only methods the handler has are watched, so the client sees
 * the same kind of handler it was given.
 */
function watched(handler: object, wire: Wire): object {
  return new Proxy(handler, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (prop === 'onConnect' || prop === 'onRequestStart') {
        return function (this: unknown, ...args: unknown[]) {
          wire.started = true;
          return value.apply(this, args);
        };
      }
      if (prop === 'onHeaders' || prop === 'onResponseStart') {
        return function (this: unknown, ...args: unknown[]) {
          const status = prop === 'onHeaders' ? args[0] : args[1];
          if (typeof status === 'number') wire.status = status;
          return value.apply(this, args);
        };
      }
      return value;
    },
  });
}

/** A dispatcher for one attempt: lets one request through, watched, and refuses any other. */
function onceDispatcher(wire: Wire): Dispatcher {
  let dispatched = false;
  return {
    dispatch(opts, handler) {
      if (dispatched) {
        wire.resendRefused = true;
        // thrown before anything is written; fetch fails with it as the cause
        throw new ResendRefusedError(`the client tried to send the request again after a ${wire.status ?? 'failed'} answer; Depth Chart does not`);
      }
      dispatched = true;
      const real = globalDispatcher();
      if (!real) throw new Error('Node’s HTTP client could not be found, so the request was not sent');
      wire.seen = true;
      return real.dispatch(opts, watched(handler, wire));
    },
  };
}

/** fetch, sent at most once, with what becomes of the request noted in `wire`. */
export function watchedFetch(wire: Wire, input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
  // `dispatcher` is Node's own option to fetch (undici's), not in the web's RequestInit
  return globalThis.fetch(input, { ...init, dispatcher: onceDispatcher(wire) } as RequestInit);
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
 * written. When the client said nothing about it (a stand-in for Node's fetch), only after an
 * error that comes before anything is written.
 */
export function mayResend(wire: Wire, err: unknown): boolean {
  if (wire.resendRefused) return false;
  if (wire.seen) return !wire.started;
  return codesOf(err).some((code) => BEFORE_WRITING.has(code));
}
