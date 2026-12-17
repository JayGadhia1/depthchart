// The no-cost demo: a fake model provider plus Depth Chart pointed at it, with made-up keys,
// so that recording and replaying need no real model and nothing configured.
// Then run `pnpm demo:calls` and `pnpm demo:replay` in another terminal.
import { AlreadyRunningError } from '../src/server/instance.js';
import { PortInUseError, startServer, type RunningServer } from '../src/server/server.js';
import { openBrowser } from '../src/cli/browser.js';
import { banner, interrupted, uiDir } from '../src/cli/start.js';
import { startFakeProvider, type FakeProvider } from '../test/fakes/provider.js';
import { DEMO_FAKE_OPTIONS, demoNotes, demoServerOptions, fakeAddresses, fakePort, setDemoKeys } from './demo.js';

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

let port: number;
try {
  port = fakePort(process.env);
} catch (err) {
  fail(message(err), 2);
}
let start: ReturnType<typeof demoServerOptions>;
try {
  start = demoServerOptions(process.argv.slice(2), fakeAddresses(port), process.cwd());
} catch (err) {
  fail(`${message(err)}\npnpm demo:fake takes --port <n> and --no-open.`, 2);
}
const ui = uiDir();
if (!ui.built) fail('The UI is not built. Run: pnpm build');

let fake: FakeProvider;
try {
  // streaming that can be seen, and each model's own time to answer
  fake = await startFakeProvider({ ...DEMO_FAKE_OPTIONS, port });
} catch (err) {
  if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
    fail(`Port ${port} is in use, so the fake provider cannot start. Set DEPTHCHART_FAKE_PORT to another port for demo:fake and demo:replay.`);
  }
  fail(`The fake provider could not start on port ${port}: ${message(err)}`);
}
console.log(`Fake model provider on ${fake.url}: canned answers, no real model, nothing billed.\n`);

let server: RunningServer;
try {
  server = await startServer({ ...start.options, uiDir: ui.path });
  await setDemoKeys(server).catch(async (err: unknown) => {
    await server.close();
    throw err;
  });
} catch (err) {
  await fake.close();
  if (err instanceof PortInUseError) fail(`Port ${start.options.port} is in use. Try: pnpm demo:fake --port ${start.options.port + 1}`);
  if (err instanceof AlreadyRunningError) fail(err.message);
  fail(`Depth Chart could not start: ${message(err)}`);
}

console.log(banner(server));
console.log('');
for (const line of demoNotes(fakeAddresses(port), server.port)) console.log(line);
if (start.open) openBrowser(server.url);

await interrupted(process);
await server.close();
await fake.close();
process.exit(0);
