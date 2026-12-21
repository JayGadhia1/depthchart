import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:os';
import { noProxyForLoopback } from '../proxy/direct.js';
import { anthropicRoot } from '../proxy/upstream.js';
import { safeUpstream } from '../record/redact.js';
import { AlreadyRunningError, runningServer, type InstanceFile } from '../server/instance.js';
import { broadFolderWarning, serverAfterClose, startupProblem } from './folder.js';
import { GOOGLE_UPSTREAM, PortInUseError, startServer, type RunningServer } from '../server/server.js';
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
import { stoppedLine, uiDir } from './start.js';
import { windowsLaunch, type Launch } from './windows.js';

type Ending = { code: number | null; signal: NodeJS.Signals | null } | { error: Error };

/**
 * `variables`: where the command's libraries read each provider's address, in the order the first
 * one set wins. The official SDKs and the Vercel AI SDK read the first; LangChain JS reads the
 * second before it (OPENAI_API_BASE, ANTHROPIC_API_URL). The command is given Depth Chart's
 * address under every one.
 */
const PROVIDERS = [
  {
    key: 'openai',
    label: 'OpenAI',
    variables: ['OPENAI_BASE_URL', 'OPENAI_API_BASE'],
    flag: '--openai-upstream',
    option: 'openaiUpstream',
    fallback: DEFAULT_OPENAI_UPSTREAM,
  },
  {
    key: 'anthropic',
    label: 'Anthropic',
    variables: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_URL'],
    flag: '--anthropic-upstream',
    option: 'anthropicUpstream',
    fallback: DEFAULT_ANTHROPIC_UPSTREAM,
  },
] as const;

type ProviderEntry = (typeof PROVIDERS)[number];

/** How to name a prompt, as the app's empty screen and the help say it. */
export const NAMING_HINT = 'To name a prompt yourself, send the header x-depthchart-prompt: <name> with its calls.';

const ANOTHER_RUN =
  'Another `depthchart run` is recording in this folder. Start a shared server with `depthchart start`, then run both commands.';

/** Its upstreams are the demo's fake provider: an app's calls, and its key, are not for it. */
export const DEMO_RUNNING = 'A Depth Chart demo is running for this folder, with fake models. Stop it first, or run your app elsewhere.';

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

/** The first of a provider's variables that names an address, and which one it is. */
function firstNamed(env: NodeJS.ProcessEnv, provider: ProviderEntry, port: number): { variable: string; value: string } | null {
  for (const variable of provider.variables) {
    const value = namedBy(env, variable, port);
    if (value !== null) return { variable, value };
  }
  return null;
}

/** An address as the terminal may show it: origin and path, never user info or a query, which can carry a key. */
function shownAddress(value: string): string {
  try {
    return shown(safeUpstream(new URL(value)));
  } catch {
    return 'not a URL';
  }
}

/**
 * The same address as Depth Chart forwards to it: origin and path, the host in any case, a default
 * port or none, whatever the trailing slashes. User info and a query are dropped from an upstream
 * anyway, so two values that differ only there are one address (and would be shown alike).
 */
function sameAddress(a: string, b: string): boolean {
  try {
    return safeUpstream(new URL(a)) === safeUpstream(new URL(b));
  } catch {
    return a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '');
  }
}

/**
 * Both of a provider's variables name an address, and not the same one: which one the app reads
 * depends on its library, so where its calls (and its key) would go cannot be told. Refused, naming
 * both, rather than one picked in silence.
 */
function refuseTwoAddresses(env: NodeJS.ProcessEnv, provider: ProviderEntry, port: number): void {
  const named = provider.variables.flatMap((variable) => {
    const value = namedBy(env, variable, port);
    return value === null ? [] : [{ variable, value }];
  });
  if (named.length < 2 || sameAddress(named[0].value, named[1].value)) return;
  const [first, second] = named;
  throw new CliUsageError(
    `${first.variable} (${shownAddress(first.value)}) and ${second.variable} (${shownAddress(second.value)}) name different addresses for ${provider.label}, ` +
      `so Depth Chart cannot tell where your app's ${provider.label} calls go. Unset one of them, or pass ${provider.flag}.`,
  );
}

/**
 * Where each provider's calls go when `run` starts its own server on `port`. Depth Chart
 * passes calls through, so the app's key must go where it would have gone without it:
 * the flag if given, else the address the command's own variable names (an OpenRouter
 * or company gateway), else the provider's own.
 */
export function chooseUpstreams(opts: RunOptions, env: NodeJS.ProcessEnv, port: number): Record<'openai' | 'anthropic', UpstreamChoice> {
  const choose = (provider: ProviderEntry): UpstreamChoice => {
    const flag = opts[provider.option];
    if (flag !== null) return { url: flag, from: 'flag' };
    refuseTwoAddresses(env, provider, port);
    const named = firstNamed(env, provider, port);
    if (named !== null) return { url: upstream(named.value, named.variable), from: 'variable' };
    return { url: provider.fallback, from: 'default' };
  };
  return { openai: choose(PROVIDERS[0]), anthropic: choose(PROVIDERS[1]) };
}

/**
 * `value` names exactly the address the running server forwards to (as server.json says it,
 * origin and path). One carrying user info or a query is not the same: the server would drop them.
 */
