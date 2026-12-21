// What the demo takes out of its environment: every variable a provider's key or address can be
// read from, by Depth Chart's own code and by the libraries it ships with.
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { DEMO_KEY, dropProviderVariables, PROVIDER_VARIABLES } from '../../src/demo/settings.js';
import { ENV_NAMES } from '../../src/replay/keys.js';

/** A name that holds a key, a token or a provider's address, as code spells one. */
const NAME = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:API_KEY|TOKEN|BASE_URL|API_BASE|API_URL))\b/g;

/** Every such name quoted, or read as process.env.NAME, in the JavaScript or TypeScript files under `dir`. */
function namesIn(dir: string, seen = new Set<string>(), found = new Set<string>()): Set<string> {
  const real = realpathSync(dir);
  if (seen.has(real)) return found;
  seen.add(real);
  for (const entry of readdirSync(real)) {
    const path = join(real, entry);
    if (statSync(path).isDirectory()) {
      namesIn(path, seen, found);
      continue;
    }
    if (!/\.(?:[cm]?js|tsx?)$/.test(entry) || entry.endsWith('.d.ts')) continue;
    const code = readFileSync(path, 'utf8');
    for (const [, name] of code.matchAll(new RegExp(`(?:['"\`]|process\\.env\\.)${NAME.source}`, 'g'))) found.add(name);
  }
  return found;
}

it('takes out every key and address variable Depth Chart itself reads', () => {
  for (const name of Object.values(ENV_NAMES)) expect(PROVIDER_VARIABLES, name).toContain(name);
  const inSource = [...namesIn('src')].sort();
  expect(inSource).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']));
  for (const name of inSource) expect(PROVIDER_VARIABLES, `${name}, named in src/`).toContain(name);
});

it('takes out every key and address variable the libraries Depth Chart ships with read', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { dependencies: Record<string, string> };
  const require = createRequire(join(process.cwd(), 'package.json'));
  const found = new Set<string>();
  for (const name of Object.keys(pkg.dependencies)) {
    // the node_modules folder that holds the package and, under pnpm, the packages it depends on
    let dir = dirname(realpathSync(require.resolve(`${name}/package.json`)));
    while (basename(dir) !== 'node_modules' && dirname(dir) !== dir) dir = dirname(dir);
    namesIn(dir, new Set(), found);
  }
  expect([...found]).toEqual(expect.arrayContaining(['AI_GATEWAY_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']));
  for (const name of found) expect(PROVIDER_VARIABLES, `${name}, read by a library`).toContain(name);
});

it('takes them out under any case, and leaves the rest of the environment as it was', () => {
  const env: NodeJS.ProcessEnv = {
    OPENAI_API_KEY: 'sk-planted',
    anthropic_api_key: 'sk-ant-planted',
    Google_Generative_AI_API_Key: 'AIza-planted',
    AI_GATEWAY_API_KEY: 'gw-planted',
    VERCEL_OIDC_TOKEN: 'oidc-planted',
    OPENAI_BASE_URL: 'https://api.openai.com/v1',
    OPENAI_API_BASE: 'https://api.openai.com/v1',
    ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
    ANTHROPIC_API_URL: 'https://api.anthropic.com',
    PATH: '/usr/bin',
    HOME: '/home/someone',
  };
  dropProviderVariables(env);
  expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/someone' });
});

it('uses a made-up key that cannot pass for a real one', () => {
  expect(DEMO_KEY).toMatch(/^fake-/);
  expect(DEMO_KEY.length).toBeGreaterThanOrEqual(16);
});
