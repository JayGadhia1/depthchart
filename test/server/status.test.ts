import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import fs, { lutimes, mkdir, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, sep } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { main } from '../../src/cli.js';
import { startCommand } from '../../src/cli/start.js';
import {
  AlreadyRunningError,
  folderHash,
  GUARD_FILE,
  isLive,
  LOCK_FILE,
  lockFolder,
  probe,
  readInstance,
  runningServer,
  type InstanceFile,
} from '../../src/server/instance.js';
import { stillGoing } from '../../src/replay/runs.js';
import { PortInUseError, startServer, type RunningServer, type ServerOptions } from '../../src/server/server.js';
import { VERSION } from '../../src/version.js';
import { closedPort, FIXTURE_UI_DIR, post, rawRequest, readJson, startStack, tmpDir, waitFor, type Stack } from '../helpers.js';

const SYSTEM = 'You answer questions from customers of a small online shop. Keep answers short and polite.';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!().catch(() => undefined);
});

async function stack(opts: Parameters<typeof startStack>[0] = {}): Promise<Stack> {
  const s = await startStack(opts);
  cleanup.push(() => s.close());
  return s;
}

async function server(opts: Partial<ServerOptions> & { dir: string }): Promise<RunningServer> {
  const port = await closedPort();
  const app = await startServer({
    port: 0,
    openaiUpstream: `http://127.0.0.1:${port}/v1`,
    anthropicUpstream: `http://127.0.0.1:${port}`,
    uiDir: FIXTURE_UI_DIR,
    env: {},
    ...opts,
  });
  cleanup.push(() => app.close());
  return app;
}

const serverFile = (dir: string) => join(dir, '.depthchart', 'server.json');
const lockFile = (dir: string) => join(dir, LOCK_FILE);

const statusOf = async (app: RunningServer) =>
  readJson(await fetch(`${app.url}/api/status`, { headers: { 'x-depthchart-token': app.token } }));

/** A process id that belonged to a process which has exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid!;
}

/** A local server answering every request with `answer`, counting what it receives. */
async function standIn(answer: (res: http.ServerResponse) => void): Promise<{ port: number; hits: string[] }> {
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    answer(res);
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  );
  return { port: (srv.address() as AddressInfo).port, hits };
}

// ---- version and /healthz ---------------------------------------------------------

it('reads the version from package.json', async () => {
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  expect(pkg.version).toBe('0.3.0');
  expect(VERSION).toBe(pkg.version);
});

it('/healthz answers without a token with exactly four fields: the folder as a hash of its real path, never the path', async () => {
  const s = await stack();
  const res = await fetch(`${s.app.url}/healthz`);
  expect(res.status).toBe(200);
  const text = await res.text();
  const body = JSON.parse(text);
  expect(body).toEqual({ ok: true, name: 'depthchart', version: VERSION, folder: createHash('sha256').update(await realpath(s.dir)).digest('hex') });
  expect(Object.keys(body)).toHaveLength(4);
  expect(text).not.toContain(s.dir);
  expect(await folderHash(s.dir)).toBe(body.folder);
});

it('/healthz still checks the Host and answers only GET', async () => {
  const s = await stack();
  expect((await rawRequest('GET', s.app.url, { path: '/healthz', headers: { host: 'evil.example' } })).status).toBe(403);
  expect((await rawRequest('GET', s.app.url, { path: '/healthz', headers: { host: `evil.example:${s.app.port}` } })).status).toBe(403);
  const posted = await rawRequest('POST', s.app.url, { path: '/healthz', headers: { host: `127.0.0.1:${s.app.port}` }, body: {} });
  expect(posted.status).toBe(405);
  expect(posted.body.toString()).not.toContain('depthchart');
});

it('state and status carry the version', async () => {
  const s = await stack();
  expect((await readJson(await s.api('/api/state'))).version).toBe(VERSION);
  expect((await readJson(await s.api('/api/status'))).version).toBe(VERSION);
});

// ---- /api/status --------------------------------------------------------------------

it('/api/status describes the process, the folder, the keys and the storage', async () => {
  const s = await stack();
  await post(
    `${s.openaiUrl}/chat/completions`,
    { model: 'fake-small', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: 'Where is my order?' }] },
    { authorization: 'Bearer app-key' },
  );
  await waitFor(async () => (await readJson(await s.api('/api/state'))).calls === 1);
  const before = Date.now();
  const status = await readJson(await s.api('/api/status'));
  expect(status).toMatchObject({
    version: VERSION,
    node: process.version,
    platform: process.platform,
    recording: true,
    dir: s.dir,
    port: s.app.port,
    url: s.app.url,
    keys: { openai: null, anthropic: null, google: null },
    storage: { recordings: 1, kept: 0, groups: 1, runs: 0 },
  });
  expect(status.storage.bytes).toBeGreaterThan(0);
  expect(Date.parse(status.startedAt)).toBeLessThanOrEqual(before);
  expect(status.uptimeSeconds).toBeGreaterThanOrEqual(0);
  expect(Number.isInteger(status.uptimeSeconds)).toBe(true);
  expect(status.upstreams.map((u: any) => [u.provider, u.url])).toEqual([
    ['openai', s.fake.openaiBase],
    ['anthropic', s.fake.anthropicBase],
  ]);
});