function isTheirs(value: string, theirs: string | undefined, provider: ProviderEntry['key'] | 'google'): boolean {
  if (theirs === undefined) return false;
  try {
    const url = new URL(value);
    // the server takes an Anthropic address ending in /v1 as the API root, and says it so
    const as = provider === 'anthropic' ? anthropicRoot(url) : url;
    return !url.username && !url.password && !url.search && !url.hash && safeUpstream(as) === theirs;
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
    if (flag !== null && !isTheirs(flag, theirs, provider.key)) names.push(provider.flag);
    for (const variable of provider.variables) {
      const named = namedBy(env, variable, port);
      if (named !== null && !isTheirs(named, theirs, provider.key)) names.push(variable);
    }
  }
  // where its replays on Google go: Google's own address for a server.json that does not say
  if (opts.googleUpstream !== null) {
    const theirs = server.upstreams === undefined ? undefined : (server.upstreams.google ?? GOOGLE_UPSTREAM);
    if (!isTheirs(opts.googleUpstream, theirs, 'google')) names.push('--google-upstream');
  }
  if (names.length === 0) return;
  const fixes = names.map((name) => (name.startsWith('--') ? `drop ${name}` : `unset ${name}`));
  throw new CliUsageError(
    `Depth Chart is already running for this folder at ${url} with its own settings, so it cannot take ${names.join(' or ')}. ` +
      `Stop it first, or ${fixes.join(', or ')}.`,
  );
}

/** Starts a server for the folder, for as long as the command runs. Without --port, a taken default port gives way to any free one. */
async function startOwn(
  opts: RunOptions,
  upstreams: Record<'openai' | 'anthropic', UpstreamChoice>,
  env: NodeJS.ProcessEnv,
  onProblem: (line: string) => void,
): Promise<RunningServer> {
  const base = {
    dir: opts.dir,
    openaiUpstream: upstreams.openai.url,
    anthropicUpstream: upstreams.anthropic.url,
    ...(opts.googleUpstream !== null && { googleUpstream: opts.googleUpstream }),
    // the command is what matters here: an unbuilt UI only means the page says so
    uiDir: uiDir().path,
    env,
    temporary: true,
    onProblem,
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
  if (running?.demo) {
    io.err(DEMO_RUNNING);
    return 2;
  }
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
      // the command's output goes to the same terminal: each line is marked as Depth Chart's
      own = await startOwn(opts, upstreams, env, (line) => io.err(shown(line)));
      url = own.url;
    } catch (err) {
      // one started meanwhile
      if (!(err instanceof AlreadyRunningError)) {
        io.err(shown(startupProblem(err, opts.dir) ?? `Depth Chart could not start: ${err instanceof Error ? err.message : String(err)}`));
        return 1;
      }
      if (err.temporary) {
        io.err(ANOTHER_RUN);
        return 2;
      }
      // that server answered /healthz for this folder: it is the folder's own
      const meanwhile = await runningServer(opts.dir);
      if (meanwhile?.demo) {
        io.err(DEMO_RUNNING);
        return 2;
      }
      refuseWhatItCannotTake(opts, env, meanwhile ?? { url: err.url });
      url = err.url;
    }
    if (own) {
      io.err(`Depth Chart is recording this command's model calls. UI: ${own.url}`);
      const broad = broadFolderWarning(opts.dir);
      if (broad) io.err(shown(broad));
      for (const warning of upstreamWarnings({ openaiUpstream: upstreams.openai.url, anthropicUpstream: upstreams.anthropic.url, googleUpstream: opts.googleUpstream })) {
        io.err(warning);
      }
      for (const note of own.notes) io.err(shown(note));
      // One line per provider, the default included: replays started from its UI go there too,
      // and an address the app loads from its own files is invisible to Depth Chart.
      for (const provider of PROVIDERS) {
        const { url: to, from } = upstreams[provider.key];
        const had = firstNamed(env, provider, opts.port ?? DEFAULT_PORT);
        const why =
          from === 'variable'
            ? `from ${had?.variable ?? provider.variables[0]}`
            : from === 'flag'
              ? had !== null && had.value !== to
                ? `${provider.flag}, which wins over ${had.variable}`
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

  // under every name a library reads, so none of them skips Depth Chart
  const addresses = Object.fromEntries(
    PROVIDERS.flatMap((provider) => provider.variables.map((variable) => [variable, provider.key === 'openai' ? `${url}/openai/v1` : `${url}/anthropic`])),
  );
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
  // stopped by a signal (Ctrl+C, the terminal closing): then what still points at its own server is said
  let signalled = false;
  const noting = (listener: () => void) => () => {
    signalled = true;
    listener();
  };
  const listeners = CAUGHT.map((signal) => {
    const when = passing(signal, process.platform, io.foreground === true);
    return [signal, noting(when === 'now' ? passNow(signal) : when === 'later' ? passLater : when === 'again' ? again : keep)] as const;
  });
  for (const [signal, listener] of listeners) signals.on(signal, listener);
  const startedAt = new Date();
  // Depth Chart's address is on this machine: an app whose HTTP client honours an env proxy (Node's
  // NODE_USE_ENV_PROXY, among others) would otherwise send its calls, key and all, to that proxy
  const childEnv = { ...env, ...addresses };
  noProxyForLoopback(childEnv);
  let ending: Ending;
  try {
    ending = await runChild(opts.command, childEnv, io.cwd ?? process.cwd(), (started) => {
      child = started;
    });
    exited = true;
    clearTimeout(later);
    // Closing waits for the recordings still being written. Signals stay caught until it
    // is done, so a second Ctrl+C, or the terminal closing, cannot cut it short.
    if (own) {
      await own.close();
      if (signalled) io.err(stoppedLine(own.url));
    }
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
  // said where a first-time user looks, once there are calls to name
  if (recorded > 0) io.err(NAMING_HINT);
  if (ending.signal) {
    // said already; and as a shell says a Ctrl+C: 128 + 2
    if (endedHere) return 130;
    io.err(`The command was ended by ${ending.signal}.`);
    // as a shell says it: 128 and the signal's number
    return 128 + (constants.signals[ending.signal] ?? 0);
  }
  return ending.code ?? 1;
}
