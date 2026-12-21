import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, relative, resolve, sep } from 'node:path';
import { createGrouper } from '../group/grouper.js';
import { forward } from '../proxy/forward.js';
import { anthropicRoot, matchRoute, providerPath, splitRequestUrl, unknownPathBody, UpstreamEscapeError, type Route } from '../proxy/upstream.js';
import { createRecorder } from '../record/recorder.js';
import { bareUpstream, createSecrets, safeUpstream } from '../record/redact.js';
import { createEngine } from '../replay/engine.js';
import { loadPriceOverrides, type Price } from '../replay/prices.js';
import { createKeys } from '../replay/keys.js';
import { createRunStore, failInterruptedRuns, refileRuns } from '../replay/runs.js';
import type { AppState, ServerEvent } from '../shared/types.js';
import { upgradeNotice } from '../store/legacy.js';
import { fromRepositoryNotice, sealerFor } from '../store/seal.js';
import { createStore, pricesFileNotice } from '../store/store.js';
import { trustRefusal } from '../store/tracked.js';
import { VERSION } from '../version.js';
import { handleApi, sendJson, type ApiContext } from './api.js';
import { createBoard } from './board.js';
import { createProblemLines, writeProblem } from './problems.js';
import { createEventHub } from './events.js';
import { watchForeignRuns } from './foreignRuns.js';
import {
  AlreadyRunningError,
  folderHash,
  FolderLockedError,
  lockFolder,
  prepareFolder,
  readInstance,
  refuseIfRunning,
  removeInstance,
  STALE_LOCK_NOTICE,
  writeInstance,
  type FolderLock,
  type InstanceFile,
} from './instance.js';
import {
  CORP,
  isAllowedHost,
  isAllowedOrigin,
  isCrossSiteFetch,
  isFromBrowser,
  SECURITY_HEADERS,
  tokenMatches,
} from './security.js';
import { createStatus } from './status.js';

export class PortInUseError extends Error {
  constructor(readonly port: number) {
    super(`port ${port} is in use`);
  }
}

export interface ServerOptions {
  /** The project folder: recordings go under <dir>/.depthchart. */
  dir: string;
  /** 0 picks a free port. */
  port: number;
  openaiUpstream: string;
  anthropicUpstream: string;
  /** Where replays on Google go, ending in /v1beta; Google's own address when left out (--google-upstream). */
  googleUpstream?: string;
  /** Folder holding the built UI. */
  uiDir: string;
  /** Where replay keys are read from, once, at start. process.env unless replaced (tests). */
  env?: NodeJS.ProcessEnv;
  /** Started by `run` for as long as its command runs. Said in server.json, so another `run` does not lean on it. */
  temporary?: boolean;
  /**
   * Where a running `start` or `run` says what goes wrong while it serves: one line per kind of
   * problem, at most once a minute (see problems.ts). Never a prompt or a key.
   */
  onProblem?: (line: string) => void;
  /** How often the server looks that .depthchart, its lock and server.json are still there. Tests only. */
  folderCheckMs?: number;
  /**
   * The no-cost demo (`depthchart demo`, `pnpm demo:fake`), whose upstreams are all the fake
   * provider: its own made-up prices in place of any the folder holds, replays on those models
   * alone, and the app says on every page that it is the demo. Its proxy answers only calls with
   * its made-up `key` on its own models: anything else is an app pointed at it by mistake, and gets
   * an error saying so, sent nowhere and recorded nowhere. server.json says it is the demo.
   */
  demo?: { prices: Record<string, Price>; key: string };
}

export interface RunningServer {
  port: number;
  /** Session token the UI sends with every API request. Never logged. */
  token: string;
  url: string;
  /** What the terminal should say once the server is up, apart from the banner: each a line. */
  notes: string[];
  close(): Promise<void>;
}

