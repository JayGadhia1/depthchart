// `depthchart demo`: the whole flow with no key and no app. A fake provider on this machine
// answers every provider's calls; a sample app's calls are sent through Depth Chart; the app opens
// on them, in demo mode, to replay them on the fake's models at made-up prices.
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeProvider, type FakeProvider, type FakeProviderOptions } from '../demo/fake.js';
import { folderState, recordedIds, writeMark } from '../demo/mark.js';
import { DEMO_PRICES } from '../demo/prices.js';
import { SAMPLE_CALLS, sendSampleCalls } from '../demo/send.js';
import { DEMO_FAKE_OPTIONS, DEMO_KEY, dropProviderVariables, setDemoKeys } from '../demo/settings.js';
import { directFetch, noProxyForLoopback } from '../proxy/direct.js';
import { AlreadyRunningError } from '../server/instance.js';
import { PortInUseError, startServer, type RunningServer } from '../server/server.js';
import { parseDemoArgs, requireFolder } from './args.js';
import { openBrowser } from './browser.js';
import { serverAfterClose, startupProblem } from './folder.js';
import { helpFor } from './help.js';
import { CliUsageError, plural, shown, type CliIo } from './io.js';
import { alreadyRunning, closeOnStop, nextSignal, uiDir } from './start.js';

export { DEMO_MARK } from '../demo/mark.js';

/** What the terminal says once the calls are in: what to try, in at most four lines. */
export const DEMO_TIPS = [
  'Open a prompt and press Replay.',
  'Pick up to three models, press Estimate, then Run.',
  'The models are fake and the prices made up; nothing leaves this machine.',
];

/** The demo's port unless --port says otherwise, or any free one when it is taken: not 4664, where apps look for a real Depth Chart. */
export const DEMO_PORT = 4665;

/** How long the recordings of the calls just sent may take to be written before the count is said anyway. */
const RECORDED_WAIT_MS = 10_000;

/** What only code can ask of `demo`, never its command line: tests serve a stand-in UI, and read what the fake provider is sent. */
export interface DemoSettings {
  uiDir?: string;
  startFake?: (options: FakeProviderOptions) => Promise<FakeProvider>;
}

/**
 * The command that opens `dir` again, ready to run, or null when no quoting makes it safe to paste.
 * POSIX shells: the path in single quotes, each single quote of its own written as '\'', unless it
 * holds a backslash (fish reads \' inside single quotes as a quote). Windows: in double quotes,
 * which cmd and PowerShell both take, unless the path holds what either reads inside them: a double
 * quote, % (cmd), $ or a backtick (PowerShell), or anything not ASCII (PowerShell takes the curly
 * double quotes as quotes).
 */
