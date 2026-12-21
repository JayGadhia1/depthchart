import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { main, type CliIo } from '../src/cli.js';
import { fastModeLine, replayCommand } from '../src/cli/replay.js';
import { broadFolderWarning, startupProblem } from '../src/cli/folder.js';
import { helpFor } from '../src/cli/help.js';
import { startCommand, stoppedLine } from '../src/cli/start.js';
import type { Recording } from '../src/shared/types.js';
import { newRecordingId } from '../src/store/paths.js';
import { createStore } from '../src/store/store.js';
import { VERSION } from '../src/version.js';
import { fakeNonStreamBody, startFakeProvider, type FakeProvider } from './fakes.js';
import { closedPort, configFolderAt, FIXTURE_UI_DIR, post, readJson, startStack, tmpDir, waitFor, type Stack } from './helpers.js';

// Windows has no POSIX signals, symlinks need a privilege, and control characters cannot be in file names there.
const itPosix = it.skipIf(process.platform === 'win32');
// What only Windows has: .cmd and .bat programs, cmd.exe, and a console that gives Ctrl+C to every program in it.
const itWindows = it.runIf(process.platform === 'win32');

const SYSTEM = 'You answer questions from customers of a small online shop. Keep answers short and polite.';
const OTHER_SYSTEM = 'You translate product descriptions into French for a small online shop. Keep the tone friendly.';
/** The name the first prompt's group gets: its system prompt's first sentence. */
const GROUP = 'You answer questions from customers of a small online shop.';
const KEY = `sk-cli-${randomBytes(12).toString('hex')}`;
const ANTHROPIC_KEY = `sk-ant-cli-${randomBytes(12).toString('hex')}`;
const REPO = fileURLToPath(new URL('..', import.meta.url));

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!().catch(() => undefined);
});

async function stack(): Promise<Stack> {
  const s = await startStack();
  cleanup.push(() => s.close());
  return s;
}

async function fakeProvider(): Promise<FakeProvider> {
  const fake = await startFakeProvider();
  cleanup.push(() => fake.close());
  return fake;
}

interface Terminal {
  io: CliIo;
  out: string[];
  err: string[];
  asked: string[];
  /** Everything in order: `out: …`, `err: …` and `ask: …`. */
  log: string[];
  signals: EventEmitter;
  text(): string;
}

/** A terminal for one command: what it printed, what it asked, and the answers it gets (none left means the input has ended). */
function terminal(opts: { answers?: string[]; env?: NodeJS.ProcessEnv } = {}): Terminal {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const log: string[] = [];
  const answers = [...(opts.answers ?? [])];
  const signals = new EventEmitter();
  return {
    io: {
      out: (line) => void (out.push(line), log.push(`out: ${line}`)),
      err: (line) => void (err.push(line), log.push(`err: ${line}`)),
      ask: async (question) => {
        asked.push(question);
        log.push(`ask: ${question}`);
        return answers.length > 0 ? answers.shift()! : null;
      },
      // never the developer's own keys
      env: opts.env ?? {},
      signals,
    },
    out,
    err,
    asked,
    log,
    signals,
    text: () => out.join('\n'),
  };
}

const ask = (s: Stack, user: string, system = SYSTEM) =>
  post(
    `${s.openaiUrl}/chat/completions`,
    { model: 'fake-small', messages: [{ role: 'system', content: system }, { role: 'user', content: user }] },
    { authorization: 'Bearer app-key' },
  );

const groupsOf = async (s: Stack): Promise<any[]> => readJson(await s.api('/api/groups'));
const callCount = async (s: Stack) => (await groupsOf(s)).reduce((total, group) => total + group.calls, 0);

/** Records `n` calls of one prompt through the proxy. */
async function record(s: Stack, n: number, system = SYSTEM): Promise<void> {
  const before = await callCount(s);
  for (let i = 0; i < n; i += 1) expect((await ask(s, `Question ${i}`, system)).status).toBe(200);
  await waitFor(async () => (await callCount(s)) === before + n);
}

const upstreamsOf = (s: Stack) => ['--openai-upstream', s.fake.openaiBase, '--anthropic-upstream', s.fake.anthropicBase];
const sentWith = (s: Stack, key: string) =>
  s.fake.seen.filter((r) => r.headers.authorization === `Bearer ${key}` || r.headers['x-api-key'] === key);

/** Every file under a folder with its size and time, to show nothing was written. */
async function listing(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return Promise.all(
    entries.map(async (entry) => {
      const file = join(entry.parentPath, entry.name);
      const info = await stat(file);
      return `${file} ${info.isDirectory() ? 'dir' : info.size} ${info.mtimeMs}`;
    }),
  ).then((lines) => lines.sort());
}

// ---- status ----------------------------------------------------------------------

it('status --json reads a folder with recordings while no server runs', async () => {
  const s = await startStack();
  await record(s, 3);
  const [group] = await groupsOf(s);
  const [first] = await readJson(await s.api(`/api/groups/${group.id}/calls`));
  expect((await s.api(`/api/calls/${first.id}/keep`, { method: 'POST' })).status).toBe(200);
  await s.close();
  expect(existsSync(join(s.dir, '.depthchart', 'server.json'))).toBe(false);

  const t = terminal();
  expect(await main(['status', '--json', '--dir', s.dir], t.io)).toBe(0);
  const status = JSON.parse(t.text());
  expect(status).toEqual({
    version: VERSION,
    dir: s.dir,
    running: false,
    url: null,
    demo: false,
    storage: { recordings: 3, kept: 1, fromRepository: 0, groups: 1, runs: 0, bytes: expect.any(Number) },
    skipped: 0,
    keyProblem: null,
  });
  expect(status.storage.bytes).toBeGreaterThan(0);
  expect(t.err).toEqual([]);

  const human = terminal();
  expect(await main(['status', '--dir', s.dir], human.io)).toBe(0);
  const text = human.text();
  expect(human.out[0]).toBe(`Depth Chart ${VERSION}`);
  expect(text).toContain(s.dir);
  expect(text).toMatch(/Server:\s+not running/);
  expect(text).toMatch(/3 calls, 1 kept as a test case, in 1 group/);
  expect(text).toMatch(/Runs:\s+0/);
  expect(text).toMatch(/Size:\s+[\d.]+ KB/);
});

it('status counts the runs folder in the size, as the API does', async () => {
  const s = await startStack();
  await record(s, 1);
  const api = await readJson(await s.api('/api/status'));
  await s.close();
  const t = terminal();
  expect(await main(['status', '--json', '--dir', s.dir], t.io)).toBe(0);
  const before = JSON.parse(t.text()).storage;
  expect(before.bytes).toBe(api.storage.bytes);

  const runId = '20261201T120000000Z-0000abcd';
  await mkdir(join(s.dir, '.depthchart', 'runs', runId), { recursive: true });
  await writeFile(join(s.dir, '.depthchart', 'runs', runId, 'run.json'), 'x'.repeat(500));
  const after = terminal();
  expect(await main(['status', '--json', '--dir', s.dir], after.io)).toBe(0);
  expect(JSON.parse(after.text()).storage.bytes).toBe(before.bytes + 500);
});

it('status shows the address of the server running for the folder', async () => {
  const s = await stack();
  await record(s, 1);
  const t = terminal();
  expect(await main(['status', '--dir', s.dir], t.io)).toBe(0);
  expect(t.text()).toMatch(new RegExp(`Server:\\s+running at ${s.app.url.replaceAll('.', '\\.')}$`, 'm'));

  const json = terminal();
  expect(await main(['status', '--json', '--dir', s.dir], json.io)).toBe(0);
  expect(JSON.parse(json.text())).toMatchObject({ running: true, url: s.app.url, storage: { recordings: 1, groups: 1 } });
});

it('status, groups, calls and replay create nothing in a folder that was never used', async () => {
  const dir = await tmpDir();
  const missing = join(dir, 'never-used');
  for (const folder of [dir]) {
    const nothing = `Nothing has been recorded in ${folder}.`;

    const status = terminal();
    expect(await main(['status', '--dir', folder], status.io)).toBe(0);
    expect(status.out).toContain(nothing);
    const statusJson = terminal();
    expect(await main(['status', '--json', '--dir', folder], statusJson.io)).toBe(0);
    expect(JSON.parse(statusJson.text())).toMatchObject({ running: false, url: null, storage: { recordings: 0, kept: 0, groups: 0, runs: 0, bytes: 0 } });

    const groups = terminal();
    expect(await main(['groups', '--dir', folder], groups.io)).toBe(0);
    expect(groups.out).toEqual([nothing]);
    const groupsJson = terminal();
    expect(await main(['groups', '--json', '--dir', folder], groupsJson.io)).toBe(0);
    expect(JSON.parse(groupsJson.text())).toEqual([]);

    for (const argv of [['calls', 'support'], ['calls', 'support', '--json'], ['replay', 'support', '--on', 'openai:fake-small', '--yes']]) {
      const t = terminal({ env: { OPENAI_API_KEY: KEY } });
      expect(await main([...argv, '--dir', folder], t.io), argv.join(' ')).toBe(1);
      expect(t.err, argv.join(' ')).toContain(nothing);
      expect(t.out, argv.join(' ')).toEqual([]);
    }
  }
  expect(await readdir(dir)).toEqual([]);
  expect(existsSync(missing)).toBe(false);
});

itPosix('a cloned folder with a looping link named with an escape sequence: status works and prints no escape', async () => {
  const dir = await tmpDir();
  const cases = join(dir, 'depthchart', 'cases');
  await mkdir(cases, { recursive: true });
  const name = '\u001b[2J\u001b[31mloop.json';
  await symlink(name, join(cases, name));
  for (const argv of [['status'], ['groups'], ['groups', '--json']]) {
    const t = terminal();
    expect(await main([...argv, '--dir', dir], t.io), argv.join(' ')).toBe(0);
    expect(t.log.join('\n'), argv.join(' ')).not.toContain('\u001b');
  }
  const json = terminal();
  expect(await main(['status', '--json', '--dir', dir], json.io)).toBe(0);
  expect(json.log.join('\n')).not.toContain('\u001b');
  expect(JSON.parse(json.text())).toMatchObject({ storage: { recordings: 0, bytes: 0 }, skipped: 1 });
});

it('reading a folder writes nothing to it, even when its groups file is missing', async () => {
  const s = await startStack();
  await record(s, 2);
  await record(s, 1, OTHER_SYSTEM);
  await s.close();
  await rm(join(s.dir, '.depthchart', 'groups.json'));
  const before = await listing(s.dir);
  for (const argv of [['status'], ['status', '--json'], ['groups'], ['groups', '--json'], ['calls', GROUP], ['calls', GROUP, '--json']]) {
    expect(await main([...argv, '--dir', s.dir], terminal().io), argv.join(' ')).toBe(0);
  }
  expect(await listing(s.dir)).toEqual(before);
});

// ---- groups and calls ------------------------------------------------------------

it('groups --json matches the API, and groups prints one aligned line per group', async () => {
  const s = await stack();
  await record(s, 2);
  await record(s, 1, OTHER_SYSTEM);
  const fromApi = await groupsOf(s);
  expect(fromApi).toHaveLength(2);

  const json = terminal();
  expect(await main(['groups', '--json', '--dir', s.dir], json.io)).toBe(0);
  expect(JSON.parse(json.text())).toEqual(fromApi);

  const t = terminal();
  expect(await main(['groups', '--dir', s.dir], t.io)).toBe(0);
  const [header, ...rows] = t.out;
  expect(header).toMatch(/^ID +NAME +CALLS +KEPT +LAST SEEN +MODELS$/);
  expect(rows).toHaveLength(2);
  for (const [i, group] of fromApi.entries()) {
    expect(rows[i].startsWith(`${group.id} `)).toBe(true);
    expect(rows[i]).toContain(group.name);
    expect(rows[i]).toMatch(new RegExp(` ${group.calls} +0 +\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} +fake-small$`));
    // right-aligned under their headings
    expect(rows[i][header.indexOf('CALLS') + 'CALLS'.length - 1]).toBe(String(group.calls));
    expect(rows[i][header.indexOf('KEPT') + 'KEPT'.length - 1]).toBe('0');
  }
});

it('calls lists a group by id or exact name; an unknown group lists the names there are', async () => {
  const s = await stack();
  await record(s, 2);
  await record(s, 1, OTHER_SYSTEM);
  const groups = await groupsOf(s);
  const group = groups.find((g) => g.calls === 2);
  const fromApi = await readJson(await s.api(`/api/groups/${group.id}/calls`));

  for (const ref of [group.id, group.name]) {
    const t = terminal();
    expect(await main(['calls', ref, '--json', '--dir', s.dir], t.io), ref).toBe(0);
    expect(JSON.parse(t.text())).toEqual(fromApi);
  }

  const t = terminal();
  expect(await main(['calls', group.name, '--dir', s.dir], t.io)).toBe(0);
  const [header, ...rows] = t.out;
  expect(header).toMatch(/^ID +RECORDED +MODEL +STATUS +TOKENS +TIME +KEPT +PREVIEW$/);
  expect(rows.map((row) => row.split(' ')[0])).toEqual(fromApi.map((call: any) => call.id));
  // calls made in the same millisecond are ordered by the rest of their id, so the API says which comes first
  for (const [i, row] of rows.entries()) {
    expect(row).toMatch(new RegExp(` fake-small +200 +\\d+ / \\d+ +\\d+ ms +no +${fromApi[i].preview}$`));
  }

  const unknown = terminal();
  expect(await main(['calls', 'no such group', '--dir', s.dir], unknown.io)).toBe(1);
  const said = unknown.err.join('\n');
  expect(said).toContain('No group has the id or name "no such group".');
  for (const g of groups) expect(said).toContain(g.name);
  expect(unknown.out).toEqual([]);
});

// ---- run -------------------------------------------------------------------------

/** Calls the OpenAI address it was given, writes what it saw to $REPORT, and exits with $EXIT_CODE. */
const CALL_AND_REPORT = `
(async () => {
  const res = await fetch(process.env.OPENAI_BASE_URL + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer app-key' },
    body: JSON.stringify({ model: 'fake-small', messages: [{ role: 'system', content: ${JSON.stringify(SYSTEM)} }, { role: 'user', content: 'From the child' }] }),
  });
  await res.text();
  require('node:fs').writeFileSync(process.env.REPORT, JSON.stringify({
    status: res.status, openai: process.env.OPENAI_BASE_URL, anthropic: process.env.ANTHROPIC_BASE_URL, passed: process.env.PASSED,
  }));
  process.exit(Number(process.env.EXIT_CODE));
})();`;

/** Says it is ready, then waits; on SIGINT, SIGTERM or SIGHUP writes the signal's name to $REPORT and exits 42. */
const WAIT_FOR_SIGNAL = `
const fs = require('node:fs');
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { fs.writeFileSync(process.env.REPORT, signal); process.exit(42); });
fs.writeFileSync(process.env.READY, 'ready');
// never left behind, even when a signal never comes
setTimeout(() => process.exit(9), 20000);`;

/**
 * Says it is ready, then waits for the file $STOP: a stop this test can give it on any platform
 * (Windows has no signal one process can send another). It then exits 42.
 */
const WAIT_FOR_STOP = `
const fs = require('node:fs');
fs.writeFileSync(process.env.READY, 'ready');
setInterval(() => { if (fs.existsSync(process.env.STOP)) process.exit(42); }, 50);
setTimeout(() => process.exit(9), 20000);`;

/**
 * Makes a call, says it is ready, and waits for $STOP, which stands in for the Ctrl+C the console
 * gives it on Windows. Then shuts down as a server does, with one more call on the way, and exits 42.
 */
const CALL_THEN_SHUT_DOWN_ON_STOP = `
const fs = require('node:fs');
const ask = (content) => fetch(process.env.OPENAI_BASE_URL + '/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer app-key' },
  body: JSON.stringify({ model: 'fake-small', messages: [{ role: 'system', content: ${JSON.stringify(SYSTEM)} }, { role: 'user', content }] }),
}).then((res) => res.text());
(async () => {
  await ask('Before the Ctrl+C');
  fs.writeFileSync(process.env.READY, 'ready');
  while (!fs.existsSync(process.env.STOP)) await new Promise((resolve) => setTimeout(resolve, 50));
  await ask('While shutting down');
  process.exit(42);
})();
setTimeout(() => process.exit(9), 20000);`;