/** Responses larger than this are still delivered to the app, just not recorded. */
const MAX_CAPTURE_BYTES = 20 * 1024 * 1024;
const TOKEN_PLACEHOLDER = '__DEPTHCHART_TOKEN__';
/** Where Google replays go when no other address is given: the provider package's own default. */
export const GOOGLE_UPSTREAM = 'https://generativelanguage.googleapis.com/v1beta';
/** On close, how long to wait for recordings that are still being written. */
const CLOSE_GRACE_MS = 10_000;
/** How often the server looks that .depthchart, its lock and server.json are still there. */
const FOLDER_CHECK_MS = 3000;
/** At most this much of a request path is said in the terminal. */
const SHOWN_PATH_CHARS = 100;
/** Notices kept while no UI is connected. Older ones win: they say what went wrong first. */
const MAX_PENDING_NOTICES = 50;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/** What the demo answers a call that is not its own: an app pointed at it by mistake. */
export const DEMO_ONLY = 'This is the Depth Chart demo: it answers only its own sample calls, on fake models.';

/**
 * In the demo, the answer to a call that does not carry its made-up key alone, or does not name one
 * of its fake models: 401 or 400, in the provider's own shape, so that the app's SDK shows it.
 * Null for the demo's own calls.
 */
function notTheDemos(
  demo: NonNullable<ServerOptions['demo']>,
  provider: Route['provider'],
  call: { headers: IncomingMessage['headers']; body: Buffer },
): { status: number; body: unknown } | null {
  const given = [call.headers.authorization, call.headers['x-api-key']].flatMap((value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]));
  const keyed = given.length > 0 && given.every((value) => value.replace(/^Bearer\s+/i, '') === demo.key);
  let model: unknown;
  try {
    model = (JSON.parse(call.body.toString('utf8')) as { model?: unknown } | null)?.model;
  } catch {
    model = undefined;
  }
  if (keyed && typeof model === 'string' && Object.hasOwn(demo.prices, `${provider}:${model}`)) return null;
  const body =
    provider === 'anthropic'
      ? { type: 'error', error: { type: keyed ? 'invalid_request_error' : 'authentication_error', message: DEMO_ONLY } }
      : { error: { message: DEMO_ONLY, type: 'invalid_request_error', code: 'depthchart_demo' } };
  return { status: keyed ? 400 : 401, body };
}

function parseUpstream(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // not repeated: an address can carry a key
    throw new Error(`the ${label} upstream is not a URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`the ${label} upstream must be an http or https URL`);
  }
  // Stripped here, once: the proxy, the replay engine and the status all hold the bare form.
  return bareUpstream(url);
}

interface Upstreams {
  openai: URL;
  anthropic: URL;
  google: URL | null;
}

/** The server's socket, open before the folder is loaded. Its handler is swapped in once loading is done. */
interface Listener {
  server: http.Server;
  port: number;
  use(handler: http.RequestListener): void;
  close(): Promise<void>;
}

/**
 * While the server is starting or shutting down: /healthz answers as this folder's server, so that
 * no other start takes the folder, and everything else gets 503 with `error`.
 */
function healthOnly(health: Record<string, unknown>, port: () => number, error: string): http.RequestListener {
  return (req, res) => {
    res.setHeader(CORP.name, CORP.value);
    if (!isAllowedHost(req.headers.host, port())) return sendJson(res, 403, { error: 'forbidden host' });
    if (splitRequestUrl(req.url ?? '/').pathname === '/healthz' && req.method === 'GET') return sendJson(res, 200, health);
    sendJson(res, 503, { error });
  };
}

/**
 * Listens on 127.0.0.1. Until a handler is put in place, it answers only /healthz (so that another
 * start can see a server still loading the folder is a real one) and 503 to everything else.
 */
async function listen(requested: number, health: Record<string, unknown>): Promise<Listener> {
  let port = requested;
  let handler = healthOnly(health, () => port, 'Depth Chart is still starting');
  const server = http.createServer((req, res) => handler(req, res));
  // Model streams can run for minutes.
  server.requestTimeout = 0;
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      reject(err.code === 'EADDRINUSE' ? new PortInUseError(requested) : err);
    });
    server.listen(requested, '127.0.0.1', resolveListen);
  });
  port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    use(next) {
      handler = next;
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      }),
  };
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const upstreams: Upstreams = {
    openai: parseUpstream(opts.openaiUpstream, 'OpenAI'),
    // every Anthropic path sent there starts with /v1, so an upstream given with it is taken as the root
    anthropic: anthropicRoot(parseUpstream(opts.anthropicUpstream, 'Anthropic')),
    google: opts.googleUpstream === undefined ? null : parseUpstream(opts.googleUpstream, 'Google'),
  };
  // Before anything in the folder is touched: a live server may be writing to it.
  await refuseIfRunning(opts.dir);
  await prepareFolder(opts.dir);
  /** What /healthz says this server serves, so a command can tell it from another project's. */
  const health = { ok: true, name: 'depthchart', version: VERSION, folder: (await folderHash(opts.dir)) ?? '' };
  // Listening comes before the lock, which records this port: from now on /healthz answers here,
  // so another start can tell this server's lock, while it loads the folder, from a stale one.
  const listener = await listen(opts.port, health);
  // One server per folder, held from before anything is read until close. The check above only
  // names a server already up; the lock is what stops two that start at once.
  let lock: FolderLock;
  try {
    lock = await lockFolder(opts.dir, listener.port, opts.temporary === true);
  } catch (err) {
    await listener.close();
    if (err instanceof FolderLockedError) throw new AlreadyRunningError(`http://127.0.0.1:${err.port}`, err.temporary);
    throw err;
  }
  try {
    return await serveFolder(opts, upstreams, listener, lock, health);
  } catch (err) {
    await listener.close();
    await lock.release().catch(() => undefined);
    throw err;
  }
}

