// What Depth Chart sends to this machine goes straight there. Node's fetch can be told to send
// every request through a proxy (NODE_USE_ENV_PROXY=1, or --use-env-proxy, with HTTP_PROXY set),
// and a request to 127.0.0.1 would then carry Depth Chart's session token, a key or a prompt to
// that proxy: its own server, the demo's fake provider, a gateway the user runs locally. So each
// such request is handed a dispatcher that connects directly.

/**
 * A URL's host name that can only mean this machine: localhost and its sub-names, an IPv4
 * address in 127.0.0.0/8, or [::1]. A name that merely starts with "127." is someone else's.
 */
export function isLoopback(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]') return true;
  const parts = hostname.split('.');
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** What fetch takes as its `dispatcher` option (undici's), as far as Depth Chart uses it. */
export interface Dispatcher {
  dispatch(opts: unknown, handler: object): boolean;
}

const isDispatcher = (x: unknown): x is Dispatcher => typeof x === 'object' && x !== null && typeof (x as Dispatcher).dispatch === 'function';

/**
 * The dispatcher fetch uses when it is given none: Node keeps it on globalThis once fetch has
 * loaded, or at start when its env proxy is on (undici 8 under the `.2` name, with a `.1` wrapper
 * for older handlers; undici 6 and 7 under `.1`).
 */
export function globalDispatcher(): Dispatcher | undefined {
  for (const name of ['undici.globalDispatcher.2', 'undici.globalDispatcher.1']) {
    const dispatcher = (globalThis as Record<symbol, unknown>)[Symbol.for(name)];
    if (isDispatcher(dispatcher)) return dispatcher;
  }
  return undefined;
}

/**
 * A dispatcher that connects to the address it is given, through no proxy. With no env proxy,
 * fetch's own (an Agent) is one. With it, fetch's is an EnvHttpProxyAgent, which keeps an Agent
 * of its own for the addresses NO_PROXY names: that one. Undefined when neither is there (fetch
 * not loaded yet, with no env proxy: then its default is direct anyway).
 */
export function directDispatcher(): Dispatcher | undefined {
  const fetchs = globalDispatcher();
  if (!fetchs) return undefined;
  const object = fetchs as unknown as Record<symbol, unknown>;
  for (const symbol of Object.getOwnPropertySymbols(fetchs)) {
    if (symbol.description === 'no proxy agent' && isDispatcher(object[symbol])) return object[symbol];
  }
  return fetchs.constructor?.name === 'Agent' ? fetchs : undefined;
}

/** A URL whose host can only be this machine (see isLoopback). */
export function isLoopbackUrl(url: string | URL): boolean {
  try {
    return isLoopback(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** fetch, to an address on this machine, connecting directly whatever proxy Node was told to use. */
export function directFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const dispatcher = isLoopbackUrl(input) ? directDispatcher() : undefined;
  // `dispatcher` is Node's own option to fetch (undici's), not in the web's RequestInit
  return fetch(input, dispatcher ? ({ ...init, dispatcher } as RequestInit) : init);
}

/** The variables Node's env proxy, and most other HTTP clients, read for the addresses never to proxy. */
const NO_PROXY_VARIABLES = ['NO_PROXY', 'no_proxy'] as const;
/** This machine, as NO_PROXY spells it. */
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'];

/**
 * Adds this machine to NO_PROXY and no_proxy in `env`, keeping what they held: a program given
 * Depth Chart's address on 127.0.0.1 then sends its calls (and its key) there directly, even with
 * an env proxy of its own on.
 */
export function noProxyForLoopback(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): void {
  const entries = (value: string | undefined) => (value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  const added = (had: string[]) => (had.includes('*') ? had : [...had, ...LOOPBACK_HOSTS.filter((host) => !had.includes(host))]).join(',');
  if (platform === 'win32') {
    // one variable on Windows, whatever the case of its name: two spellings of it in a copy of the
    // environment would reach a program in no telling which order, so they become one
    const names = Object.keys(env).filter((name) => name.toUpperCase() === 'NO_PROXY');
    const had = [...new Set(names.flatMap((name) => entries(env[name])))];
    for (const name of names) delete env[name];
    env.NO_PROXY = added(had);
    return;
  }
  // both spellings get the same list, everything either held: programs read one or the other first
  // (Node, curl and Python the lowercase one, Go the uppercase), so a list in only one must not be lost
  const list = added([...new Set(NO_PROXY_VARIABLES.flatMap((name) => entries(env[name])))]);
  for (const name of NO_PROXY_VARIABLES) env[name] = list;
}
