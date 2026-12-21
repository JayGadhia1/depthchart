// The landing page in site/: a static page that must open from the file system or any
// static host, load nothing from another origin, run no inline script or style, name a real
// model only in the words for the real run's screenshots, and link out only to the repository.
// Also its 404 page, robots.txt, the docs pages made from docs/*.md, the sitemap, and how
// site/Dockerfile and site/Caddyfile serve them.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { beforeAll, describe, expect, it } from 'vitest';
import { docsRoutes, staleDocs } from '../scripts/site-docs.js';

const SITE = new URL('../site/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, SITE), 'utf8');

const withoutComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '');
const tagsOf = (html: string) => withoutComments(html).match(/<[a-z][^>]*>/gi) ?? [];
/** Every value of one attribute in a tag, quoted or not. */
const attrs = (tag: string, name: string) =>
  [...tag.matchAll(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'gi'))].map((m) => m[1] ?? m[2] ?? m[3]);
const cssRefs = (css: string) => [
  ...[...css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi)].map((m) => m[1] ?? m[2] ?? m[3]),
  // `@import "a.css"`; the url() form is caught above
  ...[...css.matchAll(/@import\s+["']([^"']+)["']/gi)].map((m) => m[1]),
];

/**
 * Every address the page loads: src, srcset and poster on any tag, href on <link> (but a
 * canonical one, which only names the page's address), and the stylesheet's url() and @import.
 */
function loads(html: string, css: string): string[] {
  const out: string[] = [];
  for (const tag of tagsOf(html)) {
    out.push(...attrs(tag, 'src'), ...attrs(tag, 'poster'));
    for (const set of attrs(tag, 'srcset')) out.push(...set.split(',').map((part) => part.trim().split(/\s+/)[0]));
    if (/^<link\b/i.test(tag) && attrs(tag, 'rel')[0] !== 'canonical') out.push(...attrs(tag, 'href'));
  }
  return [...out, ...cssRefs(css)];
}

/** The loads that would reach another origin: anything with a scheme, or starting with //. */
const foreignLoads = (html: string, css: string) => loads(html, css).filter((ref) => /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref));

/** Script or style written into the page itself, which a strict content security policy would drop. */
function inlineCode(html: string): string[] {
  const problems: string[] = [];
  const page = withoutComments(html);
  for (const [, open, body] of page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (body.trim() !== '' || attrs(open, 'src').length === 0) problems.push(`<script${open}>`);
  }
  if (/<style\b/i.test(page)) problems.push('<style>');
  for (const tag of tagsOf(page)) {
    if (attrs(tag, 'style').length > 0) problems.push(`style= in ${tag}`);
    for (const [, name] of tag.matchAll(/\s(on[a-z]+)\s*=/gi)) problems.push(`${name}= in ${tag}`);
  }
  if (/javascript:/i.test(page)) problems.push('javascript:');
  return problems;
}

/** Images a screen reader could not describe: an <img> with no alt text, or an inline <svg> neither hidden nor labelled. */
function imagesWithoutText(html: string): string[] {
  return tagsOf(html).filter((tag) => {
    if (/^<img\b/i.test(tag)) return (attrs(tag, 'alt')[0] ?? '').trim() === '';
    if (/^<svg\b/i.test(tag)) return attrs(tag, 'aria-hidden')[0] !== 'true' && (attrs(tag, 'aria-label')[0] ?? '').trim() === '';
    return false;
  });
}

/** A real model's name, as a whole word or the start of one: the page's own figures show only the demo's fake models. */
const REAL_MODEL = /\b(?:gpt|claude|gemini|llama|mistral|o1|o3|o4)/gi;
const realModelNames = (text: string) => text.match(REAL_MODEL) ?? [];
/**
 * The page without the words for the real run's screenshot: the product shot's figure (its alt
 * text and caption) and the link preview's description of its image. Those show a real run, so
 * they may name its models; nothing else may, least of all beside the demo's made-up figures.
 */
const withoutRealRun = (html: string) =>
  html.replace(/<figure class="product">[\s\S]*?<\/figure>/, '').replace(/<meta property="og:image:alt"[^>]*>/, '');

/** Every href on a link, in order. */
const links = (html: string) => tagsOf(html).filter((tag) => /^<a\b/i.test(tag)).flatMap((tag) => attrs(tag, 'href'));
/** The text of each link to `href`, in order: `<a href="x">Docs</a>` gives ['Docs']. */
const linkTexts = (html: string, href: string) =>
  [...withoutComments(html).matchAll(/<a\b[^>]*\shref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)].filter((m) => m[1] === href).map((m) => m[2].replace(/<[^>]*>/g, '').trim());
/** The links that leave the site: anything with a scheme, or starting with //. */
const outbound = (html: string) => links(html).filter((href) => /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href));

