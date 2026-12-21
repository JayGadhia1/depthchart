import { EventEmitter } from 'node:events';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { configFrom, refuseFakeForRealCalls } from '../examples/support-bot/src/config.js';
import { PROMPTS } from '../examples/support-bot/src/prompts.js';
import { runAll } from '../examples/support-bot/src/run.js';
import {
  DEMO_DIR,
  DEMO_FAKE_OPTIONS,
  DEMO_GROUP,
  DEMO_KEY,
  DEMO_MODELS,
  demoKeys,
  demoNotes,
  demoReplayArgs,
  demoServerOptions,
  FAKE_PORT,
  fakeAddresses,
  fakePort,
  replayLine,
  runDemoReplay,
  setDemoKeys,
} from '../scripts/demo.js';
import type { CliIo } from '../src/cli.js';
import { words } from '../src/group/tokens.js';
import { loadPriceOverrides, PRICES_FILE } from '../src/replay/prices.js';
import { startServer } from '../src/server/server.js';
import { demoLatencyMs, startFakeProvider, type FakeProvider } from './fakes.js';
import { DEMO_PRICES } from '../src/demo/prices.js';
import { closedPort, FIXTURE_UI_DIR, post, readJson, startStack, tmpDir, waitFor } from './helpers.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!().catch(() => undefined);
});

/** Keys that look real, put where a careless demo would find them: it must use none of them. */
const PLANTED = {
  OPENAI_API_KEY: 'sk-planted-real-looking-openai-key',
  ANTHROPIC_API_KEY: 'sk-ant-planted-real-looking-key',
  GOOGLE_GENERATIVE_AI_API_KEY: 'AIza-planted-real-looking-key',
  OPENAI_BASE_URL: 'https://api.openai.com/v1',
  ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
};
const plantedKeys = Object.values(PLANTED).filter((value) => !value.startsWith('https'));

const EXTRACT_SYSTEM = PROMPTS.find((p) => p.name === 'extract-invoice')!.system!;

/** Every request the fake saw carried the demo's key and no other. */
function onlyDemoKeys(fake: FakeProvider): void {
  expect(fake.seen.length).toBeGreaterThan(0);
  for (const req of fake.seen) {
    const sent = [req.headers.authorization, req.headers['x-api-key'], req.headers['x-goog-api-key']].filter(Boolean).map(String);
    for (const key of plantedKeys) expect(sent.join(' ')).not.toContain(key);
  }
}

function terminal(answers: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
    ask: async () => answers.shift() ?? '',
    env: { ...PLANTED },
    signals: new EventEmitter(),
  };
  return { io, out, err, text: () => [...out, ...err].join('\n') };
}

/** A folder laid out like the repository, with the demo's made-up prices and the extract-invoice prompt recorded `n` times in examples/support-bot. */
async function recordedRepo(fake: FakeProvider, n: number): Promise<string> {
  const repo = await tmpDir();
  await mkdir(join(repo, DEMO_DIR, 'depthchart'), { recursive: true });
  await copyFile(join(DEMO_DIR, PRICES_FILE), join(repo, DEMO_DIR, PRICES_FILE));
  const app = await startServer({
    dir: join(repo, DEMO_DIR),
    port: 0,
    openaiUpstream: fake.openaiBase,
    anthropicUpstream: fake.anthropicBase,
    uiDir: FIXTURE_UI_DIR,
    env: {},
  });
  try {
    for (let i = 0; i < n; i += 1) {
      const res = await post(
        `${app.url}/openai/v1/chat/completions`,
        { model: 'fake-small', response_format: { type: 'json_object' }, messages: [{ role: 'system', content: EXTRACT_SYSTEM }, { role: 'user', content: `INVOICE ${i} from Northwind` }] },
        { authorization: 'Bearer app-key' },
      );
      expect(res.status).toBe(200);
    }
  } finally {
    await app.close();
  }
  fake.seen.length = 0;
  return repo;
}

async function fakeProvider(): Promise<FakeProvider> {
  const fake = await startFakeProvider();
  cleanup.push(() => fake.close());
  return fake;
}

const portOf = (fake: FakeProvider) => Number(new URL(fake.url).port);

// ---- the no-cost demo can reach nothing but the fake provider

