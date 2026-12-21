// `depthchart demo`: the whole flow with no key and no app, reaching nothing but its own fake
// provider. Run here in this process, so that what the fake is sent can be read; test/build/demo.test.ts
// runs the built command as a program.
import { randomBytes } from 'node:crypto';
import dc from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import { lstat, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { main, type CliIo } from '../src/cli.js';
import { parseDemoArgs } from '../src/cli/args.js';
import { DEMO_MARK, DEMO_PORT, DEMO_TIPS, demoCommand, openAgainCommand, type DemoSettings } from '../src/cli/demo.js';
import { recordedIds } from '../src/demo/mark.js';
import { fullHelp, helpFor } from '../src/cli/help.js';
import { DEMO_FOLDER_WARNING } from '../src/cli/replay.js';
import { startFakeProvider, type FakeProvider, type FakeProviderOptions } from '../src/demo/fake.js';
import { DEMO_FAKE_OPTIONS, DEMO_KEY, PROVIDER_VARIABLES } from '../src/demo/settings.js';
import { recordedSince } from '../src/store/store.js';
import { FIXTURE_UI_DIR, readJson, startStack, tmpDir, waitFor } from './helpers.js';

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

/** Keys that look real, each different on every run, put wherever a careless demo could find one. */
const SENTINELS: Record<string, string> = {
  OPENAI_API_KEY: `sk-proj-SENTINEL${randomBytes(12).toString('hex')}`,
  ANTHROPIC_API_KEY: `sk-ant-api03-SENTINEL${randomBytes(12).toString('hex')}`,
  GOOGLE_GENERATIVE_AI_API_KEY: `AIzaSENTINEL${randomBytes(12).toString('hex')}`,
  AI_GATEWAY_API_KEY: `gw-SENTINEL${randomBytes(12).toString('hex')}`,
  VERCEL_OIDC_TOKEN: `oidc-SENTINEL${randomBytes(12).toString('hex')}`,
};
const sentinelValues = Object.values(SENTINELS);

/** A local port that counts every connection made to it: where the real providers' variables point. */
async function trap(): Promise<{ port: number; connections: () => number }> {
  let connections = 0;
  const server = http.createServer((_req, res) => res.writeHead(418).end());
  server.on('connection', () => (connections += 1));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  return { port: (server.address() as AddressInfo).port, connections: () => connections };
}

/** The variables a provider's address is read from, all pointing at `port`. */
const addressesAt = (port: number): Record<string, string> => ({
  OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
  OPENAI_API_BASE: `http://127.0.0.1:${port}/v1`,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
  ANTHROPIC_API_URL: `http://127.0.0.1:${port}`,
});

/** Every connection this process makes from now until `stop`, as host:port, and any name it looks up. */
function watchConnections(): { connected: string[]; lookedUp: string[]; stop(): void } {
  const connected: string[] = [];
  const lookedUp: string[] = [];
  const onSocket = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    let open = false;
    socket.once('lookup', (_err, _address, _family, host) => lookedUp.push(String(host)));
    socket.once('connect', () => {
      open = true;
      connected.push(`${socket.remoteAddress}:${socket.remotePort}`);
    });
    // a connection that could not be made is an attempt all the same
    socket.once('error', (err: NodeJS.ErrnoException & { address?: string; port?: number }) => {
      if (!open) connected.push(`${err.address}:${err.port} (${err.code})`);
    });
  };
  dc.subscribe('net.client.socket', onSocket);
  return { connected, lookedUp, stop: () => dc.unsubscribe('net.client.socket', onSocket) };
}