it('the size on disk counts the runs folder, in the status and in the state alike', async () => {
  const dir = await tmpDir();
  const runId = '20261201T120000000Z-0000abcd';
  const folder = join(dir, '.depthchart/runs', runId);
  await mkdir(folder, { recursive: true });
  const run = {
    version: 1, id: runId, createdAt: '2026-12-01T12:00:00.000Z', finishedAt: '2026-12-01T12:00:01.000Z', groupId: 'g-1', groupName: 'support',
    callIds: [], targets: [], status: 'done', counts: { total: 0, ok: 0, error: 0, cancelled: 0, cannotReplay: 0 },
  };
  const files = { 'run.json': JSON.stringify(run), '20261201T115900000Z-00000001.openai.fake-small.json': 'x'.repeat(1000) };
  for (const [name, text] of Object.entries(files)) await writeFile(join(folder, name), text);
  const expected = Object.values(files).reduce((total, text) => total + Buffer.byteLength(text), 0);

  const app = await server({ dir });
  const status = await statusOf(app);
  expect(status.storage).toEqual({ recordings: 0, kept: 0, fromRepository: 0, groups: 0, runs: 1, bytes: expected });
  const state = await readJson(await fetch(`${app.url}/api/state`, { headers: { 'x-depthchart-token': app.token } }));
  expect(state.bytes).toBe(expected);
});

it('a second request for the state or the status reads no run folder: run sizes are kept until a folder changes', async () => {
  const dir = await tmpDir();
  const runId = '20261201T120000000Z-0000abcd';
  const folder = join(dir, '.depthchart/runs', runId);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'run.json'), 'x'.repeat(300));
  const app = await server({ dir });
  const state = async () => readJson(await fetch(`${app.url}/api/state`, { headers: { 'x-depthchart-token': app.token } }));
  expect((await state()).bytes).toBe(300);

  const read: string[] = [];
  const readdir = fs.readdir.bind(fs) as (...args: any[]) => Promise<any>;
  const spy = vi.spyOn(fs, 'readdir').mockImplementation(((path: any, ...rest: any[]) => {
    read.push(String(path));
    return readdir(path, ...rest);
  }) as any);
  try {
    expect((await state()).bytes).toBe(300);
    expect((await statusOf(app)).storage.bytes).toBe(300);
    expect(read.filter((path) => path.startsWith(join(dir, '.depthchart/runs') + sep))).toEqual([]);
  } finally {
    spy.mockRestore();
  }
  // a folder that changed is read again
  await writeFile(join(folder, '20261201T115900000Z-00000001.openai.fake-small.json'), 'y'.repeat(200));
  expect((await state()).bytes).toBe(500);
});

it('/api/status reports a key from the environment as env, never the key', async () => {
  const key = 'sk-env-openai-status-0123456789';
  const s = await stack({ env: { OPENAI_API_KEY: key } });
  const res = await s.api('/api/status');
  const text = await res.text();
  expect(JSON.parse(text).keys).toEqual({ openai: 'env', anthropic: null, google: null });
  expect(text).not.toContain(key);
});

it('/api/status counts forwarded calls and errors per upstream and lists recent notices newest first', async () => {
  const dir = await tmpDir();
  const day = join(dir, '.depthchart/recordings/2026-11-28');
  await mkdir(day, { recursive: true });
  await writeFile(join(day, '20261128T203015124Z-00000000.json'), '{"version":1,"id":');
  const s = await stack({ dir });
  // the anthropic upstream of a second server points nowhere
  const nowhere = await closedPort();
  const app = await server({ dir: await tmpDir(), openaiUpstream: s.fake.openaiBase, anthropicUpstream: `http://127.0.0.1:${nowhere}` });

  const chat = (model: string) =>
    post(`${app.url}/openai/v1/chat/completions`, { model, messages: [{ role: 'user', content: 'Hi' }] }, { authorization: 'Bearer app-key' });
  expect((await chat('fake-small')).status).toBe(200);
  expect((await chat('fake-fail-500')).status).toBe(500);
  const before = s.fake.seen.length;
  const unreachable = await post(`${app.url}/anthropic/v1/messages`, { model: 'm', max_tokens: 5, messages: [] }, { 'x-api-key': 'app-key' });
  expect(unreachable.status).toBe(502);

  const status = await waitFor(async () => {
    const report = await statusOf(app);
    return report.upstreams.every((u: any) => u.calls > 0) && report.notices.length > 0 ? report : null;
  });
  const [openai, anthropic] = status.upstreams;
  expect(openai).toMatchObject({ provider: 'openai', url: s.fake.openaiBase, calls: 2, errors: 1, lastStatus: 500 });
  expect(openai.lastError).toMatch(/500/);
  expect(Date.parse(openai.lastCallAt)).not.toBeNaN();
  expect(anthropic).toMatchObject({ provider: 'anthropic', url: `http://127.0.0.1:${nowhere}`, calls: 1, errors: 1, lastStatus: 502 });
  expect(anthropic.lastError).toMatch(/could not reach/i);
  // observed, never probed: asking for the status sent nothing upstream
  expect(s.fake.seen.length).toBe(before);

  const notices = status.notices;
  expect(notices[0]).toMatchObject({ level: 'error', message: expect.stringMatching(/^Could not reach/) });
  expect(Date.parse(notices[0].at)).not.toBeNaN();

  // the first stack's startup notice is in its own status
  const own = await readJson(await s.api('/api/status'));
  expect(own.notices).toEqual([
    { at: expect.any(String), level: 'error', message: expect.stringMatching(/^Skipped a damaged file: .*20261128T203015124Z-00000000\.json/) },
  ]);
});