it('the demo sends every provider to the fake provider on this machine, with a made-up key', () => {
  expect(FAKE_PORT).toBe(4663);
  expect(fakeAddresses(4663)).toEqual({
    url: 'http://127.0.0.1:4663',
    openai: 'http://127.0.0.1:4663/v1',
    anthropic: 'http://127.0.0.1:4663',
    google: 'http://127.0.0.1:4663/v1beta',
  });
  expect(demoKeys()).toEqual({ OPENAI_API_KEY: DEMO_KEY, ANTHROPIC_API_KEY: DEMO_KEY, GOOGLE_GENERATIVE_AI_API_KEY: DEMO_KEY });
  expect(DEMO_KEY).toMatch(/^fake-/);
});

it('the fake provider’s port is fixed, and can be moved with DEPTHCHART_FAKE_PORT', () => {
  expect(fakePort({})).toBe(4663);
  expect(fakePort({ DEPTHCHART_FAKE_PORT: '4693' })).toBe(4693);
  for (const bad of ['0', '70000', 'abc', '46 93', '-1']) expect(() => fakePort({ DEPTHCHART_FAKE_PORT: bad }), bad).toThrow(/DEPTHCHART_FAKE_PORT/);
});

it('pnpm demo:fake starts Depth Chart on the sample app’s folder with every upstream at the fake and only the demo’s keys', () => {
  const fake = fakeAddresses(4663);
  const { options, open } = demoServerOptions(['--port', '4692', '--no-open'], fake, '/repo');
  expect(options).toEqual({
    dir: resolve('/repo', 'examples', 'support-bot'),
    port: 4692,
    openaiUpstream: fake.openai,
    anthropicUpstream: fake.anthropic,
    googleUpstream: fake.google,
    // no environment at all: the demo's keys are set for the session once it listens
    env: {},
    // the app says it is the demo, and offers its fake models at their made-up prices alone
    demo: { prices: DEMO_PRICES, key: DEMO_KEY },
  });
  expect(open).toBe(false);
  expect(demoServerOptions([], fake, '/repo')).toMatchObject({ options: { port: 4664 }, open: true });
  // nothing on the command line can point it anywhere else
  for (const flag of ['--openai-upstream', '--anthropic-upstream', '--dir']) {
    expect(() => demoServerOptions([flag, 'https://api.openai.com/v1'], fake, '/repo'), flag).toThrow();
  }
});

it('pnpm demo:fake prints the replay to run next, ready to copy, carrying the fake’s address', () => {
  const fake = fakeAddresses(4663);
  const line = replayLine(fake);
  expect(line).toBe(
    // every provider's demo key, so a reader who edits the line to another provider sends no real key
    `OPENAI_API_KEY=${DEMO_KEY} ANTHROPIC_API_KEY=${DEMO_KEY} GOOGLE_GENERATIVE_AI_API_KEY=${DEMO_KEY}` +
      ` node dist/cli.js replay "${DEMO_GROUP}" --dir examples/support-bot` +
      ' --on openai:fake-terse --on openai:fake-json-broken --openai-upstream http://127.0.0.1:4663/v1 --anthropic-upstream http://127.0.0.1:4663',
  );
  const notes = demoNotes(fake, 4664);
  expect(notes).toContain(`  ${line}`);
  expect(notes).toContain('  pnpm demo:calls');
  expect(notes).toContain('  pnpm demo:replay');
  // a moved fake, or a moved Depth Chart, is named in the command that reaches it
  const moved = demoNotes(fakeAddresses(4693), 4692);
  expect(moved).toContain('  DEPTHCHART_FAKE_PORT=4693 pnpm demo:replay');
  expect(moved).toContain('  OPENAI_BASE_URL=http://127.0.0.1:4692/openai/v1 ANTHROPIC_BASE_URL=http://127.0.0.1:4692/anthropic pnpm demo:calls');
});