/** Sets variables in this process's environment, as a shell would have; undone after the test. */
function inProcessEnv(vars: Record<string, string>): void {
  const was = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  Object.assign(process.env, vars);
  cleanup.push(() => {
    for (const [name, value] of Object.entries(was)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

interface Terminal {
  io: CliIo;
  out: string[];
  err: string[];
  opened: string[];
  signals: EventEmitter;
  text(): string;
}

function terminal(env: NodeJS.ProcessEnv = {}): Terminal {
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const signals = new EventEmitter();
  const io: CliIo = {
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
    ask: async () => null,
    env,
    signals,
    open: (url) => void opened.push(url),
  };
  return { io, out, err, opened, signals, text: () => [...out, ...err].join('\n') };
}

/** The demo's settings for a test: the stand-in UI, and a fake that keeps what it is sent (and answers at once) so it can be read. */
function settings(): { settings: DemoSettings; fakes: FakeProvider[]; asked: FakeProviderOptions[] } {
  const fakes: FakeProvider[] = [];
  const asked: FakeProviderOptions[] = [];
  return {
    fakes,
    asked,
    settings: {
      uiDir: FIXTURE_UI_DIR,
      startFake: async (options) => {
        asked.push(options);
        const fake = await startFakeProvider({ ...options, remember: true, demoLatency: false, chunkDelayMs: 0 });
        fakes.push(fake);
        cleanup.push(() => fake.close());
        return fake;
      },
    },
  };
}

/** Runs the demo until it says what to try, and returns where it serves and the session token the page carries. */
async function started(t: Terminal, run: Promise<number>): Promise<{ url: string; token: string; run: Promise<number> }> {
  await waitFor(() => t.out.includes('Press Ctrl+C to stop.') || t.err.length > 0, 20_000);
  if (!t.out.includes('Press Ctrl+C to stop.')) throw new Error(`the demo did not start:\n${t.text()}`);
  const url = /^ {2}UI: +(http:\/\/127\.0\.0\.1:\d+)$/.exec(t.out.find((line) => line.startsWith('  UI:'))!)![1];
  // as the browser gets it: in the page
  const page = await (await fetch(url)).text();
  const token = /<meta name="depthchart-token" content="([^"]+)">/.exec(page)![1];
  return { url, token, run };
}

const api = async (at: { url: string; token: string }, path: string, body?: unknown) =>
  readJson(
    await fetch(at.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-depthchart-token': at.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

/** Every file under `dir`, with its text. */
async function filesUnder(dir: string): Promise<Array<{ path: string; text: string }>> {
  const names = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  return Promise.all(names.map(async (entry) => ({ path: join(entry.parentPath, entry.name), text: await readFile(join(entry.parentPath, entry.name), 'latin1') })));
}

it('runs the whole flow with no key and no app, and reaches nothing but its own fake provider, whatever keys and addresses the shell holds', async () => {
  const dir = await tmpDir();
  const real = await trap();
  // where a careless demo would find a key or an address: its own environment, and this process's
  inProcessEnv({ ...SENTINELS, ...addressesAt(real.port) });
  const shell = { ...SENTINELS, ...addressesAt(real.port), PATH: process.env.PATH ?? '' };
  const t = terminal(shell);
  const s = settings();
  const watch = watchConnections();
  cleanup.push(() => watch.stop());

  const at = await started(t, demoCommand(['--no-open', '--dir', dir], t.io, dir, s.settings));
  // the prompts, as the app lists them
  const groups = await waitFor(async () => {
    const list = await api(at, '/api/groups');
    return list.reduce((n: number, g: { calls: number }) => n + g.calls, 0) === 19 ? list : null;
  }, 10_000);
  expect(groups.map((g: { calls: number }) => g.calls).sort()).toEqual([2, 3, 3, 3, 4, 4]);
  expect((await api(at, '/api/state')).demo).toBe(true);
  expect(await api(at, '/api/keys')).toEqual({ openai: 'session', anthropic: 'session', google: 'session' });

  // one prompt replayed on fake models, through the API, as the app does it: Google's included
  const invoice = groups.find((g: { name: string }) => g.name.startsWith('Extract the invoice fields'));
  const estimate = await api(at, '/api/runs/estimate', { groupId: invoice.id, targets: [{ provider: 'openai', model: 'fake-json-broken' }, { provider: 'google', model: 'fake-terse' }] });
  expect(estimate.missingKeys).toEqual([]);
  for (const target of estimate.perTarget) expect(target.price.source).toBe('demo');
  const run = await api(at, '/api/runs', { confirm: estimate.confirm });
  const view = await waitFor(async () => {
    const current = await api(at, `/api/runs/${run.id}`);
    return current.run.status === 'running' ? null : current;
  }, 10_000);
  expect(view.run.counts).toMatchObject({ total: 6, ok: 6, error: 0 });
  expect(view.targets[0]).toMatchObject({ flagged: 3 });

  // Ctrl+C stops everything, as start does, and says where the folder is
  t.signals.emit('SIGINT');
  expect(await at.run).toBe(0);
  watch.stop();

  // (a) nothing connected anywhere but Depth Chart and its fake, both on this machine
  const [fake] = s.fakes;
  const ports = new Set([new URL(at.url).port, new URL(fake.url).port]);
  expect(real.connections()).toBe(0);
  expect(watch.lookedUp).toEqual([]);
  expect(watch.connected.length).toBeGreaterThan(0);
  for (const to of watch.connected) expect(ports.has(/^127\.0\.0\.1:(\d+)$/.exec(to)?.[1] ?? ''), to).toBe(true);
  // the fake: on 127.0.0.1, at a port the system chose, keeping nothing it is sent (the test's own copy keeps it, to read)
  expect(s.asked).toEqual([DEMO_FAKE_OPTIONS]);
  expect(DEMO_FAKE_OPTIONS).toMatchObject({ remember: false });
  expect(s.asked[0]).not.toHaveProperty('testSwitches');
  expect(new URL(fake.url).hostname).toBe('127.0.0.1');

  // (b) no key variable's value anywhere: the folder's files, what the fake was sent, the terminal
  const files = await filesUnder(dir);
  expect(files.length).toBeGreaterThan(19);
  for (const file of files) for (const value of sentinelValues) expect(file.text.includes(value), file.path).toBe(false);
  expect(fake.seen.length).toBe(19 + 6);
  for (const req of fake.seen) {
    const sent = JSON.stringify(req.headers) + req.body.toString('latin1');
    for (const value of sentinelValues) expect(sent.includes(value), req.url).toBe(false);
    // the made-up key, and no other
    const key = String(req.headers['x-goog-api-key'] ?? req.headers['x-api-key'] ?? req.headers.authorization).replace(/^Bearer /, '');
    expect(key, req.url).toBe(DEMO_KEY);
  }
  for (const value of sentinelValues) expect(t.text().includes(value)).toBe(false);
  // and taken out of what it runs with
  for (const name of PROVIDER_VARIABLES) expect(shell, name).not.toHaveProperty(name);

  // what the terminal says, start to end
  const folder = await realpath(dir);
  expect(t.out).toEqual([
    'Depth Chart demo: fake models, made-up prices, no key needed, nothing billed.',
    '',
    `  UI:      ${at.url}`,
    `  Folder:  ${folder}`,
    '',
    'Sending a sample app’s 19 calls through Depth Chart…',
    '19 calls recorded, in 6 prompts.',
    '',
    ...DEMO_TIPS,
    '',
    'Press Ctrl+C to stop.',
  ]);
  expect(DEMO_TIPS.length).toBeLessThanOrEqual(4);
  expect(t.err).toEqual([`The demo has stopped. Its recordings are in ${folder}`, `To open them again: depthchart demo --dir ${folder}`]);
  expect(t.opened).toEqual([]);
}, 40_000);

it('makes a new folder under the system’s temporary folder when given none, says where, and opens the app', async () => {
  const t = terminal();
  const s = settings();
  const at = await started(t, demoCommand([], t.io, process.cwd(), s.settings));
  const folder = /^ {2}Folder: +(.+)$/.exec(t.out.find((line) => line.startsWith('  Folder:'))!)![1];
  cleanup.push(() => rm(folder, { recursive: true, force: true }));
  expect(dirname(folder)).toBe(await realpath(tmpdir()));
  expect(basename(folder)).toMatch(/^depthchart-demo-/);
  expect(t.opened).toEqual([at.url]);
  t.signals.emit('SIGINT');
  expect(await at.run).toBe(0);
  expect(t.err[0]).toBe(`The demo has stopped. Its recordings are in ${folder}, a temporary folder you can delete.`);
}, 30_000);

it('opens a folder it made again without sending its calls twice', async () => {
  const dir = await tmpDir();
  const first = terminal();
  const once = await started(first, demoCommand(['--no-open', '--dir', dir], first.io, dir, settings().settings));
  first.signals.emit('SIGINT');
  expect(await once.run).toBe(0);
  const mark = JSON.parse(await readFile(join(dir, DEMO_MARK), 'utf8'));
  expect(mark.note).toMatch(/^Made by depthchart demo/);
  // the recordings it made, by id, sealed with this machine's key
  expect(mark).toMatchObject({ complete: true, seal: expect.stringMatching(/^hmac-sha256:[0-9a-f]{64}$/) });
  expect([...mark.ids].sort()).toEqual((await recordedIds(dir)).sort());
  expect(mark.ids).toHaveLength(19);

  const again = terminal();
  const s = settings();
  const twice = await started(again, demoCommand(['--no-open', '--dir', dir], again.io, dir, s.settings));
  expect(again.out).toContain('The demo’s calls are already in this folder.');
  expect(again.out).toContain('19 calls recorded, in 6 prompts.');
  expect(s.fakes[0].seen).toEqual([]);
  again.signals.emit('SIGINT');
  expect(await twice.run).toBe(0);
}, 30_000);

/** Records one call of a real project's in `dir`, through a Depth Chart of its own. */
async function realCall(dir: string): Promise<void> {
  const app = await startStack({ dir });
  const before = (await readJson(await app.api('/api/groups'))).reduce((n: number, g: { calls: number }) => n + g.calls, 0);
  const res = await fetch(`${app.openaiUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer app-key' },
    body: JSON.stringify({ model: 'fake-small', messages: [{ role: 'user', content: 'A real project’s call' }] }),
  });
  expect(res.status).toBe(200);
  await waitFor(async () => (await readJson(await app.api('/api/groups'))).reduce((n: number, g: { calls: number }) => n + g.calls, 0) === before + 1);
  await app.close();
}

const notTheDemos = (dir: string) => `${dir} is not empty, and not a folder the demo made. Name an empty folder with --dir, or leave --dir out for a new one.`;

it('refuses a folder that holds recordings the demo did not make, or anything at all, and starts nothing', async () => {
  const dir = await tmpDir();
  await realCall(dir);
  const t = terminal();
  const s = settings();
  await expect(demoCommand(['--no-open', '--dir', dir], t.io, dir, s.settings)).rejects.toThrow(notTheDemos(dir));
  expect(s.asked).toEqual([]);
  // and through the command line, as a usage error
  await mkdir(join(dir, 'sub'));
  const viaMain = terminal();
  expect(await main(['demo', '--no-open', '--dir', join(dir, 'sub', '..')], viaMain.io)).toBe(2);
  expect(viaMain.err[0]).toBe(notTheDemos(dir));

  // a project's folder with nothing recorded yet, and an empty name (what --dir "$UNSET" gives)
  const project = await tmpDir();
  await writeFile(join(project, 'package.json'), '{}');
  await expect(demoCommand(['--no-open', '--dir', project], t.io, project, s.settings)).rejects.toThrow(notTheDemos(project));
  const unset = terminal();
  expect(await main(['demo', '--no-open', '--dir', ''], unset.io)).toBe(2);
  expect(unset.err[0]).toBe('--dir was given an empty name. Name a folder, or leave --dir out for a new one.');
  expect(s.asked).toEqual([]);
  // what a system leaves in a folder by itself does not count
  const finder = await tmpDir();
  await writeFile(join(finder, '.DS_Store'), '');
  const fresh = terminal();
  const at = await started(fresh, demoCommand(['--no-open', '--dir', finder], fresh.io, finder, settings().settings));
  fresh.signals.emit('SIGINT');
  expect(await at.run).toBe(0);
}, 30_000);

it('refuses a folder it made once more is recorded there, and an earlier version’s recordings', async () => {
  const dir = await tmpDir();
  const first = terminal();
  const once = await started(first, demoCommand(['--no-open', '--dir', dir], first.io, dir, settings().settings));
  first.signals.emit('SIGINT');
  expect(await once.run).toBe(0);
  await realCall(dir);
  const s = settings();
  await expect(demoCommand(['--no-open', '--dir', dir], terminal().io, dir, s.settings)).rejects.toThrow(notTheDemos(dir));
  expect(s.asked).toEqual([]);

  // Depth Chart 0.1.0's, kept in .sapphire: the demo would hide them from the notice that points them out
  const old = await tmpDir();
  await mkdir(join(old, '.sapphire', 'recordings', '2026-11-01'), { recursive: true });
  await writeFile(join(old, '.sapphire', 'recordings', '2026-11-01', '20261101T120000000Z-0000abcd.json'), '{}');
  await expect(demoCommand(['--no-open', '--dir', old], terminal().io, old, s.settings)).rejects.toThrow(notTheDemos(old));
  expect(s.asked).toEqual([]);
}, 30_000);

it('refuses every upstream flag, saying why, and connects nowhere', async () => {
  const real = await trap();
  for (const flag of ['--openai-upstream', '--anthropic-upstream', '--google-upstream']) {
    for (const argv of [[flag, `http://127.0.0.1:${real.port}/v1beta`], [`${flag}=http://127.0.0.1:${real.port}/v1beta`]]) {
      const t = terminal();
      expect(await main(['demo', '--no-open', ...argv], t.io), argv.join(' ')).toBe(2);
      expect(t.err).toEqual([`The demo sends every call to its own fake provider, so it takes no ${flag}.`, 'Run "depthchart demo --help" for the options.']);
    }
  }
  expect(real.connections()).toBe(0);
  expect(parseDemoArgs([], '/x')).toEqual({ dir: null, port: null, open: true, help: false });
  expect(parseDemoArgs(['--dir', 'here', '--port', '4729', '--no-open'], '/x')).toEqual({ dir: resolve('/x', 'here'), port: 4729, open: false, help: false });
  expect(() => parseDemoArgs(['now'], '/x')).toThrow('Unexpected argument: now');
});

it('says a taken port is taken, and leaves no fake provider running', async () => {
  const taken = http.createServer();
  await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((resolve) => taken.close(resolve)));
  const port = (taken.address() as AddressInfo).port;
  const t = terminal();
  const s = settings();
  const dir = await tmpDir();
  expect(await demoCommand(['--no-open', '--dir', dir, '--port', String(port)], t.io, dir, s.settings)).toBe(1);
  expect(t.err).toEqual([`Port ${port} is in use. Try: depthchart demo --port ${port + 1}`]);
  await expect(fetch(`${s.fakes[0].url}/v1/models`)).rejects.toThrow();

  // a folder it made for itself is taken away again; one it was given holds nothing recorded
  const demoFolders = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('depthchart-demo-')).sort();
  const before = await demoFolders();
  const own = terminal();
  expect(await demoCommand(['--no-open', '--port', String(port)], own.io, process.cwd(), settings().settings)).toBe(1);
  expect(await demoFolders()).toEqual(before);
  expect(await recordedSince(dir, new Date(0))).toBe(0);
});

