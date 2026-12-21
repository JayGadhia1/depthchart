// What the no-cost demo runs with, in one place so that test/demo.test.ts can check it:
// every provider's address is the fake provider on this machine, and every key is made up.
// Nothing here reads a key or an address from the environment or from a file.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { CliIo } from '../src/cli/io.js';
import { replayCommand } from '../src/cli/replay.js';
import type { ServerOptions } from '../src/server/server.js';
import { FAKE_MARK } from '../test/fakes/provider.js';

/** The sample app's folder, from the repository root. Its recordings are the demo's. */
export const DEMO_DIR = 'examples/support-bot';
/** Depth Chart's port in the demo: the sample app sends here unless told otherwise. */
export const DEMO_PORT = 4664;
/** The fake provider's port, fixed so that a replay command can carry it. */
export const FAKE_PORT = 4663;
/**
 * How `pnpm demo:fake` runs the fake: a short pause between stream chunks, so streaming is
 * visible, and each model answering in its own fixed time, so the demo's speeds compare as
 * real models' would.
 */
export const DEMO_FAKE_OPTIONS = { chunkDelayMs: 20, demoLatency: true } as const;
/** Long enough to pass for a key, and plainly not one. */
export const DEMO_KEY = 'fake-key-for-the-depthchart-demo';
/** The extract-invoice prompt, by the name Depth Chart gives it: it asks for JSON, so a broken answer shows. */
export const DEMO_GROUP = 'Extract the invoice fields from the text the user sends…';
export const DEMO_MODELS = ['openai:fake-terse', 'openai:fake-json-broken'];

/** The fake provider's port: DEPTHCHART_FAKE_PORT when set, else 4663. */
export function fakePort(env: NodeJS.ProcessEnv): number {
  const text = env.DEPTHCHART_FAKE_PORT;
  if (text === undefined || text === '') return FAKE_PORT;
  const port = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DEPTHCHART_FAKE_PORT must be a port number from 1 to 65535');
  return port;
}

export interface FakeAddresses {
  url: string;
  openai: string;
  anthropic: string;
  google: string;
}

/** Where each provider's calls go in the demo: the fake provider, on this machine only. */
export function fakeAddresses(port: number): FakeAddresses {
  const url = `http://127.0.0.1:${port}`;
  return { url, openai: `${url}/v1`, anthropic: url, google: `${url}/v1beta` };
}

/** The demo's keys, and nothing else: never the environment's, where a real key may be. */
export function demoKeys(): NodeJS.ProcessEnv {
  return { OPENAI_API_KEY: DEMO_KEY, ANTHROPIC_API_KEY: DEMO_KEY, GOOGLE_GENERATIVE_AI_API_KEY: DEMO_KEY };
}

/**
 * How `pnpm demo:fake` starts Depth Chart. It takes `--port` and `--no-open` only: an
 * upstream or folder flag is refused, so nothing typed can send the demo's calls elsewhere.
 */
export function demoServerOptions(argv: string[], fake: FakeAddresses, cwd: string): { options: Omit<ServerOptions, 'uiDir'>; open: boolean } {
  const { values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: { port: { type: 'string' }, 'no-open': { type: 'boolean' } } });
  const port = values.port === undefined ? DEMO_PORT : /^\d+$/.test(values.port) ? Number(values.port) : NaN;
  // 0 picks a free port
  if (!(port >= 0 && port <= 65535)) throw new Error('--port must be a port number from 0 to 65535');
  return {
    options: {
      dir: resolve(cwd, DEMO_DIR),
      port,
      openaiUpstream: fake.openai,
      anthropicUpstream: fake.anthropic,
      googleUpstream: fake.google,
      // none of the environment: a real key may be in it. The demo's keys come in setDemoKeys.
      env: {},
    },
    open: values['no-open'] !== true,
  };
}

/**
 * Gives the demo's server the made-up key for every provider, for this session, as the
 * replay dialog would. They then show as the demo's own ("set in this session"), not as
 * if they came from the shell.
 */
export async function setDemoKeys(server: { url: string; token: string }): Promise<void> {
  for (const provider of ['openai', 'anthropic', 'google']) {
    const res = await fetch(`${server.url}/api/keys`, {
      method: 'POST',
      headers: { 'x-depthchart-token': server.token, 'content-type': 'application/json' },
      body: JSON.stringify({ provider, key: DEMO_KEY }),
    });
    if (!res.ok) throw new Error(`the demo's ${provider} key was refused (${res.status})`);
  }
}

