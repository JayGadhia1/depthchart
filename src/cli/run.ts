import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:os';
import { safeUpstream } from '../record/redact.js';
import { AlreadyRunningError, runningServer, type InstanceFile } from '../server/instance.js';
import { serverAfterClose } from './folder.js';
import { PortInUseError, startServer, type RunningServer } from '../server/server.js';
import { upgradeNotice } from '../store/legacy.js';
import { recordedSince } from '../store/store.js';
import {
  DEFAULT_ANTHROPIC_UPSTREAM,
  DEFAULT_OPENAI_UPSTREAM,
  DEFAULT_PORT,
  isLoopback,
  parseRunArgs,
  requireFolder,
  upstream,
  upstreamWarnings,
  type RunOptions,
} from './args.js';
import { helpFor } from './help.js';
import { CliUsageError, plural, shown, type CliIo, type Signal } from './io.js';
import { uiDir } from './start.js';
import { windowsLaunch, type Launch } from './windows.js';

type Ending = { code: number | null; signal: NodeJS.Signals | null } | { error: Error };

const PROVIDERS = [
  { key: 'openai', label: 'OpenAI', variable: 'OPENAI_BASE_URL', flag: '--openai-upstream', option: 'openaiUpstream', fallback: DEFAULT_OPENAI_UPSTREAM },
  { key: 'anthropic', label: 'Anthropic', variable: 'ANTHROPIC_BASE_URL', flag: '--anthropic-upstream', option: 'anthropicUpstream', fallback: DEFAULT_ANTHROPIC_UPSTREAM },
] as const;

const ANOTHER_RUN =
  'Another `depthchart run` is recording in this folder. Start a shared server with `depthchart start`, then run both commands.';

/**
 * How long after a SIGINT in a terminal the command is given to end before it is passed the SIGINT
 * itself. Long enough for a graceful shutdown that follows a Ctrl+C, so it does not get a second one.
 */
const SIGINT_PASS_AFTER_MS = 2000;

/**
 * Caught while the command runs, so that run outlives it and closes its server. SIGHUP: the
 * terminal closed or the ssh session dropped (on Windows, the console window closed). SIGBREAK:
 * Ctrl+Break, which only Windows has.
 */
const CAUGHT: Signal[] = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * What run does with a signal that reaches it while its command runs: pass it on at once, a
 * moment later, never, or not this time but end the command at a second one ('again').
 *
 * In a terminal, Ctrl+C reaches the whole foreground process group, the command included: passing
 * it on at once would make it a second Ctrl+C, which many dev servers read as "quit now". But a
 * SIGINT sent to Depth Chart alone (`kill -INT`, a background job) never reached the command: so
 * it is passed on when the command is still running a moment later.
 *
 * On Windows the console gives Ctrl+C, Ctrl+Break and its own closing to every program attached
 * to it, and the command shares run's console: it has them already. Nor could run pass one on:
 * Windows can only end the command outright (TerminateProcess), which allows no graceful shutdown
 * and loses the command's own exit code. So run passes none of them on, and waits for the command.
 * A command that does not stop needs a way out, though: a second Ctrl+C or Ctrl+Break while it
 * still runs ends it.
 * Windows never sends run a SIGTERM: `taskkill /F` ends run outright, and with it the program it
 * started (Node puts it in a job that ends with run), though not what that program started in
 * turn. A SIGTERM raised any other way still ends the command.
 */
export function passing(signal: Signal, platform: NodeJS.Platform, foreground: boolean): 'now' | 'later' | 'never' | 'again' {
  if (platform === 'win32') return signal === 'SIGTERM' ? 'now' : signal === 'SIGHUP' ? 'never' : 'again';
  return signal === 'SIGINT' && foreground ? 'later' : 'now';
}

export interface UpstreamChoice {
  url: string;
  from: 'flag' | 'variable' | 'default';
}

/** A loopback host on `port`: Depth Chart's own address, as its Setup page tells apps to use. */
function isOwn(value: string, port: number): boolean {
  try {
    const url = new URL(value);
    const at = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
    return isLoopback(url.hostname) && at === port;
  } catch {
    return false;
  }
}

/** The address the command's own variable names. Null when it is blank, or Depth Chart's own: forwarding there would loop. */
function namedBy(env: NodeJS.ProcessEnv, variable: string, port: number): string | null {
  const value = env[variable]?.trim();
  return value && !isOwn(value, port) ? value : null;
}

/**
 * Where each provider's calls go when `run` starts its own server on `port`. Depth Chart
 * passes calls through, so the app's key must go where it would have gone without it:
 * the flag if given, else the address the command's own variable names (an OpenRouter
 * or company gateway), else the provider's own.
 */
