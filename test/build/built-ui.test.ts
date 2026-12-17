// Runs after `pnpm build` (see vitest.build.config.ts).
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { startServer } from '../../src/server/server.js';
import { tmpDir } from '../helpers.js';

const serveBuiltUi = async () =>
  startServer({
    dir: await tmpDir(),
    port: 0,
    openaiUpstream: 'http://127.0.0.1:9',
    anthropicUpstream: 'http://127.0.0.1:9',
    uiDir: 'dist/ui',
  });

async function builtFiles(dir = 'dist/ui'): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await builtFiles(path)));
    else out.push(path);
  }
  return out;
}

it('the built page has no inline script or style', async () => {
  const html = await readFile('dist/ui/index.html', 'utf8');
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  expect(html).not.toMatch(/<style[\s>]/);
  expect(html).not.toMatch(/\sstyle=/);
  expect(html).not.toMatch(/\son[a-z]+=/);
  expect(html).toContain('__DEPTHCHART_TOKEN__');
});

it('the server serves the built UI and it loads its assets under the CSP', async () => {
  const s = await serveBuiltUi();
  try {
    const page = await fetch(s.url);
    const html = await page.text();
    expect(html).toContain(`content="${s.token}"`);
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");

    const script = html.match(/src="(\/assets\/[^"]+\.js)"/)![1];
    const js = await fetch(s.url + script);
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toMatch(/javascript/);

    const style = html.match(/href="(\/assets\/[^"]+\.css)"/)![1];
    const css = await fetch(s.url + style);
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toMatch(/css/);

    // nothing the page loads comes from another origin
    expect(html).not.toMatch(/(src|href)="https?:\/\//);
  } finally {
    await s.close();
  }
});

it('the favicon is served, and it is the mark', async () => {
  const s = await serveBuiltUi();
  try {
    const html = await (await fetch(s.url)).text();
    expect(html).toMatch(/<link\b[^>]*\brel="icon"[^>]*\bhref="\/favicon\.svg"/);

    const icon = await fetch(`${s.url}/favicon.svg`);
    expect(icon.status).toBe(200);
    // a missing file would come back as the page, so the type is the real check
    expect(icon.headers.get('content-type')).toBe('image/svg+xml');
    // the mark's bars on a square; test/ui-safety.test.ts checks they are the mark's
    expect(await icon.text()).toBe(await readFile('ui/public/favicon.svg', 'utf8'));
  } finally {
    await s.close();
  }
});

it('the build inlines no image or font as a data: URI', async () => {
  // the mark and the icons are drawn inline as SVG elements; anything else is a file
  const built = await Promise.all(
    (await builtFiles('dist/ui/assets')).filter((f) => f.endsWith('.js') || f.endsWith('.css')).map((f) => readFile(f, 'utf8')),
  );
  expect(built.length).toBeGreaterThan(1);
  expect(built.join('\n')).not.toMatch(/data:(image|font|application)\//);
});

// The typefaces come from dev dependencies (ui/src/fonts.ts) and are copied into the build.
it('the typefaces are files of the build, served from this server as fonts', async () => {
  const styles = (await builtFiles()).filter((file) => file.endsWith('.css'));
  const css = (await Promise.all(styles.map((file) => readFile(file, 'utf8')))).join('\n');
  const faces = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
  expect(faces.length).toBeGreaterThan(0);
  const urls = faces.map((face) => face.match(/url\(\s*['"]?([^'")]+)/)?.[1]);
  for (const url of urls) expect(url, 'each font face names a file of the build').toMatch(/^\/assets\/[^/]+\.woff2$/);

  const s = await serveBuiltUi();
  try {
    for (const url of new Set(urls)) {
      const res = await fetch(`${s.url}${url}`);
      expect(res.status, url).toBe(200);
      // a missing file would come back as the page, so the type is the real check
      expect(res.headers.get('content-type'), url).toBe('font/woff2');
    }
  } finally {
    await s.close();
  }
});

it('nothing in the built UI references another origin', async () => {
  const files = await builtFiles();
  const html = await readFile('dist/ui/index.html', 'utf8');
  // every address the page itself loads is a path on this server
  const addresses = [...html.matchAll(/\s(?:src|href)="([^"]*)"/g)].map((match) => match[1]);
  expect(addresses.length).toBeGreaterThanOrEqual(3);
  for (const address of addresses) expect(address, address).toMatch(/^\/(?!\/)/);

  const styles = files.filter((file) => file.endsWith('.css'));
  expect(styles.length).toBeGreaterThan(0);
  for (const file of styles) {
    const css = await readFile(file, 'utf8');
    expect(css, `${file} imports a stylesheet`).not.toMatch(/@import/);
    // fonts and images in the CSS, if any, are files of the build (the CSP allows no data: font)
    for (const match of css.matchAll(/url\(\s*['"]?([^'")]+)/g)) {
      expect(match[1], `${file}: url(${match[1]})`).toMatch(/^(\/(?!\/)|\.{1,2}\/)/);
    }
  }

  // the favicon is the one image file; the mark and the icons are drawn inline
  const images = files.filter((file) => file.endsWith('.svg'));
  expect(images).toContain(join('dist/ui', 'favicon.svg'));
  for (const file of images) {
    const svg = await readFile(file, 'utf8');
    // an SVG's own namespace is the one address it may name
    const named = [...svg.matchAll(/https?:\/\/[^\s"'<>)]+/g)].map((match) => match[0]);
    for (const address of named) expect(address, `${file} names ${address}`).toBe('http://www.w3.org/2000/svg');
    // the CSP applies to an SVG as well: no script, and no style that would be dropped
    expect(svg, file).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=|<foreignObject|<image|<use/i);
  }
});

it('the built server code starts from dist', async () => {
  const built = await import('../../dist/server/server.js' as string);
  expect(typeof built.startServer).toBe('function');
});