const REPO = 'https://github.com/JayGadhia1/depthchart';
/** The docs, on the site itself. */
const DOCS = '/docs';
const CHANGELOG = `${REPO}/blob/main/CHANGELOG.md`;
const LICENCE = `${REPO}/blob/main/LICENSE`;
/** The issue forms' chooser. */
const FEEDBACK = `${REPO}/issues/new/choose`;
/** The discussion that asks what a paid add-on for teams should do. */
const TEAMS = `${REPO}/discussions/1`;
/** Where a link may go out to: the repository, or the package on npm. */
const allowedOut = (href: string) => /^https:\/\/(?:github\.com\/JayGadhia1\/depthchart|www\.npmjs\.com\/package\/depthchart)(?:[/#?]|$)/.test(href);

/** The install command the README leads with: the first line of the first sh block under "## Install". */
function readmeInstall(): string {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const section = readme.split(/^## /m).find((part) => part.startsWith('Install\n'));
  const block = section === undefined ? null : /```sh\n([^\n]+)\n/.exec(section);
  if (!block) throw new Error('README.md has no "## Install" section with a sh block');
  return block[1].trim();
}

describe('the checks on the page', () => {
  it('find loads from another origin', () => {
    const html = [
      '<link rel="stylesheet" href="https://fonts.example/css">',
      '<link rel="preconnect" href="//cdn.example">',
      '<img src="http://img.example/a.png" alt="a">',
      '<img srcset="a.png 1x, https://img.example/b.png 2x" alt="b">',
      '<script src="https://js.example/x.js"></script>',
      '<a href="https://github.example/repo">a link is not a load</a>',
      '<link rel="canonical" href="https://page.example/docs">',
      '<img src="assets/local.jpg" alt="local">',
    ].join('\n');
    const css = '@import url("https://css.example/a.css"); @import \'//css.example/b.css\'; @font-face { src: url(https://font.example/f.woff2) } .x { background: url(assets/ok.png) }';
    expect(foreignLoads(html, css)).toEqual([
      'https://fonts.example/css',
      '//cdn.example',
      'http://img.example/a.png',
      'https://img.example/b.png',
      'https://js.example/x.js',
      'https://css.example/a.css',
      'https://font.example/f.woff2',
      '//css.example/b.css',
    ]);
  });

  it('find inline script and style, and ignore what is commented out', () => {
    expect(inlineCode('<script>alert(1)</script>')).toHaveLength(1);
    expect(inlineCode('<script src="a.js">alert(1)</script>')).toHaveLength(1);
    expect(inlineCode('<style>a{}</style><p style="color:red" onclick="x()">')).toEqual([
      '<style>',
      'style= in <p style="color:red" onclick="x()">',
      'onclick= in <p style="color:red" onclick="x()">',
    ]);
    expect(inlineCode('<a href="javascript:void 0">')).toEqual(['javascript:']);
    expect(inlineCode('<script src="copy.js" defer></script><!-- <style> --><p data-style="x">')).toEqual([]);
  });

  it('find images without text', () => {
    expect(imagesWithoutText('<img src="a.jpg"><img src="b.jpg" alt=""><img src="c.jpg" alt="A run">')).toHaveLength(2);
    expect(imagesWithoutText('<svg viewBox="0 0 1 1"></svg><svg aria-hidden="true"></svg><svg role="img" aria-label="Logo">')).toHaveLength(1);
  });

  it('find real model names as words or the start of one, and leave the fake ones and other words alone', () => {
    expect(realModelNames('gpt-5-mini, Claude Haiku, gemini-3-flash, Llama 4, mistral-large, o1, O3-mini, o4-mini')).toHaveLength(8);
    expect(realModelNames('fake-small, fake-terse, OPENAI_BASE_URL, Anthropic, 127.0.0.1:4664, foo1, video')).toEqual([]);
  });
});

describe('site/index.html', () => {
  let html = '';
  let css = '';
  beforeAll(() => {
    html = read('index.html');
    css = read('styles.css');
  });

  it('loads nothing from another origin', () => {
    expect(loads(html, css).length).toBeGreaterThan(5);
    expect(foreignLoads(html, css)).toEqual([]);
  });

  it('finds every file it loads in site/, so it opens from the file system', () => {
    const local = loads(html, '').map((ref) => new URL(ref, SITE));
    const fromCss = cssRefs(css).map((ref) => new URL(ref, new URL('styles.css', SITE)));
    for (const url of [...local, ...fromCss]) {
      expect(url.href.startsWith(SITE.href), url.href).toBe(true);
      expect(existsSync(url), url.href).toBe(true);
    }
    expect(html).toMatch(/<link rel="stylesheet" href="styles\.css">/);
    expect(html).toMatch(/<script src="copy\.js" defer><\/script>/);
  });

  it('has no inline script and no inline style', () => {
    expect(inlineCode(html)).toEqual([]);
  });

  it('describes every image', () => {
    expect(tagsOf(html).filter((tag) => /^<img\b/i.test(tag)).length).toBeGreaterThan(0);
    expect(imagesWithoutText(html)).toEqual([]);
  });

  it('has one h1, a title, a description and the app mark as its icon', () => {
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toMatch(/<html lang="en">/);
    expect(html).toMatch(/<title>[^<]+<\/title>/);
    expect(html).toMatch(/<meta name="description" content="[^"]{40,}">/);
    expect(html).toMatch(/<meta name="viewport" content="width=device-width, initial-scale=1">/);
    expect(html).toMatch(/<link rel="icon" href="assets\/favicon\.svg" type="image\/svg\+xml">/);
    expect(read('assets/favicon.svg')).toBe(readFileSync(new URL('../ui/public/favicon.svg', import.meta.url), 'utf8'));
  });

  it('names a real model only in the words for the real run\'s screenshots, which say it is one', () => {
    expect(realModelNames(withoutRealRun(html))).toEqual([]);
    const figure = /<figure class="product">[\s\S]*?<\/figure>/.exec(html)![0];
    expect(figure).toMatch(/<figcaption>A real run on 20 December 2026: /);
    expect(withoutRealRun(html)).not.toMatch(/og:image:alt|<figure class="product">/);
  });

  it('has no placeholder left, marked or in a comment, and no link to nowhere but the logo', () => {
    expect(html).not.toMatch(/placeholder/i);
    expect(read('README.md')).not.toContain('data-placeholder');
    expect(links(html).filter((href) => href === '#')).toHaveLength(1);
    expect(html).toContain('<a class="brand" href="#">');
  });

  it('shows the install command the README leads with, beside each Copy button', () => {
    const commands = [...withoutComments(html).matchAll(/<span class="cmd">[\s\S]*?<code>([^<]*)<\/code>/g)].map((m) => m[1]);
    expect(commands).toHaveLength(2);
    for (const command of commands) expect(command).toBe(readmeInstall());
    expect(readmeInstall()).toBe('npm i -g depthchart-cli');
  });

  it('names the demo command on the line under the hero’s install command', () => {
    const hero = withoutComments(html).split('<section class="hero">')[1].split('</section>')[0];
    const afterInstall = hero.split('</div>')[0].length;
    expect(hero.slice(afterInstall)).toMatch(/^<\/div>\s*<p class="under">Then try it without a key or an app: <span class="mono">depthchart demo<\/span><\/p>/);
  });

  it('links out only to the repository: GitHub, the changelog, the licence, the issue forms and the add-on discussion', () => {
    const out = outbound(html);
    expect(out).toHaveLength(6);
    for (const href of out) expect(allowedOut(href), href).toBe(true);
    expect([...new Set(out)].sort()).toEqual([REPO, CHANGELOG, LICENCE, FEEDBACK, TEAMS].sort());
    expect(linkTexts(html, REPO)).toEqual(['GitHub', 'GitHub']);
  });

  it('sends Docs in the header and the footer, and both Read the docs buttons, to the docs on the site', () => {
    expect(linkTexts(html, DOCS)).toEqual(['Docs', 'Read the docs', 'Read the docs', 'Docs']);
    expect(linkTexts(html, CHANGELOG)).toEqual(['Changelog']);
    expect(linkTexts(html, LICENCE)).toEqual(['MIT licence']);
    expect(linkTexts(html, FEEDBACK)).toEqual(['Feedback']);
    expect(linkTexts(html, TEAMS)).toEqual(["Say what you'd want from it"]);
  });

  it('keeps the decided price line, and asks what the paid add-on should do', () => {
    expect(html).toContain(
      `<p>Everything on this page is free and stays that way. A paid add-on for sharing runs with a team is planned. <a href="${TEAMS}">Say what you'd want from it</a>.</p>`,
    );
  });

  it('marks the link in the price line as a link, not by colour alone', () => {
    const css = read('styles.css');
    expect(css).toMatch(/\.price p a \{[^}]*text-decoration: underline;/);
  });

  it('names the version being released in the footer, as package.json has it', () => {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(html).toContain(`<span>Depth Chart ${version}</span>`);
    expect(read('README.md')).toContain(`("Depth Chart ${version}")`);
  });

  it('puts Feedback in the footer, beside GitHub', () => {
    const footer = withoutComments(html).split('<footer>')[1] ?? '';
    expect(footer).toContain(`<a href="${REPO}">GitHub</a>\n  <a href="${FEEDBACK}">Feedback</a>`);
  });

  it('links within the page only to sections it has', () => {
    const inPage = links(html).filter((href) => href.startsWith('#') && href !== '#');
    expect(inPage.length).toBeGreaterThan(3);
    for (const href of inPage) expect(html, href).toContain(` id="${href.slice(1)}"`);
  });

  it('bundles both typefaces with their licences beside them', () => {
    const fonts = readdirSync(new URL('assets/fonts/', SITE));
    for (const family of ['inter', 'jetbrains-mono']) {
      expect(fonts.some((file) => file.startsWith(`${family}-`) && file.endsWith('.woff2')), family).toBe(true);
      expect(fonts, family).toContain(`${family}-LICENSE.txt`);
    }
  });
});

