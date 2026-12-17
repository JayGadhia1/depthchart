import type { TargetProvider } from './types.js';

export interface Keys {
  get(p: TargetProvider): string | undefined;
  /** Holds the key in memory for this session only. Throws, without repeating the key, when it could not be sent in a header. */
  set(p: TargetProvider, key: string): void;
  /** Where each provider's key came from. Never the key. */
  status(): Record<TargetProvider, 'env' | 'session' | null>;
  /** Every key held, from the environment and the session: what recordings are scrubbed of. */
  values(): string[];
  /** Why each environment key that is set could not be used, as "it is shorter than 16 characters". Never the key. */
  problems(): Partial<Record<TargetProvider, string>>;
}

/** The environment variable each provider's key is read from. */
export const ENV_NAMES: Record<TargetProvider, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
};

const PROVIDERS = Object.keys(ENV_NAMES) as TargetProvider[];
/** Run files are scrubbed of every key in use; a key this short would scrub ordinary text out of them. */
const MIN_KEY_LENGTH = 16;
const MAX_KEY_LENGTH = 500;

/** Why a key could not be used, or null when it can. Printable, with no spaces: anything else could not travel in a header, or could break one. */
function keyProblem(key: string): string | null {
  if (key.length < MIN_KEY_LENGTH) return `it is shorter than ${MIN_KEY_LENGTH} characters`;
  if (key.length > MAX_KEY_LENGTH) return `it is longer than ${MAX_KEY_LENGTH} characters`;
  if (!/^[\x21-\x7e]+$/.test(key)) return 'it has a space or a character that cannot be sent in a header';
  return null;
}

const usableKey = (key: unknown): key is string => typeof key === 'string' && keyProblem(key) === null;

/**
 * Keys from the environment, read once when created; a key set for the session wins.
 * An environment value that could not be a key counts as no key. Nothing is ever written down.
 */
export function createKeys(env: NodeJS.ProcessEnv): Keys {
  const fromEnv = new Map<TargetProvider, string>();
  const rejected: Partial<Record<TargetProvider, string>> = {};
  /** Set as keys but not usable as one: still secrets, kept out of recordings like the rest. */
  const unusable: string[] = [];
  for (const provider of PROVIDERS) {
    const value = env[ENV_NAMES[provider]]?.trim();
    if (!value) continue;
    const problem = keyProblem(value);
    if (problem === null) fromEnv.set(provider, value);
    else {
      rejected[provider] = problem;
      unusable.push(value);
    }
  }
  const session = new Map<TargetProvider, string>();

  return {
    get(p) {
      return session.get(p) ?? fromEnv.get(p);
    },
    set(p, key) {
      if (!PROVIDERS.includes(p)) throw new Error('not a provider Depth Chart can replay on');
      if (!usableKey(key)) throw new Error(`an API key must be ${MIN_KEY_LENGTH} to ${MAX_KEY_LENGTH} printable characters with no spaces`);
      session.set(p, key);
    },
    status() {
      const where = (p: TargetProvider) => (session.has(p) ? 'session' : fromEnv.has(p) ? 'env' : null);
      return { openai: where('openai'), anthropic: where('anthropic'), google: where('google') };
    },
    problems() {
      return { ...rejected };
    },
    values() {
      // a session key replaces an environment one for replays, but the old one is still a secret
      return [...new Set([...fromEnv.values(), ...session.values(), ...unusable])];
    },
  };
}