it('keeps the last error and when it happened after a successful call, until a newer error replaces it', async () => {
  const s = await stack();
  const chat = (model: string) =>
    post(`${s.openaiUrl}/chat/completions`, { model, messages: [{ role: 'user', content: 'Hi' }] }, { authorization: 'Bearer app-key' });
  const report = (calls: number) =>
    waitFor(async () => {
      const current = await readJson(await s.api('/api/status'));
      return current.upstreams[0].calls === calls ? current.upstreams[0] : null;
    });
  expect(await report(0)).toMatchObject({ lastError: null, lastErrorAt: null });
  await chat('fake-fail-500');
  const failed = await report(1);
  expect(failed.lastError).toMatch(/500/);
  expect(failed.lastErrorAt).toBe(failed.lastCallAt);
  await chat('fake-small');
  // "Errors 1" never shows next to no last error
  expect(await report(2)).toMatchObject({ errors: 1, lastStatus: 200, lastError: failed.lastError, lastErrorAt: failed.lastErrorAt });
  await chat('fake-fail-500');
  const again = await report(3);
  expect(again.errors).toBe(2);
  expect(Date.parse(again.lastErrorAt)).toBeGreaterThanOrEqual(Date.parse(failed.lastErrorAt));
});

it('lists notices newest first and keeps the last 20', async () => {
  const app = await server({ dir: await tmpDir(), anthropicUpstream: `http://127.0.0.1:${await closedPort()}` });
  for (let i = 0; i < 25; i += 1) {
    const res = await post(`${app.url}/openai/v1/chat/completions`, { model: 'm', messages: [] }, { authorization: 'Bearer k' });
    expect(res.status).toBe(502);
  }
  await post(`${app.url}/anthropic/v1/messages`, { model: 'm', messages: [] }, { 'x-api-key': 'k' });
  const status = await waitFor(async () => {
    const report = await statusOf(app);
    return report.upstreams[1].calls === 1 && report.notices.length === 20 ? report : null;
  });
  expect(status.notices).toHaveLength(20);
  expect(status.notices[0].message).toBe(`Could not reach ${new URL(status.upstreams[1].url).origin}; the call was not recorded.`);
  expect(status.notices[1].message).toBe(`Could not reach ${new URL(status.upstreams[0].url).origin}; the call was not recorded.`);
  const times = status.notices.map((n: any) => Date.parse(n.at));
  expect([...times].sort((a, b) => b - a)).toEqual(times);
  expect(status.upstreams[0]).toMatchObject({ calls: 25, errors: 25 });
});

// ---- one server per folder ----------------------------------------------------------

it('writes .depthchart/server.json after listening and removes it on close', async () => {
  const dir = await tmpDir();
  const app = await server({ dir });
  const file: InstanceFile = JSON.parse(await readFile(serverFile(dir), 'utf8'));
  expect(file).toEqual({
    pid: process.pid,
    port: app.port,
    url: app.url,
    version: VERSION,
    startedAt: expect.any(String),
    temporary: false,
    // where it forwards, without credentials: run compares the addresses it is handed with these
    // and where its replays on Google go: Google's own address when none was given
    upstreams: {
      openai: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/v1$/),
      anthropic: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      google: 'https://generativelanguage.googleapis.com/v1beta',
    },
  });
  expect(await readInstance(dir)).toEqual(file);
  expect(await isLive(file, dir)).toBe(true);
  // the same server, asked about another folder, is not that folder's
  expect(await isLive(file, await tmpDir())).toBe(false);
  await app.close();
  expect(existsSync(serverFile(dir))).toBe(false);
  expect(await readInstance(dir)).toBeNull();
});

it('server.json says when the server is a temporary one, started by run for its command', async () => {
  const dir = await tmpDir();
  await server({ dir, temporary: true });
  expect(await readInstance(dir)).toMatchObject({ temporary: true });
});

it('a server.json naming another folder\'s live server is stale: the folder gets its own server', async () => {
  const other = await tmpDir();
  const elsewhere = await server({ dir: other });
  // a cloned folder carries the other project's file
  const dir = await tmpDir();
  await mkdir(join(dir, '.depthchart'), { recursive: true });
  await writeFile(serverFile(dir), await readFile(serverFile(other), 'utf8'));
  expect(await runningServer(dir)).toBeNull();
  const own = await server({ dir });
  expect(own.port).not.toBe(elsewhere.port);
  expect((await readInstance(dir))?.port).toBe(own.port);
  expect((await runningServer(dir))?.url).toBe(own.url);
});

it('two servers started at the same instant: one serves the folder, the other refuses, naming it', async () => {
  for (let round = 0; round < 5; round += 1) {
    const dir = await tmpDir();
    const results = await Promise.allSettled([server({ dir }), server({ dir }), server({ dir })]);
    const started = results.filter((r): r is PromiseFulfilledResult<RunningServer> => r.status === 'fulfilled');
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(started).toHaveLength(1);
    for (const r of refused) {
      expect(r.reason).toBeInstanceOf(AlreadyRunningError);
      expect(r.reason.message).toBe(`A Depth Chart server is already running for this folder at ${started[0].value.url}.`);
    }
    expect((await readInstance(dir))?.port).toBe(started[0].value.port);
  }
});

/** A process of this user that is alive and is no Depth Chart. */
async function unrelatedProcess(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  cleanup.push(async () => child.kill());
  await new Promise((resolve) => child.once('spawn', resolve));
  return child.pid!;
}