export function openAgainCommand(dir: string, platform: NodeJS.Platform = process.platform): string | null {
  const plain = /^[\w@+=:,./-]+$/;
  if (platform === 'win32') {
    if (/["%$`]|[^\x20-\x7e]/.test(dir)) return null;
    return `depthchart demo --dir ${/^[\w@+=:,.\\/-]+$/.test(dir) ? dir : `"${dir}"`}`;
  }
  if (plain.test(dir)) return `depthchart demo --dir ${dir}`;
  if (dir.includes('\\')) return null;
  return `depthchart demo --dir '${dir.replaceAll("'", "'\\''")}'`;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The calls the server holds and the prompts they make, from its API, as the app reads them. */
async function recorded(server: RunningServer): Promise<{ calls: number; prompts: number }> {
  const res = await directFetch(`${server.url}/api/groups`, { headers: { 'x-depthchart-token': server.token } });
  if (!res.ok) throw new Error(`the demo's server answered ${res.status}`);
  const groups = (await res.json()) as Array<{ calls: number }>;
  return { calls: groups.reduce((n, group) => n + group.calls, 0), prompts: groups.filter((group) => group.calls > 0).length };
}

/** Once at least `calls` are recorded, or after RECORDED_WAIT_MS, or when stopped: what is recorded by then. */
async function recordedAtLeast(server: RunningServer, calls: number, signal: AbortSignal): Promise<{ calls: number; prompts: number }> {
  const deadline = Date.now() + RECORDED_WAIT_MS;
  for (;;) {
    const now = await recorded(server);
    if (now.calls >= calls || Date.now() > deadline || signal.aborted) return now;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** `depthchart demo`. Resolves with 0 once Ctrl+C has stopped it, or 1 when it could not run. */
export async function demoCommand(argv: string[], io: CliIo, cwd: string, settings: DemoSettings = {}): Promise<number> {
  const opts = parseDemoArgs(argv, cwd);
  if (opts.help) {
    io.out(helpFor('demo'));
    return 0;
  }
  // Nothing the demo runs may read a real key or a provider's real address: not its server, not the
  // provider libraries, not a program it starts (the browser). Its own key is made up.
  dropProviderVariables(io.env ?? process.env);
  // Everything it sends stays on this machine: each request to 127.0.0.1 connects directly
  // (directFetch), and, should one not, Node's env proxy still passes this machine by.
  noProxyForLoopback(io.env ?? process.env);

  let dir: string;
  /** Made here, under the temporary folder: taken away again when it does not hold the demo's calls, all of them. */
  let made = false;
  /** The folder holds the demo's calls already: opened again, nothing is sent. */
  let had = false;
  if (opts.dir === null) {
    dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'depthchart-demo-')));
    made = true;
  } else {
    requireFolder(opts.dir);
    dir = opts.dir;
    const state = await folderState(dir);
    if (state === 'incomplete') {
      throw new CliUsageError(`${shown(dir)} holds a demo that was stopped before its calls were all sent: delete its .depthchart folder or name another folder.`);
    }
    if (state === 'other') {
      throw new CliUsageError(`${shown(dir)} is not empty, and not a folder the demo made. Name an empty folder with --dir, or leave --dir out for a new one.`);
    }
    had = state === 'demo';
  }
  const giveUp = async () => {
    if (made) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  // after the folder, so that a folder the demo must refuse is a usage error whatever else is wrong
  const ui = settings.uiDir === undefined ? uiDir() : { path: settings.uiDir, built: true };
  if (!ui.built) {
    io.err('The UI is not built. Run: pnpm build');
    await giveUp();
    return 1;
  }
  const running = await serverAfterClose(dir, io);
  if (running) {
    io.err(alreadyRunning(running.url, running.demo === true));
    await giveUp();
    return 1;
  }

  // on 127.0.0.1 only, at a port of the system's choosing, keeping nothing it is sent
  const fake = await (settings.startFake ?? startFakeProvider)(DEMO_FAKE_OPTIONS);
  const serve = (port: number) =>
    startServer({
      dir,
      port,
      // every provider, Google's replays included, is the fake
      openaiUpstream: fake.openaiBase,
      anthropicUpstream: fake.anthropicBase,
      googleUpstream: fake.googleBase,
      uiDir: ui.path,
      // none of the environment: the demo's made-up key is set for the session below
      env: {},
      demo: { prices: DEMO_PRICES, key: DEMO_KEY },
      onProblem: (line) => io.err(shown(line)),
    });
  let server: RunningServer;
  try {
    try {
      server = await serve(opts.port ?? DEMO_PORT);
    } catch (err) {
      // its usual port taken (another demo, say): any free one, unless --port named it
      if (!(err instanceof PortInUseError) || opts.port !== null) throw err;
      server = await serve(0);
    }
  } catch (err) {
    await fake.close();
    if (err instanceof PortInUseError) io.err(`Port ${err.port} is in use. Try: depthchart demo --port ${err.port + 1}`);
    else if (err instanceof AlreadyRunningError) io.err(err.message);
    else io.err(shown(startupProblem(err, dir) ?? `The demo could not start: ${message(err)}`));
    await giveUp();
    return 1;
  }

  // from now on Ctrl+C stops it, the calls being sent included
  const signals = io.signals ?? process;
  const stop = nextSignal(signals);
  const stopping = new AbortController();
  void stop.arrived.then(() => stopping.abort());
  let failed: string | null = null;
  /** The folder holds all the demo's calls, and its mark says so: it can be opened again. */
  let whole = had;
  try {
    await setDemoKeys(server);
    io.out('Depth Chart demo: fake models, made-up prices, no key needed, nothing billed.');
    io.out('');
    io.out(`  UI:      ${server.url}`);
    io.out(`  Folder:  ${shown(dir)}`);
    io.out('');
    if (had) io.out('The demo’s calls are already in this folder.');
    else {
      // marked before anything is sent: a folder left part-filled is then known for what it is
      await writeMark(dir, { ids: [], complete: false });
      const sending = `Sending a sample app’s ${SAMPLE_CALLS} calls through Depth Chart…`;
      const progress = io.progress;
      if (progress) progress(`${sending} 0 of ${SAMPLE_CALLS}`);
      else io.out(sending);
      await sendSampleCalls(server.url, { key: DEMO_KEY, signal: stopping.signal, onSent: (sent) => progress?.(`${sending} ${sent} of ${SAMPLE_CALLS}`, sent === SAMPLE_CALLS) });
    }
    const { calls, prompts } = await recordedAtLeast(server, had ? 0 : SAMPLE_CALLS, stopping.signal);
    if (!stopping.signal.aborted) {
      if (!had) {
        await writeMark(dir, { ids: await recordedIds(dir), complete: true });
        whole = true;
      }
      io.out(`${plural(calls, 'call')} recorded, in ${plural(prompts, 'prompt')}.`);
      // the app opens once every prompt holds all its calls, so nobody replays a half-filled one
      if (opts.open) (io.open ?? openBrowser)(server.url);
      io.out('');
      for (const tip of DEMO_TIPS) io.out(tip);
      io.out('');
      io.out('Press Ctrl+C to stop.');
    }
  } catch (err) {
    // stopped while the calls were being sent: that is no failure
    if (!stopping.signal.aborted) failed = `The demo stopped: ${shown(message(err))}`;
  }
  let stoppedNow = false;
  try {
    if (failed) io.err(failed);
    else await stop.arrived;
    stop.stop();
    // as start stops: saying so when saving takes a moment, a second Ctrl+C stopping it at once
    stoppedNow = await closeOnStop(server, io, signals);
  } finally {
    await fake.close().catch(() => undefined);
    for (const line of await stoppedLines(dir, { whole, made })) io.err(line);
  }
  // stopped before the recordings were saved, or it could not run: not a clean stop
  return failed || stoppedNow ? 1 : 0;
}

/**
 * What the demo says as it stops: where its recordings are and how to open them again, once it
 * sent all its calls. A folder it made for itself and did not fill is taken away.
 */
async function stoppedLines(dir: string, { whole, made }: { whole: boolean; made: boolean }): Promise<string[]> {
  if (!whole) {
    if (made) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      return ['The demo has stopped before its calls were all sent, so its temporary folder is removed.'];
    }
    // what it did record, so that named again the folder is known for a demo stopped part way
    await writeMark(dir, { ids: await recordedIds(dir), complete: false }).catch(() => undefined);
    return [`The demo has stopped before its calls were all sent: ${shown(dir)} holds only some of them. To start again, delete its .depthchart folder.`];
  }
  const where = made ? `The demo has stopped. Its recordings are in ${shown(dir)}, a temporary folder you can delete.` : `The demo has stopped. Its recordings are in ${shown(dir)}`;
  const command = openAgainCommand(shown(dir));
  return [where, command === null ? 'To open them again, run depthchart demo with --dir and that folder.' : `To open them again: ${command}`];
}