it('the demo’s server replays on OpenAI, Anthropic and Google, all at the fake, with the demo’s key only', async () => {
  const fake = await fakeProvider();
  const repo = await tmpDir();
  const { options } = demoServerOptions(['--port', '0'], fakeAddresses(portOf(fake)), repo);
  const app = await startServer({ ...options, uiDir: FIXTURE_UI_DIR });
  cleanup.push(() => app.close());
  await setDemoKeys(app);
  const api = async (path: string, body?: unknown) =>
    readJson(
      await fetch(app.url + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-depthchart-token': app.token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const asked = await post(
    `${app.url}/openai/v1/chat/completions`,
    { model: 'fake-small', response_format: { type: 'json_object' }, messages: [{ role: 'system', content: EXTRACT_SYSTEM }, { role: 'user', content: 'INVOICE 1' }] },
    // the demo's own key: its server answers no other
    { authorization: `Bearer ${DEMO_KEY}` },
  );
  expect(asked.status).toBe(200);
  const [group] = await waitFor(async () => {
    const groups = await api('/api/groups');
    return groups.length === 1 ? groups : null;
  });
  // shown as the demo's own, not as if they came from the shell
  expect(await api('/api/keys')).toEqual({ openai: 'session', anthropic: 'session', google: 'session' });
  const targets = [
    { provider: 'openai', model: 'fake-json-broken' },
    { provider: 'anthropic', model: 'fake-terse' },
    { provider: 'google', model: 'fake-terse' },
  ];
  const estimate = await api('/api/runs/estimate', { groupId: group.id, targets });
  expect(estimate.missingKeys).toEqual([]);
  const run = await api('/api/runs', { confirm: estimate.confirm });
  const view = await waitFor(async () => {
    const current = await api(`/api/runs/${run.id}`);
    return current.run.status === 'running' ? null : current;
  }, 8000);
  expect(view.run.counts).toMatchObject({ total: 3, ok: 3, error: 0 });
  // the broken JSON shows as flagged
  expect(view.targets[0]).toMatchObject({ flagged: 1 });

  // all but the recorded call
  const replayed = fake.seen.slice(1);
  expect(replayed.map((r) => r.url).sort()).toEqual(['/v1/chat/completions', '/v1/messages', '/v1beta/models/fake-terse:generateContent']);
  for (const req of replayed) {
    const sent = String(req.headers['x-goog-api-key'] ?? req.headers['x-api-key'] ?? req.headers.authorization);
    expect(sent.replace(/^Bearer /, '')).toBe(DEMO_KEY);
  }
});

it('pnpm demo:replay replays the demo prompt on the two fake models, at the fake, asking first', async () => {
  const fake = await fakeProvider();
  const repo = await recordedRepo(fake, 3);
  expect(demoReplayArgs([], fakeAddresses(4663))).toEqual([
    DEMO_GROUP,
    '--dir', DEMO_DIR,
    ...DEMO_MODELS.flatMap((model) => ['--on', model]),
    '--openai-upstream', 'http://127.0.0.1:4663/v1',
    '--anthropic-upstream', 'http://127.0.0.1:4663',
  ]);

  const no = terminal(['n']);
  expect(await runDemoReplay([], no.io, { port: portOf(fake), cwd: repo })).toBe(0);
  expect(no.out).toContain('Nothing was sent.');
  expect(fake.seen.filter((r) => r.method === 'POST')).toEqual([]);

  const yes = terminal(['y']);
  expect(await runDemoReplay([], yes.io, { port: portOf(fake), cwd: repo })).toBe(0);
  const chart = yes.out.findIndex((line) => /^MODEL +COST \/ 1K CALLS/.test(line));
  // the demo's made-up prices: the estimate and every model have a cost
  expect(yes.out.join('\n')).toMatch(/^openai:fake-terse +3 +\d+ +\d+ +<?\$\S+ \(this project's depthchart\/prices\.json, not checked, /m);
  expect(yes.out[chart + 1]).toMatch(/^fake-small \(recorded\) +\$\S+ +\d+ ms/);
  expect(yes.out[chart + 2]).toMatch(/^openai:fake-terse +\$\S+ +\d+ ms +3 +0 +0 +0$/);
  expect(yes.out[chart + 3]).toMatch(/^openai:fake-json-broken +\$\S+ +\d+ ms +0 +0 +3 +0$/);
  expect(yes.out).toContain(`openai requests go to ${fake.openaiBase} (--openai-upstream)`);
  expect(fake.seen.filter((r) => r.method === 'POST')).toHaveLength(6);
  onlyDemoKeys(fake);
  expect(yes.text()).not.toMatch(/planted/);
});

it('the demo’s prices are made up, say so, and price every fake model at every provider', async () => {
  const file = JSON.parse(await readFile(join(DEMO_DIR, PRICES_FILE), 'utf8'));
  expect(file.note).toMatch(/made-up prices/i);
  const prices = await loadPriceOverrides(DEMO_DIR);
  const models = ['fake-small', 'fake-terse', 'fake-wordy', 'fake-json-broken', 'fake-other-tool', 'fake-slow', 'fake-flaky'];
  const expected = ['openai', 'anthropic', 'google'].flatMap((provider) => models.map((model) => `${provider}:${model}`));
  expect(Object.keys(prices).sort()).toEqual(expected.sort());
  // they differ, so a replay shows a difference in cost
  const terse = prices['openai:fake-terse'];
  const small = prices['openai:fake-small'];
  expect(terse.inputPerMTok).not.toBe(small.inputPerMTok);
  // the same figures as depthchart demo's own, which the package carries
  expect(Object.fromEntries(Object.entries(DEMO_PRICES).map(([key, { madeUp, ...price }]) => (expect(madeUp).toBe(true), [key, price])))).toEqual({ ...prices });
});

it('pnpm demo:replay sends a Google replay to the fake too, and says so', async () => {
  const fake = await fakeProvider();
  const repo = await recordedRepo(fake, 1);
  const t = terminal();
  const code = await runDemoReplay(['--on', 'google:fake-wordy', '--on', 'anthropic:fake-terse', '--yes'], t.io, { port: portOf(fake), cwd: repo });
  expect(t.err).toEqual([]);
  expect(code).toBe(0);
  expect(t.out).toContain(`google requests go to ${fake.googleBase}`);
  const posted = fake.seen.filter((r) => r.method === 'POST');
  expect(posted.map((r) => r.url).sort()).toEqual(['/v1/messages', '/v1beta/models/fake-wordy:generateContent']);
  onlyDemoKeys(fake);
});

it('pnpm demo:replay refuses anything that could send elsewhere, and sends nothing', async () => {
  const fake = await fakeProvider();
  const repo = await recordedRepo(fake, 1);
  for (const argv of [
    ['--openai-upstream', 'https://api.openai.com/v1'],
    ['--anthropic-upstream=https://api.anthropic.com'],
    ['--dir', '/somewhere/else'],
    // a prompt name is never read as an option, even after --
    ['--', '--openai-upstream=https://api.openai.com/v1'],
    ['-x'],
  ]) {
    const t = terminal();
    expect(await runDemoReplay([...argv, '--yes'], t.io, { port: portOf(fake), cwd: repo }), argv.join(' ')).toBe(2);
  }
  expect(fake.seen).toEqual([]);
});

it('pnpm demo:replay says to start the fake provider when none answers, and sends nothing', async () => {
  const fake = await fakeProvider();
  const repo = await recordedRepo(fake, 1);
  const t = terminal();
  const port = await closedPort();
  expect(await runDemoReplay(['--yes'], t.io, { port, cwd: repo })).toBe(1);
  expect(t.err.join('\n')).toContain(`No fake provider answers on http://127.0.0.1:${port}. Start it with: pnpm demo:fake`);
});

it('pnpm demo:replay sends nothing to a server on the fake’s port that is not the fake', async () => {
  const fake = await fakeProvider();
  const repo = await recordedRepo(fake, 1);
  // answers 200 to everything, as a model list would, but without the fake's mark
  const hits: string[] = [];
  const impostor = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"object":"list","data":[]}');
  });
  await new Promise<void>((resolve) => impostor.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((resolve) => impostor.close(resolve)));
  const t = terminal();
  const port = (impostor.address() as AddressInfo).port;
  expect(await runDemoReplay(['--yes'], t.io, { port, cwd: repo })).toBe(1);
  expect(t.err.join('\n')).toContain(`No fake provider answers on http://127.0.0.1:${port}`);
  expect(hits).toEqual(['GET /v1/models']);
});