const STALE_NOTICE = '.depthchart/server.lock was stale and has been replaced: no Depth Chart server for this folder answered at the address it names.';

it('a lock no Depth Chart server for this folder answers for is stale: it is replaced, and the server says so', async () => {
  const live = await unrelatedProcess();
  const other = await server({ dir: await tmpDir() });
  const unrelated = await standIn((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, name: 'something-else' }));
  });
  const lock = (fields: Record<string, unknown>) => JSON.stringify({ startedAt: new Date().toISOString(), nonce: 'planted', temporary: false, ...fields });
  const stale: Array<[string, () => Promise<string> | string]> = [
    ['a dead process', async () => lock({ pid: await deadPid(), port: await closedPort() })],
    ['before the last boot', async () => lock({ pid: live, port: await closedPort(), startedAt: '1970-01-02T00:00:00.000Z' })],
    ["another user's process", async () => lock({ pid: 1, port: await closedPort() })],
    ['damaged', () => '{"pid":'],
    ['no port, as a lock from before this release', () => lock({ pid: live })],
    // a live process, and nothing at the port it names: a lock alone
    ['a lock alone, naming a live process', async () => lock({ pid: live, port: await closedPort() })],
    // the pid now belongs to something else, and so does the port
    ['a reused pid', () => lock({ pid: live, port: unrelated.port })],
    ["the new server's own pid", async () => lock({ pid: process.pid, port: await closedPort() })],
    ["another project's server", () => lock({ pid: process.pid, port: other.port })],
  ];
  for (const [what, content] of stale) {
    const dir = await tmpDir();
    await mkdir(join(dir, '.depthchart'), { recursive: true });
    await writeFile(lockFile(dir), await content());
    const started = Date.now();
    const app = await server({ dir });
    expect(Date.now() - started, what).toBeLessThan(2000);
    expect((await readInstance(dir))?.port, what).toBe(app.port);
    expect((await statusOf(app)).notices.map((n: any) => n.message), what).toContain(STALE_NOTICE);
    await app.close();
    expect(existsSync(lockFile(dir)), what).toBe(false);
  }
  if (process.platform !== 'win32') {
    const dir = await tmpDir();
    await mkdir(join(dir, '.depthchart'), { recursive: true });
    await symlink('/dev/stdin', lockFile(dir));
    const app = await server({ dir });
    expect((await readInstance(dir))?.port).toBe(app.port);
  }
});

it("a planted server.json and server.lock naming another project's server and a live unrelated process: run does not use it, and start is not blocked", async () => {
  const other = await server({ dir: await tmpDir() });
  const live = await unrelatedProcess();
  const dir = await tmpDir();
  await mkdir(join(dir, '.depthchart'), { recursive: true });
  await writeFile(serverFile(dir), JSON.stringify({ pid: live, port: other.port, url: other.url, version: VERSION, startedAt: new Date().toISOString(), temporary: false }));
  await writeFile(lockFile(dir), JSON.stringify({ pid: live, port: other.port, startedAt: new Date().toISOString(), nonce: 'planted', temporary: false }));
  expect(await runningServer(dir)).toBeNull();

  const report = join(await tmpDir(), 'report');
  const err: string[] = [];
  const port = await closedPort();
  const io = { out: () => {}, err: (line: string) => void err.push(line), ask: async () => '', env: { REPORT: report } };
  const command = ['--', process.execPath, '-e', "require('node:fs').writeFileSync(process.env.REPORT, process.env.OPENAI_BASE_URL)"];
  expect(await main(['run', '--dir', dir, '--port', String(port), '--openai-upstream', `http://127.0.0.1:${port}/v1`, ...command], io)).toBe(0);
  expect(await readFile(report, 'utf8')).toBe(`http://127.0.0.1:${port}/openai/v1`);
  expect(err.join('\n')).not.toContain(other.url);

  const own = await server({ dir });
  expect((await readInstance(dir))?.port).toBe(own.port);
});

it('two starts racing on one stale lock: exactly one wins', async () => {
  for (let round = 0; round < 5; round += 1) {
    const dir = await tmpDir();
    await mkdir(join(dir, '.depthchart'), { recursive: true });
    await writeFile(lockFile(dir), JSON.stringify({ pid: await deadPid(), port: await closedPort(), startedAt: new Date().toISOString(), nonce: 'stale', temporary: false }));
    const results = await Promise.allSettled([server({ dir }), server({ dir }), server({ dir })]);
    const started = results.filter((r): r is PromiseFulfilledResult<RunningServer> => r.status === 'fulfilled');
    expect(started, `round ${round}`).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(AlreadyRunningError);
    expect(JSON.parse(await readFile(lockFile(dir), 'utf8'))).toMatchObject({ pid: process.pid, port: started[0].value.port });
  }
});