/** Everything once the folder is locked: load it, serve it, and say where in server.json. */
async function serveFolder(
  opts: ServerOptions,
  upstreams: Upstreams,
  listener: Listener,
  lock: FolderLock,
  health: Record<string, unknown>,
): Promise<RunningServer> {
  const { openai: openaiUpstream, anthropic: anthropicUpstream, google: googleUpstream } = upstreams;
  // with or without /v1 after each: providerPath works out the provider's own path
  const routes: Route[] = [
    { provider: 'openai', prefix: '/openai', upstream: openaiUpstream },
    { provider: 'anthropic', prefix: '/anthropic', upstream: anthropicUpstream },
  ];
  const uiDir = resolve(opts.uiDir);
  const indexFile = join(uiDir, 'index.html');
  const startedAt = new Date();

  const keys = createKeys(opts.env ?? process.env);
  // what no recording may hold when it is written, served or kept: the replay keys, and the credentials apps send
  const secrets = createSecrets(() => keys.values());
  const sealer = sealerFor(opts.dir);
  const store = createStore(opts.dir, { secrets: () => secrets.values(), sealer });
  await store.init();
  const repaired = await store.repairGroupsFile();
  const upgrade = await upgradeNotice(opts.dir);
  const skipped: Array<{ file: string; reason: string }> = [];
  // The grouper's advice waits with the other start-up notices until the hub exists.
  const groupingNotices: string[] = [];
  let groupingNotice: (message: string) => void = (message) => groupingNotices.push(message);
  const grouper = createGrouper(store, { notice: (message) => groupingNotice(message) });
  // a few recordings in memory at once, bounded by count and bytes, however many there are
  await grouper.load(store.stream(skipped));
  const runs = createRunStore(opts.dir);
  const demo = opts.demo;
  const prices = demo ? async () => demo.prices : () => loadPriceOverrides(opts.dir);
  // none of this server's runs can be running yet; another process's may be
  await failInterruptedRuns(runs);
  // a run whose prompt this start dropped (an upgrade groups calls differently) goes where its calls are
  const scatteredRuns = await refileRuns(runs, grouper);
  const events = createEventHub();
  const problems = createProblemLines(opts.onProblem);
  const recorder = createRecorder({ store, grouper, events, secrets, problem: (kind, line) => problems.say(kind, line) });
  const engine = createEngine({
    dir: opts.dir,
    readCall: (id) => store.readCall(id),
    grouper,
    keys,
    upstreams: { openai: openaiUpstream, anthropic: anthropicUpstream },
    ...(googleUpstream && { googleBaseUrl: googleUpstream.href }),
    events,
    prices,
    onlyPriced: demo !== undefined,
  });
  const token = randomBytes(32).toString('base64url');

  let pending: ServerEvent[] = skipped.slice(0, MAX_PENDING_NOTICES).map(({ file, reason }) => ({
    type: 'notice',
    level: 'error',
    message: `Skipped a damaged file: ${relative(opts.dir, file)} (${reason})`,
  }));
  if (repaired) pending.unshift({ type: 'notice', level: 'error', message: repaired });
  // first: without it, a folder recorded with 0.1.0 looks empty
  if (upgrade) pending.unshift({ type: 'notice', level: 'info', message: upgrade });
  if (lock.replaced) pending.push({ type: 'notice', level: 'info', message: STALE_LOCK_NOTICE });
  // said at once: without them the folder's planted calls would pass for this machine's
  const notes: string[] = [];
  const unsealed = grouper.fromRepository().length;
  const fromRepository = fromRepositoryNotice(unsealed, unsealed > 0 ? await trustRefusal(opts.dir) : null);
  if (fromRepository) {
    pending.unshift({ type: 'notice', level: 'info', message: fromRepository });
    notes.push(fromRepository);
  }
  const keyProblem = sealer.problem();
  if (keyProblem) {
    pending.unshift({ type: 'notice', level: 'error', message: keyProblem });
    notes.push(keyProblem);
  }
  const keyNotice = sealer.notice();
  if (keyNotice) {
    pending.unshift({ type: 'notice', level: 'info', message: keyNotice });
    notes.push(keyNotice);
  }
  // said once: without it every cost reads "unknown" with no reason given. The demo reads no prices file.
  const pricesProblem = demo ? null : await pricesFileNotice(opts.dir);
  if (pricesProblem) pending.push({ type: 'notice', level: 'error', message: pricesProblem });
  for (const message of groupingNotices) if (pending.length < MAX_PENDING_NOTICES) pending.push({ type: 'notice', level: 'info', message });
  if (scatteredRuns && pending.length < MAX_PENDING_NOTICES) pending.push({ type: 'notice', level: 'info', message: scatteredRuns });
  // Notices raised while nobody is listening wait for the first subscriber.
  let listeners = 0;
  events.subscribe((event) => {
    if (listeners === 0 && event.type === 'notice' && pending.length < MAX_PENDING_NOTICES) pending.push(event);
  });
  groupingNotice = (message) => events.emit({ type: 'notice', level: 'info', message });

  const { port, server } = listener;
  const url = `http://127.0.0.1:${port}`;
  /** Recordings, kept cases and replay runs: everything Depth Chart wrote that can grow. */
  const sizeOnDisk = async () => (await store.sizeBytes()) + (await runs.sizeBytes());
  const totals = () => {
    const groups = grouper.groups();
    return {
      calls: groups.reduce((total, group) => total + group.calls, 0),
      kept: groups.reduce((total, group) => total + group.kept, 0),
      fromRepository: grouper.fromRepository().length,
      groups: groups.length,
    };
  };
  const state = async (): Promise<AppState> => ({
    recording: !recorder.isPaused(),
    dir: opts.dir,
    port,
    baseUrls: { openai: `${url}/openai/v1`, anthropic: `${url}/anthropic` },
    upstreams: {
      openai: safeUpstream(openaiUpstream),
      anthropic: safeUpstream(anthropicUpstream),
      google: googleUpstream ? safeUpstream(googleUpstream) : GOOGLE_UPSTREAM,
    },
    calls: totals().calls,
    fromRepository: totals().fromRepository,
    bytes: await sizeOnDisk(),
    version: VERSION,
    demo: demo !== undefined,
  });

  const status = createStatus({
    routes,
    version: VERSION,
    startedAt,
    dir: opts.dir,
    address: () => ({ port, url }),
    recording: () => !recorder.isPaused(),
    keys: () => keys.status(),
    storage: async () => {
      const { calls, kept, fromRepository, groups } = totals();
      return { recordings: calls, kept, fromRepository, groups, runs: (await runs.listRuns()).length, bytes: await sizeOnDisk() };
    },
  });
  for (const event of pending) if (event.type === 'notice') status.noticed(event);
  events.subscribe((event) => {
    if (event.type === 'notice') status.noticed(event);
  });

  const streams = new Set<ServerResponse>();
  /** Recordings being written right now. close() waits for them, so stopping Depth Chart loses nothing. */
  const recording = new Set<Promise<unknown>>();
  /** Looks that the folder is still there after a write; set once server.json is written. */
  let afterWrite = () => {};
  const record = (exchange: Parameters<typeof recorder.handle>[0]) => {
    const pending = recorder.handle(exchange);
    recording.add(pending);
    void pending.finally(() => {
      recording.delete(pending);
      afterWrite();
    });
    // counted whether or not recording is paused: the status reports what was forwarded
    status.forwarded(exchange);
    // the terminal hears of it too, paused or not: the app's call failed either way
    if (exchange.outcome === 'upstream-error') {
      const origin = exchange.route.upstream.origin;
      const neverAnswered = exchange.firstByteAt === null && Object.keys(exchange.responseHeaders).length === 0;
      if (neverAnswered) problems.say('upstream', `could not reach ${origin}; the app's call failed and was not recorded.`);
      else problems.say('stream', `the connection to ${origin} broke mid-response; that call was not recorded.`);
    }
  };
  const ctx: ApiContext = {
    dir: opts.dir,
    store,
    grouper,
    recorder,
    events,
    engine,
    keys,
    runs,
    status,
    board: createBoard({ dir: opts.dir, prices, grouper, runs, readCall: async (id) => (await store.readCall(id))?.recording ?? null }),
    state,
    streams,
    keyProblem: () => sealer.problem(),
    prices,
    demo: demo !== undefined,
    takePendingNotices() {
      const out = pending;
      pending = [];
      return out;
    },
  };
  const trackListeners = (res: ServerResponse) => {
    listeners += 1;
    res.on('close', () => {
      listeners -= 1;
    });
  };

  /**
   * An app pointed at the wrong base URL: the bare address, or a prefix that names nothing. It
   * gets a JSON error its SDK shows, saying what to set, rather than the page or an empty 405.
   */
  const unknownPath = (req: IncomingMessage, res: ServerResponse, pathname: string) => {
    // the path without its query, which can carry a key, and in printable characters only
    const method = /^[A-Z]{1,10}$/.test(req.method ?? '') ? req.method : 'a request';
    const path = pathname.replace(/[^\x21-\x7e]/g, '').slice(0, SHOWN_PATH_CHARS) || '/';
    problems.say(
      'path',
      `an app asked for ${method} ${path}, which Depth Chart does not forward. Set OPENAI_BASE_URL=${url}/openai/v1 or ANTHROPIC_BASE_URL=${url}/anthropic.`,
    );
    sendJson(res, 404, unknownPathBody(url, req.method ?? '', pathname));
  };

  async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    let wanted = '/';
    try {
      wanted = decodeURIComponent(pathname);
    } catch {
      // not a valid path: fall through to the page
    }
    let file = wanted.includes('\0') ? indexFile : resolve(uiDir, `.${wanted.startsWith('/') ? '' : '/'}${wanted}`);
    // anything outside the UI folder, a folder, or a missing file gets the page
    if (file !== uiDir && !file.startsWith(uiDir + sep)) file = indexFile;
    const isFile = await fs.stat(file).then(
      (stat) => stat.isFile(),
      () => false,
    );
    if (!isFile) file = indexFile;

    let body: Buffer;
    try {
      body = await fs.readFile(file);
    } catch {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      return void res.end('The Depth Chart UI is not built. Run: pnpm build');
    }
    if (file === indexFile) body = Buffer.from(body.toString('utf8').replaceAll(TOKEN_PLACEHOLDER, token), 'utf8');
    res.writeHead(200, {
      'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': String(body.length),
      ...SECURITY_HEADERS,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  const fail = (res: ServerResponse) => {
    if (res.headersSent) res.destroy();
    else sendJson(res, 500, { error: 'something went wrong inside Depth Chart' });
  };

  listener.use((req, res) => {
    try {
      // Depth Chart's own answers, the page holding the session token among them, may never be
      // loaded by another site, even as an image or a script. Set first, so no early refusal lacks it.
      res.setHeader(CORP.name, CORP.value);

      // 1. only requests addressed to this machine by name
      if (!isAllowedHost(req.headers.host, port)) return sendJson(res, 403, { error: 'forbidden host' });

      const { pathname, search } = splitRequestUrl(req.url ?? '/');

      // 2. "is a Depth Chart for this folder here?": no token, and nothing in it but the name, the version and the folder's hash
      if (pathname === '/healthz') {
        if (req.method === 'GET') return sendJson(res, 200, health);
        res.writeHead(405, { allow: 'GET', ...SECURITY_HEADERS });
        return void res.end();
      }

      // 3. the proxy: for the app's SDK, never for a web page
      const match = matchRoute(routes, pathname);
      // A proxied answer is served on the UI's own origin, so no browser may ever load one.
      if (match && isFromBrowser(req)) return sendJson(res, 403, { error: 'browser requests are not accepted' });
      const rest = match ? providerPath(match.route.provider, match.rest) : null;
      if (match && rest !== null) {
        // the provider's answer reaches the app with the provider's headers only
        res.removeHeader(CORP.name);
        try {
          forward(req, res, { route: match.route, rest, search }, { maxCaptureBytes: MAX_CAPTURE_BYTES, onExchange: record, ...(demo && { refuse: (call) => notTheDemos(demo, match.route.provider, call) }) });
        } catch (err) {
          if (!(err instanceof UpstreamEscapeError)) throw err;
          res.setHeader(CORP.name, CORP.value);
          sendJson(res, 400, { error: 'path is not allowed' });
        }
        return;
      }

      // 4. the UI's API: same origin and the session token
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        if (!isAllowedOrigin(req.headers.origin, port) || isCrossSiteFetch(req)) {
          return sendJson(res, 403, { error: 'forbidden origin' });
        }
        const given = req.headers['x-depthchart-token'];
        if (!tokenMatches(Array.isArray(given) ? given[0] : given, token)) {
          return sendJson(res, 401, { error: 'missing or wrong session token' });
        }
        if (pathname === '/api/events' && req.method === 'GET') trackListeners(res);
        return void handleApi(req, res, pathname, ctx).catch(() => fail(res));
      }

      // 5. a path Depth Chart does not serve: a prefix with nothing after it, anything but a GET or
      // HEAD (the page takes no other), and what an SDK given the bare address asks for (/v1/...)
      const method = req.method ?? '';
      if (match || (method !== 'GET' && method !== 'HEAD') || pathname === '/v1' || pathname.startsWith('/v1/')) {
        // a web page's request gets no hint, and no line in the terminal: it could word that line
        if (isFromBrowser(req)) return sendJson(res, 403, { error: 'browser requests are not accepted' });
        return unknownPath(req, res, pathname);
      }

      // 6. the UI itself
      void serveStatic(req, res, pathname).catch(() => fail(res));
    } catch {
      fail(res);
    }
  });

  const instance: InstanceFile = {
    pid: process.pid,
    port,
    url,
    version: VERSION,
    startedAt: startedAt.toISOString(),
    temporary: opts.temporary === true,
    ...(demo && { demo: true }),
    // so that `run` can tell an address it is handed from the one this server forwards (or replays on Google) to
    upstreams: {
      openai: safeUpstream(openaiUpstream),
      anthropic: safeUpstream(anthropicUpstream),
      google: googleUpstream ? safeUpstream(googleUpstream) : GOOGLE_UPSTREAM,
    },
  };
  // the caller closes the socket and lets the lock go if this fails
  await writeInstance(opts.dir, instance);

  // .depthchart can be deleted while the server runs (rm -rf, a cleanup script). Without its lock
  // and server.json, `status` would say nothing runs and a second start would take the folder: so
  // they are made again, on the next write and on a timer.
  let closing = false;
  let checking: Promise<void> | null = null;
  const checkFolder = (): Promise<void> =>
    (checking ??= (async () => {
      if (closing) return;
      try {
        const held = await lock.check();
        if (held === 'lost') {
          problems.say('taken', `another Depth Chart took ${join(opts.dir, '.depthchart')} while it was missing. Stop one of the two: both now write to this folder.`);
          return;
        }
        if (held === 'restored') {
          await store.init();
          await writeInstance(opts.dir, instance);
          // the calls recorded before went with it: the app shows what is there now
          store.forgetSize();
          await grouper.load(store.stream([]));
          events.emit({ type: 'groups' });
          events.emit({ type: 'state', state: await state() });
          const message = `${join(opts.dir, '.depthchart')} was deleted while Depth Chart was running. It has been made again, with its lock and server.json; the calls recorded before were deleted with it.`;
          events.emit({ type: 'notice', level: 'error', message });
          problems.say('folder', message);
          return;
        }
        // the lock is still this server's; server.json alone may have gone
        const named = await readInstance(opts.dir);
        if (!named || named.pid !== instance.pid || named.port !== instance.port || named.startedAt !== instance.startedAt) {
          await writeInstance(opts.dir, instance);
        }
      } catch (err) {
        const why = writeProblem(err);
        const said = why
          ? `${why === 'full' ? 'the disk is full' : 'the folder cannot be written'} (${(err as NodeJS.ErrnoException).code})`
          : (err instanceof Error ? err.message : String(err)).replace(/[.\s]+$/, '');
        problems.say(why ? 'disk' : 'folder', `could not put ${join(opts.dir, '.depthchart')} back: ${said}.`);
      }
    })().finally(() => {
      checking = null;
    }));
  afterWrite = () => void checkFolder();
  const folderTimer = setInterval(() => void checkFolder(), opts.folderCheckMs ?? FOLDER_CHECK_MS);
  folderTimer.unref();

  // a replay from the command line writes its run here too: an open page hears of it
  const foreignRuns = watchForeignRuns({ dir: opts.dir, runs, events });

  return {
    port,
    token,
    url,
    notes,
    close: async () => {
      closing = true;
      clearInterval(folderTimer);
      await checking;
      foreignRuns.stop();
      for (const stream of streams) stream.end();
      // Until everything it was writing is written, the folder is still this server's: /healthz
      // answers for it, so no other start takes the folder meanwhile, and the rest is refused. The
      // calls in progress end now, as they did when the socket closed first.
      // `closing` lets a start or run that meets it wait for it, rather than call it running
      listener.use(healthOnly({ ...health, closing: true }, () => port, 'Depth Chart is shutting down'));
      server.closeAllConnections();
      // Runs first, so a run stopped here ends as "cancelled", not as a run that never finished.
      const stopping = engine.cancelAll();
      // A finished call is handed to the recorder one tick after its connection ends.
      await new Promise((tick) => setImmediate(tick));
      const drained = (async () => {
        await stopping;
        while (recording.size > 0) await Promise.allSettled([...recording]);
      })();
      let timer: NodeJS.Timeout | undefined;
      const grace = new Promise<void>((giveUp) => {
        timer = setTimeout(giveUp, CLOSE_GRACE_MS);
      });
      await Promise.race([drained, grace]);
      clearTimeout(timer);
      await removeInstance(opts.dir, instance).catch(() => {
        // left behind, it is stale: the next start sees no live server and replaces it
      });
      // only now, so no other server starts on the folder while this one still writes to it
      await lock.release().catch(() => {
        // left behind, it names a process that has gone, and the next start replaces it
      });
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      });
    },
  };
}