/**
 * The arguments `pnpm demo:replay` gives `depthchart replay`. It takes a prompt, `--on`,
 * `--limit`, `--yes` and `--json`; the folder and both upstreams are its own, and any
 * other option is refused.
 */
export function demoReplayArgs(argv: string[], fake: FakeAddresses): string[] {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: { on: { type: 'string', multiple: true }, limit: { type: 'string' }, yes: { type: 'boolean' }, json: { type: 'boolean' } },
  });
  if (positionals.length > 1) throw new Error('Name one prompt; put a name that has spaces in quotes.');
  // a prompt goes first in replay's arguments, where a leading dash would make it an option
  if (positionals[0]?.startsWith('-')) throw new Error('A prompt name cannot start with "-".');
  return [
    positionals[0] ?? DEMO_GROUP,
    '--dir', DEMO_DIR,
    ...(values.on ?? DEMO_MODELS).flatMap((model) => ['--on', model]),
    ...(values.limit === undefined ? [] : ['--limit', values.limit]),
    ...(values.yes ? ['--yes'] : []),
    ...(values.json ? ['--json'] : []),
    '--openai-upstream', fake.openai,
    '--anthropic-upstream', fake.anthropic,
  ];
}

const quoted = (arg: string) => (/^[\w:./-]+$/.test(arg) ? arg : `"${arg}"`);

/**
 * The demo's replay as a command for the built CLI, ready to copy: the fake's address is in
 * it, and every provider's demo key, so that a reader who edits it to another provider still
 * sends no real key.
 */
export function replayLine(fake: FakeAddresses): string {
  const keys = Object.entries(demoKeys()).map(([name, value]) => `${name}=${value}`).join(' ');
  return `${keys} node dist/cli.js replay ${demoReplayArgs([], fake).map(quoted).join(' ')}`;
}

/** What `pnpm demo:fake` prints under the banner: what to run next. `port` is Depth Chart's. */
export function demoNotes(fake: FakeAddresses, port: number): string[] {
  const movedFake = fake.url === fakeAddresses(FAKE_PORT).url ? '' : `DEPTHCHART_FAKE_PORT=${new URL(fake.url).port} `;
  // the sample app sends to port 4664 unless told otherwise
  const at = `http://127.0.0.1:${port}`;
  const movedApp = port === DEMO_PORT ? '' : `OPENAI_BASE_URL=${at}/openai/v1 ANTHROPIC_BASE_URL=${at}/anthropic `;
  return [
    'Next, in another terminal:',
    `  ${movedApp}pnpm demo:calls`,
    `  ${movedFake}pnpm demo:replay`,
    'The same replay with the built CLI:',
    `  ${replayLine(fake)}`,
  ];
}

/** Whether the fake provider, and not some other server, answers at `fake.url`: it marks every answer. Sends no key. */
async function fakeAnswers(fake: FakeAddresses): Promise<boolean> {
  try {
    const res = await fetch(`${fake.openai}/models`, { signal: AbortSignal.timeout(2000) });
    return res.ok && res.headers.get(FAKE_MARK) === '1';
  } catch {
    return false;
  }
}

/**
 * `pnpm demo:replay`: `depthchart replay` on the demo's recordings, with every provider at
 * the fake provider (Google included, which no flag can do) and the demo's keys in place
 * of the environment's. Resolves with the exit code.
 */
export async function runDemoReplay(argv: string[], io: CliIo, at: { port: number; cwd: string }): Promise<number> {
  const fake = fakeAddresses(at.port);
  let args: string[];
  try {
    args = demoReplayArgs(argv, fake);
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    io.err('pnpm demo:replay takes a prompt, --on <provider:model>, --limit <n>, --yes and --json.');
    return 2;
  }
  if (!(await fakeAnswers(fake))) {
    io.err(`No fake provider answers on ${fake.url}. Start it with: pnpm demo:fake`);
    return 1;
  }
  return replayCommand(args, { ...io, env: demoKeys() }, at.cwd, { googleUpstream: fake.google });
}
