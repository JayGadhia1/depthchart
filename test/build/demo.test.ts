// Runs after `pnpm build` (see vitest.build.config.ts). `depthchart demo --no-open` from the built
// CLI, as a program of its own, with real-looking keys and the real providers' address variables in
// its environment: it records the sample calls, a prompt is replayed through its API, and then it is
// stopped. Nothing may connect anywhere but Depth Chart and its fake provider, and no key may show up
// in its folder, in what its servers are sent, or in what it prints.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { DEMO_KEY } from '../../src/demo/settings.js';
import { readJson, tmpDir, waitFor } from '../helpers.js';

const CLI = resolve('dist/cli.js');
const TAP = pathToFileURL(resolve('test/fixtures/connections.mjs')).href;

const SENTINELS: Record<string, string> = {
  OPENAI_API_KEY: `sk-proj-SENTINEL${randomBytes(12).toString('hex')}`,
  ANTHROPIC_API_KEY: `sk-ant-api03-SENTINEL${randomBytes(12).toString('hex')}`,
  GOOGLE_GENERATIVE_AI_API_KEY: `AIzaSENTINEL${randomBytes(12).toString('hex')}`,
  AI_GATEWAY_API_KEY: `gw-SENTINEL${randomBytes(12).toString('hex')}`,
  VERCEL_OIDC_TOKEN: `oidc-SENTINEL${randomBytes(12).toString('hex')}`,
};

type Entry = { lookup?: string; to?: string; tried?: string; served?: number; url?: string; headers?: Record<string, string> };

it('records, replays and stops, reaching nothing but its own fake provider, with no key from the shell anywhere', async () => {
  // the real providers' address variables point at a port that counts every connection
  let trapped = 0;
  const trap = http.createServer((_req, res) => res.writeHead(418).end());
  trap.on('connection', () => (trapped += 1));
  await new Promise<void>((done) => trap.listen(0, '127.0.0.1', done));
  const trapPort = (trap.address() as AddressInfo).port;

  const dir = await tmpDir();
  // a home and config folder of the test's own: the demo's recording key goes there, never the user's
  const home = await tmpDir();
  await mkdir(join(home, '.config'));
  const log = join(await tmpDir(), 'connections.jsonl');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    APPDATA: join(home, '.config'),
    ...SENTINELS,
    OPENAI_BASE_URL: `http://127.0.0.1:${trapPort}/v1`,
    OPENAI_API_BASE: `http://127.0.0.1:${trapPort}/v1`,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${trapPort}`,
    ANTHROPIC_API_URL: `http://127.0.0.1:${trapPort}`,
    DEPTHCHART_TEST_CONNECTIONS: log,
  };
  const child = spawn(process.execPath, ['--import', TAP, CLI, 'demo', '--no-open', '--dir', dir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  try {
    await waitFor(() => stdout.includes('Press Ctrl+C to stop.') || child.exitCode !== null, 60_000);
    expect(stdout, stderr).toContain('Press Ctrl+C to stop.');
    const url = /^ {2}UI: +(http:\/\/127\.0\.0\.1:\d+)$/m.exec(stdout)![1];
    // the session token, as the browser gets it: in the page
    const token = /<meta name="depthchart-token" content="([^"]+)">/.exec(await (await fetch(url)).text())![1];
    const api = async (path: string, body?: unknown) =>
      readJson(
        await fetch(url + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'x-depthchart-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
    const groups = await api('/api/groups');
    expect(groups.map((g: { calls: number }) => g.calls).sort()).toEqual([2, 3, 3, 3, 4, 4]);
    expect((await api('/api/state')).demo).toBe(true);

    const invoice = groups.find((g: { name: string }) => g.name.startsWith('Extract the invoice fields'));
    const estimate = await api('/api/runs/estimate', { groupId: invoice.id, targets: [{ provider: 'openai', model: 'fake-terse' }] });
    expect(estimate.perTarget[0].price.source).toBe('demo');
    const run = await api('/api/runs', { confirm: estimate.confirm });
    const view = await waitFor(async () => {
      const current = await api(`/api/runs/${run.id}`);
      return current.run.status === 'running' ? null : current;
    }, 20_000);
    expect(view.run.counts).toMatchObject({ total: 3, ok: 3, error: 0 });

    // Ctrl+C; Windows can only end a program outright, so there the stop lines are not checked
    if (process.platform === 'win32') child.kill();
    else child.kill('SIGINT');
    const code = await exited;
    if (process.platform !== 'win32') {
      expect(code).toBe(0);
      expect(stderr).toContain(`The demo has stopped. Its recordings are in ${dir}\nTo open them again: depthchart demo --dir ${dir}\n`);
    }

    // (a) every connection went to Depth Chart or its fake, both on this machine
    const entries = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Entry);
    const ui = Number(new URL(url).port);
    const servers = new Set(entries.filter((e) => e.served !== undefined).map((e) => e.served));
    expect(servers.size).toBe(2);
    expect(servers.has(ui)).toBe(true);
    const fake = [...servers].find((port) => port !== ui)!;
    expect(entries.filter((e) => e.lookup !== undefined || e.tried !== undefined)).toEqual([]);
    const connections = entries.filter((e) => e.to !== undefined).map((e) => e.to);
    expect(connections.length).toBeGreaterThan(0);
    expect(new Set(connections)).toEqual(new Set([`127.0.0.1:${ui}`, `127.0.0.1:${fake}`]));
    expect(trapped).toBe(0);

    // (b) no key from the shell anywhere: in what either server was sent, in the folder, in the output
    const sentToFake = entries.filter((e) => e.served === fake);
    expect(sentToFake.length).toBe(19 + 3);
    for (const e of sentToFake) {
      const key = String(e.headers!['x-goog-api-key'] ?? e.headers!['x-api-key'] ?? e.headers!.authorization).replace(/^Bearer /, '');
      expect(key, e.url).toBe(DEMO_KEY);
    }
    const served = JSON.stringify(entries);
    const names = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    expect(names.length).toBeGreaterThan(19);
    const files = await Promise.all(names.map((entry) => readFile(join(entry.parentPath, entry.name), 'latin1')));
    for (const value of Object.values(SENTINELS)) {
      expect(served.includes(value)).toBe(false);
      for (const [i, text] of files.entries()) expect(text.includes(value), names[i].name).toBe(false);
      expect(stdout.includes(value) || stderr.includes(value)).toBe(false);
    }
  } finally {
    if (child.exitCode === null) child.kill();
    await new Promise((done) => trap.close(done));
  }
}, 120_000);

