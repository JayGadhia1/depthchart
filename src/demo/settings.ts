// What the no-cost demo runs with, in one place: `depthchart demo`, and `pnpm demo:fake` and
// `pnpm demo:replay` in the repository (scripts/demo.ts). Every provider's address is the fake
// provider on this machine (fake.ts), and every key is made up. Nothing here reads a key or an
// address from the environment or from a file.
import { directFetch } from '../proxy/direct.js';
import { ENV_NAMES } from '../replay/keys.js';
import type { FakeProviderOptions } from './fake.js';

/** Long enough to pass for a key, and plainly not one. */
export const DEMO_KEY = 'fake-key-for-the-depthchart-demo';

/**
 * How the demo runs the fake: a short pause between stream chunks, so streaming is visible, each
 * model answering in its own fixed time, so the demo's speeds compare as real models' would, and
 * nothing it is sent kept. `depthchart demo` and `pnpm demo:fake` both run it so; neither has the
 * tests' switches, so only the demo's models are answered.
 */
export const DEMO_FAKE_OPTIONS = { chunkDelayMs: 20, demoLatency: true, remember: false } as const satisfies FakeProviderOptions;

/**
 * Every variable a provider's key or address is read from, by Depth Chart (replay/keys.ts,
 * cli/run.ts) and by the provider libraries it ships with: the demo takes them all out of its
 * own environment, so nothing it runs can read a real key or a real address.
 */
export const PROVIDER_VARIABLES: readonly string[] = [
  ...Object.values(ENV_NAMES),
  // the Vercel AI SDK's gateway, which comes with the provider libraries
  'AI_GATEWAY_API_KEY',
  'VERCEL_OIDC_TOKEN',
  // the addresses: the official SDKs and the Vercel AI SDK read the first of each, LangChain the second
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_URL',
];

const DROPPED = new Set(PROVIDER_VARIABLES);

/** Takes every provider variable out of `env`, under any case of its name (Windows ignores case). */
export function dropProviderVariables(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) if (DROPPED.has(name.toUpperCase())) delete env[name];
}

/**
 * Gives the demo's server the made-up key for every provider, for this session, as the replay
 * dialog would. They then show as the demo's own ("set in this session"), not as if they came
 * from the shell.
 */
export async function setDemoKeys(server: { url: string; token: string }): Promise<void> {
  for (const provider of Object.keys(ENV_NAMES)) {
    const res = await directFetch(`${server.url}/api/keys`, {
      method: 'POST',
      headers: { 'x-depthchart-token': server.token, 'content-type': 'application/json' },
      body: JSON.stringify({ provider, key: DEMO_KEY }),
    });
    if (!res.ok) throw new Error(`the demo's ${provider} key was refused (${res.status})`);
  }
}
