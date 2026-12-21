// Fake mode or real mode, from the environment.
//
// With no DEPTHCHART_DEMO_*_MODEL variable set this is the fake demo: a placeholder key
// and model, sent only to this machine, and your real API keys are never read. Naming a
// model switches that provider to your real key.
// the demo's made-up key, the one a Depth Chart in demo mode answers
import { DEMO_KEY } from '../../../src/demo/settings.js';
import type { DemoConfig } from './run.js';

const DEFAULT_OPENAI = 'http://127.0.0.1:4664/openai/v1';
const DEFAULT_ANTHROPIC = 'http://127.0.0.1:4664/anthropic';

/** An address on this machine: where Depth Chart listens. */
function onThisMachine(address: string): boolean {
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(address).hostname);
  } catch {
    return false;
  }
}

export interface Config extends DemoConfig {
  real: boolean;
  /** Lines to print before the calls start. */
  notes: string[];
}

/** The header the fake provider puts on every answer (FAKE_MARK in src/demo/fake.ts). */
const FAKE_MARK = 'x-depthchart-fake';

/**
 * Real mode sends your key. Throws when the address a real call would go to answers as the
 * fake provider, as it does through a Depth Chart started with "pnpm demo:fake": the key
 * would go to the fake, and the calls would only look real. Asks without a key; an address
 * that does not answer is left for the calls themselves to report.
 */
export async function refuseFakeForRealCalls(cfg: Config): Promise<void> {
  if (!cfg.real) return;
  const lists = [
    ...(cfg.openaiModel ? [`${cfg.openaiBaseUrl}/models`] : []),
    ...(cfg.anthropicModel ? [`${cfg.anthropicBaseUrl}/v1/models`] : []),
  ];
  for (const list of lists) {
    let fake = false;
    try {
      fake = (await fetch(list, { signal: AbortSignal.timeout(5000) })).headers.get(FAKE_MARK) === '1';
    } catch {
      // not reachable: the calls say so
    }
    if (fake) {
      throw new Error(
        'Real mode, but these calls would reach the fake provider (Depth Chart was started with "pnpm demo:fake"), so your key would go there and nothing real would happen. Start Depth Chart with "pnpm demo:real" instead.',
      );
    }
  }
}

/** Throws when a model is named without its key. */
export function configFrom(env: NodeJS.ProcessEnv): Config {
  const openaiModel = env.DEPTHCHART_DEMO_OPENAI_MODEL || null;
  const anthropicModel = env.DEPTHCHART_DEMO_ANTHROPIC_MODEL || null;
  const real = openaiModel !== null || anthropicModel !== null;
  if (openaiModel && !env.OPENAI_API_KEY) throw new Error('DEPTHCHART_DEMO_OPENAI_MODEL is set, so OPENAI_API_KEY must be set too.');
  if (anthropicModel && !env.ANTHROPIC_API_KEY) throw new Error('DEPTHCHART_DEMO_ANTHROPIC_MODEL is set, so ANTHROPIC_API_KEY must be set too.');

  const notes: string[] = [];
  /** In fake mode an address in the shell is used only when it is on this machine: elsewhere it could be a real provider. */
  const address = (variable: 'OPENAI_BASE_URL' | 'ANTHROPIC_BASE_URL', fallback: string) => {
    const given = env[variable];
    if (!given) return fallback;
    if (real || onThisMachine(given)) return given;
    notes.push(`${variable} names another machine, so it is not used in fake mode; sending to ${fallback}.`);
    return fallback;
  };
  return {
    real,
    notes,
    openaiBaseUrl: address('OPENAI_BASE_URL', DEFAULT_OPENAI),
    anthropicBaseUrl: address('ANTHROPIC_BASE_URL', DEFAULT_ANTHROPIC),
    openaiKey: real ? (env.OPENAI_API_KEY ?? 'unused') : DEMO_KEY,
    anthropicKey: real ? (env.ANTHROPIC_API_KEY ?? 'unused') : DEMO_KEY,
    openaiModel: real ? openaiModel : 'fake-small',
    anthropicModel: real ? anthropicModel : 'fake-small',
  };
}