// ---- the sample app

it('the sample app in fake mode sends only to this machine, with a placeholder key, never the keys in the shell', () => {
  const fake = configFrom({ ...PLANTED });
  expect(fake).toMatchObject({
    real: false,
    openaiKey: DEMO_KEY,
    anthropicKey: DEMO_KEY,
    openaiModel: 'fake-small',
    anthropicModel: 'fake-small',
    // the shell's addresses are another machine's, so they are not used
    openaiBaseUrl: 'http://127.0.0.1:4664/openai/v1',
    anthropicBaseUrl: 'http://127.0.0.1:4664/anthropic',
  });
  expect(fake.notes.join('\n')).toMatch(/OPENAI_BASE_URL.*not used/);
  // an address on this machine, such as depthchart run sets, is used
  const local = configFrom({ OPENAI_BASE_URL: 'http://127.0.0.1:4692/openai/v1', ANTHROPIC_BASE_URL: 'http://localhost:4692/anthropic' });
  expect(local).toMatchObject({ openaiBaseUrl: 'http://127.0.0.1:4692/openai/v1', anthropicBaseUrl: 'http://localhost:4692/anthropic', notes: [] });

  // naming a model is what switches a provider to the real key and address
  const real = configFrom({ ...PLANTED, DEPTHCHART_DEMO_OPENAI_MODEL: '<model id>' });
  expect(real).toMatchObject({ real: true, openaiKey: PLANTED.OPENAI_API_KEY, openaiModel: '<model id>', anthropicModel: null, openaiBaseUrl: PLANTED.OPENAI_BASE_URL });
  expect(() => configFrom({ DEPTHCHART_DEMO_OPENAI_MODEL: 'm' })).toThrow(/OPENAI_API_KEY must be set/);
});

