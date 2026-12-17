// Sends the sample calls through Depth Chart.
//
// With no DEPTHCHART_DEMO_*_MODEL variable set this is the fake demo: it uses a
// placeholder key and model, sends only to this machine, and never reads your real
// API keys. Naming a model switches that provider to your real key.
import { configFrom, refuseFakeForRealCalls, type Config } from './config.js';
import { runAll } from './run.js';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

let cfg: Config;
try {
  cfg = configFrom(process.env);
  await refuseFakeForRealCalls(cfg);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}

if (cfg.real) {
  console.log('Real mode: these calls go to the real provider and are billed to your key.');
  if (!cfg.openaiModel) console.log('Skipping the OpenAI prompts (DEPTHCHART_DEMO_OPENAI_MODEL is not set).');
  if (!cfg.anthropicModel) console.log('Skipping the Anthropic prompts (DEPTHCHART_DEMO_ANTHROPIC_MODEL is not set).');
} else {
  console.log('Fake mode: placeholder key and model, nothing is billed. Start Depth Chart with "pnpm demo:fake" first.');
}
for (const note of cfg.notes) console.log(note);

try {
  const made = await runAll(cfg);
  console.log(`Done: ${made} calls sent through Depth Chart.`);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  fail(`A call failed: ${message}\nIs Depth Chart running? Start it with "pnpm demo:fake" (or "pnpm demo:real").`);
}
