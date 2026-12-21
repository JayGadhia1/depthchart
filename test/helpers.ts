import { mkdtemp, realpath } from 'node:fs/promises';
import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { forward, type Exchange } from '../src/proxy/forward.js';
import { matchRoute, splitRequestUrl, UpstreamEscapeError, type Route } from '../src/proxy/upstream.js';
import { SseParser } from '../src/record/sse.js';
import { startServer, type RunningServer, type ServerOptions } from '../src/server/server.js';
import type { ServerEvent } from '../src/shared/types.js';
import { startFakeProvider, type FakeProvider, type FakeProviderOptions } from '../src/demo/fake.js';

// ---- small utilities -------------------------------------------------------

/** A fresh empty directory. The real path, so comparisons survive macOS's /private symlink. */
export async function tmpDir(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), 'depthchart-test-')));
}

/** Sets an environment variable, or removes it for `undefined` (assigning undefined would store the word). */
function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * Points the user's config folder at `dir`, where Depth Chart looks for it on every system:
 * XDG_CONFIG_HOME, and APPDATA on Windows. Returns what puts both back.
 */
export function configFolderAt(dir: string): () => void {
  const was = { xdg: process.env.XDG_CONFIG_HOME, appdata: process.env.APPDATA };
  process.env.XDG_CONFIG_HOME = dir;
  process.env.APPDATA = dir;
  return () => {
    setEnv('XDG_CONFIG_HOME', was.xdg);
    setEnv('APPDATA', was.appdata);
  };
}

/**
 * Makes `home` the user's home folder (HOME, and USERPROFILE on Windows), with no config folder
 * named, so Depth Chart takes its default one in it: `configDir`, ~/.config/depthchart, or
 * %USERPROFILE%\AppData\Roaming\depthchart on Windows. `restore` puts everything back.
 */
export function homeAt(home: string): { configDir: string; restore: () => void } {
  const was = { home: process.env.HOME, profile: process.env.USERPROFILE, xdg: process.env.XDG_CONFIG_HOME, appdata: process.env.APPDATA };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.APPDATA;
  return {
    configDir: process.platform === 'win32' ? join(home, 'AppData', 'Roaming', 'depthchart') : join(home, '.config', 'depthchart'),
    restore: () => {
      setEnv('HOME', was.home);
      setEnv('USERPROFILE', was.profile);
      setEnv('XDG_CONFIG_HOME', was.xdg);
      setEnv('APPDATA', was.appdata);
    },
  };
}