it('the sample app records 19 calls in 6 groups through the real SDKs', async () => {
  // a slow stream, like `pnpm demo:fake`: the OpenAI SDK then disconnects before the provider is done
  const s = await startStack({ fake: { chunkDelayMs: 5 } });
  try {
    const lines: string[] = [];
    const made = await runAll(
      {
        openaiBaseUrl: s.openaiUrl,
        anthropicBaseUrl: s.anthropicUrl,
        openaiKey: 'fake-key',
        anthropicKey: 'fake-key',
        openaiModel: 'fake-small',
        anthropicModel: 'fake-small',
      },
      (line) => lines.push(line),
    );
    expect(made).toBe(19);
    expect(lines).toHaveLength(19);
    const groups = await waitFor(async () => {
      const g = await readJson(await s.api('/api/groups'));
      return g.reduce((n: number, x: any) => n + x.calls, 0) === 19 ? g : null;
    }, 10_000);
    expect(groups.map((g: any) => g.calls).sort()).toEqual([2, 3, 3, 3, 4, 4]);
    expect(groups.some((g: any) => g.name.startsWith('Translate to French:'))).toBe(true);
    for (const req of s.fake.seen) expect(req.headers['x-depthchart-prompt']).toBeUndefined();
    // the keys reached the provider and nothing else kept them
    expect(s.fake.seen.every((req) => req.headers.authorization === 'Bearer fake-key' || req.headers['x-api-key'] === 'fake-key')).toBe(true);
  } finally {
    await s.close();
  }
}, 20_000);

it('the sample prompts are the six the docs describe', () => {
  expect(PROMPTS.map((p) => [p.name, p.inputs.length])).toEqual([
    ['summarize-ticket', 4],
    ['extract-invoice', 3],
    ['classify-intent', 4],
    ['lookup-order', 3],
    ['translate', 3],
    ['release-note', 2],
  ]);
  for (const p of PROMPTS.filter((p) => p.name !== 'translate')) {
    expect(words(p.system ?? '').length, p.name).toBeGreaterThanOrEqual(25);
  }
  expect(PROMPTS.find((p) => p.name === 'translate')!.system).toBeUndefined();
});

it('the sample app refuses real mode when its address leads to the fake provider, so a real key never goes there', async () => {
  const fake = await fakeProvider();
  const real = configFrom({ ...PLANTED, DEPTHCHART_DEMO_OPENAI_MODEL: '<model id>', OPENAI_BASE_URL: fake.openaiBase, ANTHROPIC_BASE_URL: fake.anthropicBase });
  await expect(refuseFakeForRealCalls(real)).rejects.toThrow(/fake provider.*pnpm demo:real/s);
  // asked without a key
  for (const req of fake.seen) expect(req.headers.authorization ?? req.headers['x-api-key']).toBeUndefined();

  // through a Depth Chart that forwards to the fake, as pnpm demo:fake runs it
  const s = await startStack();
  cleanup.push(() => s.close());
  const viaDepthChart = configFrom({ ...PLANTED, DEPTHCHART_DEMO_ANTHROPIC_MODEL: '<model id>', OPENAI_BASE_URL: s.openaiUrl, ANTHROPIC_BASE_URL: s.anthropicUrl });
  await expect(refuseFakeForRealCalls(viaDepthChart)).rejects.toThrow(/fake provider/);

  // a server without the fake's mark is let through, and fake mode is never checked
  const plain = http.createServer((_req, res) => res.writeHead(401).end());
  await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((resolve) => plain.close(resolve)));
  const at = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
  await expect(refuseFakeForRealCalls(configFrom({ ...PLANTED, DEPTHCHART_DEMO_OPENAI_MODEL: 'm', OPENAI_BASE_URL: `${at}/v1`, ANTHROPIC_BASE_URL: at }))).resolves.toBeUndefined();
  await expect(refuseFakeForRealCalls(configFrom({ OPENAI_BASE_URL: fake.openaiBase }))).resolves.toBeUndefined();
});