it('three starts racing on a stale lock, in the order that once left the folder with no lock: exactly one wins', async () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let round = 0; round < 3; round += 1) {
    const dir = await tmpDir();
    await mkdir(join(dir, '.depthchart'), { recursive: true });
    await writeFile(lockFile(dir), JSON.stringify({ pid: await deadPid(), port: await closedPort(), startedAt: new Date().toISOString(), nonce: 'stale', temporary: false }));
    const original = fs.rename.bind(fs);
    // The reviewer's order: one start moves the stale lock and takes the folder; a second, held,
    // then moves that fresh lock aside; a third finds no lock at that moment. Renames that put a
    // new lock in place are held too, so that the others meet a replacement in progress.
    let moves = 0;
    let secondMoved = () => {};
    const second = new Promise<void>((resolve) => {
      secondMoved = resolve;
    });
    let heldInPlace = false;
    const spy = vi.spyOn(fs, 'rename').mockImplementation((async (from: any, to: any) => {
      if (String(from).endsWith('server.lock')) {
        moves += 1;
        if (moves === 2) {
          await sleep(150);
          await original(from, to);
          secondMoved();
          await waitFor(() => existsSync(lockFile(dir)), 1000).catch(() => undefined);
          return;
        }
        if (moves === 3) await Promise.race([second, sleep(1000)]);
        return original(from, to);
      }
      if (String(to).endsWith('server.lock') && !heldInPlace) {
        heldInPlace = true;
        await sleep(300);
      }
      return original(from, to);
    }) as typeof fs.rename);
    try {
      const results = await Promise.allSettled([server({ dir }), server({ dir }), server({ dir })]);
      const started = results.filter((r): r is PromiseFulfilledResult<RunningServer> => r.status === 'fulfilled');
      expect(started, `round ${round}`).toHaveLength(1);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(AlreadyRunningError);
      expect(JSON.parse(await readFile(lockFile(dir), 'utf8'))).toMatchObject({ pid: process.pid, port: started[0].value.port });
    } finally {
      spy.mockRestore();
    }
  }
});

it('/healthz is read with care: an endless body, an HTML page, or a non-JSON answer is another server, said at once', async () => {
  const dir = await tmpDir();
  const folder = (await folderHash(dir))!;
  const endless = await standIn((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const chunk = Buffer.alloc(64 * 1024, ' ');
    const timer = setInterval(() => res.write(chunk), 1);
    res.on('close', () => clearInterval(timer));
  });
  const html = await standIn((res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>dev server</title>');
  });
  for (const port of [endless.port, html.port]) {
    const started = Date.now();
    expect(await probe(port, folder), String(port)).toBe('other');
    expect(Date.now() - started).toBeLessThan(1000);
  }
});

it("a server.json naming pid 1, or a process of another user, is never live", async () => {
  const dir = await tmpDir();
  const app = await server({ dir });
  expect((await runningServer(dir))?.url).toBe(app.url);
  const file = JSON.parse(await readFile(serverFile(dir), 'utf8'));
  await writeFile(serverFile(dir), JSON.stringify({ ...file, pid: 1 }));
  expect(await runningServer(dir)).toBeNull();
});

it('a guard dated in the future, as a file, a folder or a link, does not block a start', async () => {
  const future = new Date('2099-01-01T00:00:00.000Z');
  const kinds: Array<[string, (guard: string) => Promise<void>]> = [
    ['a file', async (guard) => {
      await writeFile(guard, 'planted');
      await utimes(guard, future, future);
    }],
    ['a folder', async (guard) => {
      await mkdir(join(guard, 'inside'), { recursive: true });
      await utimes(guard, future, future);
    }],
    ['a link', async (guard) => {
      await symlink('/dev/null', guard);
      await lutimes(guard, future, future);
    }],
  ];
  for (const [what, plant] of kinds) {
    const dir = await tmpDir();
    await mkdir(join(dir, '.depthchart'), { recursive: true });
    // a stale lock, so that a start needs the guard to replace it
    await writeFile(lockFile(dir), JSON.stringify({ pid: await deadPid(), port: await closedPort(), startedAt: new Date().toISOString(), nonce: 'stale', temporary: false }));
    await plant(join(dir, GUARD_FILE));
    const started = Date.now();
    const app = await server({ dir });
    expect(Date.now() - started, what).toBeLessThan(3000);
    expect((await readInstance(dir))?.port, what).toBe(app.port);
  }
});

it('a start that cannot take the guard gives up naming it', async () => {
  const dir = await tmpDir();
  await mkdir(join(dir, '.depthchart'), { recursive: true });
  await writeFile(lockFile(dir), JSON.stringify({ pid: await deadPid(), port: await closedPort(), startedAt: new Date().toISOString(), nonce: 'stale', temporary: false }));
  // a guard kept fresh, as by a start that is replacing the lock right now
  await writeFile(join(dir, GUARD_FILE), 'busy');
  const port = await closedPort();
  await expect(lockFolder(dir, port, false, 600)).rejects.toThrow(/\.depthchart[\\/]server\.lock\.replacing/);
});

it('a start that gives up because the lock kept changing says so, not that the guard was taken', async () => {
  const dir = await tmpDir();
  await mkdir(join(dir, '.depthchart'), { recursive: true });
  const dead = await deadPid();
  const port = await closedPort();
  const stale = (n: number) => JSON.stringify({ pid: dead, port, startedAt: new Date().toISOString(), nonce: `stale-${n}`, temporary: false });
  await writeFile(lockFile(dir), stale(0));
  // something rewrites the stale lock each time it is looked at, so it is never still the one judged stale
  let n = 0;
  const original = fs.lstat.bind(fs);
  const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (path: any, ...rest: any[]) => {
    if (String(path) === lockFile(dir)) writeFileSync(lockFile(dir), stale((n += 1)));
    return (original as any)(path, ...rest);
  }) as typeof fs.lstat);
  const ownPort = await closedPort();
  try {
    const err = await lockFolder(dir, ownPort, false, 600).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/kept changing/);
    expect((err as Error).message).not.toMatch(/stayed taken/);
  } finally {
    spy.mockRestore();
  }
});