/** Polls every 20 ms and resolves with the first truthy value. 5 seconds by default: a recording can land late on a slow runner (Windows CI). */
export async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 5000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`waitFor: nothing truthy after ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** A response body as JSON, typed loosely for tests. */
export async function readJson(res: Response): Promise<any> {
  return res.json();
}

export interface RawResponse {
  status: number;
  /** The reason phrase from the status line. */
  statusMessage: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/**
 * A request through node:http. Unlike fetch it never decompresses the body,
 * does not normalise the path, and lets a test set any header, Host included.
 */
export function rawRequest(
  method: string,
  url: string,
  opts: { headers?: Record<string, string>; body?: unknown; path?: string } = {},
): Promise<RawResponse> {
  const target = new URL(url);
  const payload =
    opts.body === undefined ? undefined : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(JSON.stringify(opts.body));
  const headers: Record<string, string> = { ...opts.headers };
  if (payload) {
    headers['content-type'] ??= 'application/json';
    headers['content-length'] = String(payload.length);
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: target.hostname,
        port: target.port,
        method,
        path: opts.path ?? target.pathname + target.search,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({
            status: res.statusCode ?? 0,
            statusMessage: res.statusMessage ?? '',
            headers: res.headers,
            body: Buffer.concat(chunks),
          }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

/** A localhost port with nothing listening on it. */
export async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// ---- shared request bodies -------------------------------------------------

/** A small chat request most tests share. */
export const chat = {
  model: 'fake-small',
  messages: [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Hello there' },
  ],
};

/** Non-ASCII on purpose: accents, an emoji (a surrogate pair) and CJK. */
export const USER_TEXT = 'Say héllo 👋 to 日本語 speakers';

/** A streamed request every endpoint kind accepts (extra fields are ignored by the fake). */
export const text = {
  model: 'fake-small',
  stream: true as boolean,
  stream_options: { include_usage: true } as { include_usage: boolean } | undefined,
  max_tokens: 100,
  messages: [{ role: 'user', content: USER_TEXT }],
  input: USER_TEXT,
};

/** The same request with one tool, in a shape all three APIs' fakes can read. */
export const tool = {
  ...text,
  tools: [{ type: 'function', name: 'lookup_order', function: { name: 'lookup_order' } }],
};

// ---- proxy harness ---------------------------------------------------------

export interface ProxyHarness {
  url: string;
  exchanges: Exchange[];
  /** Resolves once every forwarded request has reported its exchange. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

/** The smallest server that can host `forward`: route match, 404, 400, forward. */
export async function startProxyHarness(
  routes: Route[],
  opts: { maxCaptureBytes?: number; onExchange?: (e: Exchange) => void } = {},
): Promise<ProxyHarness> {
  const exchanges: Exchange[] = [];
  let started = 0;
  const server = http.createServer((req, res) => {
    const { pathname, search } = splitRequestUrl(req.url ?? '/');
    const match = matchRoute(routes, pathname);
    if (!match) return void res.writeHead(404).end();
    try {
      forward(
        req,
        res,
        { route: match.route, rest: match.rest, search },
        {
          maxCaptureBytes: opts.maxCaptureBytes ?? 200_000,
          onExchange: (e) => {
            exchanges.push(e);
            opts.onExchange?.(e);
          },
        },
      );
      started += 1;
    } catch (err) {
      if (!(err instanceof UpstreamEscapeError)) throw err;
      res.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    exchanges,
    idle: async () => void (await waitFor(() => exchanges.length === started)),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ---- the whole app against the fake provider -------------------------------

/** A stand-in for the built UI: one page with the token placeholder, one asset. */
export const FIXTURE_UI_DIR = fileURLToPath(new URL('./fixtures/ui', import.meta.url));

export interface Stack {
  fake: FakeProvider;
  app: RunningServer;
  dir: string;
  /** app.url + '/openai/v1' */
  openaiUrl: string;
  /** app.url + '/anthropic' */
  anthropicUrl: string;
  /** fetch against the app with the session token (and a JSON content type when there is a body). */
  api(path: string, init?: RequestInit): Promise<Response>;
  /** Everything /api/events has sent so far. */
  events: ServerEvent[];
  close(): Promise<void>;
}

/** Reads /api/events into an array until the returned function is called. */
export async function collectEvents(app: RunningServer, into: ServerEvent[]): Promise<() => void> {
  const controller = new AbortController();
  const res = await fetch(`${app.url}/api/events`, {
    headers: { 'x-depthchart-token': app.token },
    signal: controller.signal,
  });
  if (res.status !== 200 || !res.body) throw new Error(`/api/events answered ${res.status}`);
  const body = res.body;
  void (async () => {
    const parser = new SseParser();
    for await (const chunk of body) {
      for (const event of parser.push(chunk)) into.push(JSON.parse(event.data));
    }
  })().catch(() => {
    // aborted on close
  });
  return () => controller.abort();
}

export async function startStack(
  opts: { fake?: FakeProviderOptions; dir?: string; env?: NodeJS.ProcessEnv; demo?: ServerOptions['demo'] } = {},
): Promise<Stack> {
  const fake = await startFakeProvider(opts.fake);
  const dir = opts.dir ?? (await tmpDir());
  const app = await startServer({
    dir,
    port: 0,
    openaiUpstream: fake.openaiBase,
    anthropicUpstream: fake.anthropicBase,
    uiDir: FIXTURE_UI_DIR,
    // never the developer's own keys: a test must not be able to spend
    env: opts.env ?? {},
    ...(opts.demo && { demo: opts.demo, googleUpstream: fake.googleBase }),
  });
  const events: ServerEvent[] = [];
  const stopEvents = await collectEvents(app, events);
  return {
    fake,
    app,
    dir,
    openaiUrl: `${app.url}/openai/v1`,
    anthropicUrl: `${app.url}/anthropic`,
    api: (path, init = {}) =>
      fetch(app.url + path, {
        ...init,
        headers: {
          'x-depthchart-token': app.token,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.headers as Record<string, string> | undefined),
        },
      }),
    events,
    close: async () => {
      stopEvents();
      await app.close();
      await fake.close();
    },
  };
}