// ---- the demo's fake answers in realistic, fixed times; the tests' fake stays fast

it('gives each demo model a fixed time to answer, and other models none', () => {
  expect(demoLatencyMs('fake-small')).toBe(400);
  expect(demoLatencyMs('fake-terse')).toBe(250);
  expect(demoLatencyMs('fake-wordy')).toBe(900);
  expect(demoLatencyMs('fake-json-broken')).toBe(350);
  expect(demoLatencyMs('fake-other-tool')).toBe(450);
  // fake-slow's extra 300 ms come on top of its own time; fake-flaky answers as fake-small does
  expect(demoLatencyMs('fake-slow')).toBe(400);
  expect(demoLatencyMs('fake-terse-slow')).toBe(250);
  expect(demoLatencyMs('fake-flaky')).toBe(400);
  expect(demoLatencyMs('gpt-x')).toBe(0);
});

/** How long a request takes, the fastest of three, so a busy machine's pauses count against none. */
async function answerTime(fake: FakeProvider, model: string, stream = false): Promise<number> {
  const once = async () => {
    const started = performance.now();
    const body = { model, stream, messages: [{ role: 'user', content: 'Where is order 7?' }] };
    const res = await post(`${fake.openaiBase}/chat/completions`, body, { authorization: 'Bearer k' });
    expect(res.status).toBe(200);
    await res.text();
    return performance.now() - started;
  };
  return Math.min(await once(), await once(), await once());
}

// A busy machine (the whole suite at once, or a slow CI runner) can only add time to an
// answer, never take it away. So each time is held to its fixed time from below, exactly;
// from above only loosely, as "not stuck"; and the models to one another by their order,
// which a delay common to all of them does not change.
it('answers in those times when the demo starts the fake, streamed or not', async () => {
  // pnpm demo:fake's fake, as depthchart demo's, keeps nothing it is sent
  expect(DEMO_FAKE_OPTIONS).toMatchObject({ demoLatency: true, remember: false });
  const fake = await startFakeProvider(DEMO_FAKE_OPTIONS);
  cleanup.push(() => fake.close());
  const took: Record<string, number> = {};
  for (const [model, ms] of [['fake-terse', 250], ['fake-small', 400], ['fake-wordy', 900]] as const) {
    took[model] = await answerTime(fake, model);
    expect(took[model], model).toBeGreaterThanOrEqual(ms - 10);
    expect(took[model], model).toBeLessThan(ms + 2_000);
  }
  // quickest to slowest, as the demo shows them
  expect(took['fake-terse']).toBeLessThan(took['fake-small']);
  expect(took['fake-small']).toBeLessThan(took['fake-wordy']);
  // a stream takes the same in all, its pauses between chunks included rather than added on
  // top: never under fake-small's time, and still well under fake-wordy's
  const streamed = await answerTime(fake, 'fake-small', true);
  expect(streamed).toBeGreaterThanOrEqual(390);
  expect(streamed).toBeLessThan(took['fake-wordy']);
  // pnpm demo:fake starts the fake with these options
  expect(await readFile('scripts/demo-fake.ts', 'utf8')).toMatch(/startFakeProvider\(\{ \.\.\.DEMO_FAKE_OPTIONS, port \}\)/);
}, 30_000);

it('answers at once when the tests start the fake', async () => {
  const fake = await fakeProvider();
  // fake-wordy's 900 ms are the demo's alone: here it answers in a fraction of them, even on a busy machine
  expect(await answerTime(fake, 'fake-wordy')).toBeLessThan(demoLatencyMs('fake-wordy') / 2);
});