it('a closing server keeps its folder until what it was writing is written: /healthz answers for it, the rest gets 503, and a new start waits for it', async () => {
  const s = await stack();
  // the call's recording is held as it is written
  let letGo = () => {};
  const held = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const original = fs.rename.bind(fs);
  const spy = vi.spyOn(fs, 'rename').mockImplementation((async (from: any, to: any) => {
    if (String(to).includes(join('.depthchart', 'recordings'))) await held;
    return original(from, to);
  }) as typeof fs.rename);
  try {
    await post(`${s.openaiUrl}/chat/completions`, { model: 'fake-small', messages: [{ role: 'user', content: 'Hello' }] }, { authorization: 'Bearer app-key' });
    await waitFor(() => spy.mock.calls.some(([, to]) => String(to).includes('recordings')));
    const closing = s.app.close();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const health = await fetch(`${s.app.url}/healthz`);
    expect(health.status).toBe(200);
    expect((await readJson(health)).folder).toBe(await folderHash(s.dir));
    const api = await fetch(`${s.app.url}/api/state`, { headers: { 'x-depthchart-token': s.app.token } });
    expect(api.status).toBe(503);
    expect(await readJson(api)).toEqual({ error: 'Depth Chart is shutting down' });
    const proxied = await post(`${s.openaiUrl}/chat/completions`, { model: 'fake-small', messages: [{ role: 'user', content: 'Late' }] });
    expect(proxied.status).toBe(503);
    // a new start waits for it, taking nothing meanwhile
    let settled = false;
    const next = server({ dir: s.dir }).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settled).toBe(false);
    expect((await readInstance(s.dir))?.port).toBe(s.app.port);

    letGo();
    await closing;
    // its call was written, and the folder is the new server's
    expect((await readdir(join(s.dir, '.depthchart', 'recordings'), { recursive: true })).filter((name) => name.endsWith('.json'))).toHaveLength(1);
    const taken = await next;
    expect((await readInstance(s.dir))?.port).toBe(taken.port);
  } finally {
    letGo();
    spy.mockRestore();
  }
}, 30_000);

/** Holds every recording's write until `letGo` is called, so that a close has something to wait for. */
function holdRecordings(): { letGo(): void; restore(): void; writing(): boolean } {
  let letGo = () => {};
  const held = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const original = fs.rename.bind(fs);
  const spy = vi.spyOn(fs, 'rename').mockImplementation((async (from: any, to: any) => {
    if (String(to).includes(join('.depthchart', 'recordings'))) await held;
    return original(from, to);
  }) as typeof fs.rename);
  return {
    letGo: () => letGo(),
    restore: () => spy.mockRestore(),
    writing: () => spy.mock.calls.some(([, to]) => String(to).includes('recordings')),
  };
}

const terminalFor = () => {
  const out: string[] = [];
  const err: string[] = [];
  const signals = new EventEmitter();
  return { io: { out: (l: string) => void out.push(l), err: (l: string) => void err.push(l), ask: async () => '', env: {}, signals }, out, err, signals };
};

const WAITING = 'Waiting for the Depth Chart that is closing in this folder…';

