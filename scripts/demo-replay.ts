// The no-cost replay: the sample app's extract-invoice prompt on fake-terse and
// fake-json-broken, sent to the fake provider that `pnpm demo:fake` runs. It shows the
// estimate and asks before sending, as a real replay does.
import { processIo } from '../src/cli/io.js';
import { fakePort, runDemoReplay } from './demo.js';

let port: number;
try {
  port = fakePort(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}
const code = await runDemoReplay(process.argv.slice(2), processIo, { port, cwd: process.cwd() });
process.exit(code);
