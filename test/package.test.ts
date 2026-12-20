// What goes to npm: the files, the dependencies the built CLI needs at run time and nothing
// it needs only to build or test, the licences of what the UI bundles, and the links.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), 'utf8');

interface Pkg {
  name: string;
  version: string;
  private?: boolean;
  files: string[];
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
  engines: { node: string };
  bin: Record<string, string>;
  author: string;
  license: string;
  homepage: string;
  repository: { type: string; url: string };
  bugs: { url: string; email: string };
}
const pkg = JSON.parse(read('package.json')) as Pkg;
const requireHere = createRequire(new URL('package.json', ROOT));
const packageDir = (name: string, from = requireHere) => dirname(from.resolve(`${name}/package.json`));

/** Every .ts and .tsx file under a folder. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry) ? [path] : [];
  });
}

/**
 * The packages a folder's code imports, type-only imports aside: `ai`, `@ai-sdk/openai`,
 * `react`. Import and export statements at the start of a line, side-effect imports and
 * `import()` with a literal.
 */
function importedPackages(dir: string): string[] {
  const statement = /^[ \t]*(?:import|export)(?![ \t]+type\b)\b[^'";]*?\bfrom[ \t]*['"]([^'"]+)['"]/gm;
  const bare = /^[ \t]*import[ \t]*['"]([^'"]+)['"]/gm;
  const dynamic = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  const names = new Set<string>();
  for (const file of sources(dir)) {
    const code = readFileSync(file, 'utf8');
    for (const pattern of [statement, bare, dynamic]) {
      for (const [, spec] of code.matchAll(pattern)) {
        if (spec.startsWith('.') || spec.startsWith('node:')) continue;
        names.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
      }
    }
  }
  return [...names].sort();
}

describe('the npm package', () => {
  it('can be published, as depthchart-cli, with its command depthchart', () => {
    // npm refuses a new name equal to an existing one without its dots, dashes and
    // underscores, and depth-chart exists: hence depthchart-cli
    expect(pkg.name).toBe('depthchart-cli');
    expect(pkg.private).toBeUndefined();
    expect(pkg.bin).toEqual({ depthchart: 'dist/cli.js' });
    expect(pkg.engines.node).toBe('>=22');
    expect(pkg.license).toBe('MIT');
  });

  it('ships the built CLI and UI, the changelog and the third-party notices, and nothing else', () => {
    // README.md, LICENSE and package.json go in whatever this says
    expect(pkg.files).toEqual(['dist', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md']);
  });

  it('cleans, type-checks, tests and builds before it is published, so a stale dist cannot go out', () => {
    expect(pkg.scripts.prepublishOnly).toBe('pnpm clean && pnpm typecheck && pnpm test && pnpm test:build');
    expect(pkg.scripts.clean).toContain("rmSync('dist'");
  });

  it('depends on every package the CLI imports at run time, and on zod, which those import as a peer', () => {
    const used = importedPackages(fileURLToPath(new URL('src/', ROOT)));
    expect(used.length).toBeGreaterThan(0);
    expect(Object.keys(pkg.dependencies).sort()).toEqual([...used, 'zod'].sort());
    for (const name of Object.keys(pkg.dependencies).filter((name) => name !== 'zod')) {
      const peers = (JSON.parse(readFileSync(join(packageDir(name), 'package.json'), 'utf8')) as { peerDependencies?: Record<string, string> }).peerDependencies ?? {};
      expect(Object.keys(peers), `${name}'s peers`).toEqual(['zod']);
    }
  });

  it('pins each runtime dependency to the version the tests ran with', () => {
    for (const [name, range] of Object.entries(pkg.dependencies)) {
      expect(range, name).toMatch(/^\d+\.\d+\.\d+$/);
      const installed = (JSON.parse(readFileSync(join(packageDir(name), 'package.json'), 'utf8')) as { version: string }).version;
      expect(installed, name).toBe(range);
    }
  });

  it('keeps what the UI is built from out of the dependencies: the UI is prebuilt into dist', () => {
    const ui = importedPackages(fileURLToPath(new URL('ui/src/', ROOT)));
    expect(ui).toEqual(['@fontsource-variable/inter', '@fontsource-variable/jetbrains-mono', 'react', 'react-dom']);
    for (const name of ui) {
      expect(pkg.dependencies[name], name).toBeUndefined();
      expect(pkg.devDependencies[name], name).toBeDefined();
    }
  });

  it('carries the licence of every package the UI bundles, word for word', () => {
    const notices = read('THIRD_PARTY_NOTICES.md');
    const licence = (dir: string) => readFileSync(join(dir, 'LICENSE'), 'utf8').trimEnd();
    const reactDom = packageDir('react-dom');
    const bundled = {
      react: packageDir('react'),
      'react-dom': reactDom,
      scheduler: packageDir('scheduler', createRequire(join(reactDom, 'package.json'))),
      '@fontsource-variable/inter': packageDir('@fontsource-variable/inter'),
      '@fontsource-variable/jetbrains-mono': packageDir('@fontsource-variable/jetbrains-mono'),
    };
    for (const [name, dir] of Object.entries(bundled)) {
      expect(notices, `${name}'s licence`).toContain(licence(dir));
      expect(notices, name).toContain(`\`${name}\``);
    }
  });

  it('says what changed in this version first in the changelog, with its date', () => {
    const newest = /^## (\S+) - (\d{4}-\d{2}-\d{2})$/m.exec(read('CHANGELOG.md'));
    expect(newest?.[1]).toBe(pkg.version);
    expect(Number.isNaN(Date.parse(newest![2]))).toBe(false);
  });

  it('names its author as the licence does, and links to its landing page and its own repository', () => {
    const holder = /^Copyright \(c\) \d{4} (.+)$/m.exec(read('LICENSE'))?.[1];
    expect(pkg.author).toBe(`${holder} <jay@depthchart.dev>`);
    expect(pkg.homepage).toBe('https://depthchart.dev');
    expect(pkg.repository).toEqual({ type: 'git', url: 'git+https://github.com/JayGadhia1/depthchart.git' });
    expect(pkg.bugs).toEqual({ url: 'https://github.com/JayGadhia1/depthchart/issues', email: 'jay@depthchart.dev' });
  });
});