it('a closing server says so on /healthz, and start and run wait for it to finish, then take the folder', async () => {
  for (const command of ['start', 'run'] as const) {
    const s = await stack();
    const hold = holdRecordings();
    try {
      await post(`${s.openaiUrl}/chat/completions`, { model: 'fake-small', messages: [{ role: 'user', content: 'Hello' }] }, { authorization: 'Bearer app-key' });
      await waitFor(() => hold.writing());
      const closing = s.app.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await readJson(await fetch(`${s.app.url}/healthz`)), command).toMatchObject({ name: 'depthchart', folder: await folderHash(s.dir), closing: true });

      const t = terminalFor();
      const upstreams = ['--openai-upstream', s.fake.openaiBase, '--anthropic-upstream', s.fake.anthropicBase];
      const report = join(await tmpDir(), 'report');
      const port = await closedPort();
      const running =
        command === 'start'
          ? startCommand(['--dir', s.dir, '--port', String(port), '--no-open', ...upstreams], t.io, s.dir, true, { uiDir: FIXTURE_UI_DIR })
          : main(['run', '--dir', s.dir, '--port', String(port), ...upstreams, '--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(report)}, process.env.OPENAI_BASE_URL)`], t.io);
      await waitFor(() => t.err.includes(WAITING), 5000);
      // nothing is taken while the old server still writes
      expect((await readInstance(s.dir))?.port, command).toBe(s.app.port);
      hold.letGo();
      await closing;
      if (command === 'start') {
        await waitFor(async () => (await readInstance(s.dir))?.port === port, 10_000);
        t.signals.emit('SIGTERM');
      }
      expect(await running, command).toBe(0);
      if (command === 'run') expect(await readFile(report, 'utf8')).toBe(`http://127.0.0.1:${port}/openai/v1`);
      expect(t.err.join('\n'), command).not.toContain('already running');
    } finally {
      hold.letGo();
      hold.restore();
    }
  }
}, 40_000);

it('start says it is saving recordings while it stops, and a second Ctrl+C stops it at once', async () => {
  const s = await stack();
  const dir = await tmpDir();
  const t = terminalFor();
  const port = await closedPort();
  const started = startCommand(
    ['--dir', dir, '--port', String(port), '--no-open', '--openai-upstream', s.fake.openaiBase, '--anthropic-upstream', s.fake.anthropicBase],
    t.io,
    dir,
    true,
    { uiDir: FIXTURE_UI_DIR },
  );
  await waitFor(async () => (await readInstance(dir))?.port === port, 5000);
  const hold = holdRecordings();
  try {
    await post(`http://127.0.0.1:${port}/openai/v1/chat/completions`, { model: 'fake-small', messages: [{ role: 'user', content: 'Hello' }] }, { authorization: 'Bearer app-key' });
    await waitFor(() => hold.writing());
    t.signals.emit('SIGINT');
    await waitFor(() => t.err.includes('Saving recordings before stopping… (press Ctrl+C again to stop now)'), 3000);
    t.signals.emit('SIGINT');
    const code = await Promise.race([started, new Promise((resolve) => setTimeout(() => resolve('still waiting'), 2000))]);
    expect(code).toBe(1);
  } finally {
    hold.letGo();
    hold.restore();
  }
  // the server's own close still finishes behind it
  await waitFor(() => !existsSync(lockFile(dir)), 15_000);
}, 30_000);

it('a server lets its lock go under the guard: a lock that has replaced it meanwhile is left alone', async () => {
  const dir = await tmpDir();
  const port = await closedPort();
  const first = await lockFolder(dir, port);
  // while a start holds the guard, a release waits rather than read and remove
  await writeFile(join(dir, GUARD_FILE), 'held');
  const releasing = first.release();
  await new Promise((resolve) => setTimeout(resolve, 100));
  // still there: the release waits for the guard
  expect(JSON.parse(await readFile(lockFile(dir), 'utf8'))).toMatchObject({ port });
  const replacement = JSON.stringify({ pid: process.pid, port: await closedPort(), startedAt: new Date().toISOString(), nonce: 'replacement', temporary: false });
  await writeFile(lockFile(dir), replacement);
  await rm(join(dir, GUARD_FILE));
  await releasing;
  expect(await readFile(lockFile(dir), 'utf8')).toBe(replacement);
});

it('/healthz answering with a redirect is another server, said at once', async () => {
  const dir = await tmpDir();
  const redirecting = await standIn((res) => {
    res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
    res.end();
  });
  const started = Date.now();
  expect(await probe(redirecting.port, (await folderHash(dir))!)).toBe('other');
  expect(Date.now() - started).toBeLessThan(1000);
});

it('a run marked running that names pid 1, or another user\'s process, is not still going', async () => {
  const run = {
    version: 1, id: '20261201T120000000Z-0000abcd', createdAt: new Date().toISOString(), groupId: 'g-1', groupName: 'support',
    callIds: [], targets: [], status: 'running', pid: 1, counts: { total: 0, ok: 0, error: 0, cannotReplay: 0, cancelled: 0 },
  } as const;
  expect(stillGoing(run as any)).toBe(false);
});

it('a lock or server.json that is a folder does not stop a start, and leftover .tmp- folders are swept', async () => {
  const dir = await tmpDir();
  await mkdir(join(lockFile(dir), 'inside'), { recursive: true });
  await writeFile(join(lockFile(dir), 'inside', 'file'), 'x');
  await mkdir(join(serverFile(dir), 'inside'), { recursive: true });
  const leftover = join(dir, '.depthchart', 'server.lock.tmp-0123abcd');
  await mkdir(join(leftover, 'inside'), { recursive: true });
  const old = new Date(Date.now() - 10 * 60_000);
  await utimes(leftover, old, old);
  const app = await server({ dir });
  expect((await readInstance(dir))?.port).toBe(app.port);
  expect(JSON.parse(await readFile(lockFile(dir), 'utf8'))).toMatchObject({ port: app.port });
  expect(existsSync(leftover)).toBe(false);
  expect((await readdir(join(dir, '.depthchart'))).filter((name) => name.includes('.tmp-'))).toEqual([]);
});

it('a start that fails after taking the folder lets it go, so the next one can start', async () => {
  const dir = await tmpDir();
  const taken = await server({ dir: await tmpDir() });
  await expect(server({ dir, port: taken.port })).rejects.toBeInstanceOf(PortInUseError);
  expect(existsSync(lockFile(dir))).toBe(false);
  await server({ dir });
});

/** A server whose /healthz answers for `dir` only after `delayMs`, as one with a busy event loop would; never when null. */
async function busyServer(dir: string, delayMs: number | null): Promise<string> {
  const folder = await folderHash(dir);
  const busy = await standIn((res) => {
    if (delayMs === null) return;
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name: 'depthchart', version: VERSION, folder }));
    }, delayMs);
  });
  const url = `http://127.0.0.1:${busy.port}`;
  await mkdir(join(dir, '.depthchart'), { recursive: true });
  await writeFile(serverFile(dir), JSON.stringify({ pid: process.pid, port: busy.port, url, version: VERSION, startedAt: new Date().toISOString(), temporary: false }));
  return url;
}

it('a server that is busy but answers within a few seconds is found; one that never answers is never used', async () => {
  const slow = await tmpDir();
  const url = await busyServer(slow, 1200);
  expect((await runningServer(slow))?.url).toBe(url);
  const refused = await server({ dir: slow }).catch((err: unknown) => err);
  expect(refused).toBeInstanceOf(AlreadyRunningError);
  expect((refused as Error).message).toBe(`A Depth Chart server is already running for this folder at ${url}.`);

  const silent = await tmpDir();
  await busyServer(silent, null);
  const out: string[] = [];
  const io = { out: (line: string) => void out.push(line), err: () => {}, ask: async () => '', env: {} };
  expect(await main(['status', '--json', '--dir', silent], io)).toBe(0);
  expect(JSON.parse(out.join('\n'))).toMatchObject({ running: false, url: null });
  const own = await server({ dir: silent });
  expect((await readInstance(silent))?.port).toBe(own.port);
}, 30_000);