it('sends nothing to the proxy Node’s env proxy names: every request it makes to this machine goes there directly', async () => {
  // a proxy that notes what it is handed and passes nothing on
  const handed: string[] = [];
  const proxy = http.createServer((req, res) => {
    handed.push(`${req.method} ${req.url} token=${req.headers['x-depthchart-token'] ? 'yes' : 'no'}`);
    res.writeHead(599, { via: 'test-proxy' }).end();
  });
  proxy.on('connect', (req, socket) => {
    handed.push(`CONNECT ${req.url}`);
    socket.destroy();
  });
  await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const dir = await tmpDir();
  const home = await tmpDir();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    APPDATA: home,
    // Node's env proxy, on: fetch and node:http send through HTTP_PROXY whatever NO_PROXY does not name
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: '',
    no_proxy: '',
  };
  const child = spawn(process.execPath, [CLI, 'demo', '--no-open', '--dir', dir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  try {
    await waitFor(() => stdout.includes('Press Ctrl+C to stop.') || child.exitCode !== null, 60_000);
    expect(stdout, stderr).toContain('Press Ctrl+C to stop.');
    const url = /^ {2}UI: +(http:\/\/127\.0\.0\.1:\d+)$/m.exec(stdout)![1];
    const token = /<meta name="depthchart-token" content="([^"]+)">/.exec(await (await fetch(url)).text())![1];
    const api = async (path: string, body?: unknown) =>
      readJson(
        await fetch(url + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'x-depthchart-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
    const groups = await api('/api/groups');
    const invoice = groups.find((g: { name: string }) => g.name.startsWith('Extract the invoice fields'));
    // a replay at every provider: the replay engine's requests to the fake too
    const targets = [{ provider: 'openai', model: 'fake-terse' }, { provider: 'anthropic', model: 'fake-wordy' }, { provider: 'google', model: 'fake-small' }];
    const estimate = await api('/api/runs/estimate', { groupId: invoice.id, targets });
    const run = await api('/api/runs', { confirm: estimate.confirm });
    const view = await waitFor(async () => {
      const current = await api(`/api/runs/${run.id}`);
      return current.run.status === 'running' ? null : current;
    }, 20_000);
    expect(view.run.counts).toMatchObject({ total: 9, ok: 9, error: 0 });
    if (process.platform === 'win32') child.kill();
    else child.kill('SIGINT');
    await exited;
    expect(handed).toEqual([]);
  } finally {
    if (child.exitCode === null) child.kill();
    await new Promise((done) => proxy.close(done));
  }
}, 120_000);
