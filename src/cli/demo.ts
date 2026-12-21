// `depthchart demo`: the whole flow with no key and no app. A fake provider on this machine
// answers every provider's calls; a sample app's calls are sent through Depth Chart; the app opens
// on them, in demo mode, to replay them on the fake's models at made-up prices.
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeProvider, type FakeProvider, type FakeProviderOptions } from '../demo/fake.js';
import { DEMO_PRICES } from '../demo/prices.js';
import { SAMPLE_CALLS, sendSampleCalls } from '../demo/send.js';
import { DEMO_FAKE_OPTIONS, DEMO_KEY, dropProviderVariables, setDemoKeys } from '../demo/settings.js';
import { directFetch, noProxyForLoopback } from '../proxy/direct.js';
import { AlreadyRunningError } from '../server/instance.js';
import { PortInUseError, startServer, type RunningServer } from '../server/server.js';
import { holdsData, upgradeNotice } from '../store/legacy.js';
import { DEPTHCHART_DIR } from '../store/paths.js';
import { safeRead, SMALL_FILE_BYTES } from '../store/safeRead.js';
import { recordedSince, refuseSymlink, writeAtomic } from '../store/store.js';
import { parseDemoArgs, requireFolder } from './args.js';
import { openBrowser } from './browser.js';
import { serverAfterClose, startupProblem } from './folder.js';
import { helpFor } from './help.js';
import { CliUsageError, plural, shown, type CliIo } from './io.js';
import { alreadyRunning, closeOnStop, nextSignal, uiDir } from './start.js';

/** Left in a folder the demo records in, so that it can be opened again with --dir. */
export const DEMO_MARK = join(DEPTHCHART_DIR, 'demo.json');

/** What the terminal says once the calls are in: what to try, in at most four lines. */
export const DEMO_TIPS = [
  'Open a prompt and press Replay.',
  'Pick up to three models, press Estimate, then Run.',
  'The models are fake and the prices made up; nothing leaves this machine.',
];

/** How long the recordings of the calls just sent may take to be written before the count is said anyway. */
const RECORDED_WAIT_MS = 10_000;

/** What only code can ask of `demo`, never its command line: tests serve a stand-in UI, and read what the fake provider is sent. */
export interface DemoSettings {
  uiDir?: string;
  startFake?: (options: FakeProviderOptions) => Promise<FakeProvider>;
}

/** How many calls the demo made in `dir`, as its mark says; null with no mark, or one that cannot be read. */
async function markedCalls(dir: string): Promise<number | null> {
  try {
    // a mark can come with a folder: read with the care any file of a folder's is
    const mark = JSON.parse(await safeRead(join(dir, DEMO_MARK), SMALL_FILE_BYTES)) as { calls?: unknown };
    return Number.isSafeInteger(mark.calls) && (mark.calls as number) >= 0 ? (mark.calls as number) : null;
  } catch {
    return null;
  }
}

/**
 * Whether the demo may record in `dir`: it holds nothing recorded, or only the calls the demo made
 * there (no more recordings than its mark says). An earlier version's recordings count too.
 */
async function isTheDemos(dir: string): Promise<boolean> {
  if ((await upgradeNotice(dir)) !== null) return false;
  if (!(await holdsData(dir))) return true;
  const made = await markedCalls(dir);
  return made !== null && (await recordedSince(dir, new Date(0))) <= made;
}

/**
 * Says, in the folder, that the demo recorded its calls there, all of them: --dir then opens it
 * again. Written as the store writes: the folder may have come from someone else, with a link in
 * place of .depthchart or of the mark, and a write must never go where a link points. A link at
 * the mark is replaced by the rename, not followed.
 */
async function markTheDemos(dir: string): Promise<void> {
  const mark = {
    note: 'Made by depthchart demo: the recordings here are a sample app’s calls, answered by a fake provider. Open them again with depthchart demo --dir and this folder.',
    calls: SAMPLE_CALLS,
  };
  await refuseSymlink(join(dir, DEPTHCHART_DIR), '.depthchart');
  await writeAtomic(join(dir, DEMO_MARK), `${JSON.stringify(mark, null, 2)}\n`);
}

/** A folder as a command line takes it: in double quotes when it holds anything but plain characters. */
const asArgument = (path: string) => (/^[\w@%+=:,./\\-]+$/.test(path) ? path : `"${path}"`);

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
  /** Made here: taken away again when the demo cannot start in it. */
  let made = false;
  let had = false;
  if (opts.dir === null) {
    dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'depthchart-demo-')));
    made = true;
  } else {
    requireFolder(opts.dir);
    dir = opts.dir;
    if (!(await isTheDemos(dir))) {
      throw new CliUsageError(`${shown(dir)} holds recordings that are not the demo's own. Name an empty folder with --dir, or leave --dir out for a new one.`);
    }
    had = await holdsData(dir);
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
  const fake = await (settings.startFake ?? startFakeProvider)({ ...DEMO_FAKE_OPTIONS, remember: false });
  let server: RunningServer;
  try {
    server = await startServer({
      dir,
      port: opts.port ?? 0,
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
  /** The folder holds all the demo's calls, and says so: it can be opened again. */
  let whole = had;
  try {
    await setDemoKeys(server);
    io.out('Depth Chart demo: fake models, made-up prices, no key needed, nothing billed.');
    io.out('');
    io.out(`  UI:      ${server.url}`);
    io.out(`  Folder:  ${shown(dir)}`);
    io.out('');
    if (opts.open) (io.open ?? openBrowser)(server.url);
    if (had) io.out('The demo’s calls are already in this folder.');
    else {
      io.out(`Sending a sample app’s ${SAMPLE_CALLS} calls through Depth Chart…`);
      await sendSampleCalls(server.url, { key: DEMO_KEY, signal: stopping.signal });
    }
    const { calls, prompts } = await recordedAtLeast(server, had ? 0 : SAMPLE_CALLS, stopping.signal);
    if (!stopping.signal.aborted) {
      if (!had) {
        await markTheDemos(dir);
        whole = true;
      }
      io.out(`${plural(calls, 'call')} recorded, in ${plural(prompts, 'prompt')}.`);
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
    io.err(`The demo has stopped. Its recordings are in ${shown(dir)}`);
    if (whole) io.err(`To open them again: depthchart demo --dir ${asArgument(shown(dir))}`);
  }
  // stopped before the recordings were saved, or it could not run: not a clean stop
  return failed || stoppedNow ? 1 : 0;
}