it('a second server on the same folder rejects with AlreadyRunningError, and starts once the first has closed', async () => {
  const dir = await tmpDir();
  const first = await server({ dir });
  const error = await server({ dir }).then(
    () => null,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(AlreadyRunningError);
  expect((error as AlreadyRunningError).url).toBe(first.url);
  expect((error as Error).message).toContain(first.url);
  // the refused server left the first one's file alone
  expect((await readInstance(dir))?.port).toBe(first.port);

  await first.close();
  const second = await server({ dir });
  expect((await readInstance(dir))?.port).toBe(second.port);
});

it('a refused second server touches nothing in the folder, not even a run still in progress', async () => {
  const dir = await tmpDir();
  await server({ dir });
  const runId = '20261201T120000000Z-0000abcd';
  const run = {
    version: 1, id: runId, createdAt: '2026-12-01T12:00:00.000Z', groupId: 'g-1', groupName: 'support',
    callIds: [], targets: [], status: 'running', counts: { total: 0, ok: 0, error: 0, cannotReplay: 0, cancelled: 0 },
  };
  await mkdir(join(dir, '.depthchart/runs', runId), { recursive: true });
  await writeFile(join(dir, '.depthchart/runs', runId, 'run.json'), JSON.stringify(run));
  await expect(server({ dir })).rejects.toThrow(AlreadyRunningError);
  expect(JSON.parse(await readFile(join(dir, '.depthchart/runs', runId, 'run.json'), 'utf8')).status).toBe('running');
});

it('a stale server.json is replaced', async () => {
  for (const stale of [
    // the process is gone
    { pid: await deadPid(), port: await closedPort() },
    // this process is alive, but nothing answers on the port
    { pid: process.pid, port: await closedPort() },
  ]) {
    const dir = await tmpDir();
    await mkdir(join(dir, '.depthchart'), { recursive: true });
    await writeFile(
      serverFile(dir),
      JSON.stringify({ ...stale, url: `http://127.0.0.1:${stale.port}`, version: '0.1.0', startedAt: '2026-12-01T12:00:00.000Z' }),
    );
    const app = await server({ dir });
    expect(await readInstance(dir)).toMatchObject({ pid: process.pid, port: app.port, url: app.url, version: VERSION });
  }
});

it('a damaged server.json is replaced', async () => {
  for (const content of ['{"pid":', '[]', JSON.stringify({ pid: -1, port: 1, url: 'http://127.0.0.1:1', version: 'x', startedAt: 'x' })]) {
    const dir = await tmpDir();
    await mkdir(join(dir, '.depthchart'), { recursive: true });
    await writeFile(serverFile(dir), content);
    expect(await readInstance(dir)).toBeNull();
    const app = await server({ dir });
    expect((await readInstance(dir))?.port).toBe(app.port);
  }
});

it('isLive needs a live process and a Depth Chart serving this folder on that exact local address', async () => {
  const dir = await tmpDir();
  const folder = await folderHash(dir);
  const healthy = await standIn((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, name: 'depthchart', version: '9.9.9', folder }));
  });
  const other = await standIn((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, name: 'something-else', folder }));
  });
  // a Depth Chart from before /healthz named its folder
  const unnamed = await standIn((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, name: 'depthchart', version: '0.1.0' }));
  });
  const at = (port: number, url = `http://127.0.0.1:${port}`, pid = process.pid): InstanceFile => ({
    pid, port, url, version: '9.9.9', startedAt: '2026-12-01T12:00:00.000Z', temporary: false,
  });

  expect(await isLive(at(healthy.port), dir)).toBe(true);
  expect(healthy.hits).toEqual(['/healthz']);
  expect(await isLive(at(healthy.port), await tmpDir())).toBe(false);
  expect(await isLive(at(other.port), dir)).toBe(false);
  expect(await isLive(at(unnamed.port), dir)).toBe(false);
  expect(await isLive(at(healthy.port, undefined, await deadPid()), dir)).toBe(false);

  // the file is untrusted: only http://127.0.0.1:<its port> is ever asked
  healthy.hits.length = 0;
  for (const url of [
    `http://localhost:${healthy.port}`,
    `http://127.0.0.1:${healthy.port}/`,
    `http://127.0.0.1:${healthy.port}/x`,
    `https://127.0.0.1:${healthy.port}`,
    `http://127.0.0.1:${other.port}`,
    `http://user@127.0.0.1:${healthy.port}`,
  ]) {
    expect(await isLive(at(healthy.port, url), dir), url).toBe(false);
  }
  expect(healthy.hits).toEqual([]);
});

it('isLive gives up on a server that never answers within 500 ms', async () => {
  const silent = await standIn(() => {
    // never answers
  });
  const started = Date.now();
  expect(await isLive({ pid: process.pid, port: silent.port, url: `http://127.0.0.1:${silent.port}`, version: 'x', startedAt: 'x', temporary: false }, await tmpDir(), 500)).toBe(false);
  expect(Date.now() - started).toBeLessThan(2000);
  expect(silent.hits).toEqual(['/healthz']);
});