describe('site/styles.css', () => {
  let css = '';
  let darkAt = -1;
  let light: Record<string, string> = {};
  let darkOnly: Record<string, string> = {};
  let dark: Record<string, string> = {};
  /** The colour tokens in a stretch of the stylesheet: values that are one colour, opaque or see-through. */
  const colourTokens = (block: string): Record<string, string> =>
    Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6}|rgba\([^)]*\))\s*;/gi)].map((m) => [m[1], m[2]]));
  beforeAll(() => {
    css = read('styles.css');
    darkAt = css.indexOf('@media (prefers-color-scheme: dark)');
    light = colourTokens(css.slice(0, darkAt));
    darkOnly = colourTokens(css.slice(darkAt));
    dark = { ...light, ...darkOnly };
  });

  it('defines every colour of the light theme again for the dark one, from the system setting', () => {
    expect(darkAt).toBeGreaterThan(0);
    expect(Object.keys(light).length).toBeGreaterThan(10);
    expect(Object.keys(darkOnly).sort()).toEqual(Object.keys(light).sort());
    expect(css).not.toContain('data-theme');
  });

  type Rgba = [number, number, number, number];
  const parse = (value: string): Rgba => {
    const hex = value.match(/^#([0-9a-f]{6})$/i);
    if (hex) {
      const n = parseInt(hex[1], 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
    }
    const [r, g, b, a] = value.match(/[\d.]+/g)!.map(Number);
    return [r, g, b, a];
  };
  /** `top` over `under`, each channel rounded as a screen draws it. */
  const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => Math.round(top[i] * top[3] + under[i] * (1 - top[3]))).concat(1) as Rgba;
  /** `a@b@c` is a over b over c, each a token's name. */
  const resolve = (spec: string, colours: Record<string, string>) =>
    spec.split('@').map((name) => parse(colours[name])).reduceRight((under, top) => over(top, under));
  const contrast = (fg: Rgba, bg: Rgba) => {
    const channel = (value: number) => {
      const c = value / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const luminance = ([r, g, b]: Rgba) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    const [hi, lo] = [luminance(over(fg, bg)), luminance(bg)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  // Every colour the page gives to text, on everything it sits on: the page, the figures
  // (--soft), the install command (--btn), its Copy button (--cmd-key over --btn) and the
  // added and removed words.
  const TEXT_PAIRS: Array<[string, string]> = [
    ['text', 'bg'], ['text', 'soft'], ['text-2', 'bg'], ['text-2', 'soft'], ['text-3', 'bg'], ['text-3', 'soft'],
    ['accent', 'soft'], ['good', 'soft'], ['fail', 'soft'], ['flag', 'soft'],
    ['add-ink', 'add@soft'], ['del-ink', 'del@soft'],
    ['btn-text', 'btn'], ['btn-text', 'cmd-key@btn'], ['cmd-dim', 'btn'],
    // the docs' code blocks, and the comments in their commands
    ['text', 'code'], ['text-3', 'code'],
  ];
  // The focus ring, on the page and on the figures.
  const RING_PAIRS: Array<[string, string]> = [['accent', 'bg'], ['accent', 'soft']];

  it('keeps text at 4.5:1 and the focus ring at 3:1 in both themes', () => {
    for (const [theme, colours] of Object.entries({ light, dark })) {
      for (const [pairs, minimum] of [[TEXT_PAIRS, 4.5], [RING_PAIRS, 3]] as const) {
        for (const [fg, bg] of pairs) {
          const ratio = contrast(resolve(fg, colours), resolve(bg, colours));
          expect(ratio, `${theme}: ${fg} on ${bg} is ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(minimum);
        }
      }
    }
  });

  it('measures every colour it gives to text', () => {
    const used = [...new Set([...css.matchAll(/(?:^|[\s;{])color:\s*var\(--([a-z0-9-]+)\)/g)].map((m) => m[1]))];
    expect(used.length).toBeGreaterThan(5);
    for (const name of used) expect(TEXT_PAIRS.some(([fg]) => fg === name), `--${name} is measured`).toBe(true);
  });

  it("leaves docs.css no colour of its own, and measures every colour it gives to text", () => {
    const docs = read('docs.css');
    expect(docs).not.toMatch(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|color-mix)\(/i);
    expect(docs, 'docs.css defines no tokens').not.toMatch(/--[a-z0-9-]+\s*:/);
    expect(docs).not.toContain('data-theme');
    const used = [...new Set([...docs.matchAll(/(?:^|[\s;{])color:\s*var\(--([a-z0-9-]+)\)/g)].map((m) => m[1]))];
    expect(used.length).toBeGreaterThan(3);
    for (const name of used) expect(TEXT_PAIRS.some(([fg]) => fg === name), `--${name} is measured`).toBe(true);
    const behind = [...new Set([...docs.matchAll(/background:\s*var\(--([a-z0-9-]+)\)/g)].map((m) => m[1]))];
    for (const name of behind) expect(TEXT_PAIRS.some(([, bg]) => bg === name), `text on --${name} is measured`).toBe(true);
  });

  // The install command's box is 40 px tall and must not wrap or overflow on a 360 px phone,
  // with its button saying "Copied", the wider of its two words. Its width is worked out from
  // this stylesheet's own values and the fonts' advance widths, read from the bundled files:
  // every JetBrains Mono glyph is 0.6 em, and "Copied" in Inter is 3.38 em at the default
  // weight (5% is added for the button's weight 500).
  const MONO_EM = 0.6;
  const COPIED_EM = 3.38 * 1.05;
  const PHONE = 360;

  /** The declarations of the rule for exactly `selector` in a stretch of CSS. */
  const declarations = (block: string, selector: string) =>
    new RegExp(`(?:^|[}{])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'm').exec(block)?.[1] ?? '';
  const value = (decls: string, property: string) => new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+)`).exec(decls)?.[1].trim();
  const pxOf = (text: string | undefined) => Number(/^([\d.]+)px$/.exec(text ?? '')?.[1] ?? NaN);
  /** The px values of a padding shorthand, as [top, right, bottom, left]. */
  const sides = (text: string) => {
    const v = text.split(/\s+/).map((part) => (part === '0' ? 0 : pxOf(part)));
    return [v[0], v[1] ?? v[0], v[2] ?? v[0], v[3] ?? v[1] ?? v[0]];
  };

  it("keeps the install command's box on one line inside a 360 px phone, saying Copied", () => {
    const phoneAt = css.indexOf('@media (max-width: 560px)');
    expect(phoneAt).toBeGreaterThan(0);
    const base = declarations(css.slice(0, phoneAt), '.cmd');
    const phone = declarations(css.slice(phoneAt), '.cmd');
    const button = declarations(css.slice(0, phoneAt), '.cmd button');
    expect(declarations(css, '.cmd code'), 'the command never wraps inside its box').toMatch(/white-space:\s*nowrap/);

    const fontSize = pxOf(value(phone, 'font-size') ?? /(\d+(?:\.\d+)?px)/.exec(value(base, 'font') ?? '')?.[1]);
    const gap = pxOf(value(phone, 'gap') ?? value(base, 'gap'));
    const [, padRight, , padLeft] = sides(value(base, 'padding')!);
    const left = value(phone, 'padding-left') === undefined ? padLeft : pxOf(value(phone, 'padding-left'));
    const buttonPad = sides(value(button, 'padding')!);
    const buttonFont = pxOf(/(\d+(?:\.\d+)?px)/.exec(value(button, 'font') ?? '')?.[1]);
    const wrap = sides(value(declarations(css, '.wrap'), 'padding')!);
    for (const n of [fontSize, gap, padRight, left, buttonPad[1], buttonPad[3], buttonFont, wrap[1], wrap[3]]) expect(Number.isFinite(n)).toBe(true);

    const command = readmeInstall();
    const width =
      left + MONO_EM * fontSize /* $ */ + gap + command.length * MONO_EM * fontSize + gap + buttonPad[3] + COPIED_EM * buttonFont + buttonPad[1] + padRight;
    const room = PHONE - wrap[1] - wrap[3];
    expect(width, `${command}: the box is ${width.toFixed(1)} px for ${room} px of room`).toBeLessThanOrEqual(room - 10);
  });
});

describe('site/copy.js', () => {
  /** Runs copy.js against a page with one install command, and returns what a click does. */
  function page(clipboard: { writeText(text: string): Promise<void> } | undefined) {
    const label = { textContent: 'Copy' };
    const code = { textContent: 'npx example' };
    let onClick: () => void = () => {};
    const button = {
      hidden: true,
      parentNode: { querySelector: (selector: string) => (selector === 'code' ? code : null) },
      querySelector: (selector: string) => (selector === '[aria-live]' ? label : null),
      addEventListener: (type: string, fn: () => void) => void (type === 'click' && (onClick = fn)),
    };
    const selected: unknown[] = [];
    const timers: Array<() => void> = [];
    runInNewContext(read('copy.js'), {
      document: {
        querySelectorAll: (selector: string) => (selector === 'button[data-copy]' ? [button] : []),
        createRange: () => ({ selectNodeContents(node: unknown) { selected.push(node); } }),
        execCommand: () => false,
      },
      window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) },
      navigator: { clipboard },
      setTimeout: (fn: () => void) => timers.push(fn),
      clearTimeout: () => {},
    });
    return { button, label, code, selected, timers, click: () => onClick() };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('shows the Copy button only when it can work, and copies the command with a visible Copied', async () => {
    const written: string[] = [];
    const p = page({ writeText: async (text) => void written.push(text) });
    expect(p.button.hidden).toBe(false);
    p.click();
    await settle();
    expect(written).toEqual(['npx example']);
    expect(p.label.textContent).toBe('Copied');
    p.timers.forEach((fn) => fn());
    expect(p.label.textContent).toBe('Copy');
  });

  it('selects the command when the clipboard is refused or missing', async () => {
    const refused = page({ writeText: () => Promise.reject(new Error('denied')) });
    refused.click();
    await settle();
    expect(refused.selected).toEqual([refused.code]);
    expect(refused.label.textContent).toBe('Copy');

    const missing = page(undefined);
    missing.click();
    await settle();
    expect(missing.selected).toEqual([missing.code]);
  });
});

describe('site/404.html', () => {
  let html = '';
  let css = '';
  beforeAll(() => {
    html = read('404.html');
    css = read('styles.css');
  });

  it('loads nothing from another origin, and only files in site/, addressed from its root since it answers at any depth', () => {
    const own = loads(html, '');
    expect([...own].sort()).toEqual(['/assets/favicon.svg', '/styles.css']);
    expect(foreignLoads(html, css)).toEqual([]);
    for (const ref of own) expect(existsSync(new URL(`.${ref}`, SITE)), ref).toBe(true);
  });

  it('has no script at all, and no inline style', () => {
    expect(inlineCode(html)).toEqual([]);
    expect(html).not.toMatch(/<script\b/i);
  });

  it('describes every image and names no real model', () => {
    expect(imagesWithoutText(html)).toEqual([]);
    expect(realModelNames(html)).toEqual([]);
  });

  it('is the page in its style: its header, one line, a link home', () => {
    expect(html).toMatch(/<html lang="en">/);
    expect(html).toMatch(/<title>[^<]+<\/title>/);
    expect(html).toMatch(/<meta name="viewport" content="width=device-width, initial-scale=1">/);
    expect(html).toMatch(/<meta name="robots" content="noindex">/);
    expect(html).toContain('<header class="nav">');
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(linkTexts(html, '/')).toEqual(['Depth Chart', 'Go to the home page']);
    expect(linkTexts(html, DOCS)).toEqual(['Docs']);
  });

  it('links out only to the repository', () => {
    const out = outbound(html);
    expect(out).toEqual([REPO]);
    for (const href of out) expect(allowedOut(href), href).toBe(true);
  });
});

describe('the docs: site/docs/, made from docs/*.md and the README by scripts/site-docs.ts', () => {
  const ROOT = fileURLToPath(new URL('../', import.meta.url));
  const ORIGIN = 'https://depthchart.dev';
  const routes = docsRoutes(ROOT);
  /** The file under site/ that answers at an address, as site/Caddyfile maps it. */
  const fileOf = (path: string) => {
    if (path === '/') return 'index.html';
    if (path === '/docs') return 'docs/index.html';
    if (/^\/docs\/[a-z0-9-]+$/.test(path)) return `docs/${path.slice('/docs/'.length)}.html`;
    return path.slice(1);
  };
  const pages = routes.map((route) => ({ route, html: read(fileOf(route)) }));
  const metaOf = (html: string, key: string) => {
    const tag = tagsOf(html).find((t) => /^<meta\b/i.test(t) && (attrs(t, 'property')[0] ?? attrs(t, 'name')[0]) === key);
    return tag === undefined ? undefined : attrs(tag, 'content')[0];
  };
  /** The Markdown the pages are made from, where an address a page links to must come from. */
  const markdown = ['README.md', ...readdirSync(new URL('../docs/', import.meta.url)).filter((name) => name.endsWith('.md')).map((name) => `docs/${name}`)]
    .map((path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'))
    .join('\n');

  it('are what pnpm site:docs makes from the Markdown as it is now, so the two cannot drift apart', () => {
    expect(staleDocs(ROOT), 'run pnpm site:docs').toEqual([]);
  });

  it('are /docs and a page for each part of the docs, each at an address without .html', () => {
    expect(routes[0]).toBe('/docs');
    for (const route of ['/docs/demo', '/docs/recording', '/docs/grouping', '/docs/replay', '/docs/trust', '/docs/storage', '/docs/privacy', '/docs/cli', '/docs/windows', '/docs/limits']) {
      expect(routes, route).toContain(route);
    }
    expect(readdirSync(new URL('docs/', SITE)).sort()).toEqual(routes.map((route) => fileOf(route).slice('docs/'.length)).sort());
  });

  it("load only the site's stylesheets, copy.js and the icon, from the site's root, and run no inline script or style", () => {
    for (const { route, html } of pages) {
      expect([...loads(html, '')].sort(), route).toEqual(['/assets/favicon.svg', '/copy.js', '/docs.css', '/styles.css']);
      expect(foreignLoads(html, read('docs.css')), route).toEqual([]);
      expect(inlineCode(html), route).toEqual([]);
      expect(imagesWithoutText(html), route).toEqual([]);
      expect(html, route).toMatch(/<html lang="en">/);
      expect(html, route).toMatch(/<meta name="viewport" content="width=device-width, initial-scale=1">/);
    }
  });

  it('each have a title, a description and a canonical address of their own, and a link preview with the shared image', () => {
    const titles = new Set<string>();
    const descriptions = new Set<string>();
    for (const { route, html } of pages) {
      const title = /<title>([^<]+)<\/title>/.exec(html)?.[1] ?? '';
      const description = metaOf(html, 'description') ?? '';
      expect(title, route).toMatch(/Depth Chart docs$/);
      expect(description.length, route).toBeGreaterThan(40);
      titles.add(title);
      descriptions.add(description);
      expect(html, route).toContain(`<link rel="canonical" href="${ORIGIN}${route}">`);
      expect(metaOf(html, 'og:url'), route).toBe(`${ORIGIN}${route}`);
      expect(metaOf(html, 'og:title'), route).toBe(title);
      expect(metaOf(html, 'og:description'), route).toBe(description);
      expect(metaOf(html, 'og:image'), route).toBe(`${ORIGIN}/assets/og.png`);
      expect(metaOf(html, 'twitter:image'), route).toBe(`${ORIGIN}/assets/og.png`);
      expect(metaOf(html, 'twitter:card'), route).toBe('summary_large_image');
    }
    expect(titles.size).toBe(pages.length);
    expect(descriptions.size).toBe(pages.length);
  });

  it('start with a skip link to the page, and have one h1 and headings that never skip a level', () => {
    for (const { route, html } of pages) {
      const body = withoutComments(html).split('<body class="docs">')[1] ?? '';
      expect(body.trimStart().startsWith('<a class="skip" href="#content">Skip to content</a>'), route).toBe(true);
      expect(html, route).toContain('<main id="content" tabindex="-1">');
      const levels = [...withoutComments(html).matchAll(/<h([1-6])\b/g)].map((m) => Number(m[1]));
      expect(levels[0], route).toBe(1);
      expect(levels.filter((level) => level === 1), route).toHaveLength(1);
      levels.forEach((level, i) => i > 0 && expect(level, `${route}: h${level} after h${levels[i - 1]}`).toBeLessThanOrEqual(levels[i - 1] + 1));
    }
  });

  it('mark the page itself, and only it, as the current one in the menu', () => {
    for (const { route, html } of pages) {
      const current = tagsOf(html).filter((tag) => /^<a\b/.test(tag) && attrs(tag, 'aria-current')[0] === 'page').map((tag) => attrs(tag, 'href')[0]);
      // the menu is written twice: beside the page, and folded above it on a narrow screen
      expect(current, route).toEqual([route, route]);
    }
  });

  it('resolve every link within the site to a page that is there, and every anchor to an id on it', () => {
    const sitePages = [...pages, { route: '/', html: read('index.html') }, { route: '/404.html', html: read('404.html') }];
    let checked = 0;
    for (const { route, html } of sitePages) {
      for (const href of links(html).filter((h) => h.startsWith('/') || h.startsWith('#'))) {
        const [path, hash] = href.split('#', 2);
        const target = path === '' ? route : path;
        const file = fileOf(target);
        expect(existsSync(new URL(file, SITE)), `${route}: ${href} (${file})`).toBe(true);
        if (hash) expect(read(file), `${route}: ${href}`).toContain(` id="${hash}"`);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(200);
  });

  it('link out only to the repository, the package, or an address the Markdown gives', () => {
    for (const { route, html } of pages) {
      for (const href of outbound(html)) {
        const fromMarkdown = markdown.includes(href.replace(/^mailto:/, ''));
        expect(allowedOut(href) || fromMarkdown, `${route}: ${href}`).toBe(true);
      }
      // and to the Markdown it is made from, to change it there
      const edit = /<a href="([^"]+)">Edit this page on GitHub<\/a>/.exec(html)?.[1] ?? '';
      expect(edit, route).toMatch(/^https:\/\/github\.com\/JayGadhia1\/depthchart\/edit\/main\/(?:README\.md|docs\/[a-z-]+\.md)$/);
      expect(existsSync(new URL(`../${edit.split('/edit/main/')[1]}`, import.meta.url)), route).toBe(true);
    }
  });

  it('give each command a Copy button that copy.js can work, hidden until it does, and none to output', () => {
    let buttons = 0;
    for (const { route, html } of pages) {
      const all = html.match(/<button\b[^>]*>/g) ?? [];
      const inBlocks = [...html.matchAll(/<div class="code"><pre><code>[\s\S]*?<\/code><\/pre>(<button type="button" data-copy hidden><span aria-live="polite">Copy<\/span><\/button>)?<\/div>/g)];
      expect(inBlocks.filter((m) => m[1]).length, route).toBe(all.length);
      buttons += all.length;
    }
    expect(buttons).toBeGreaterThan(5);
    // the demo's depth chart is a program's output, not a command
    const demo = pages.find((p) => p.route === '/docs/demo')!.html;
    expect(demo).toMatch(/<div class="code"><pre><code>MODEL [^<]*[\s\S]*?<\/code><\/pre><\/div>/);
  });

  it('name the version being released in the footer, as package.json has it', () => {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    for (const { route, html } of pages) expect(html, route).toContain(`<span>Depth Chart ${version}</span>`);
  });

  it('are listed in site/sitemap.xml, after the home page', () => {
    const locs = [...read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locs).toEqual([`${ORIGIN}/`, ...routes.map((route) => `${ORIGIN}${route}`)]);
  });

  it('are named in the README, beside the other docs', () => {
    expect(readFileSync(new URL('../README.md', import.meta.url), 'utf8')).toContain(`(${ORIGIN}/docs)`);
  });
});

it('site/robots.txt lets every crawler in, and names the sitemap', () => {
  expect(read('robots.txt')).toBe('User-agent: *\nAllow: /\nSitemap: https://depthchart.dev/sitemap.xml\n');
});

describe('the hosting: site/Dockerfile, site/Caddyfile and .dockerignore', () => {
  const ROOT = new URL('../', import.meta.url);
  /** The files site/Dockerfile copies into /srv, as paths under site/, a folder's files listed out. */
  function served(): string[] {
    const files: string[] = [];
    for (const [, args] of read('Dockerfile').matchAll(/^COPY (.+)$/gm)) {
      const parts = args.trim().split(/\s+/);
      if (!parts.at(-1)!.startsWith('/srv/')) continue;
      for (const source of parts.slice(0, -1)) {
        const path = source.replace(/^site\//, '');
        if (path.endsWith('/')) files.push(...readdirSync(new URL(path, SITE)).map((name) => path + name));
        else files.push(path);
      }
    }
    return files.sort();
  }

  it('builds from an exact Caddy Alpine tag', () => {
    expect(read('Dockerfile')).toMatch(/^FROM caddy:\d+\.\d+\.\d+-alpine$/m);
  });

  it('serves the pages, the docs, robots.txt, the sitemap, what the pages load and the font licences, and nothing else', () => {
    const docs = readdirSync(new URL('docs/', SITE)).map((name) => `docs/${name}`);
    // 404.html and the docs pages name their files from the site's root
    const fromRoot = (page: string) => loads(read(page), '').map((ref) => ref.slice(1));
    const loaded = [...loads(read('index.html'), ''), ...fromRoot('404.html'), ...docs.flatMap(fromRoot)];
    const fontLicences = readdirSync(new URL('assets/fonts/', SITE))
      .filter((name) => name.endsWith('-LICENSE.txt'))
      .map((name) => `assets/fonts/${name}`);
    const want = [
      ...new Set(['index.html', '404.html', 'robots.txt', 'sitemap.xml', ...docs, ...loaded, ...cssRefs(read('styles.css')), ...cssRefs(read('docs.css')), ...fontLicences, 'assets/og.png']),
    ].sort();
    expect(served()).toEqual(want);
    expect(docs.length).toBeGreaterThan(5);
    for (const never of ['README.md', 'Dockerfile', 'Caddyfile']) expect(served()).not.toContain(never);
  });

  it('sends a content security policy that allows exactly what the pages do, with no admin API, listing or access log', () => {
    const caddyfile = read('Caddyfile');
    expect(caddyfile).toContain(
      `Content-Security-Policy "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"`,
    );
    for (const line of ['admin off', 'auto_https off', ':{$PORT:8080} {', 'encode zstd gzip', '-Server', 'rewrite * /404.html', 'exclude http.log.error', 'rewrite * /docs/index.html', 'rewrite * {path}.html']) {
      expect(caddyfile, line).toContain(line);
    }
    // `browse` would list folders; a `log` inside the site block would be an access log
    const config = caddyfile.replace(/^\s*#.*$/gm, '');
    expect(config).not.toMatch(/\bbrowse\b/);
    expect(config.slice(config.indexOf(':{$PORT'))).not.toMatch(/^\s*log\b/m);
  });

  it('has only site/ in the build context, and no railway.toml', () => {
    expect(existsSync(new URL('railway.toml', ROOT))).toBe(false);
    const rules = readFileSync(new URL('.dockerignore', ROOT), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '' && !line.startsWith('#'));
    expect(rules).toEqual(['*', '!site']);
  });
});

describe('the link preview: Open Graph and Twitter card meta tags', () => {
  const ORIGIN = 'https://depthchart.dev';
  const html = read('index.html');
  const metas = tagsOf(html).filter((tag) => /^<meta\b/i.test(tag));
  const preview = metas.filter((tag) => /\b(?:property="og:|name="twitter:)/.test(tag));
  const key = (tag: string) => attrs(tag, 'property')[0] ?? attrs(tag, 'name')[0];
  const value = (tag: string) => attrs(tag, 'content')[0];

  it('has exactly these tags, and loads nothing by them', () => {
    expect(preview.map(key)).toEqual([
      'og:type', 'og:site_name', 'og:title', 'og:description', 'og:url', 'og:image',
      'og:image:width', 'og:image:height', 'og:image:alt', 'twitter:card', 'twitter:image',
    ]);
    expect(html).not.toMatch(/<link[^>]*rel="canonical"/);
    expect(foreignLoads(html, read('styles.css'))).toEqual([]);
  });

  it('repeats the page title and description', () => {
    const tags = Object.fromEntries(preview.map((tag) => [key(tag), value(tag)]));
    expect(tags['og:title']).toBe(/<title>(.*?)<\/title>/.exec(html)![1]);
    expect(tags['og:description']).toBe(attrs(metas.find((tag) => key(tag) === 'description')!, 'content')[0]);
    expect(tags['og:type']).toBe('website');
    expect(tags['twitter:card']).toBe('summary_large_image');
    expect([tags['og:image:width'], tags['og:image:height']]).toEqual(['1200', '630']);
  });

  it('allows absolute addresses only here, and only on the page\'s own domain', () => {
    const absolute = metas.filter((tag) => /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value(tag) ?? ''));
    expect(absolute.map(key)).toEqual(['og:url', 'og:image', 'twitter:image']);
    for (const tag of absolute) expect(new URL(value(tag)).origin, key(tag)).toBe(ORIGIN);
    expect(value(absolute[0])).toBe(`${ORIGIN}/`);
    expect(value(absolute[1])).toBe(`${ORIGIN}/assets/og.png`);
    expect(value(absolute[2])).toBe(`${ORIGIN}/assets/og.png`);
  });

  it('points at an image of the size it says', () => {
    const png = readFileSync(new URL('assets/og.png', SITE));
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
  });
});

it('keeps site/ out of the npm package', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { files?: string[] };
  expect(Array.isArray(pkg.files), 'package.json lists its files').toBe(true);
  for (const entry of pkg.files!) expect(entry, entry).not.toMatch(/^(?:\.\/)?(?:site(?:\/|$)|\*|\.\/?$)/);
});
