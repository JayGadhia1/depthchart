import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlreadyRunningError } from '../server/instance.js';
import { PortInUseError, startServer, type RunningServer } from '../server/server.js';
import { upgradeNotice } from '../store/legacy.js';
import { parseCliArgs, requireFolder, upstreamWarnings } from './args.js';
import { serverAfterClose } from './folder.js';
import { fullHelp, helpFor } from './help.js';
import { shown, type CliIo, type Signal, type Signals } from './io.js';

/** What the terminal shows on start. The session token is never printed. */
export function banner(server: RunningServer): string {
  return [
    'Depth Chart is recording.',
    '',
    `  UI:        ${server.url}`,
    '',
    'Point your app at Depth Chart with one of:',
    `  OPENAI_BASE_URL=${server.url}/openai/v1`,
    `  ANTHROPIC_BASE_URL=${server.url}/anthropic`,
    '',
    'Press Ctrl+C to stop.',
  ].join('\n');
}

/** The built UI: next to the compiled CLI (dist/ui), or in dist/ when running from source. `built` is false when there is none. */
export function uiDir(): { path: string; built: boolean } {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, '..', 'ui'), join(here, '..', '..', 'dist', 'ui')];
  const found = candidates.find((candidate) => existsSync(join(candidate, 'index.html')));
  return { path: found ?? candidates[0], built: found !== undefined };
}

export const alreadyRunning = (url: string) => new AlreadyRunningError(url).message;

export function openBrowser(url: string): void {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  try {
    // an argument array, never a shell string
    const child = spawn(command as string, args as string[], { stdio: 'ignore', detached: true });
    child.on('error', () => {
      // no browser opener on this machine: the URL is in the banner
    });
    child.unref();
  } catch {
    // same
  }
}

const SAVING = 'Saving recordings before stopping… (press Ctrl+C again to stop now)';
/** A close quicker than this says nothing. */
const SAY_SAVING_AFTER_MS = 300;

/** What stops a command. SIGHUP: the terminal closed or the ssh session dropped, and the server must still close. */
export const STOPPING: Signal[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** Resolves at the first SIGINT, SIGTERM or SIGHUP; `stop()` takes its listeners away if none came. */
function nextSignal(signals: Signals): { arrived: Promise<void>; stop(): void } {
  let stop = () => {};
  const arrived = new Promise<void>((resolve) => {
    const on = () => {
      stop();
      resolve();
    };
    stop = () => {
      for (const signal of STOPPING) signals.off(signal, on);
    };
    for (const signal of STOPPING) signals.on(signal, on);
  });
  return { arrived, stop };
}

/** Resolves at the first SIGINT, SIGTERM or SIGHUP. */
export function interrupted(signals: Signals): Promise<void> {
  return nextSignal(signals).arrived;
}

/** What only code can ask of `start`, never its command line: tests serve a stand-in UI. */
export interface StartSettings {
  uiDir?: string;
}

/** `depthchart [start]`. `named`: the command word was typed, so --help shows this command only. */
export async function startCommand(argv: string[], io: CliIo, cwd: string, named: boolean, settings: StartSettings = {}): Promise<number> {
  const opts = parseCliArgs(argv, cwd);
  if (opts.help) {
    io.out(named ? helpFor('start') : fullHelp());
    return 0;
  }
  requireFolder(opts.dir);

  const running = await serverAfterClose(opts.dir, io);
  if (running) {
    io.err(alreadyRunning(running.url));
    return 1;
  }
  const ui = settings.uiDir === undefined ? uiDir() : { path: settings.uiDir, built: true };
  if (!ui.built) {
    io.err('The UI is not built. Run: pnpm build');
    return 1;
  }

  let server: RunningServer;
  try {
    server = await startServer({
      dir: opts.dir,
      port: opts.port,
      openaiUpstream: opts.openaiUpstream,
      anthropicUpstream: opts.anthropicUpstream,
      uiDir: ui.path,
      env: io.env,
    });
  } catch (err) {
    if (err instanceof PortInUseError) io.err(`Port ${opts.port} is in use. Try: depthchart --port ${opts.port + 1}`);
    else if (err instanceof AlreadyRunningError) io.err(err.message);
    else io.err(`Depth Chart could not start: ${shown(err instanceof Error ? err.message : String(err))}`);
    return 1;
  }

  io.out(banner(server));
  for (const warning of upstreamWarnings(opts)) io.err(warning);
  const upgrade = await upgradeNotice(opts.dir);
  if (upgrade) io.err(shown(upgrade));
  if (opts.open) openBrowser(server.url);

  const signals = io.signals ?? process;
  await interrupted(signals);
  // Closing waits for the recordings still being written, up to some seconds: said, so the wait is
  // not mistaken for a hang, with the way out.
  const closing = server.close();
  const saying = setTimeout(() => io.err(SAVING), SAY_SAVING_AFTER_MS);
  const again = nextSignal(signals);
  const stoppedNow = await Promise.race([closing.then(() => false), again.arrived.then(() => true)]);
  clearTimeout(saying);
  again.stop();
  // stopped before the recordings were saved: not a clean stop
  return stoppedNow ? 1 : 0;
}