export function chooseUpstreams(opts: RunOptions, env: NodeJS.ProcessEnv, port: number): Record<'openai' | 'anthropic', UpstreamChoice> {
  const choose = (provider: (typeof PROVIDERS)[number]): UpstreamChoice => {
    const flag = opts[provider.option];
    if (flag !== null) return { url: flag, from: 'flag' };
    const named = namedBy(env, provider.variable, port);
    if (named !== null) return { url: upstream(named, provider.variable), from: 'variable' };
    return { url: provider.fallback, from: 'default' };
  };
  return { openai: choose(PROVIDERS[0]), anthropic: choose(PROVIDERS[1]) };
}

/**
 * `value` names exactly the address the running server forwards to (as server.json says it,
 * origin and path). One carrying user info or a query is not the same: the server would drop them.
 */
function isTheirs(value: string, theirs: string | undefined): boolean {
  if (theirs === undefined) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && safeUpstream(url) === theirs;
  } catch {
    return false;
  }
}

/**
 * A server already running keeps its own settings. So a flag or variable it would ignore is
 * refused, not dropped; one naming the address it forwards to anyway is no conflict.
 */
function refuseWhatItCannotTake(opts: RunOptions, env: NodeJS.ProcessEnv, server: Pick<InstanceFile, 'url' | 'upstreams'>): void {
  const { url } = server;
  const port = Number(new URL(url).port);
  const names: string[] = [];
  if (opts.port !== null && opts.port !== port) names.push('--port');
  for (const provider of PROVIDERS) {
    const theirs = server.upstreams?.[provider.key];
    const flag = opts[provider.option];
    if (flag !== null && !isTheirs(flag, theirs)) names.push(provider.flag);
    const named = namedBy(env, provider.variable, port);
    if (named !== null && !isTheirs(named, theirs)) names.push(provider.variable);
  }
  if (names.length === 0) return;
  const fixes = names.map((name) => (name.startsWith('--') ? `drop ${name}` : `unset ${name}`));
  throw new CliUsageError(
    `Depth Chart is already running for this folder at ${url} with its own settings, so it cannot take ${names.join(' or ')}. ` +
      `Stop it first, or ${fixes.join(', or ')}.`,
  );
}

/** Starts a server for the folder, for as long as the command runs. Without --port, a taken default port gives way to any free one. */
async function startOwn(opts: RunOptions, upstreams: Record<'openai' | 'anthropic', UpstreamChoice>, env: NodeJS.ProcessEnv): Promise<RunningServer> {
  const base = {
    dir: opts.dir,
    openaiUpstream: upstreams.openai.url,
    anthropicUpstream: upstreams.anthropic.url,
    // the command is what matters here: an unbuilt UI only means the page says so
    uiDir: uiDir().path,
    env,
    temporary: true,
  };
  try {
    return await startServer({ ...base, port: opts.port ?? DEFAULT_PORT });
  } catch (err) {
    if (err instanceof PortInUseError && opts.port === null) return startServer({ ...base, port: 0 });
    throw err;
  }
}

function why(err: Error): string {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' ? 'not found' : code === 'EACCES' ? 'permission denied' : err.message;
}

/** Runs the command with stdio passed through, and resolves when it has ended. */
function runChild(command: string[], env: NodeJS.ProcessEnv, cwd: string, forward: (child: ChildProcess) => void): Promise<Ending> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      // an argument array and no shell: nothing in the command is interpreted twice. On Windows a
      // .cmd or .bat goes through cmd.exe, each argument quoted so that it arrives as it was given.
      const [name, ...rest] = command;
      const { file, args, options }: Launch = process.platform === 'win32' ? windowsLaunch(command, env, cwd) : { file: name, args: rest, options: {} };
      child = spawn(file, args, { stdio: 'inherit', env, cwd, ...options });
    } catch (err) {
      return resolve({ error: err as Error });
    }
    // after a failed start 'exit' may or may not follow; the first ending wins
    child.once('error', (error) => {
      if (child.pid === undefined) resolve({ error });
    });
    child.once('exit', (code, signal) => resolve({ code, signal }));
    forward(child);
  });
}