it('stops, saying why, when a sample call fails', async () => {
  const dir = await tmpDir();
  const t = terminal();
  // a fake that is gone by the time the calls are sent: Depth Chart answers each with 502
  const settingsGone: DemoSettings = {
    uiDir: FIXTURE_UI_DIR,
    startFake: async (options) => {
      const fake = await startFakeProvider(options);
      await fake.close();
      return fake;
    },
  };
  expect(await demoCommand(['--no-open', '--dir', dir], t.io, dir, settingsGone)).toBe(1);
  // the server's own line on what went wrong, then the demo's
  expect(t.err[0]).toMatch(/^Depth Chart: could not reach http:\/\/127\.0\.0\.1:\d+; the app's call failed and was not recorded\.$/);
  expect(t.err[1]).toMatch(/^The demo stopped: The [a-z-]+ call was answered with 502\.$/);
  // the folder does not hold all the demo's calls, so nothing says to open it again
  expect(t.err.at(-1)).toBe(`The demo has stopped before its calls were all sent: ${await realpath(dir)} holds only some of them. To start again, delete its .depthchart folder.`);
  expect(t.out).not.toContain('Press Ctrl+C to stop.');
});

it('stops at Ctrl+C while its calls are still being sent, and says what the half-made folder is when it is named again', async () => {
  const dir = await tmpDir();
  const t = terminal();
  // the fake answers in the demo's own times: 19 calls take seconds
  const slow: DemoSettings = { uiDir: FIXTURE_UI_DIR, startFake: (options) => startFakeProvider({ ...options, remember: false }) };
  const run = demoCommand(['--no-open', '--dir', dir], t.io, dir, slow);
  // once some, not all, are recorded
  await waitFor(async () => t.out.some((line) => line.startsWith('Sending')) && (await recordedIds(dir)).length > 0, 10_000);
  t.signals.emit('SIGINT');
  expect(await run).toBe(0);
  expect(t.out).not.toContain('Press Ctrl+C to stop.');
  expect(t.err).toEqual([`The demo has stopped before its calls were all sent: ${await realpath(dir)} holds only some of them. To start again, delete its .depthchart folder.`]);
  // stopped part way: not all of the calls were sent
  expect(await recordedSince(dir, new Date(0))).toBeLessThan(19);
  const again = settings();
  await expect(demoCommand(['--no-open', '--dir', dir], terminal().io, dir, again.settings)).rejects.toThrow(
    `${dir} holds a demo that was stopped before its calls were all sent: delete its .depthchart folder or name another folder.`,
  );
  expect(again.asked).toEqual([]);

  // in a folder of its own, stopped part way, the folder goes
  const own = terminal();
  const ownRun = demoCommand(['--no-open'], own.io, process.cwd(), slow);
  await waitFor(() => own.out.some((line) => line.startsWith('Sending')), 10_000);
  const folder = /^ {2}Folder: +(.+)$/.exec(own.out.find((line) => line.startsWith('  Folder:'))!)![1];
  own.signals.emit('SIGINT');
  expect(await ownRun).toBe(0);
  expect(own.err).toEqual(['The demo has stopped before its calls were all sent, so its temporary folder is removed.']);
  await expect(lstat(folder)).rejects.toThrow();
}, 30_000);

// a folder someone else prepared (a cloned repository) can hold links where the demo writes
it.skipIf(process.platform === 'win32')('writes its mark over a link planted in its place, never through it', async () => {
  const dir = await tmpDir();
  const outside = join(await tmpDir(), 'sentinel.txt');
  await writeFile(outside, 'the user’s own file\n');
  await mkdir(join(dir, '.depthchart'));
  await symlink(outside, join(dir, DEMO_MARK));
  const t = terminal();
  const at = await started(t, demoCommand(['--no-open', '--dir', dir], t.io, dir, settings().settings));
  t.signals.emit('SIGINT');
  expect(await at.run).toBe(0);
  expect(await readFile(outside, 'utf8')).toBe('the user’s own file\n');
  // the mark is a file of its own now, and the folder opens again
  expect((await lstat(join(dir, DEMO_MARK))).isFile()).toBe(true);
  expect(JSON.parse(await readFile(join(dir, DEMO_MARK), 'utf8')).ids).toHaveLength(19);
}, 30_000);

it('refuses a .depthchart that is a link, writing nothing through it', async () => {
  const dir = await tmpDir();
  const elsewhere = await tmpDir();
  await symlink(elsewhere, join(dir, '.depthchart'));
  const t = terminal();
  const s = settings();
  expect(await demoCommand(['--no-open', '--dir', dir], t.io, dir, s.settings)).toBe(1);
  expect(t.err.join('\n')).toContain('.depthchart is a symbolic link');
  expect(await readdir(elsewhere)).toEqual([]);
});

it('says it is the demo in server.json, and run, status and a second start say so too; run will not lean on it', async () => {
  const dir = await tmpDir();
  const t = terminal();
  const at = await started(t, demoCommand(['--no-open', '--dir', dir], t.io, dir, settings().settings));
  expect(JSON.parse(await readFile(join(dir, '.depthchart', 'server.json'), 'utf8'))).toMatchObject({ demo: true, url: at.url });

  const ran = join(await tmpDir(), 'ran');
  const run = terminal({ OPENAI_API_KEY: 'sk-proj-a-real-key-0000000000' });
  expect(await main(['run', '--dir', dir, '--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(ran)}, 'ran')`], run.io)).toBe(2);
  expect(run.err).toEqual(['A Depth Chart demo is running for this folder, with fake models. Stop it first, or run your app elsewhere.']);
  await expect(readFile(ran)).rejects.toThrow();

  const status = terminal();
  expect(await main(['status', '--dir', dir], status.io)).toBe(0);
  expect(status.out.join('\n')).toContain(`Server:      running at ${at.url}, the demo with fake models`);
  const json = terminal();
  expect(await main(['status', '--dir', dir, '--json'], json.io)).toBe(0);
  expect(JSON.parse(json.out.join('\n'))).toMatchObject({ running: true, url: at.url, demo: true });

  const second = terminal();
  expect(await main(['start', '--dir', dir, '--no-open', '--port', '4729'], second.io)).toBe(1);
  expect(second.err).toEqual([`The Depth Chart demo is already running for this folder at ${at.url}.`]);

  t.signals.emit('SIGINT');
  expect(await at.run).toBe(0);
}, 30_000);

it('refuses port 4664, where apps look for a real Depth Chart', async () => {
  const t = terminal();
  expect(await main(['demo', '--port', '4664', '--no-open'], t.io)).toBe(2);
  expect(t.err[0]).toBe('The demo will not use port 4664, where apps look for a real Depth Chart. Choose another with --port, or leave it out.');
});

it('gives its server none of the environment, only the demo’s made-up key', async () => {
  const src = await readFile('src/cli/demo.ts', 'utf8');
  const call = src.slice(src.indexOf('    startServer({'), src.indexOf('});', src.indexOf('    startServer({')));
  expect(call).toContain('env: {},');
  expect(call).toContain('openaiUpstream: fake.openaiBase,');
  expect(call).toContain('anthropicUpstream: fake.anthropicBase,');
  expect(call).toContain('googleUpstream: fake.googleBase,');
  expect(src).toContain('dropProviderVariables(io.env ?? process.env);');
});

it('has its help, and a line in the full help', async () => {
  const t = terminal();
  expect(await main(['demo', '--help'], t.io)).toBe(0);
  expect(t.out).toEqual([helpFor('demo')]);
  expect(helpFor('demo')).toMatch(/^depthchart demo \[--dir <path>\] \[--port <n>\] \[--no-open\]\n/);
  expect(fullHelp()).toContain('  depthchart demo [--dir <path>] [--port <n>] [--no-open]\n                                               Try it with fake models: no key, nothing billed');
});

it('quotes a folder with a space when it says how to open it again', async () => {
  const parent = await tmpDir();
  const dir = join(parent, 'my demo');
  await mkdir(dir);
  const t = terminal();
  const at = await started(t, demoCommand(['--no-open', '--dir', dir], t.io, parent, settings().settings));
  t.signals.emit('SIGINT');
  expect(await at.run).toBe(0);
  expect(t.err.at(-1)).toBe(`To open them again: ${openAgainCommand(dir)}`);
  expect(openAgainCommand(dir)).toBe(process.platform === 'win32' ? `depthchart demo --dir "${dir}"` : `depthchart demo --dir '${dir}'`);
}, 30_000);

it('quotes a folder so that pasting the line runs no part of its name, or offers no line at all', () => {
  // POSIX shells: single quotes, each of its own closed, escaped and opened again
  expect(openAgainCommand('/tmp/plain-folder_1.2', 'linux')).toBe('depthchart demo --dir /tmp/plain-folder_1.2');
  expect(openAgainCommand('/tmp/my demo', 'darwin')).toBe("depthchart demo --dir '/tmp/my demo'");
  expect(openAgainCommand('/tmp/$(touch pwned)', 'linux')).toBe("depthchart demo --dir '/tmp/$(touch pwned)'");
  expect(openAgainCommand('/tmp/\`id\`', 'linux')).toBe("depthchart demo --dir '/tmp/\`id\`'");
  expect(openAgainCommand("/tmp/it's \"here\"", 'linux')).toBe("depthchart demo --dir '/tmp/it'\\''s \"here\"'");
  // Windows: double quotes, and no line at all for what cmd or PowerShell reads inside them
  expect(openAgainCommand('C:\\Users\\me\\demo', 'win32')).toBe('depthchart demo --dir C:\\Users\\me\\demo');
  expect(openAgainCommand('C:\\Users\\Jay G\\demo', 'win32')).toBe('depthchart demo --dir "C:\\Users\\Jay G\\demo"');
  for (const dir of ['C:\\a"b', 'C:\\%TEMP%', 'C:\\$(x)', 'C:\\a\`b']) expect(openAgainCommand(dir, 'win32'), dir).toBeNull();
  // fish reads \' inside single quotes as a quote; PowerShell takes curly double quotes as quotes
  expect(openAgainCommand("/tmp/x\\' ; touch PWNED ; #", 'linux')).toBeNull();
  for (const dir of ['C:\\Users\\o\u201d; calc; \u201dx', 'C:\\Users\\o\u201c', 'C:\\caf\u00e9']) expect(openAgainCommand(dir, 'win32'), dir).toBeNull();
});

it('listens on 4665 when it is free, and on any free port when it is taken', async () => {
  expect(DEMO_PORT).toBe(4665);
  // 4665 held here (if nobody else holds it already): the demo takes another
  const holder = http.createServer();
  await new Promise<void>((resolve) => holder.once('error', () => resolve()).listen(DEMO_PORT, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((resolve) => holder.close(() => resolve(undefined))));
  const dir = await tmpDir();
  const t = terminal();
  const at = await started(t, demoCommand(['--no-open', '--dir', dir], t.io, dir, settings().settings));
  expect(new URL(at.url).port).not.toBe(String(DEMO_PORT));
  t.signals.emit('SIGINT');
  expect(await at.run).toBe(0);
  // a negative port is said as any other bad one is
  const negative = terminal();
  expect(await main(['demo', '--no-open', '--port', '-1'], negative.io)).toBe(2);
  expect(negative.err[0]).toBe('--port must be a whole number from 1 to 65535, got: -1');
  const start = terminal();
  expect(await main(['start', '--no-open', '--port', '-1'], start.io)).toBe(2);
  expect(start.err[0]).toBe('--port must be a whole number from 1 to 65535, got: -1');
}, 30_000);

it('counts the calls on one line in a terminal, then opens the app once they are all in', async () => {
  const dir = await tmpDir();
  const t = terminal();
  const lines: Array<{ line: string; last: boolean }> = [];
  const order: string[] = [];
  t.io.progress = (line, last = false) => void (lines.push({ line, last }), order.push('progress'));
  t.io.open = (url) => void (t.opened.push(url), order.push('open'));
  const at = await started(t, demoCommand(['--dir', dir], t.io, dir, settings().settings));
  const sending = 'Sending a sample app’s 19 calls through Depth Chart…';
  expect(lines[0]).toEqual({ line: `${sending} 0 of 19`, last: false });
  expect(lines.at(-1)).toEqual({ line: `${sending} 19 of 19`, last: true });
  expect(lines).toHaveLength(20);
  expect(t.out).not.toContain(sending);
  expect(order.at(-1)).toBe('open');
  expect(t.opened).toEqual([at.url]);
  t.signals.emit('SIGINT');
  expect(await at.run).toBe(0);
}, 30_000);

it('has replay say, before its estimate, that a demo folder holds the demo’s sample calls', async () => {
  const dir = await tmpDir();
  const t = terminal();
  const at = await started(t, demoCommand(['--no-open', '--dir', dir], t.io, dir, settings().settings));
  t.signals.emit('SIGINT');
  expect(await at.run).toBe(0);
  const fake = await startFakeProvider({});
  cleanup.push(() => fake.close());
  const replay = terminal({ OPENAI_API_KEY: 'fake-key-for-a-replay-test-only' });
  replay.io.ask = async () => 'n';
  const argv = ['replay', 'Extract the invoice fields from the text the user sends…', '--dir', dir, '--on', 'openai:fake-terse', '--openai-upstream', fake.openaiBase];
  expect(await main(argv, replay.io)).toBe(0);
  expect(replay.err).toContain(DEMO_FOLDER_WARNING);
  expect(DEMO_FOLDER_WARNING).toBe('These are depthchart demo’s sample calls, recorded on its fake models. A replay here sends them to the providers you name, billed to your keys.');
  expect(replay.out).toContain('Nothing was sent.');
}, 30_000);

it('opens a folder again only when this machine sealed its mark, and everything in it is what the mark lists', async () => {
  const dir = await tmpDir();
  const t = terminal();
  const at = await started(t, demoCommand(['--no-open', '--dir', dir], t.io, dir, settings().settings));
  t.signals.emit('SIGINT');
  expect(await at.run).toBe(0);
  const mark = JSON.parse(await readFile(join(dir, DEMO_MARK), 'utf8'));
  const refused = async () => {
    const s = settings();
    await expect(demoCommand(['--no-open', '--dir', dir], terminal().io, dir, s.settings)).rejects.toThrow(notTheDemos(dir));
    expect(s.asked).toEqual([]);
  };
  // the ids changed, or the seal: a mark another machine wrote, or a repository planted
  await writeFile(join(dir, DEMO_MARK), JSON.stringify({ ...mark, ids: mark.ids.slice(1) }));
  await refused();
  await writeFile(join(dir, DEMO_MARK), JSON.stringify({ ...mark, seal: `hmac-sha256:${'0'.repeat(64)}` }));
  await refused();
  await writeFile(join(dir, DEMO_MARK), JSON.stringify({ ids: mark.ids, complete: true }));
  await refused();
  // put back as it was, it opens
  await writeFile(join(dir, DEMO_MARK), JSON.stringify(mark));
  const again = terminal();
  const twice = await started(again, demoCommand(['--no-open', '--dir', dir], again.io, dir, settings().settings));
  again.signals.emit('SIGINT');
  expect(await twice.run).toBe(0);
}, 30_000);