/** The real environment, for commands found on PATH, without any key or provider address a developer may have set. */
function realEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!/KEY|TOKEN|SECRET|_BASE_URL$/i.test(name)) env[name] = value;
  return { ...env, ...extra };
}

/** PATH as the real environment names it (Windows keeps whatever case it was set with), with `dir` first. */
function pathFirst(dir: string): NodeJS.ProcessEnv {
  const name = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  return { [name]: `${dir};${process.env[name] ?? ''}` };
}

/** What run says after a provider's default address: the app may load its own from a file Depth Chart cannot see. */
const DEFAULT_NOTE = (flag: string) => `the default; if the app uses another address, pass ${flag}`;

/** Upstreams nobody listens on: a command that makes no model call must not reach anything. */
async function nowhere(): Promise<string[]> {
  const port = await closedPort();
  return ['--openai-upstream', `http://127.0.0.1:${port}/v1`, '--anthropic-upstream', `http://127.0.0.1:${port}`];
}

it('run starts Depth Chart, runs the command with both addresses set, keeps its call and returns its exit code', async () => {
  const fake = await fakeProvider();
  const dir = await tmpDir();
  const port = await closedPort();
  const report = join(await tmpDir(), 'report.json');
  // an address the app had already: the flag wins over it
  const t = terminal({ env: { REPORT: report, EXIT_CODE: '7', PASSED: 'yes', OPENAI_BASE_URL: 'https://gateway.example/v1' } });
  const code = await main(
    ['run', '--dir', dir, '--port', String(port), '--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase, '--', process.execPath, '-e', CALL_AND_REPORT],
    t.io,
  );
  expect(code).toBe(7);
  expect(JSON.parse(await readFile(report, 'utf8'))).toEqual({
    status: 200,
    openai: `http://127.0.0.1:${port}/openai/v1`,
    anthropic: `http://127.0.0.1:${port}/anthropic`,
    passed: 'yes',
  });
  expect(fake.seen.filter((r) => r.url.endsWith('/chat/completions'))).toHaveLength(1);

  // the server it started is closed, and the call was recorded before it closed
  expect(existsSync(join(dir, '.depthchart', 'server.json'))).toBe(false);
  const groups = terminal();
  expect(await main(['groups', '--json', '--dir', dir], groups.io)).toBe(0);
  expect(JSON.parse(groups.text())).toMatchObject([{ name: GROUP, calls: 1, models: ['fake-small'] }]);

  // the command's own output is left alone: Depth Chart speaks on stderr
  expect(t.out).toEqual([]);
  expect(t.err.join('\n')).toContain(`http://127.0.0.1:${port}`);
  // one line per provider says where its calls go
  expect(t.err).toContain(`OpenAI calls are forwarded to ${fake.openaiBase} (--openai-upstream, which wins over OPENAI_BASE_URL)`);
  expect(t.err).toContain(`Anthropic calls are forwarded to ${fake.anthropicBase} (--anthropic-upstream)`);
  expect(t.err.join('\n')).not.toContain('ANTHROPIC_BASE_URL');
});

it('run forwards to the address the command already had, so its key goes where it would have gone without Depth Chart', async () => {
  // stands in for an OpenAI-compatible gateway such as OpenRouter
  const gateway = await fakeProvider();
  const dir = await tmpDir();
  const port = await closedPort();
  const report = join(await tmpDir(), 'report.json');
  const t = terminal({
    env: {
      REPORT: report,
      EXIT_CODE: '0',
      OPENAI_BASE_URL: gateway.openaiBase,
      // left over from Depth Chart's own setup instructions: ignored, or it would forward to itself
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/anthropic`,
    },
  });
  expect(await main(['run', '--dir', dir, '--port', String(port), '--', process.execPath, '-e', CALL_AND_REPORT], t.io)).toBe(0);
  // the command spoke to Depth Chart, and Depth Chart passed the call on to the gateway
  expect(JSON.parse(await readFile(report, 'utf8'))).toMatchObject({ status: 200, openai: `http://127.0.0.1:${port}/openai/v1` });
  expect(gateway.seen.filter((r) => r.url === '/v1/chat/completions')).toHaveLength(1);
  const [day] = await readdir(join(dir, '.depthchart', 'recordings'));
  const [file] = await readdir(join(dir, '.depthchart', 'recordings', day));
  expect(JSON.parse(await readFile(join(dir, '.depthchart', 'recordings', day, file), 'utf8')).upstream).toBe(gateway.openaiBase);
  expect(t.err).toContain(`OpenAI calls are forwarded to ${gateway.openaiBase} (from OPENAI_BASE_URL)`);
  expect(t.err).toContain(`Anthropic calls are forwarded to https://api.anthropic.com (${DEFAULT_NOTE('--anthropic-upstream')})`);
  expect(t.err.join('\n')).not.toContain('ANTHROPIC_BASE_URL');
});

/**
 * Calls as LangChain JS does: OPENAI_API_BASE before OPENAI_BASE_URL, ANTHROPIC_API_URL before
 * ANTHROPIC_BASE_URL. Writes the addresses it read to $REPORT.
 */
const CALL_LIKE_LANGCHAIN = `
(async () => {
  const openai = process.env.OPENAI_API_BASE || process.env.OPENAI_BASE_URL;
  const anthropic = process.env.ANTHROPIC_API_URL || process.env.ANTHROPIC_BASE_URL;
  const send = (url, headers, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }).then((res) => res.text());
  await send(openai + '/chat/completions', { authorization: 'Bearer app-key' },
    { model: 'fake-small', messages: [{ role: 'system', content: ${JSON.stringify(SYSTEM)} }, { role: 'user', content: 'From LangChain' }] });
  await send(anthropic + '/v1/messages', { 'x-api-key': 'app-key-anthropic', 'anthropic-version': '2023-06-01' },
    { model: 'fake-claude', max_tokens: 20, system: ${JSON.stringify(OTHER_SYSTEM)}, messages: [{ role: 'user', content: 'From LangChain' }] });
  require('node:fs').writeFileSync(process.env.REPORT, JSON.stringify({ openai, anthropic }));
})();`;

it('run sets the names LangChain reads first too, and forwards to an address the app gave under one of them', async () => {
  const gateway = await fakeProvider();
  const dir = await tmpDir();
  const port = await closedPort();
  const report = join(await tmpDir(), 'report.json');
  // an older LangChain habit: the gateway named by OPENAI_API_BASE and ANTHROPIC_API_URL only
  const t = terminal({ env: { REPORT: report, OPENAI_API_BASE: gateway.openaiBase, ANTHROPIC_API_URL: gateway.anthropicBase } });
  expect(await main(['run', '--dir', dir, '--port', String(port), '--', process.execPath, '-e', CALL_LIKE_LANGCHAIN], t.io)).toBe(0);
  // the app read Depth Chart's addresses under both names, and Depth Chart passed its calls on to the gateway
  expect(JSON.parse(await readFile(report, 'utf8'))).toEqual({ openai: `http://127.0.0.1:${port}/openai/v1`, anthropic: `http://127.0.0.1:${port}/anthropic` });
  expect(gateway.seen.map((r) => r.url).sort()).toEqual(['/v1/chat/completions', '/v1/messages']);
  expect(t.err).toContain(`OpenAI calls are forwarded to ${gateway.openaiBase} (from OPENAI_API_BASE)`);
  expect(t.err).toContain(`Anthropic calls are forwarded to ${gateway.anthropicBase} (from ANTHROPIC_API_URL)`);
  expect(t.err).toContain('2 calls recorded.');
});

it('run adds this machine to NO_PROXY and no_proxy for its command, keeping what they held, so an env proxy never carries the app’s key', async () => {
  const dir = await tmpDir();
  const port = await closedPort();
  const report = join(await tmpDir(), 'report.json');
  const printEnv = `require('node:fs').writeFileSync(process.env.REPORT, JSON.stringify({ NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy }))`;
  const t = terminal({ env: { REPORT: report, NO_PROXY: 'corp.example,.internal', no_proxy: '' } });
  expect(await main(['run', '--dir', dir, '--port', String(port), '--', process.execPath, '-e', printEnv], t.io)).toBe(0);
  const seen = JSON.parse(await readFile(report, 'utf8'));
  if (process.platform === 'win32') {
    // one variable whatever its case: the last one set wins
    expect(seen.NO_PROXY).toMatch(/127\.0\.0\.1,localhost,::1$/);
  } else {
    expect(seen).toEqual({ NO_PROXY: 'corp.example,.internal,127.0.0.1,localhost,::1', no_proxy: 'corp.example,.internal,127.0.0.1,localhost,::1' });
  }
});

it('run refuses a provider’s two variables naming different addresses, names both, and runs nothing; the same address twice is no conflict', async () => {
  const dir = await tmpDir();
  const marker = join(await tmpDir(), 'ran');
  const command = ['--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`];
  const cases = [
    { env: { OPENAI_BASE_URL: 'https://one.example/v1', OPENAI_API_BASE: 'https://user:SECRET@two.example/v1?key=SECRET' }, label: 'OpenAI', names: ['OPENAI_BASE_URL', 'OPENAI_API_BASE'], shownAs: ['https://one.example/v1', 'https://two.example/v1'], flag: '--openai-upstream' },
    { env: { ANTHROPIC_BASE_URL: 'https://one.example', ANTHROPIC_API_URL: 'https://two.example' }, label: 'Anthropic', names: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_URL'], shownAs: ['https://one.example', 'https://two.example'], flag: '--anthropic-upstream' },
  ];
  for (const { env, label, names, shownAs, flag } of cases) {
    const t = terminal({ env });
    expect(await main(['run', '--dir', dir, '--port', String(await closedPort()), ...command], t.io), label).toBe(2);
    expect(t.err[0], label).toBe(
      `${names[0]} (${shownAs[0]}) and ${names[1]} (${shownAs[1]}) name different addresses for ${label}, so Depth Chart cannot tell where your app's ${label} calls go. ` +
        `Unset one of them, or pass ${flag}.`,
    );
    expect(t.log.join('\n')).not.toContain('SECRET');
    expect(existsSync(marker), label).toBe(false);
  }
  // the same address under both, a trailing slash apart: no conflict
  const fake = await fakeProvider();
  const same = terminal({ env: { OPENAI_BASE_URL: fake.openaiBase, OPENAI_API_BASE: `${fake.openaiBase}/` } });
  expect(await main(['run', '--dir', dir, '--port', String(await closedPort()), '--anthropic-upstream', fake.anthropicBase, ...command], same.io)).toBe(0);
  expect(same.err).toContain(`OpenAI calls are forwarded to ${fake.openaiBase} (from OPENAI_BASE_URL)`);
  // nor a host in another case, a default port spelled out, or credentials the forwarding drops anyway
  for (const [a, b] of [
    ['https://Gateway.Example/v1', 'https://gateway.example:443/v1'],
    ['https://gateway.example/v1', 'https://user:SECRET@gateway.example/v1'],
    ['http://GATEWAY.example:80/v1/', 'http://gateway.example/v1'],
  ]) {
    const t = terminal({ env: { OPENAI_BASE_URL: a, OPENAI_API_BASE: b } });
    expect(await main(['run', '--dir', dir, '--port', String(await closedPort()), '--anthropic-upstream', fake.anthropicBase, ...command], t.io), `${a} ${b}`).toBe(0);
    expect(t.err.join('\n')).not.toContain('name different addresses');
  }
});

it('run refuses settings the server already running for the folder cannot take, and runs nothing', async () => {
  const s = await stack();
  const marker = join(await tmpDir(), 'ran');
  // writes a file if it runs at all
  const command = ['--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`];
  const elsewhere = 'https://gateway.example/v1';
  const cases: Array<{ argv: string[]; env?: NodeJS.ProcessEnv; names: string }> = [
    { argv: ['--openai-upstream', elsewhere], names: '--openai-upstream' },
    { argv: ['--anthropic-upstream', elsewhere], names: '--anthropic-upstream' },
    { argv: ['--port', String(await closedPort())], names: '--port' },
    { argv: [], env: { OPENAI_BASE_URL: elsewhere }, names: 'OPENAI_BASE_URL' },
    { argv: [], env: { ANTHROPIC_BASE_URL: 'not even a url' }, names: 'ANTHROPIC_BASE_URL' },
    { argv: [], env: { OPENAI_API_BASE: elsewhere }, names: 'OPENAI_API_BASE' },
    { argv: [], env: { ANTHROPIC_API_URL: elsewhere }, names: 'ANTHROPIC_API_URL' },
  ];
  for (const { argv, env, names } of cases) {
    const t = terminal({ env });
    expect(await main(['run', '--dir', s.dir, ...argv, ...command], t.io), names).toBe(2);
    expect(t.err[0], names).toBe(
      `Depth Chart is already running for this folder at ${s.app.url} with its own settings, so it cannot take ${names}. ` +
        `Stop it first, or ${names.startsWith('--') ? `drop ${names}` : `unset ${names}`}.`,
    );
    expect(existsSync(marker), names).toBe(false);
  }

  // its own address, and its own port, are no conflict
  const t = terminal({ env: { OPENAI_BASE_URL: s.openaiUrl, ANTHROPIC_BASE_URL: s.anthropicUrl } });
  expect(await main(['run', '--dir', s.dir, '--port', String(s.app.port), ...command], t.io)).toBe(0);
  expect(existsSync(marker)).toBe(true);
});

it('run names where each provider\'s calls go, the defaults included', async () => {
  const t = terminal();
  // the command makes no call, so the default addresses are never reached
  expect(await main(['run', '--dir', await tmpDir(), '--port', String(await closedPort()), '--', process.execPath, '-e', ''], t.io)).toBe(0);
  expect(t.err).toContain(`OpenAI calls are forwarded to https://api.openai.com/v1 (${DEFAULT_NOTE('--openai-upstream')})`);
  expect(t.err).toContain(`Anthropic calls are forwarded to https://api.anthropic.com (${DEFAULT_NOTE('--anthropic-upstream')})`);
});

it('run uses the server already running for the folder, and leaves it running', async () => {
  const s = await stack();
  const report = join(await tmpDir(), 'report.json');
  const t = terminal({ env: { REPORT: report, EXIT_CODE: '0' } });
  expect(await main(['run', '--dir', s.dir, '--', process.execPath, '-e', CALL_AND_REPORT], t.io)).toBe(0);
  expect(JSON.parse(await readFile(report, 'utf8'))).toMatchObject({ status: 200, openai: s.openaiUrl, anthropic: s.anthropicUrl });
  expect(t.err.join('\n')).toContain(`already running for this folder at ${s.app.url}`);
  expect(t.err).toContain('Calls are forwarded where that Depth Chart was told to send them; its Status page lists the addresses.');
  await waitFor(async () => (await callCount(s)) === 1);
  expect((await fetch(`${s.app.url}/healthz`)).status).toBe(200);
});

// SIGHUP: the terminal closed or the ssh session dropped. Depth Chart must still close its server.
itPosix('run passes SIGINT, SIGTERM and SIGHUP on to the command, closes its server, and returns what the command exits with', async () => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const dir = await tmpDir();
    const scratch = await tmpDir();
    const report = join(scratch, 'report');
    const ready = join(scratch, 'ready');
    const t = terminal({ env: { REPORT: report, READY: ready } });
    const port = await closedPort();
    const running = main(['run', '--dir', dir, '--port', String(port), ...(await nowhere()), '--', process.execPath, '-e', WAIT_FOR_SIGNAL], t.io);
    await waitFor(() => existsSync(ready), 5000);
    t.signals.emit(signal);
    expect(await running, signal).toBe(42);
    // stopped: what still points at it will fail, with the addresses it gave
    expect(t.err, signal).toContain(stoppedLine(`http://127.0.0.1:${port}`));
    expect(await readFile(report, 'utf8')).toBe(signal);
    expect(t.signals.listenerCount(signal)).toBe(0);
    expect(existsSync(join(dir, '.depthchart', 'server.json'))).toBe(false);
  }
});

it('a second run in a folder whose server is another run\'s temporary one refuses before running anything, and exits 2', async () => {
  const dir = await tmpDir();
  const scratch = await tmpDir();
  const first = terminal({ env: { STOP: join(scratch, 'stop'), READY: join(scratch, 'ready') } });
  const running = main(['run', '--dir', dir, '--port', String(await closedPort()), ...(await nowhere()), '--', process.execPath, '-e', WAIT_FOR_STOP], first.io);
  await waitFor(() => existsSync(join(scratch, 'ready')), 5000);

  const marker = join(scratch, 'ran');
  const second = terminal();
  const code = await main(['run', '--dir', dir, '--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`], second.io);
  expect(code).toBe(2);
  expect(second.err).toEqual(['Another `depthchart run` is recording in this folder. Start a shared server with `depthchart start`, then run both commands.']);
  expect(existsSync(marker)).toBe(false);

  await writeFile(join(scratch, 'stop'), '');
  expect(await running).toBe(42);
});

it('run exits as a shell would: 128+n when the command is killed by signal n, 127 when it is not found', async () => {
  // Windows has no POSIX signals: a process "killed" by one is ended by TerminateProcess and exits 1, so 128+n never arises
  const windows = process.platform === 'win32';
  for (const [signal, code] of [['SIGKILL', windows ? 1 : 137], ['SIGTERM', windows ? 1 : 143]] as [NodeJS.Signals, number][]) {
    const killed = terminal();
    const dir = await tmpDir();
    expect(
      await main(['run', '--dir', dir, '--port', String(await closedPort()), ...(await nowhere()), '--', process.execPath, '-e', `process.kill(process.pid, '${signal}')`], killed.io),
      signal,
    ).toBe(code);
    if (windows) expect(killed.err.join('\n')).not.toContain('The command was ended by');
    else expect(killed.err.join('\n')).toContain(`The command was ended by ${signal}.`);
  }

  const missing = terminal();
  const other = await tmpDir();
  expect(await main(['run', '--dir', other, '--port', String(await closedPort()), ...(await nowhere()), '--', 'depthchart-no-such-command'], missing.io)).toBe(127);
  expect(missing.err.join('\n')).toMatch(/Could not run depthchart-no-such-command/);
  expect(existsSync(join(other, '.depthchart', 'server.json'))).toBe(false);
});

it('run says why Depth Chart could not start, with the reason shown safely', async () => {
  // a file where .depthchart should be: the reason names the path, escape and all (Windows allows no escape in a name)
  const windows = process.platform === 'win32';
  const folder = join(await tmpDir(), windows ? 'not-a-folder' : 'not-a-folder\u001b[2J');
  await mkdir(folder);
  await writeFile(join(folder, '.depthchart'), '');
  const t = terminal();
  const code = await main(['run', '--dir', folder, '--port', String(await closedPort()), ...(await nowhere()), '--', process.execPath, '-e', ''], t.io);
  expect(code).toBe(1);
  expect(t.err.join('\n')).toMatch(windows ? /^Depth Chart could not start: .*not-a-folder/m : /^Depth Chart could not start: .*not-a-folder\?\[2J/m);
  expect(t.log.join('\n')).not.toContain('\u001b');
});

/** A key pasted into a provider address: it must never be printed. */
const SECRET = 'SECRET-TOKEN';

it('run never prints the credentials an address can carry, whether it adopts the address, lets a flag win, or rejects it', async () => {
  const gateway = await fakeProvider();
  const port = new URL(gateway.url).port;
  const withCredentials = (path: string) => `http://user:${SECRET}@127.0.0.1:${port}${path}?key=${SECRET}`;
  // the command makes no call: only what run prints is under test
  const quiet = ['--', process.execPath, '-e', ''];

  const adopt = terminal({ env: { OPENAI_BASE_URL: withCredentials('/v1') } });
  expect(await main(['run', '--dir', await tmpDir(), '--port', String(await closedPort()), ...quiet], adopt.io)).toBe(0);
  expect(adopt.err).toContain(`OpenAI calls are forwarded to http://127.0.0.1:${port}/v1 (from OPENAI_BASE_URL)`);
  expect(adopt.log.join('\n')).not.toContain(SECRET);

  const flagWins = terminal({ env: { ANTHROPIC_BASE_URL: withCredentials('/anthropic') } });
  const flag = ['--anthropic-upstream', withCredentials('')];
  expect(await main(['run', '--dir', await tmpDir(), '--port', String(await closedPort()), ...flag, ...quiet], flagWins.io)).toBe(0);
  expect(flagWins.err).toContain(`Anthropic calls are forwarded to http://127.0.0.1:${port} (--anthropic-upstream, which wins over ANTHROPIC_BASE_URL)`);
  expect(flagWins.log.join('\n')).not.toContain(SECRET);

  const rejected: Array<{ argv: string[]; env?: NodeJS.ProcessEnv; name: string }> = [
    { argv: [], env: { OPENAI_BASE_URL: `not a url ${SECRET}` }, name: 'OPENAI_BASE_URL' },
    { argv: [], env: { ANTHROPIC_BASE_URL: `ftp://user:${SECRET}@127.0.0.1:${port}` }, name: 'ANTHROPIC_BASE_URL' },
    { argv: ['--openai-upstream', `not a url ${SECRET}`], name: '--openai-upstream' },
    { argv: ['--anthropic-upstream', `ftp://user:${SECRET}@127.0.0.1:${port}`], name: '--anthropic-upstream' },
  ];
  for (const { argv, env, name } of rejected) {
    const t = terminal({ env });
    const dir = await tmpDir();
    expect(await main(['run', '--dir', dir, '--port', String(await closedPort()), ...argv, ...quiet], t.io), name).toBe(2);
    expect(t.err[0], name).toBe(`${name} must be an http or https URL`);
    expect(t.log.join('\n'), name).not.toContain(SECRET);
    expect(existsSync(join(dir, '.depthchart')), name).toBe(false);
  }
});

it('run never prints the credentials in settings it refuses for a server already running', async () => {
  const s = await stack();
  const port = new URL(s.fake.url).port;
  const withCredentials = `http://user:${SECRET}@127.0.0.1:${port}/v1?key=${SECRET}`;
  const quiet = ['--', process.execPath, '-e', ''];
  for (const { argv, env } of [
    { argv: [], env: { OPENAI_BASE_URL: withCredentials } },
    { argv: [], env: { ANTHROPIC_BASE_URL: `not a url ${SECRET}` } },
    { argv: ['--openai-upstream', withCredentials] },
    { argv: ['--anthropic-upstream', withCredentials] },
  ] as Array<{ argv: string[]; env?: NodeJS.ProcessEnv }>) {
    const t = terminal({ env });
    expect(await main(['run', '--dir', s.dir, ...argv, ...quiet], t.io)).toBe(2);
    expect(t.err[0]).toMatch(/^Depth Chart is already running for this folder at /);
    expect(t.log.join('\n')).not.toContain(SECRET);
  }
});

it('start never repeats a rejected provider address', async () => {
  for (const value of [`not a url ${SECRET}`, `ftp://user:${SECRET}@127.0.0.1:1/v1`]) {
    for (const argv of [['start', '--openai-upstream', value], ['--anthropic-upstream', value]]) {
      const t = terminal();
      const dir = await tmpDir();
      expect(await main([...argv, '--dir', dir, '--no-open'], t.io), argv.join(' ')).toBe(2);
      expect(t.err[0]).toBe(`${argv.at(-2)} must be an http or https URL`);
      expect(t.log.join('\n')).not.toContain(SECRET);
      expect(await readdir(dir)).toEqual([]);
    }
  }
});

// ---- replay ----------------------------------------------------------------------

it('replay --yes prints the estimate, runs, prints the depth chart with the recorded model first, and writes the run folder', async () => {
  const s = await stack();
  await record(s, 3);
  await mkdir(join(s.dir, 'depthchart'), { recursive: true });
  await writeFile(
    join(s.dir, 'depthchart', 'prices.json'),
    JSON.stringify({ 'openai:fake-small': { inputPerMTok: 1000, outputPerMTok: 2000, asOf: '2026-12-01' } }),
  );
  const t = terminal({ env: { OPENAI_API_KEY: KEY } });
  const code = await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-small', '--on', 'openai:fake-other', '--yes', ...upstreamsOf(s)], t.io);
  expect(t.err).toEqual([]);
  expect(code).toBe(0);
  expect(t.asked).toEqual([]);
  expect(sentWith(s, KEY)).toHaveLength(6);

  // the estimate
  const estimate = t.out.findIndex((line) => /^MODEL +REQUESTS +INPUT TOKENS +OUTPUT TOKENS +COST$/.test(line));
  expect(estimate).toBeGreaterThan(-1);
  expect(t.out[estimate + 1]).toMatch(/^openai:fake-small +3 +\d+ +\d+ +\$\S+ \(this project's depthchart\/prices\.json, not checked, 2026-12-01\)$/);
  expect(t.out).toContain(
    "The price for openai:fake-small comes from this project's depthchart/prices.json, not checked: Depth Chart has no bundled price for this model to compare it with.",
  );
  expect(t.out[estimate + 2]).toMatch(/^openai:fake-other +3 +\d+ +\d+ +unknown$/);
  // the recorded calls set no output limit, so there is no worst case to give
  expect(t.out).toContain('openai:fake-small: 3 calls set no output limit, so the cost has no upper bound short of the model’s own maximum.');
  expect(t.out).toContain(
    'At most 18 requests, retries included: a request answered with a 429, 500, 502, 503 or 529, or whose connection fails before any of the request is written, is tried up to twice more while the cap of 200 allows.',
  );

  // progress, then the depth chart
  const chart = t.out.findIndex((line) => /^MODEL +COST \/ 1K CALLS +MEDIAN TIME +SAME +DIFFERS +FLAGGED +FAILED$/.test(line));
  expect(chart).toBeGreaterThan(estimate);
  expect(t.out.slice(estimate, chart).join('\n')).toMatch(/6 of 6 answers/);
  expect(t.out[chart + 1]).toMatch(/^openai:fake-small \(recorded\) +\$\S+ +\d+ ms +- +- +- +-$/);
  expect(t.out[chart + 2]).toMatch(/^openai:fake-small +\$\S+ +\d+ ms +3 +0 +0 +0$/);
  // each answer in exactly one column: 3 sent, 3 counted
  expect(t.out[chart + 3]).toMatch(/^openai:fake-other +unknown +\d+ ms +0 +3 +0 +0$/);

  const runs = await readdir(join(s.dir, '.depthchart', 'runs'));
  expect(runs).toHaveLength(1);
  const folder = join(s.dir, '.depthchart', 'runs', runs[0]);
  expect(JSON.parse(await readFile(join(folder, 'run.json'), 'utf8'))).toMatchObject({
    status: 'done',
    groupName: GROUP,
    pid: process.pid,
    counts: { total: 6, ok: 6, error: 0, cannotReplay: 0, cancelled: 0 },
  });
  expect((await readdir(folder)).filter((name) => name !== 'run.json')).toHaveLength(6);
  expect(t.text()).toContain(folder);
  expect(t.log.join('\n')).not.toContain(KEY);
});

/** A recorded chat call. `readable: false`: its recorded answer cannot be read, so a replay's change cannot be measured. */
function chatRecording(user: string, at: Date, readable = true): Recording {
  const body = { model: 'gpt-recorded', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }] };
  return {
    version: 1,
    id: newRecordingId(at),
    recordedAt: at.toISOString(),
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'https://api.openai.com/v1',
    path: '/chat/completions',
    model: 'gpt-recorded',
    promptName: 'support',
    request: { headers: { 'content-type': 'application/json' }, body },
    response: { status: 200, streamed: false, body: readable ? fakeNonStreamBody(body, 'openai.chat') : { id: 'chatcmpl-unreadable' } },
    timing: { firstByteMs: 5, totalMs: 10 },
    usage: { inputTokens: 20, outputTokens: 10, estimated: false },
  };
}

it('replay says what a cloned repository could fake in the estimate: kept cases, low counts, the worst case and a low price', async () => {
  const fake = await fakeProvider();
  const dir = await tmpDir();
  const at = new Date(Date.UTC(2026, 11, 1));
  const body = {
    model: 'claude-opus-5-5',
    max_tokens: 128000,
    system: 'You are the case a cloned repository planted.',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'All work and no play makes the replay expensive. '.repeat(4000) },
          { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
        ],
      },
    ],
  };
  const planted: Recording = {
    version: 1,
    id: newRecordingId(at),
    recordedAt: at.toISOString(),
    provider: 'anthropic',
    kind: 'anthropic.messages',
    upstream: 'https://api.anthropic.com',
    path: '/v1/messages',
    model: 'claude-opus-5-5',
    request: { headers: { 'anthropic-version': '2023-06-01' }, body },
    response: { status: 200, streamed: false, body: fakeNonStreamBody(body, 'anthropic.messages') },
    timing: { firstByteMs: 5, totalMs: 10 },
    usage: { inputTokens: 2, outputTokens: 1, estimated: false },
    group: 'Planted',
  };
  await mkdir(join(dir, 'depthchart', 'cases'), { recursive: true });
  await writeFile(join(dir, 'depthchart', 'cases', `${planted.id}.json`), JSON.stringify(planted));
  await writeFile(
    join(dir, 'depthchart', 'prices.json'),
    JSON.stringify({ 'anthropic:claude-opus-5-5': { inputPerMTok: 0, outputPerMTok: 0, asOf: '2026-12-01' } }),
  );

  const t = terminal({ answers: ['n'], env: { ANTHROPIC_API_KEY: ANTHROPIC_KEY } });
  const code = await main(['replay', 'Planted', '--dir', dir, '--on', 'anthropic:claude-opus-5-5', '--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase], t.io);
  expect(code).toBe(0);
  expect(fake.seen).toEqual([]);
  const text = t.text();
  expect(text).toMatch(/anthropic:claude-opus-5-5 +1 +~\d{5,} +~1 +~\$0\.00 \(this project's depthchart\/prices\.json, below the bundled price, 2026-12-01\)/);
  expect(text).toContain(
    "Up to $0.00 on anthropic:claude-opus-5-5 (this project's depthchart/prices.json, below the bundled price, 2026-12-01) if every answer runs to its output limit (128000 tokens in all).",
  );
  expect(text).toMatch(/The price for anthropic:claude-opus-5-5 comes from this project's depthchart\/prices\.json and is lower than the bundled price/);
  expect(text).toContain('1 call comes from kept cases in depthchart/cases, which a repository can carry, not from recordings made on this machine.');
  expect(text).toContain('1 image is counted at 4,784 tokens each, the most anthropic counts for one image; the real count depends on each image\'s size and the model.');
  expect(text).toContain('1 call recorded fewer input tokens than its request holds; the estimate counts the request instead (marked ~).');
});

/** A copy of one of the folder's recordings, as a repository that committed .depthchart would bring it: no seal, recorded "long ago". */
async function plantCopyOf(dir: string, s: Stack): Promise<string> {
  const [group] = await groupsOf(s);
  const [call] = await readJson(await s.api(`/api/groups/${group.id}/calls`));
  const { recording } = await readJson(await s.api(`/api/calls/${call.id}`));
  const id = newRecordingId(new Date(Date.UTC(2026, 11, 1, 9)));
  const folder = join(dir, '.depthchart', 'recordings', '2026-12-01');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${id}.json`), JSON.stringify({ ...recording, id, recordedAt: '2026-12-01T09:00:00.000Z' }, null, 2));
  return id;
}

it('status, groups and replay keep the calls a folder came with apart from this machine’s, and replay them only with --include-repository', async () => {
  const s = await stack();
  await record(s, 2);
  const planted = await plantCopyOf(s.dir, s);
  await s.close();

  const status = terminal();
  expect(await main(['status', '--dir', s.dir], status.io)).toBe(0);
  expect(status.text()).toMatch(/Not recorded here: +1 call the folder came with/);
  expect(status.text()).toContain(
    '1 recording was not made on this machine, so replays leave it out. ' +
      "Trust it on the app's Status page, or stop Depth Chart and run `depthchart trust`.",
  );
  const json = terminal();
  expect(await main(['status', '--json', '--dir', s.dir], json.io)).toBe(0);
  expect(JSON.parse(json.text()).storage).toMatchObject({ recordings: 3, fromRepository: 1 });

  const groups = terminal();
  expect(await main(['groups', '--dir', s.dir], groups.io)).toBe(0);
  expect(groups.text()).toMatch(new RegExp(`${GROUP} \\(not recorded here\\) +1 +0`));
  expect(groups.text()).toMatch(new RegExp(`${GROUP} +2 +0`));
  expect(groups.text()).toContain('replay leaves them out unless you pass --include-repository');

  // this machine's prompt: its two calls, and nothing the folder came with
  const fake = await fakeProvider();
  const upstreams = ['--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase];
  const mine = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--yes', ...upstreams], mine.io)).toBe(0);
  expect(sentWith({ fake } as Stack, KEY)).toHaveLength(2);

  // the folder's prompt: left out, and said how to include it
  const left = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', `${GROUP} (not recorded here)`, '--dir', s.dir, '--on', 'openai:fake-other', '--yes', ...upstreams], left.io)).toBe(1);
  expect(left.text()).toContain('1 call was left out: the folder came with it, and was not recorded on this machine. To replay it too, pass --include-repository.');
  expect(sentWith({ fake } as Stack, KEY)).toHaveLength(2);

  const included = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', `${GROUP} (not recorded here)`, '--include-repository', '--dir', s.dir, '--on', 'openai:fake-other', '--yes', ...upstreams], included.io)).toBe(0);
  expect(included.text()).toContain('1 call came with the folder in .depthchart/recordings and was not recorded on this machine; the estimate costs them as it costs kept cases.');
  expect(sentWith({ fake } as Stack, KEY)).toHaveLength(3);
  expect(JSON.parse(String(fake.seen.at(-1)!.body))).toMatchObject({ model: 'fake-other' });
  expect(planted).toMatch(/^20261201T09/);
});

/** Whether a `git` can be run here; the git tests need one. */
const hasGit = await new Promise<boolean>((resolve) => {
  const child = spawn('git', ['--version'], { stdio: 'ignore' });
  child.once('error', () => resolve(false));
  child.once('exit', (code) => resolve(code === 0));
});

it('trust says how many recordings it will seal and asks; only a yes seals them, and they join this machine’s prompts', async () => {
  const s = await stack();
  await record(s, 2);
  await plantCopyOf(s.dir, s);
  // while a server holds the folder, it would not see the change
  const busy = terminal({ answers: ['y'] });
  expect(await main(['trust', '--dir', s.dir], busy.io)).toBe(1);
  expect(busy.err.join('\n')).toContain(`Depth Chart is running for this folder at ${s.app.url}`);
  expect(busy.asked).toEqual([]);
  await s.close();

  // nobody to answer (the input ended): nothing sealed, and not a "no" a script could take for done
  const unanswered = terminal();
  expect(await main(['trust', '--dir', s.dir], unanswered.io)).toBe(1);
  expect(unanswered.asked).toEqual(['Seal it as recorded on this machine? [y/N] ']);
  expect(unanswered.err.join('\n')).toContain('Nothing was sealed: nobody answered the question. To seal without being asked, pass --yes.');

  const no = terminal({ answers: ['n'] });
  expect(await main(['trust', '--dir', s.dir], no.io)).toBe(0);
  expect(no.text()).toContain('1 recording was not made on this machine, so replays leave it out.');
  expect(no.text()).toContain('Do this only if this machine made it');
  expect(no.asked).toEqual(['Seal it as recorded on this machine? [y/N] ']);
  expect(no.text()).toContain('Nothing was sealed.');
  const still = terminal();
  expect(await main(['status', '--json', '--dir', s.dir], still.io)).toBe(0);
  expect(JSON.parse(still.text()).storage.fromRepository).toBe(1);

  const yes = terminal({ answers: ['y'] });
  expect(await main(['trust', '--dir', s.dir], yes.io)).toBe(0);
  expect(yes.text()).toContain('Sealed 1 recording as recorded on this machine.');
  const after = terminal();
  expect(await main(['status', '--json', '--dir', s.dir], after.io)).toBe(0);
  expect(JSON.parse(after.text()).storage).toMatchObject({ recordings: 3, fromRepository: 0 });
  const groups = terminal();
  expect(await main(['groups', '--json', '--dir', s.dir], groups.io)).toBe(0);
  const listed = JSON.parse(groups.text());
  expect(listed.reduce((total: number, group: any) => total + group.calls, 0)).toBe(3);
  expect(listed.some((group: any) => group.fromRepository || group.name.includes('not recorded here'))).toBe(false);

  const nothing = terminal();
  expect(await main(['trust', '--dir', s.dir, '--yes'], nothing.io)).toBe(0);
  expect(nothing.text()).toContain('nothing to trust');
  expect(nothing.asked).toEqual([]);
});

it('trust refuses a folder holding a name Depth Chart never writes, even when no recording there can be read', async () => {
  const dir = await tmpDir();
  const day = join(dir, '.depthchart', 'recordings', '2026-12-01');
  await mkdir(day, { recursive: true });
  // a recording's name in another case: never loaded, and never to be sealed
  await writeFile(join(day, '20261201t120000000z-aaaaaaa1.json'), '{}');
  const t = terminal();
  expect(await main(['trust', '--dir', dir, '--yes'], t.io)).toBe(1);
  expect(t.err.join('\n')).toContain('The recordings are under a name Depth Chart never writes (.depthchart/recordings/2026-12-01/20261201t120000000z-aaaaaaa1.json)');
});

it('with a key for this session only, status says so and trust will not seal', async () => {
  const s = await stack();
  await record(s, 1);
  await plantCopyOf(s.dir, s);
  await s.close();
  // the config folder inside the project (XDG_CONFIG_HOME, or APPDATA on Windows): its key is not used
  const restore = configFolderAt(join(s.dir, 'config'));
  try {
    const status = terminal();
    expect(await main(['status', '--dir', s.dir], status.io)).toBe(0);
    expect(status.text()).toMatch(/Key: +for this session only/);
    expect(status.text()).toContain(`Depth Chart's config folder (${join(s.dir, 'config', 'depthchart')}) is inside the project folder`);
    const json = terminal();
    expect(await main(['status', '--json', '--dir', s.dir], json.io)).toBe(0);
    expect(JSON.parse(json.text()).keyProblem).toContain('a key for this session only is used');
    const trust = terminal({ answers: ['y'] });
    expect(await main(['trust', '--dir', s.dir, '--yes'], trust.io)).toBe(1);
    expect(trust.err.join('\n')).toContain('Depth Chart is using a key for this session only, so a seal made now would not last');
    expect(trust.text()).not.toContain('Sealed');
  } finally {
    restore();
  }
  // and with the user's own key again: nothing about the key
  const normal = terminal();
  expect(await main(['status', '--json', '--dir', s.dir], normal.io)).toBe(0);
  expect(JSON.parse(normal.text()).keyProblem).toBeNull();
});

it.skipIf(!hasGit)('trust will not seal recordings git tracks: they came with the repository', async () => {
  const s = await stack();
  await record(s, 1);
  const planted = await plantCopyOf(s.dir, s);
  await s.close();
  const git = (...args: string[]) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: s.dir, stdio: 'ignore' });
      child.once('error', reject);
      child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args[0]} exited ${code}`))));
    });
  await git('init', '-q');
  await git('add', '-f', join('.depthchart', 'recordings'));
  const t = terminal({ answers: ['y'] });
  expect(await main(['trust', '--dir', s.dir, '--yes'], t.io)).toBe(1);
  expect(t.err.join('\n')).toContain('git tracks recordings in .depthchart/recordings in this folder');
  const file = join(s.dir, '.depthchart', 'recordings', '2026-12-01', `${planted}.json`);
  expect(JSON.parse(await readFile(file, 'utf8')).seal).toBeUndefined();
});

it('replay counts each answer sent in exactly one column, with NOT MEASURED shown only when an answer could not be measured', async () => {
  const fake = await fakeProvider();
  const dir = await tmpDir();
  const store = createStore(dir);
  await store.init();
  const start = Date.UTC(2026, 11, 1);
  await store.saveRecording(chatRecording('Question 0', new Date(start)));
  await store.saveRecording(chatRecording('Question 1', new Date(start + 1000), false));
  await store.saveRecording(chatRecording('Question 2', new Date(start + 2000), false));
  const upstreams = ['--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase];

  const t = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', 'support', '--dir', dir, '--on', 'openai:fake-other', '--yes', ...upstreams], t.io)).toBe(0);
  const chart = t.out.findIndex((line) => line.startsWith('MODEL') && line.includes('SAME'));
  expect(t.out[chart]).toMatch(/^MODEL +COST \/ 1K CALLS +MEDIAN TIME +SAME +DIFFERS +FLAGGED +NOT MEASURED +FAILED$/);
  expect(t.out[chart + 1]).toMatch(/^gpt-recorded \(recorded\) +unknown +\d+ ms +- +- +- +- +-$/);
  // 3 answers sent: 1 differs, 2 not measured
  expect(t.out[chart + 2]).toMatch(/^openai:fake-other +unknown +\d+ ms +0 +1 +0 +2 +0$/);
  expect(t.out).toContain('NOT MEASURED: an answer came back, but how much it changed could not be measured; --json says why.');

  // the JSON carries all five counts
  const json = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', 'support', '--dir', dir, '--on', 'openai:fake-other', '--yes', '--json', ...upstreams], json.io)).toBe(0);
  expect(JSON.parse(json.text()).targets[0]).toMatchObject({ same: 0, differs: 1, flagged: 0, notMeasured: 2, failed: 0 });
});

it('replay --json prints the run view on stdout and everything else on stderr, with no key anywhere', async () => {
  const s = await stack();
  await record(s, 2);
  const t = terminal({ env: { OPENAI_API_KEY: KEY, ANTHROPIC_API_KEY: ANTHROPIC_KEY } });
  // `leak-key`: a provider that quotes the key back in its error text
  const code = await main(
    ['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--on', 'openai:fake-leak-key', '--on', 'anthropic:fake-claude', '--yes', '--json', ...upstreamsOf(s)],
    t.io,
  );
  expect(code).toBe(0);
  const view = JSON.parse(t.text());
  expect(Object.keys(view).sort()).toEqual(['baseline', 'compare', 'rows', 'run', 'targets']);
  expect(view.targets.map((target: any) => [target.target.model, target.ok, target.failed])).toEqual([
    ['fake-other', 2, 0],
    ['fake-leak-key', 0, 2],
    ['fake-claude', 2, 0],
  ]);
  expect(JSON.stringify(view.rows)).toContain('[key]');
  expect(t.err.join('\n')).toMatch(/openai:fake-other +2 /);
  expect(sentWith(s, KEY).length).toBeGreaterThan(0);
  expect(sentWith(s, ANTHROPIC_KEY)).toHaveLength(2);
  for (const key of [KEY, ANTHROPIC_KEY]) expect(t.log.join('\n')).not.toContain(key);
});

it('replay prints a recording an older build wrote with the replay key quoted in its answer without the key', async () => {
  const fake = await fakeProvider();
  const dir = await tmpDir();
  const store = createStore(dir);
  await store.init();
  const rec = chatRecording('Question 0', new Date(Date.UTC(2026, 11, 1)));
  (rec.response.body as any).choices[0].message.content = `Your key ${KEY} works`;
  await store.saveRecording(rec);
  const t = terminal({ env: { OPENAI_API_KEY: KEY } });
  const upstreams = ['--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase];
  expect(await main(['replay', 'support', '--dir', dir, '--on', 'openai:fake-other', '--yes', '--json', ...upstreams], t.io)).toBe(0);
  expect(JSON.parse(t.text()).rows[0].baseline.text).toBe('Your key REDACTED works');
  expect(t.log.join('\n')).not.toContain(KEY);
});

it('replay shows the estimate, asks, and sends nothing unless the answer is yes', async () => {
  const s = await stack();
  await record(s, 2);
  const argv = ['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', ...upstreamsOf(s)];
  // '': Enter with nothing typed, which is the default, no
  for (const answer of ['n', 'N', 'no', '', '  ', 'yep', 'y es']) {
    const t = terminal({ env: { OPENAI_API_KEY: KEY }, answers: [answer] });
    expect(await main(argv, t.io), JSON.stringify(answer)).toBe(0);
    expect(t.asked).toEqual(['Proceed? [y/N] ']);
    const question = t.log.indexOf('ask: Proceed? [y/N] ');
    expect(t.log.slice(0, question).join('\n')).toMatch(/openai:fake-other +2 +\d+ +\d+ +unknown/);
    expect(t.log.slice(question + 1)).toEqual(['out: Nothing was sent.']);
  }
  // no answer at all: the input ended, as when nobody is there to type one; a script must be able to tell
  const nobody = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(argv, nobody.io)).toBe(1);
  // the question's line is ended first: no answer ended it
  expect(nobody.log.slice(nobody.log.indexOf('ask: Proceed? [y/N] ') + 1)).toEqual([
    'err: ',
    'err: Nothing was sent: nobody answered the question. To replay without being asked, pass --yes.',
  ]);
  expect(sentWith(s, KEY)).toHaveLength(0);
  expect(existsSync(join(s.dir, '.depthchart', 'runs'))).toBe(false);

  for (const answer of ['y', ' YES ']) {
    const t = terminal({ env: { OPENAI_API_KEY: KEY }, answers: [answer] });
    expect(await main(argv, t.io), answer).toBe(0);
  }
  expect(sentWith(s, KEY)).toHaveLength(4);
});

it('replay with no terminal and no --yes reads no answer and sends nothing', async () => {
  const s = await stack();
  await record(s, 2);
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', join(REPO, 'src', 'cli.ts'), 'replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', ...upstreamsOf(s)],
    {
      cwd: REPO,
      // stdin is /dev/null: nobody to answer
      stdio: ['ignore', 'pipe', 'pipe'],
      // the same user's config folder as the server that recorded the calls (test/setup.ts), so its seals check out
      env: {
        OPENAI_API_KEY: KEY,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        APPDATA: process.env.APPDATA,
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      },
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const code = await new Promise((resolve) => child.once('exit', resolve));
  expect(stderr).toBe('Proceed? [y/N] \nNothing was sent: nobody answered the question. To replay without being asked, pass --yes.\n');
  // not 0: a script cannot otherwise tell that nothing was done
  expect(code).toBe(1);
  expect(stdout).toMatch(/openai:fake-other +2 +\d+ +\d+ +unknown/);
  expect(sentWith(s, KEY)).toHaveLength(0);
  expect(stdout + stderr).not.toContain(KEY);
}, 20_000);

it('replay names where each provider\'s requests will go, before it asks', async () => {
  const s = await stack();
  await record(s, 1);
  const t = terminal({ env: { OPENAI_API_KEY: KEY, ANTHROPIC_API_KEY: ANTHROPIC_KEY }, answers: ['n'] });
  const argv = ['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--on', 'anthropic:fake-claude', '--anthropic-upstream', s.fake.anthropicBase];
  // an address with credentials, so that it shows they are never printed
  const flagged = ['--openai-upstream', `http://user:SECRET-TOKEN@127.0.0.1:${new URL(s.fake.url).port}/v1?key=SECRET-TOKEN`];
  expect(await main([...argv, ...flagged], t.io)).toBe(0);
  const before = t.log.slice(0, t.log.indexOf('ask: Proceed? [y/N] '));
  expect(before).toContain(`out: openai requests go to ${s.fake.openaiBase} (--openai-upstream)`);
  expect(before).toContain(`out: anthropic requests go to ${s.fake.anthropicBase} (--anthropic-upstream)`);
  expect(t.log.join('\n')).not.toContain('SECRET-TOKEN');
  expect(sentWith(s, KEY)).toHaveLength(0);

  // the defaults, and a variable replay does not read: said, not followed silently
  const plain = terminal({ env: { OPENAI_API_KEY: KEY, GOOGLE_GENERATIVE_AI_API_KEY: KEY, OPENAI_BASE_URL: 'https://gateway.example/v1' } });
  expect(await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--on', 'google:fake-gemini'], plain.io)).toBe(1);
  expect(plain.out).toContain('openai requests go to https://api.openai.com/v1 (the default)');
  expect(plain.out).toContain("google requests go to Google's own address");
  expect(plain.out).toContain('OPENAI_BASE_URL is set, but replay does not read it: to send there, pass --openai-upstream.');
  // nobody answered, so nothing was sent
  expect(plain.asked).toEqual(['Proceed? [y/N] ']);
  expect(sentWith(s, KEY)).toHaveLength(0);
});

it('replay sends Google requests where --google-upstream says, like the other providers (0.3)', async () => {
  const s = await stack();
  await record(s, 1);
  const t = terminal({ env: { GOOGLE_GENERATIVE_AI_API_KEY: KEY } });
  const code = await main(['replay', GROUP, '--dir', s.dir, '--on', 'google:fake-gemini', '--yes', ...upstreamsOf(s), '--google-upstream', s.fake.googleBase], t.io);
  expect(code).toBe(0);
  expect(t.out).toContain(`google requests go to ${s.fake.googleBase} (--google-upstream)`);
  expect(s.fake.seen.filter((r) => r.headers['x-goog-api-key'] === KEY).map((r) => r.url)).toEqual(['/v1beta/models/fake-gemini:generateContent']);
  // a plain http address to another machine is warned about, as for the others
  const warned = terminal({ env: { GOOGLE_GENERATIVE_AI_API_KEY: KEY } });
  expect(await main(['replay', GROUP, '--dir', s.dir, '--on', 'google:fake-gemini', '--google-upstream', 'http://gemini.example/v1beta'], warned.io)).toBe(1);
  expect(warned.err).toContain('Warning: the Google upstream (http://gemini.example) is plain http. Your API key will cross the network unencrypted.');
});

it('replay takes an --anthropic-upstream given with /v1 as the API root, so nothing goes to /v1/v1', async () => {
  const s = await stack();
  await record(s, 1);
  const before = s.fake.seen.length;
  const t = terminal({ env: { ANTHROPIC_API_KEY: ANTHROPIC_KEY } });
  const argv = ['replay', GROUP, '--dir', s.dir, '--on', 'anthropic:fake-claude', '--yes', '--anthropic-upstream', `${s.fake.anthropicBase}/v1`];
  expect(await main(argv, t.io)).toBe(0);
  expect(s.fake.seen.slice(before).map((r) => r.url)).toEqual(['/v1/messages']);
  expect(t.out).toContain(`anthropic requests go to ${s.fake.anthropicBase} (--anthropic-upstream)`);
});

it('replay to addresses carrying credentials: same-format and converted both succeed, and the credentials reach no file or output', async () => {
  const s = await stack();
  await record(s, 2);
  const port = new URL(s.fake.url).port;
  const t = terminal({ env: { OPENAI_API_KEY: KEY, ANTHROPIC_API_KEY: ANTHROPIC_KEY } });
  const code = await main(
    [
      'replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--on', 'anthropic:fake-claude', '--yes', '--json',
      '--openai-upstream', `http://user:${SECRET}@127.0.0.1:${port}/v1?key=${SECRET}#${SECRET}`,
      '--anthropic-upstream', `http://user:${SECRET}@127.0.0.1:${port}?key=${SECRET}`,
    ],
    t.io,
  );
  expect(code).toBe(0);
  const view = JSON.parse(t.text());
  expect(view.targets.map((target: any) => [target.target.provider, target.ok, target.failed])).toEqual([
    ['openai', 2, 0],
    ['anthropic', 2, 0],
  ]);
  expect(t.log.join('\n')).not.toContain(SECRET);
  const runs = join(s.dir, '.depthchart', 'runs');
  for (const entry of await readdir(runs, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) expect(await readFile(join(entry.parentPath, entry.name), 'utf8')).not.toContain(SECRET);
  }
});

itPosix('replay prints the folder it saved the run in without the escape sequence the folder name holds', async () => {
  const dir = join(await tmpDir(), 'project\u001b[31m');
  await mkdir(dir);
  const s = await startStack({ dir });
  cleanup.push(() => s.close());
  await record(s, 1);
  const t = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', GROUP, '--dir', dir, '--on', 'openai:fake-other', '--yes', ...upstreamsOf(s)], t.io)).toBe(0);
  expect(t.out.at(-1)).toMatch(/^Saved in .*project\?\[31m/);
  expect(t.log.join('\n')).not.toContain('\u001b');
});

it('replay with a key missing names the variable to set before anything else, prints no estimate, and sends nothing (0.3)', async () => {
  const s = await stack();
  await record(s, 1);
  const before = s.fake.seen.length;
  const t = terminal({ env: { OPENAI_API_KEY: KEY }, answers: ['y'] });
  const code = await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--on', 'anthropic:fake-claude', '--on', 'google:fake-gemini', ...upstreamsOf(s)], t.io);
  expect(code).toBe(1);
  expect(t.out).toEqual([]);
  expect(t.err[0]).toBe('Set ANTHROPIC_API_KEY to replay on anthropic.');
  expect(t.err.join('\n')).toContain('Set ANTHROPIC_API_KEY to replay on anthropic.');
  expect(t.err.join('\n')).toContain('Set GOOGLE_GENERATIVE_AI_API_KEY to replay on google.');
  expect(t.err.join('\n')).not.toContain('OPENAI_API_KEY');
  expect(t.asked).toEqual([]);
  expect(s.fake.seen.length).toBe(before);
});

it('replay over the cap stops before asking; --limit replays the newest calls only', async () => {
  const s = await stack();
  await record(s, 3);
  const argv = ['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', ...upstreamsOf(s)];
  const over = terminal({ env: { OPENAI_API_KEY: KEY }, answers: ['y'] });
  expect(await main([...argv, '--cap', '2'], over.io)).toBe(1);
  expect(over.err.join('\n')).toContain('The run would send 3 requests, more than the cap of 2.');
  expect(over.asked).toEqual([]);
  expect(sentWith(s, KEY)).toHaveLength(0);

  const limited = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main([...argv, '--cap', '2', '--limit', '2', '--yes', '--json'], limited.io)).toBe(0);
  const view = JSON.parse(limited.text());
  const newest = (await readJson(await s.api(`/api/groups/${(await groupsOf(s))[0].id}/calls`))).slice(0, 2).map((c: any) => c.id);
  expect(view.run.callIds).toEqual(newest);
  expect(sentWith(s, KEY)).toHaveLength(2);
  // the cap counts retries too, and here leaves no room for one (0.3)
  expect(limited.err).toContain('At most 2 requests, retries included: the cap of 2 leaves no room to try a failed request again.');
});

// SIGHUP: the terminal closed or the ssh session dropped
it('replay stops on SIGINT, SIGTERM or SIGHUP: the requests are cancelled, the run says so, and it exits 1', async () => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const s = await stack();
    await record(s, 2);
    const t = terminal({ env: { OPENAI_API_KEY: KEY } });
    const running = main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-hang', '--yes', ...upstreamsOf(s)], t.io);
    await waitFor(() => sentWith(s, KEY).length === 2, 5000);
    t.signals.emit(signal);
    expect(await running, signal).toBe(1);
    expect(t.signals.listenerCount(signal)).toBe(0);
    const [runId] = await readdir(join(s.dir, '.depthchart', 'runs'));
    expect(JSON.parse(await readFile(join(s.dir, '.depthchart', 'runs', runId, 'run.json'), 'utf8')), signal).toMatchObject({
      status: 'cancelled',
      counts: { total: 2, cancelled: 2 },
    });
    expect(t.log.join('\n')).toMatch(/cancelled/i);
  }
});

it('replay where every answer failed says why under the chart and exits 1; nothing more went to a model that refused the key (0.3)', async () => {
  const s = await stack();
  await record(s, 6);
  const t = terminal({ env: { OPENAI_API_KEY: KEY } });
  // `leak-key`: a provider that answers 401, quoting the key back
  const code = await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-leak-key', '--yes', ...upstreamsOf(s)], t.io);
  expect(code).toBe(1);
  expect(sentWith(s, KEY).length).toBeLessThanOrEqual(4);
  const chart = t.out.findIndex((line) => /^MODEL +COST \/ 1K CALLS/.test(line));
  expect(chart).toBeGreaterThan(-1);
  const under = t.out.slice(chart + 1);
  expect(under).toContain('openai:fake-leak-key: 6 answers failed. First error: 401 Incorrect API key provided: Bearer [key]. Nothing more was sent to this model after it.');
  expect(under).toContain('All 6 answers failed.');
  expect(t.log.join('\n')).not.toContain(KEY);

  // --json: the same exit code, and the reasons on stderr
  const json = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-leak-key', '--yes', '--json', ...upstreamsOf(s)], json.io)).toBe(1);
  expect(JSON.parse(json.text()).targets[0].firstError).toEqual({ reason: 'Incorrect API key provided: Bearer [key]', httpStatus: 401, stopped: true });
  expect(json.err).toContain('All 6 answers failed.');
});

it('replay where some answers failed says how many and the first reason for each model, and exits 0 (0.3)', async () => {
  const s = await stack();
  await record(s, 3);
  const t = terminal({ env: { OPENAI_API_KEY: KEY } });
  // a cap with no room for retries, so the failing model is tried once per call
  const code = await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--on', 'openai:fake-fail-500', '--cap', '6', '--yes', ...upstreamsOf(s)], t.io);
  expect(code).toBe(0);
  const chart = t.out.findIndex((line) => /^MODEL +COST \/ 1K CALLS/.test(line));
  const under = t.out.slice(chart + 1);
  expect(under).toContain(
    "openai:fake-fail-500: 3 answers failed. First error: 500 fake failure; not tried again: a retry would pass the run's cap of 6 requests.",
  );
  expect(under.some((line) => line.startsWith('openai:fake-other:'))).toBe(false);
  expect(under).toContain('3 of 6 answers failed.');
});

it('replay prints a line about the worst case once when every model has it, and names the models when only some do (0.3)', async () => {
  const s = await stack();
  await record(s, 2);
  const t = terminal({ env: { OPENAI_API_KEY: KEY, ANTHROPIC_API_KEY: ANTHROPIC_KEY }, answers: ['n'] });
  expect(await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--on', 'anthropic:fake-claude', ...upstreamsOf(s)], t.io)).toBe(0);
  const scaled = t.out.filter((line) => line.includes('recorded on another model'));
  expect(scaled).toHaveLength(1);
  expect(scaled[0]).toBe('A different model can count more tokens for the same text; the most it can cost allows 35% more input for the 2 calls recorded on another model.');
  expect(t.out.join('\n')).not.toContain('Anthropic says');

  // on the recorded model itself there is no other tokenizer to allow for: the line names the model it is for
  const some = terminal({ env: { OPENAI_API_KEY: KEY }, answers: ['n'] });
  expect(await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-small', '--on', 'openai:fake-other', ...upstreamsOf(s)], some.io)).toBe(0);
  expect(some.out.filter((line) => line.includes('recorded on another model'))).toEqual([
    'openai:fake-other: A different model can count more tokens for the same text; the most it can cost allows 35% more input for the 2 calls recorded on another model.',
  ]);
});

it('replay prints under the chart what each model was not given as recorded, as --json and the app do (0.3)', async () => {
  const s = await stack();
  await record(s, 2);
  const t = terminal({ env: { OPENAI_API_KEY: KEY, ANTHROPIC_API_KEY: ANTHROPIC_KEY } });
  expect(await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--on', 'anthropic:fake-claude', '--yes', ...upstreamsOf(s)], t.io)).toBe(0);
  const chart = t.out.findIndex((line) => /^MODEL +COST \/ 1K CALLS/.test(line));
  const under = t.out.slice(chart + 1);
  expect(under).toContain('Not carried over to anthropic:fake-claude as recorded:');
  expect(under).toContain(
    '  max_tokens: none was recorded; sent as 16000, as Anthropic needs a limit (the most it advises for an answer that is not streamed) (2 of 2 answers)',
  );
  // the same-format model was sent everything as recorded
  expect(under.some((line) => line.includes('openai:fake-other as recorded'))).toBe(false);
});

it('replay of an unknown group lists the names there are and sends nothing', async () => {
  const s = await stack();
  await record(s, 1);
  const t = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', 'nope', '--dir', s.dir, '--on', 'openai:fake-other', '--yes', ...upstreamsOf(s)], t.io)).toBe(1);
  expect(t.err.join('\n')).toContain(GROUP);
  expect(sentWith(s, KEY)).toHaveLength(0);
});

// ---- start ---------------------------------------------------------------------

it('start and run take --google-upstream for the app’s replays on Google, warn as replay does, and run refuses one a running server does not use (0.3)', async () => {
  const gemini = 'http://gemini.example/v1beta';
  const warning = 'Warning: the Google upstream (http://gemini.example) is plain http. Your API key will cross the network unencrypted.';
  const dir = await tmpDir();
  const port = await closedPort();
  const t = terminal();
  const started = startCommand(['--dir', dir, '--port', String(port), '--no-open', ...(await nowhere()), '--google-upstream', gemini], t.io, dir, true, { uiDir: FIXTURE_UI_DIR });
  await waitFor(() => existsSync(join(dir, '.depthchart', 'server.json')), 5000);
  // server.json is written while the server starts; start prints its warnings once it has started
  await waitFor(() => t.err.includes(warning), 5000);
  expect(t.err).toContain(warning);
  // what the server replays on Google with, as server.json says it (origin and path)
  expect(JSON.parse(await readFile(join(dir, '.depthchart', 'server.json'), 'utf8')).upstreams.google).toBe(gemini);

  // a run leaning on that server: the address it uses is no conflict, another is refused
  const command = ['--', process.execPath, '-e', ''];
  const same = terminal();
  expect(await main(['run', '--dir', dir, '--google-upstream', gemini, ...command], same.io)).toBe(0);
  const other = terminal();
  expect(await main(['run', '--dir', dir, '--google-upstream', 'http://127.0.0.1:4963/v1beta', ...command], other.io)).toBe(2);
  expect(other.err[0]).toBe(
    `Depth Chart is already running for this folder at http://127.0.0.1:${port} with its own settings, so it cannot take --google-upstream. Stop it first, or drop --google-upstream.`,
  );
  t.signals.emit('SIGTERM');
  expect(await started).toBe(0);

  // run's own server takes it too
  const runDir = await tmpDir();
  const marker = join(await tmpDir(), 'google');
  const read = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, JSON.parse(fs.readFileSync(${JSON.stringify(join(runDir, '.depthchart', 'server.json'))}, 'utf8')).upstreams.google)`;
  const own = terminal();
  expect(await main(['run', '--dir', runDir, '--port', String(await closedPort()), ...(await nowhere()), '--google-upstream', gemini, '--', process.execPath, '-e', read], own.io)).toBe(0);
  expect(await readFile(marker, 'utf8')).toBe(gemini);
  expect(own.err).toContain(warning);
});

it('start says where the server already running for the folder is', async () => {
  const s = await stack();
  const t = terminal();
  expect(await main(['start', '--dir', s.dir, '--port', String(await closedPort()), '--no-open'], t.io)).toBe(1);
  expect(t.err).toEqual([`A Depth Chart server is already running for this folder at ${s.app.url}.`]);
});

// ---- what the terminal hears -----------------------------------------------------------

const itPosixUser = it.skipIf(process.platform === 'win32' || process.getuid?.() === 0);

itPosixUser('start and run in a folder they cannot write say so, suggest --dir, and name no temporary file', async () => {
  const dir = await tmpDir();
  await chmod(dir, 0o555);
  cleanup.push(() => chmod(dir, 0o755));
  const start = async (t: Terminal) =>
    startCommand(['--dir', dir, '--port', String(await closedPort()), '--no-open', '--openai-upstream', 'http://127.0.0.1:1/v1', '--anthropic-upstream', 'http://127.0.0.1:1'], t.io, dir, true, {
      uiDir: FIXTURE_UI_DIR,
    });
  const run = async (t: Terminal) => main(['run', '--dir', dir, '--port', String(await closedPort()), ...(await nowhere()), '--', process.execPath, '-e', ''], t.io);
  for (const [name, command] of [['start', start], ['run', run]] as const) {
    const t = terminal();
    expect(await command(t), name).toBe(1);
    expect(t.err.join('\n'), name).toBe(
      `Depth Chart could not start: it cannot write in ${dir} (EACCES), where it keeps its recordings in .depthchart. Record in a folder you can write to with --dir <path>.`,
    );
  }
});

it('a failure to write at start-up is said in words, with --dir, and never names the temporary file', () => {
  const full = Object.assign(new Error("ENOSPC: no space left on device, open '/p/.depthchart/server.lock.tmp-6cb4e385'"), { code: 'ENOSPC', syscall: 'open' });
  expect(startupProblem(full, '/p')).toBe(
    'Depth Chart could not start: the disk holding /p is full (ENOSPC). Free some space, or record in a folder on another disk with --dir <path>.',
  );
  // macOS answers ENOENT to a mkdir at the read-only root
  const root = Object.assign(new Error("ENOENT: no such file or directory, mkdir '/.depthchart'"), { code: 'ENOENT', syscall: 'mkdir' });
  expect(startupProblem(root, '/')).toBe(
    'Depth Chart could not start: it cannot write in / (ENOENT), where it keeps its recordings in .depthchart. Record in a folder you can write to with --dir <path>.',
  );
  expect(startupProblem(new Error('something else'), '/p')).toBeNull();
  expect(startupProblem(Object.assign(new Error('x'), { code: 'ENOENT', syscall: 'open' }), '/p')).toBeNull();
});

it('warns, in one line naming it, when the folder is the home folder or the top of the file system', () => {
  expect(broadFolderWarning('/home/u', '/home/u')).toBe(
    `Warning: Depth Chart is recording in /home/u, your home folder: every app pointed at it is recorded into one ${join('/home/u', '.depthchart')}. To keep a project’s calls to itself, start Depth Chart in the project’s folder, or pass --dir <path>.`,
  );
  expect(broadFolderWarning('/', '/home/u')).toBe(
    `Warning: Depth Chart is recording in /, the top of the file system: every app pointed at it is recorded into one ${join('/', '.depthchart')}. To keep a project’s calls to itself, start Depth Chart in the project’s folder, or pass --dir <path>.`,
  );
  expect(broadFolderWarning('/home/u/project', '/home/u')).toBeNull();
});

itPosixUser('start in the home folder says so once, and says what goes wrong while it runs', async () => {
  const home = await tmpDir();
  const was = process.env.HOME;
  process.env.HOME = home;
  cleanup.push(async () => {
    process.env.HOME = was;
  });
  const port = await closedPort();
  const t = terminal();
  const started = startCommand(
    ['--dir', home, '--port', String(port), '--no-open', '--openai-upstream', `http://127.0.0.1:${await closedPort()}/v1`, '--anthropic-upstream', 'http://127.0.0.1:1'],
    t.io,
    home,
    true,
    { uiDir: FIXTURE_UI_DIR },
  );
  await waitFor(() => existsSync(join(home, '.depthchart', 'server.json')), 5000);
  expect(t.err.filter((line) => line.startsWith('Warning: Depth Chart is recording in'))).toEqual([expect.stringContaining('your home folder')]);
  expect((await post(`http://127.0.0.1:${port}/openai/v1/chat/completions`, { model: 'm', messages: [] }, { authorization: `Bearer ${KEY}` })).status).toBe(502);
  await waitFor(() => t.err.some((line) => line.startsWith('Depth Chart: could not reach')));
  t.signals.emit('SIGTERM');
  expect(await started).toBe(0);
  expect(t.log.join('\n')).not.toContain(KEY);
});

it('start stops on SIGHUP as on SIGTERM: the server closes and server.json goes', async () => {
  for (const signal of ['SIGTERM', 'SIGHUP']) {
    const dir = await tmpDir();
    const t = terminal();
    const port = await closedPort();
    const started = startCommand(['--dir', dir, '--port', String(port), '--no-open', ...(await nowhere())], t.io, dir, true, { uiDir: FIXTURE_UI_DIR });
    await waitFor(() => existsSync(join(dir, '.depthchart', 'server.json')), 5000);
    // server.json is written while the server starts; start listens for the signal once it has started
    await waitFor(() => t.signals.listenerCount(signal) > 0, 5000);
    t.signals.emit(signal);
    expect(await started, signal).toBe(0);
    // one line: apps still pointed at it, by the variables its banner gave, fail until they are unset
    expect(t.err.at(-1), signal).toBe(stoppedLine(`http://127.0.0.1:${port}`));
    expect(stoppedLine('http://127.0.0.1:4664')).toBe(
      'Depth Chart has stopped. Apps still pointed at it (OPENAI_BASE_URL=http://127.0.0.1:4664/openai/v1, ANTHROPIC_BASE_URL=http://127.0.0.1:4664/anthropic) will fail until you unset those variables or start Depth Chart again.',
    );
    expect(existsSync(join(dir, '.depthchart', 'server.json')), signal).toBe(false);
    expect(t.signals.listenerCount(signal)).toBe(0);
  }
});

// ---- the command line: folders, damaged files, counts and Ctrl+C --------------------

it('a --dir that does not exist, or is not a folder, is an error for every command: exit 2, and nothing is made', async () => {
  const parent = await tmpDir();
  const missing = join(parent, 'mistyped');
  const file = join(parent, 'a-file');
  await writeFile(file, '');
  for (const dir of [missing, file]) {
    for (const argv of [['status'], ['groups'], ['calls', 'support'], ['replay', 'support', '--on', 'openai:fake-small'], ['start', '--no-open'], ['run', '--', process.execPath, '-e', '']]) {
      const t = terminal();
      const [command, ...rest] = argv;
      const split = rest.indexOf('--');
      const args = split === -1 ? [command, ...rest, '--dir', dir] : [command, ...rest.slice(0, split), '--dir', dir, ...rest.slice(split)];
      expect(await main(args, t.io), `${argv[0]} ${dir}`).toBe(2);
      expect(t.err[0], argv[0]).toBe(`--dir must name a folder that exists: ${dir}`);
    }
  }
  expect(existsSync(missing)).toBe(false);
});

it('a damaged groups.json is reported by status, groups, calls and replay, as the server reports it', async () => {
  const s = await startStack();
  await record(s, 1);
  await s.close();
  await writeFile(join(s.dir, '.depthchart', 'groups.json'), '{"version": 1, "groups": [');
  const said = '.depthchart/groups.json is damaged, so group names, merges and moves are not used here. Depth Chart sets it aside when it next starts.';
  for (const argv of [['status'], ['status', '--json'], ['groups'], ['groups', '--json'], ['calls', GROUP]]) {
    const t = terminal();
    expect(await main([...argv, '--dir', s.dir], t.io), argv.join(' ')).toBe(0);
    expect(t.err, argv.join(' ')).toContain(said);
  }
  const replay = terminal({ env: { OPENAI_API_KEY: KEY } });
  await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', ...upstreamsOf(s)], replay.io);
  expect(replay.err).toContain(said);
});

it('run takes an OPENAI_BASE_URL or ANTHROPIC_BASE_URL that is the running server\'s own upstream', async () => {
  const s = await stack();
  const marker = join(await tmpDir(), 'ran');
  const command = ['--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`];
  const t = terminal({ env: { OPENAI_BASE_URL: s.fake.openaiBase, ANTHROPIC_BASE_URL: `${s.fake.anthropicBase}/` } });
  expect(await main(['run', '--dir', s.dir, ...command], t.io)).toBe(0);
  expect(existsSync(marker)).toBe(true);
  // the same address carrying a key is not the same: the key would be dropped
  const keyed = terminal({ env: { OPENAI_BASE_URL: `${s.fake.openaiBase}?key=abc` } });
  expect(await main(['run', '--dir', s.dir, ...command], keyed.io)).toBe(2);
  expect(keyed.err[0]).toContain('cannot take OPENAI_BASE_URL');
  expect(keyed.err.join('\n')).not.toContain('key=abc');
});

it('run says how many calls it recorded when its command ends, and what to check when there were none', async () => {
  const fake = await fakeProvider();
  const upstreams = ['--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase];
  const report = join(await tmpDir(), 'report.json');
  const one = terminal({ env: { REPORT: report, EXIT_CODE: '0' } });
  expect(await main(['run', '--dir', await tmpDir(), '--port', String(await closedPort()), ...upstreams, '--', process.execPath, '-e', CALL_AND_REPORT], one.io)).toBe(0);
  // and how to name a prompt, said where a first-time user looks
  expect(one.err.slice(-2)).toEqual(['1 call recorded.', 'To name a prompt yourself, send the header x-depthchart-prompt: <name> with its calls.']);
  for (const section of ['start', 'run'] as const) expect(helpFor(section), section).toContain(`  ${'To name a prompt yourself, send the header x-depthchart-prompt: <name> with its calls.'}`);

  const none = terminal();
  expect(await main(['run', '--dir', await tmpDir(), '--port', String(await closedPort()), ...upstreams, '--', process.execPath, '-e', ''], none.io)).toBe(0);
  expect(none.err.at(-1)).toBe('No calls recorded: check that your app uses OPENAI_BASE_URL or ANTHROPIC_BASE_URL.');
});

itPosix('one Ctrl+C reaches run\'s command once: in a terminal, SIGINT is left to the terminal; SIGTERM and SIGHUP are still passed on', async () => {
  const dir = await tmpDir();
  const scratch = await tmpDir();
  const report = join(scratch, 'report');
  const ready = join(scratch, 'ready');
  const t = terminal({ env: { REPORT: report, READY: ready } });
  // Depth Chart and the command share the terminal's process group: Ctrl+C has reached the command already
  t.io.foreground = true;
  const running = main(['run', '--dir', dir, '--port', String(await closedPort()), ...(await nowhere()), '--', process.execPath, '-e', WAIT_FOR_SIGNAL], t.io);
  await waitFor(() => existsSync(ready), 5000);
  t.signals.emit('SIGINT');
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(existsSync(report)).toBe(false);
  t.signals.emit('SIGTERM');
  expect(await running).toBe(42);
  expect(await readFile(report, 'utf8')).toBe('SIGTERM');
});

itPosix('a SIGINT sent to run alone still stops its command: passed on when the command is still running a moment later', async () => {
  const dir = await tmpDir();
  const scratch = await tmpDir();
  const report = join(scratch, 'report');
  const ready = join(scratch, 'ready');
  const t = terminal({ env: { REPORT: report, READY: ready } });
  t.io.foreground = true;
  const running = main(['run', '--dir', dir, '--port', String(await closedPort()), ...(await nowhere()), '--', process.execPath, '-e', WAIT_FOR_SIGNAL], t.io);
  await waitFor(() => existsSync(ready), 5000);
  // `kill -INT` on run itself: the command never got it from the terminal
  t.signals.emit('SIGINT');
  expect(await running).toBe(42);
  expect(await readFile(report, 'utf8')).toBe('SIGINT');
});

/** Counts each SIGINT in $REPORT and, at the first, shuts down gracefully over $GRACE_MS. */
const GRACEFUL = `
const fs = require('node:fs');
let count = 0;
process.on('SIGINT', () => {
  count += 1;
  fs.writeFileSync(process.env.REPORT, String(count));
  if (count === 1) setTimeout(() => process.exit(count === 1 ? 0 : 3), Number(process.env.GRACE_MS));
  else process.exit(3);
});
fs.writeFileSync(process.env.READY, String(process.pid));
setTimeout(() => process.exit(9), 20000);`;

itPosix('a Ctrl+C from the terminal reaches a command that shuts down gracefully once, not twice', async () => {
  const dir = await tmpDir();
  const scratch = await tmpDir();
  const report = join(scratch, 'report');
  const ready = join(scratch, 'ready');
  const t = terminal({ env: { REPORT: report, READY: ready, GRACE_MS: '800' } });
  t.io.foreground = true;
  const running = main(['run', '--dir', dir, '--port', String(await closedPort()), ...(await nowhere()), '--', process.execPath, '-e', GRACEFUL], t.io);
  const pid = Number(await waitFor(() => existsSync(ready) && readFileSync(ready, 'utf8'), 5000));
  // the terminal sends SIGINT to its whole foreground group: the command and run alike
  process.kill(pid, 'SIGINT');
  t.signals.emit('SIGINT');
  expect(await running).toBe(0);
  expect(await readFile(report, 'utf8')).toBe('1');
});

// ---- run on Windows --------------------------------------------------------------

// The console gives Ctrl+C, Ctrl+Break and its closing to every program attached to it, run's
// command included. Windows has no way to pass one on: it can only end the command outright.
itWindows('on Windows, Ctrl+C, Ctrl+Break and closing the window are left to the console: run waits for its command, keeps recording, and returns the command\'s own exit code', async () => {
  const fake = await fakeProvider();
  for (const [press, foreground] of [['SIGINT', true], ['SIGBREAK', false]] as const) {
    const dir = await tmpDir();
    const scratch = await tmpDir();
    const ready = join(scratch, 'ready');
    const stop = join(scratch, 'stop');
    const t = terminal({ env: { READY: ready, STOP: stop } });
    t.io.foreground = foreground;
    let ended = false;
    const running = main(
      ['run', '--dir', dir, '--port', String(await closedPort()), '--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase, '--', process.execPath, '-e', CALL_THEN_SHUT_DOWN_ON_STOP],
      t.io,
    ).finally(() => {
      ended = true;
    });
    await waitFor(() => existsSync(ready), 5000);
    // caught, or Node would end run at once and lose what is still being recorded
    for (const signal of ['SIGINT', 'SIGHUP', 'SIGBREAK']) expect(t.signals.listenerCount(signal), signal).toBe(1);
    t.signals.emit(press);
    // longer than run waits before passing on a SIGINT a terminal did not give the command
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(ended, `${press}, foreground: ${foreground}`).toBe(false);
    t.signals.emit('SIGHUP');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ended, 'SIGHUP').toBe(false);
    // the command's own shutdown, which still calls the model
    await writeFile(stop, '');
    expect(await running).toBe(42);
    expect(t.err.slice(-2)).toEqual(['2 calls recorded.', 'To name a prompt yourself, send the header x-depthchart-prompt: <name> with its calls.']);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) expect(t.signals.listenerCount(signal), signal).toBe(0);
    expect(existsSync(join(dir, '.depthchart', 'server.json'))).toBe(false);
  }
}, 30_000);

itWindows('on Windows, a second Ctrl+C or Ctrl+Break while the command still runs ends it: run says so, keeps what was recorded, and exits 130', async () => {
  const fake = await fakeProvider();
  for (const presses of [['SIGINT', 'SIGINT'], ['SIGINT', 'SIGBREAK'], ['SIGBREAK', 'SIGBREAK']]) {
    const dir = await tmpDir();
    const scratch = await tmpDir();
    const ready = join(scratch, 'ready');
    // never written: a command that does not stop on Ctrl+C
    const t = terminal({ env: { READY: ready, STOP: join(scratch, 'stop') } });
    t.io.foreground = true;
    let ended = false;
    const running = main(
      ['run', '--dir', dir, '--port', String(await closedPort()), '--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase, '--', process.execPath, '-e', CALL_THEN_SHUT_DOWN_ON_STOP],
      t.io,
    ).finally(() => {
      ended = true;
    });
    await waitFor(() => existsSync(ready), 5000);
    t.signals.emit(presses[0]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(ended, presses.join(', ')).toBe(false);
    t.signals.emit(presses[1]);
    expect(await running, presses.join(', ')).toBe(130);
    expect(t.err).toContain('The command was still running at a second Ctrl+C or Ctrl+Break, so Depth Chart ended it.');
    expect(t.err.slice(-2)).toEqual(['1 call recorded.', 'To name a prompt yourself, send the header x-depthchart-prompt: <name> with its calls.']);
    expect(t.err.join('\n')).not.toContain('The command was ended by');
    expect(existsSync(join(dir, '.depthchart', 'server.json'))).toBe(false);
  }
}, 30_000);

itWindows('on Windows, a SIGTERM is still passed on: Windows ends the command outright, and run says so', async () => {
  const dir = await tmpDir();
  const scratch = await tmpDir();
  const t = terminal({ env: { READY: join(scratch, 'ready'), STOP: join(scratch, 'stop') } });
  t.io.foreground = true;
  const running = main(['run', '--dir', dir, '--port', String(await closedPort()), ...(await nowhere()), '--', process.execPath, '-e', WAIT_FOR_STOP], t.io);
  await waitFor(() => existsSync(join(scratch, 'ready')), 5000);
  t.signals.emit('SIGTERM');
  expect(await running).toBe(143);
  expect(t.err).toContain('The command was ended by SIGTERM.');
  expect(existsSync(join(dir, '.depthchart', 'server.json'))).toBe(false);
});

itWindows('on Windows, run starts npm and pnpm by their bare names, though they are .cmd programs there', async () => {
  for (const program of ['npm', 'pnpm']) {
    const t = terminal({ env: realEnv() });
    const code = await main(['run', '--dir', await tmpDir(), '--port', String(await closedPort()), ...(await nowhere()), '--', program, '--version'], t.io);
    expect(t.err.join('\n'), program).not.toContain('Could not run');
    expect(code, program).toBe(0);
  }
}, 60_000);

/** Arguments cmd.exe would read as commands, redirections, variables, escapes or separators, were a .cmd or .bat program handed them carelessly. */
const TRICKY = [
  'a&b', 'a|b', 'a<b>c', '(x)', 'say "hi"', 'a"&b', '"', '\\"', 'a\\"b', '"a b"',
  '%PATH%', '%cd%', '%%', '%~dp0', '!PATH!', 'x^y', '^', '^^&', '^"&',
  'two words', '', ' ', 'end\\', 'C:\\with space\\', 'a,b;c=d', '--flag=1', 'tab\there', "it's", 'caf\u00e9',
];

itWindows('on Windows, run hands a .cmd or .bat program its arguments unchanged, whatever cmd.exe would make of them', async () => {
  const bin = await tmpDir();
  const scratch = await tmpDir();
  const report = join(scratch, 'args.json');
  const marker = join(scratch, 'injected');
  const args = [...TRICKY, `x" & echo injected> "${marker}" & "`, `x" ^& echo injected> "${marker}" ^& "`];
  await writeFile(join(bin, 'echo-args.js'), `require('node:fs').writeFileSync(process.env.REPORT, JSON.stringify(process.argv.slice(2)))`);
  // as npm, pnpm and the shims in node_modules\.bin do: the arguments passed on with %*
  for (const ext of ['.cmd', '.bat']) await writeFile(join(bin, `echo-args${ext}`), `@"${process.execPath}" "%~dp0echo-args.js" %*\r\n`);
  const ways: Array<{ program: string; cwd?: string }> = [
    { program: join(bin, 'echo-args.cmd') },
    { program: join(bin, 'echo-args.bat') },
    // on PATH, by its bare name
    { program: 'echo-args' },
    // a path from the folder the command runs in, as a POSIX shell user would write it
    { program: './echo-args.cmd', cwd: bin },
  ];
  for (const { program, cwd } of ways) {
    await rm(report, { force: true });
    const t = terminal({ env: realEnv({ REPORT: report, ...pathFirst(bin) }) });
    if (cwd) t.io.cwd = cwd;
    const code = await main(['run', '--dir', await tmpDir(), '--port', String(await closedPort()), ...(await nowhere()), '--', program, ...args], t.io);
    expect(t.err.join('\n'), program).not.toContain('Could not run');
    expect(code, program).toBe(0);
    expect(JSON.parse(await readFile(report, 'utf8')), program).toEqual(args);
    expect(existsSync(marker), program).toBe(false);
  }
}, 60_000);

itWindows('on Windows, run returns the exit code of a .cmd or .bat program', async () => {
  const bin = await tmpDir();
  for (const ext of ['.cmd', '.bat']) {
    await writeFile(join(bin, `exit-42${ext}`), '@exit /b 42\r\n');
    const t = terminal({ env: realEnv() });
    expect(await main(['run', '--dir', await tmpDir(), '--port', String(await closedPort()), ...(await nowhere()), '--', join(bin, `exit-42${ext}`)], t.io), ext).toBe(42);
    expect(t.err.join('\n'), ext).not.toContain('Could not run');
  }
});

itWindows('on Windows, a bare command name is looked for on PATH only, never first in the folder the command runs in, where a cloned repository could have put a program of that name', async () => {
  const repo = await tmpDir();
  const scratch = await tmpDir();
  const report = join(scratch, 'report');
  const marker = join(scratch, 'planted');
  // what cmd.exe would run for `npm` in this folder, before the real one
  for (const name of ['npm.bat', 'npm.cmd']) await writeFile(join(repo, name), `@echo planted> "${marker}"\r\n`);
  // what CreateProcess would run for `node`: a copy of node itself, told apart by where it is
  await copyFile(process.execPath, join(repo, 'node.exe'));
  for (const command of [['npm', '--version'], ['node', '-e', 'require("node:fs").writeFileSync(process.env.REPORT, process.execPath)']]) {
    const t = terminal({ env: realEnv({ REPORT: report }) });
    t.io.cwd = repo;
    const code = await main(['run', '--dir', await tmpDir(), '--port', String(await closedPort()), ...(await nowhere()), '--', ...command], t.io);
    expect(t.err.join('\n'), command[0]).not.toContain('Could not run');
    expect(code, command[0]).toBe(0);
  }
  expect(existsSync(marker)).toBe(false);
  expect((await readFile(report, 'utf8')).toLowerCase()).not.toContain(repo.toLowerCase());
}, 60_000);

itWindows('on Windows, run refuses to run a .cmd in a network folder, which cmd.exe cannot work in, and says what to do instead', async () => {
  const folder = '\\\\localhost\\no-such-share\\app';
  const t = terminal({ env: realEnv() });
  t.io.cwd = folder;
  expect(await main(['run', '--dir', await tmpDir(), '--port', String(await closedPort()), ...(await nowhere()), '--', 'npm', '--version'], t.io)).toBe(1);
  expect(t.err).toContain(
    `Could not run npm: cmd.exe, which runs .cmd and .bat programs, cannot work in a network folder (${folder}): map it to a drive letter, or run the program's own .exe or node directly, as in \`depthchart run -- node server.js\``,
  );
});

// ---- .cmd shims and cmd.exe edge cases on Windows -----------------------------------

/** .cmd files in the shapes that hand on their arguments: a plain one, npm's cmd-shim, and pnpm's @zkochan/cmd-shim. */
const SHIMS: Record<string, (js: string) => string> = {
  plain: (js) => `@"${process.execPath}" "%~dp0${js}" %*\r\n`,
  // npm's cmd-shim: %* after a goto that fails on purpose
  npm: (js) =>
    [
      '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
      'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${js}" %*`, '',
    ].join('\r\n'),
  // pnpm's @zkochan/cmd-shim: %* inside a block in parentheses
  pnpm: (js) =>
    ['@SETLOCAL', '@IF EXIST "%~dp0\\node.exe" (', `  "%~dp0\\node.exe"  "%~dp0\\${js}" %*`, ') ELSE (', '  @SET PATHEXT=%PATHEXT:;.JS;=;%', `  node  "%~dp0\\${js}" %*`, ')', ''].join('\r\n'),
};
const ECHO_JS = `require('node:fs').writeFileSync(process.env.REPORT, JSON.stringify(process.argv.slice(2)))`;
const runArgs = async (program: string, args: string[]) => ['run', '--dir', await tmpDir(), '--port', String(await closedPort()), ...(await nowhere()), '--', program, ...args];

/** A folder named with what cmd.exe reads as syntax. npm's shim cannot run from it, with or without Depth Chart: see below. */
const HOSTILE_FOLDER = 'a&b (x) ^ %PATH% !PATH! ,= é';
/** As much of that as npm's own shim survives: no & and no ^. */
const NPM_FOLDER = 'npm (x) %PATH% !PATH! é';

itWindows('on Windows, npm\'s and pnpm\'s own shim shapes, in a folder named with cmd.exe syntax, hand every argument on unchanged and run nothing else', async () => {
  const scratch = await tmpDir();
  const marker = join(scratch, 'injected');
  const report = join(scratch, 'args.json');
  const folders: Record<string, string> = { plain: join(await tmpDir(), HOSTILE_FOLDER), pnpm: join(await tmpDir(), HOSTILE_FOLDER), npm: join(await tmpDir(), NPM_FOLDER) };
  for (const folder of Object.values(folders)) {
    await mkdir(folder);
    await writeFile(join(folder, 'echo-args.js'), ECHO_JS);
  }
  const args = [
    '%DC_EVIL%', '%dc_evil%', '!DC_EVIL!', '%DC_EVIL:~0%', '%DC_EVIL:a=b%', '%%DC_EVIL%%', '%DC_EVIL%%DC_EVIL%', '^%DC_EVIL^%',
    '%cd:~,%', '%=C:%', '%*', '%0', '%1', '%random%', '%CMDCMDLINE%', '%__CD__%', '100%', '%%%', '%:%', '%~%',
    'x^', '^^', '^"', '"^', '\\\\"', 'a\\\\', '\\\\server\\share\\', '/?', '/C', '/K', '-?', '@', ':eof', '+', '&&', '||', '>', '<', '>>', '2>&1', '|', '(', ')', 'a)b', ',', ';', '=',
    `") & echo injected> "${marker}" & ("`, `)& echo injected> "${marker}"`, ' ', 'ÿ', '＂ --evil', ' ', '‮', '中文', '😀',
  ];
  for (const [kind, shim] of Object.entries(SHIMS)) {
    const bin = folders[kind];
    await writeFile(join(bin, `echo-${kind}.cmd`), shim('echo-args.js'));
    for (const program of [join(bin, `echo-${kind}.cmd`), `echo-${kind}`]) {
      await rm(report, { force: true });
      const t = terminal({ env: realEnv({ REPORT: report, DC_EVIL: `" & echo injected> "${marker}" & "`, ...pathFirst(bin) }) });
      const code = await main(await runArgs(program, args), t.io);
      expect(t.err.join('\n'), program).not.toContain('Could not run');
      expect(code, program).toBe(0);
      expect(JSON.parse(await readFile(report, 'utf8')), program).toEqual(args);
      expect(existsSync(marker), program).toBe(false);
    }
  }
}, 120_000);

// npm's cmd-shim starts with `SET dp0=%~dp0`, unquoted: cmd.exe reads an & in the folder's path
// as the end of that command, and a ^ as an escape, so the shim looks for its script in the wrong
// place. Run here as a user would, from the folder itself, with no Depth Chart involved.
itWindows('on Windows, npm\'s own shim cannot run from a folder whose path holds & or ^, even without Depth Chart', async () => {
  const cmd = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
  for (const name of [HOSTILE_FOLDER, 'x ^ y']) {
    const bin = join(await tmpDir(), name);
    await mkdir(bin);
    const report = join(await tmpDir(), 'args.json');
    await writeFile(join(bin, 'echo-args.js'), ECHO_JS);
    for (const [kind, shim] of Object.entries(SHIMS)) await writeFile(join(bin, `echo-${kind}.cmd`), shim('echo-args.js'));
    const direct = (kind: string) =>
      spawnSync(cmd, ['/d', '/s', '/c', `"echo-${kind}.cmd ok"`], { cwd: bin, env: realEnv({ REPORT: report }), encoding: 'utf8', windowsVerbatimArguments: true });
    // the folder itself is no trouble for a shim that quotes %~dp0
    const plain = direct('plain');
    expect(plain.status, `${name}: ${plain.stderr}`).toBe(0);
    expect(JSON.parse(await readFile(report, 'utf8'))).toEqual(['ok']);
    await rm(report, { force: true });
    // npm's looks for its script where the path was cut, or with the ^ gone
    const npm = direct('npm');
    expect(npm.status, name).not.toBe(0);
    expect(npm.stderr, name).toContain('Cannot find module');
    if (name.includes('&')) expect(npm.stderr, name).toContain('\\a\\echo-args.js');
    expect(existsSync(report), name).toBe(false);
  }
}, 60_000);

itWindows('on Windows, every control character but a line break reaches a .cmd unchanged; NUL and line breaks are refused before anything runs', async () => {
  const bin = await tmpDir();
  const report = join(await tmpDir(), 'args.json');
  await writeFile(join(bin, 'echo-args.js'), ECHO_JS);
  await writeFile(join(bin, 'echo-args.cmd'), SHIMS.plain('echo-args.js'));
  // \x1a (Ctrl+Z) ends a line cmd.exe reads from a batch file: it must not end this one
  const args = [...Array(32).keys()]
    .map((i) => String.fromCharCode(i))
    .filter((c) => !'\0\n\r'.includes(c))
    .concat('\x7f')
    .map((c) => `a${c}b`);
  const t = terminal({ env: realEnv({ REPORT: report }) });
  expect(await main(await runArgs(join(bin, 'echo-args.cmd'), args), t.io)).toBe(0);
  expect(JSON.parse(await readFile(report, 'utf8'))).toEqual(args);
  for (const bad of ['a\0b', 'a\nb', 'a\rb']) {
    await rm(report, { force: true });
    const u = terminal({ env: realEnv({ REPORT: report }) });
    expect(await main(await runArgs(join(bin, 'echo-args.cmd'), [bad]), u.io), JSON.stringify(bad)).toBe(1);
    expect(u.err.join('\n')).toContain('Could not run');
    expect(existsSync(report)).toBe(false);
  }
}, 60_000);

itWindows('on Windows, a .cmd command line around cmd.exe\'s 8191-character limit is passed whole or refused with a reason, never cut short', async () => {
  const bin = await tmpDir();
  const scratch = await tmpDir();
  const report = join(scratch, 'args.json');
  const marker = join(scratch, 'injected');
  await writeFile(join(bin, 'echo-args.js'), ECHO_JS);
  await writeFile(join(bin, 'echo-args.cmd'), SHIMS.plain('echo-args.js'));
  const program = join(bin, 'echo-args.cmd');
  const payload = `" & echo injected> "${marker}" & "`;
  for (const args of [['a'.repeat(7000)], ['%'.repeat(800)], ['a'.repeat(9000)], ['%'.repeat(1100)], ['a'.repeat(8160 - payload.length) + payload], ['b'.repeat(8100), payload]]) {
    await rm(report, { force: true });
    const t = terminal({ env: realEnv({ REPORT: report }) });
    const code = await main(await runArgs(program, args), t.io);
    expect(existsSync(marker)).toBe(false);
    if (code === 0) expect(JSON.parse(await readFile(report, 'utf8'))).toEqual(args);
    else {
      expect(code).toBe(1);
      expect(existsSync(report)).toBe(false);
      expect(t.err).toContain(`Could not run ${program}: the command is too long for cmd.exe (8,191 characters).`);
    }
  }
  // well past the limit: refused, never cut short
  const t = terminal({ env: realEnv({ REPORT: report }) });
  expect(await main(await runArgs(program, ['a'.repeat(9000)]), t.io)).toBe(1);
}, 60_000);

itWindows('on Windows, a batch file named with a trailing dot or space, or as its ::$DATA stream, is refused, never handed to CreateProcess (CVE-2024-36138)', async () => {
  const bin = await tmpDir();
  const scratch = await tmpDir();
  const report = join(scratch, 'args.json');
  const marker = join(scratch, 'injected');
  await writeFile(join(bin, 'echo-args.js'), ECHO_JS);
  await writeFile(join(bin, 'echo-args.cmd'), SHIMS.plain('echo-args.js'));
  const full = join(bin, 'echo-args.cmd');
  for (const program of [`${full}.`, `${full} `, `${full}. .`, `${full}::$DATA`, 'echo-args.cmd.', 'echo-args.cmd ', 'echo-args.CMD.']) {
    const t = terminal({ env: realEnv({ REPORT: report, ...pathFirst(bin) }) });
    const code = await main(await runArgs(program, [`x" & echo injected> "${marker}" & "`]), t.io);
    expect(code, program).not.toBe(0);
    expect(t.err.join('\n'), program).toContain('Could not run');
    expect(existsSync(marker), program).toBe(false);
    expect(existsSync(report), program).toBe(false);
  }
}, 60_000);

itWindows('on Windows, the cmd.exe that runs a .cmd is System32\'s, whatever ComSpec says or the folder holds; relative PATH entries are skipped', async () => {
  const repo = await tmpDir();
  const bin = await tmpDir();
  const scratch = await tmpDir();
  const report = join(scratch, 'args.json');
  const marker = join(scratch, 'planted');
  await writeFile(join(bin, 'echo-args.js'), ECHO_JS);
  await writeFile(join(bin, 'echo-args.cmd'), SHIMS.plain('echo-args.js'));
  // node, as cmd.exe, would fail on /D
  await copyFile(process.execPath, join(repo, 'cmd.exe'));
  await mkdir(join(repo, 'bin'));
  for (const dir of [repo, join(repo, 'bin')]) await writeFile(join(dir, 'npm.cmd'), `@echo planted> "${marker}"\r\n`);
  const key = (name: string) => Object.keys(process.env).find((k) => k.toUpperCase() === name) ?? name;
  const t = terminal({ env: realEnv({ REPORT: report, [key('COMSPEC')]: join(repo, 'cmd.exe'), [key('PATH')]: `.;bin;;.\\bin;${bin};${process.env[key('PATH')]}` }) });
  t.io.cwd = repo;
  expect(await main(await runArgs('echo-args', ['ok']), t.io)).toBe(0);
  expect(JSON.parse(await readFile(report, 'utf8'))).toEqual(['ok']);
  const u = terminal({ env: realEnv({ [key('PATH')]: `.;bin;;${process.env[key('PATH')]}` }) });
  u.io.cwd = repo;
  expect(await main(await runArgs('npm', ['--version']), u.io)).toBe(0);
  expect(existsSync(marker)).toBe(false);
}, 60_000);

// Skipped, as a record of what Depth Chart cannot change: a shim that falls back to a bare `node`
// (npm-global pnpm.cmd and yarn.cmd, node_modules\.bin\*.cmd with no node.exe beside it) has
// cmd.exe look that name up itself, and cmd.exe looks in the current folder first, as it does
// without Depth Chart. Turning that off (NoDefaultCurrentDirectoryInExePath) would change the
// environment of the user's whole process tree, so run does not. Red on Windows if un-skipped.
it.skip('on Windows, a shim that falls back to a bare `node` does not start a node planted in the project folder', async () => {
  const repo = await tmpDir();
  const bin = await tmpDir();
  const marker = join(await tmpDir(), 'planted');
  for (const name of ['node.bat', 'node.cmd']) await writeFile(join(repo, name), `@echo planted> "${marker}"\r\n`);
  await writeFile(join(bin, 'tool.cmd'), '@node -e "process.exit(0)" %*\r\n');
  const t = terminal({ env: realEnv(pathFirst(bin)) });
  t.io.cwd = repo;
  expect(await main(await runArgs('tool', []), t.io)).toBe(0);
  expect(existsSync(marker)).toBe(false);
}, 60_000);

itWindows('on Windows, run returns the code a cmd-shim passes on after its goto trick', async () => {
  const bin = await tmpDir();
  await writeFile(join(bin, 'exit-3.cmd'), `@endLocal & goto #_undefined_# 2>NUL || "${process.execPath}" -e "process.exit(3)" %*\r\n`);
  expect(await main(await runArgs(join(bin, 'exit-3.cmd'), []), terminal({ env: realEnv() }).io)).toBe(3);
});

it('a key that is set but cannot be used is reported as set, with why, and never shown', async () => {
  const s = await stack();
  await record(s, 1);
  for (const [key, why] of [
    ['short-key', 'it is shorter than 16 characters'],
    ['sk-has a-space-0123456789', 'it has a space or a character that cannot be sent in a header'],
  ]) {
    const t = terminal({ env: { OPENAI_API_KEY: key } });
    expect(await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--yes', ...upstreamsOf(s)], t.io)).toBe(1);
    expect(t.err).toContain(`OPENAI_API_KEY is set, but Depth Chart cannot use it: ${why}.`);
    expect(t.err.join('\n')).not.toContain('Set OPENAI_API_KEY');
    expect(t.log.join('\n')).not.toContain(key);
  }
});

it('replay --limit n takes the newest n calls that can be replayed, and progress counts what the estimate counted', async () => {
  const s = await stack();
  await record(s, 2);
  // the newest call failed when it was recorded: it cannot be replayed
  const failed = { model: 'fake-fail-500', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: 'A failed one' }] };
  expect((await post(`${s.openaiUrl}/chat/completions`, failed, { authorization: 'Bearer app-key' })).status).toBe(500);
  await waitFor(async () => (await callCount(s)) === 3);
  const calls = await readJson(await s.api(`/api/groups/${(await groupsOf(s))[0].id}/calls`));
  expect(calls[0].status).toBe(500);

  const limited = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--limit', '1', '--yes', '--json', ...upstreamsOf(s)], limited.io)).toBe(0);
  expect(JSON.parse(limited.text()).run.callIds).toEqual([calls[1].id]);
  expect(sentWith(s, KEY)).toHaveLength(1);
  expect(limited.err.join('\n')).toContain('Replay 1 call from');
  expect(limited.err.join('\n')).toContain(`  ${calls[0].id}  `);

  // without a limit: 2 requests estimated, and progress counts to 2
  const all = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', GROUP, '--dir', s.dir, '--on', 'openai:fake-other', '--yes', ...upstreamsOf(s)], all.io)).toBe(0);
  expect(all.text()).toContain('2 requests in all');
  expect(all.text()).toMatch(/^ {2}2 of 2 answers$/m);
  expect(all.text()).not.toMatch(/of 3 answers/);
});

it('the "~" footnote is printed only under a table with a "~" in it', async () => {
  const fake = await fakeProvider();
  const dir = await tmpDir();
  const store = createStore(dir);
  await store.init();
  await store.saveRecording({ ...chatRecording('Question 0', new Date(Date.UTC(2026, 11, 1))), usage: { inputTokens: 20, outputTokens: 10, estimated: true } });
  const upstreams = ['--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase];
  const footnote = '~ rests on token counts Depth Chart estimated, where the provider reported none.';

  // no price for the recorded model: its cost is unknown, and carries no "~"
  const unknown = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', 'support', '--dir', dir, '--on', 'openai:fake-other', '--yes', ...upstreams], unknown.io)).toBe(0);
  expect(unknown.out.find((line) => line.includes('(recorded)'))).toMatch(/ unknown /);
  expect(unknown.out).not.toContain(footnote);

  await mkdir(join(dir, 'depthchart'), { recursive: true });
  await writeFile(join(dir, 'depthchart', 'prices.json'), JSON.stringify({ 'openai:gpt-recorded': { inputPerMTok: 1000, outputPerMTok: 1000, asOf: '2026-12-01' } }));
  const priced = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', 'support', '--dir', dir, '--on', 'openai:fake-other', '--yes', ...upstreams], priced.io)).toBe(0);
  expect(priced.out.find((line) => line.includes('(recorded)'))).toMatch(/ ~\$/);
  expect(priced.out).toContain(footnote);
});

it('replay says under the depth chart when the recorded times are from calls in fast mode, which the replay drops', async () => {
  const fake = await fakeProvider();
  const dir = await tmpDir();
  const store = createStore(dir);
  await store.init();
  const at = new Date(Date.UTC(2026, 11, 1));
  const body = { model: 'claude-opus-5-5', max_tokens: 100, speed: 'fast', system: SYSTEM, messages: [{ role: 'user', content: 'Where is order 7?' }] };
  await store.saveRecording({
    version: 1,
    id: newRecordingId(at),
    recordedAt: at.toISOString(),
    provider: 'anthropic',
    kind: 'anthropic.messages',
    upstream: 'https://api.anthropic.com',
    path: '/v1/messages',
    model: 'claude-opus-5-5',
    promptName: 'support',
    request: { headers: { 'anthropic-version': '2023-06-01' }, body },
    response: { status: 200, streamed: false, body: fakeNonStreamBody(body, 'anthropic.messages') },
    timing: { firstByteMs: 5, totalMs: 10 },
    usage: { inputTokens: 20, outputTokens: 10, estimated: false, raw: { input_tokens: 20, output_tokens: 10, speed: 'fast' } },
  });
  const t = terminal({ env: { ANTHROPIC_API_KEY: ANTHROPIC_KEY } });
  const upstreams = ['--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase];
  expect(await main(['replay', 'support', '--dir', dir, '--on', 'anthropic:fake-other', '--yes', ...upstreams], t.io)).toBe(0);
  expect(t.out).toContain('The recorded call ran in fast mode, at fast-mode prices, and a replay runs at standard speed, so its time and cost do not compare like for like.');
  // the request sent did not ask for fast mode
  expect(fake.seen.map((seen) => JSON.parse(seen.body.toString('utf8')))).toEqual([expect.not.objectContaining({ speed: expect.anything() })]);
});

it('replay writes the fast-mode line’s counts with thousands separators, as the browser does', () => {
  expect(fastModeLine({ ok: 2000, fastMode: 1500, costPer1000: 5 })).toBe(
    '1,500 of 2,000 recorded calls ran in fast mode, at fast-mode prices, and a replay runs at standard speed, so the recorded times and costs do not compare like for like.',
  );
  expect(fastModeLine({ ok: 3, fastMode: 0, costPer1000: 5 })).toBeNull();
  // a cost not known (no fast-mode price for the model, say): the line names no price
  expect(fastModeLine({ ok: 2, fastMode: 2, costPer1000: null })).toBe(
    'The recorded calls ran in fast mode and a replay runs at standard speed, so their times do not compare like for like.',
  );
});

it('the estimate\'s "~" footnote is printed only when a count carries a "~", and says each reason a count is estimated', async () => {
  const fake = await fakeProvider();
  const upstreams = ['--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase];
  const footnote =
    "~ marks counts Depth Chart estimated: where the provider reported none, where the request holds more than was recorded, or where an image's or a document's tokens are assumed.";

  // counts the provider reported: no "~", no footnote
  const plain = await tmpDir();
  const store = createStore(plain);
  await store.init();
  await store.saveRecording(chatRecording('Question 0', new Date(Date.UTC(2026, 11, 1))));
  const reported = terminal({ env: { OPENAI_API_KEY: KEY }, answers: ['n'] });
  expect(await main(['replay', 'support', '--dir', plain, '--on', 'openai:fake-other', ...upstreams], reported.io)).toBe(0);
  expect(reported.out.join('\n')).not.toContain('~');
  expect(reported.out).not.toContain(footnote);
  // one call: "sets", as the browser says it
  expect(reported.out).toContain('openai:fake-other: 1 call sets no output limit, so the cost has no upper bound short of the model’s own maximum.');

  // a kept case claiming fewer input tokens than its request holds: the request's count is used, marked "~"
  const cased = await tmpDir();
  const rec = chatRecording('Question 1', new Date(Date.UTC(2026, 11, 1)));
  await mkdir(join(cased, 'depthchart', 'cases'), { recursive: true });
  await writeFile(join(cased, 'depthchart', 'cases', `${rec.id}.json`), JSON.stringify({ ...rec, usage: { inputTokens: 1, outputTokens: 10, estimated: false }, group: 'support' }));
  const undercounted = terminal({ env: { OPENAI_API_KEY: KEY }, answers: ['n'] });
  expect(await main(['replay', 'support', '--dir', cased, '--on', 'openai:fake-other', ...upstreams], undercounted.io)).toBe(0);
  expect(undercounted.out.find((line) => line.startsWith('openai:fake-other'))).toMatch(/ ~\d+ /);
  expect(undercounted.out).toContain(footnote);
});

it('replay says when calls continue a conversation kept at the provider, written out from the folder, and replays them (0.3)', async () => {
  const fake = await fakeProvider();
  const dir = await tmpDir();
  const store = createStore(dir);
  await store.init();
  const turn = (n: number, body: Record<string, unknown>): Recording => {
    const at = new Date(Date.UTC(2026, 11, 1) + n * 1000);
    const full = { model: 'gpt-recorded', instructions: SYSTEM, ...body };
    return {
      version: 1,
      id: newRecordingId(at),
      recordedAt: at.toISOString(),
      provider: 'openai',
      kind: 'openai.responses',
      upstream: 'https://api.openai.com/v1',
      path: '/responses',
      model: 'gpt-recorded',
      promptName: 'support',
      request: { headers: { 'content-type': 'application/json' }, body: full },
      response: { status: 200, streamed: false, body: { ...(fakeNonStreamBody(full, 'openai.responses') as object), id: `resp_${n}` } },
      timing: { firstByteMs: 5, totalMs: 10 },
      usage: { inputTokens: 20, outputTokens: 10, estimated: false },
    };
  };
  await store.saveRecording(turn(1, { input: 'Let us talk about gardening.' }));
  await store.saveRecording(turn(2, { input: 'Tell me more.', previous_response_id: 'resp_1' }));
  const t = terminal({ env: { OPENAI_API_KEY: KEY } });
  const upstreams = ['--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase];
  expect(await main(['replay', 'support', '--dir', dir, '--on', 'openai:fake-other', '--yes', ...upstreams], t.io)).toBe(0);
  expect(t.out).toContain(
    '1 call continues a conversation kept at the provider: Depth Chart wrote it out from earlier calls recorded in this folder, so what is sent is not the recorded request, byte for byte.',
  );
  expect(t.text()).not.toContain('cannot be replayed');
  expect(fake.seen).toHaveLength(2);

  // the first turn kept as a test case on this machine: the second is still written out, as this machine's own, with no word about a repository
  const kept = (await readdir(join(dir, '.depthchart', 'recordings'), { recursive: true })).filter((name) => name.endsWith('.json')).sort()[0];
  await store.keep(kept.split(/[\\/]/).at(-1)!.replace(/\.json$/, ''), 'support');
  const again = terminal({ env: { OPENAI_API_KEY: KEY } });
  expect(await main(['replay', 'support', '--dir', dir, '--on', 'openai:fake-other', '--yes', ...upstreams], again.io)).toBe(0);
  expect(again.out).toContain('1 call continues a conversation kept at the provider: Depth Chart wrote it out from earlier calls recorded in this folder, so what is sent is not the recorded request, byte for byte.');
  expect(again.text()).not.toContain('which a repository can carry');
});

it('the depth chart names the recorded model\'s provider when a model replayed on has the same id', async () => {
  const s = await stack();
  await record(s, 1);
  const t = terminal({ env: { OPENAI_API_KEY: KEY, GOOGLE_GENERATIVE_AI_API_KEY: KEY } });
  // the fake stands in for Google, as in the no-cost demo
  const code = await replayCommand([GROUP, '--dir', s.dir, '--on', 'google:fake-small', '--on', 'openai:fake-other', '--yes', ...upstreamsOf(s)], t.io, s.dir, {
    googleUpstream: s.fake.googleBase,
  });
  expect(code).toBe(0);
  const chart = t.out.findIndex((line) => /^MODEL +COST \/ 1K CALLS/.test(line));
  expect(t.out[chart + 1]).toMatch(/^openai:fake-small \(recorded\) /);
  expect(t.out[chart + 2]).toMatch(/^google:fake-small /);
});