/** `depthchart run -- <command…>`. Resolves with the command's exit code. */
export async function runCommand(argv: string[], io: CliIo, cwd: string): Promise<number> {
  const opts = parseRunArgs(argv, cwd);
  if (opts.help) {
    io.out(helpFor('run'));
    return 0;
  }
  requireFolder(opts.dir);
  const env = io.env ?? process.env;
  const signals = io.signals ?? process;

  let own: RunningServer | null = null;
  // a server that is closing is waited for: attached to, it would answer 503 to every call
  const running = await serverAfterClose(opts.dir, io);
  // that server closes when its own command ends, and this command's calls would then fail
  if (running?.temporary) {
    io.err(ANOTHER_RUN);
    return 2;
  }
  let url = running?.url ?? null;
  if (running) {
    refuseWhatItCannotTake(opts, env, running);
  } else {
    const upstreams = chooseUpstreams(opts, env, opts.port ?? DEFAULT_PORT);
    try {
      own = await startOwn(opts, upstreams, env);
      url = own.url;
    } catch (err) {
      // one started meanwhile
      if (!(err instanceof AlreadyRunningError)) {
        io.err(`Depth Chart could not start: ${shown(err instanceof Error ? err.message : String(err))}`);
        return 1;
      }
      if (err.temporary) {
        io.err(ANOTHER_RUN);
        return 2;
      }
      // that server answered /healthz for this folder: it is the folder's own
      refuseWhatItCannotTake(opts, env, (await runningServer(opts.dir)) ?? { url: err.url });
      url = err.url;
    }
    if (own) {
      io.err(`Depth Chart is recording this command's model calls. UI: ${own.url}`);
      for (const warning of upstreamWarnings({ openaiUpstream: upstreams.openai.url, anthropicUpstream: upstreams.anthropic.url })) io.err(warning);
      // One line per provider, the default included: replays started from its UI go there too,
      // and an address the app loads from its own files is invisible to Depth Chart.
      for (const provider of PROVIDERS) {
        const { url: to, from } = upstreams[provider.key];
        const had = namedBy(env, provider.variable, opts.port ?? DEFAULT_PORT);
        const why =
          from === 'variable'
            ? `from ${provider.variable}`
            : from === 'flag'
              ? had !== null && had !== to
                ? `${provider.flag}, which wins over ${provider.variable}`
                : provider.flag
              : `the default; if the app uses another address, pass ${provider.flag}`;
        // the address without any credentials or query it may carry
        io.err(`${provider.label} calls are forwarded to ${shown(safeUpstream(new URL(to)))} (${why})`);
      }
    }
  }
  if (!own) {
    io.err(`Using the Depth Chart already running for this folder at ${url}.`);
    io.err('Calls are forwarded where that Depth Chart was told to send them; its Status page lists the addresses.');
  }
  const upgrade = await upgradeNotice(opts.dir);
  if (upgrade) io.err(shown(upgrade));

  const addresses = { OPENAI_BASE_URL: `${url}/openai/v1`, ANTHROPIC_BASE_URL: `${url}/anthropic` };
  let child: ChildProcess | null = null;
  let exited = false;
  const passNow = (signal: Signal) => () => child?.kill(signal);
  let later: NodeJS.Timeout | undefined;
  const passLater = () => {
    clearTimeout(later);
    later = setTimeout(() => {
      if (!exited) child?.kill('SIGINT');
    }, SIGINT_PASS_AFTER_MS);
  };
  // still a listener: without one, Node would end run at once, and the recordings still being written with it
  const keep = () => undefined;
  // the console gave the first Ctrl+C or Ctrl+Break to the command; one more while it runs ends it
  let presses = 0;
  let endedHere = false;
  const again = () => {
    presses += 1;
    if (presses < 2 || exited || child === null || endedHere) return;
    endedHere = true;
    child.kill();
    io.err('The command was still running at a second Ctrl+C or Ctrl+Break, so Depth Chart ended it.');
  };
  const listeners = CAUGHT.map((signal) => {
    const when = passing(signal, process.platform, io.foreground === true);
    return [signal, when === 'now' ? passNow(signal) : when === 'later' ? passLater : when === 'again' ? again : keep] as const;
  });
  for (const [signal, listener] of listeners) signals.on(signal, listener);
  const startedAt = new Date();
  let ending: Ending;
  try {
    ending = await runChild(opts.command, { ...env, ...addresses }, io.cwd ?? process.cwd(), (started) => {
      child = started;
    });
    exited = true;
    clearTimeout(later);
    // Closing waits for the recordings still being written. Signals stay caught until it
    // is done, so a second Ctrl+C, or the terminal closing, cannot cut it short.
    if (own) await own.close();
  } finally {
    clearTimeout(later);
    for (const [signal, listener] of listeners) signals.off(signal, listener);
  }

  if ('error' in ending) {
    io.err(`Could not run ${shown(opts.command[0])}: ${shown(why(ending.error))}`);
    // as a shell says it
    return (ending.error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 1;
  }
  const recorded = await recordedSince(opts.dir, startedAt);
  io.err(recorded > 0 ? `${plural(recorded, 'call')} recorded.` : 'No calls recorded: check that your app uses OPENAI_BASE_URL or ANTHROPIC_BASE_URL.');
  if (ending.signal) {
    // said already; and as a shell says a Ctrl+C: 128 + 2
    if (endedHere) return 130;
    io.err(`The command was ended by ${ending.signal}.`);
    // as a shell says it: 128 and the signal's number
    return 128 + (constants.signals[ending.signal] ?? 0);
  }
  return ending.code ?? 1;
}
