import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(path)));
    else out.push(path);
  }
  return out;
}

// Recorded prompts and answers are untrusted. The UI may only ever show them as text.
it('never injects HTML', async () => {
  const banned = [
    'dangerouslySetInnerHTML',
    'innerHTML',
    'outerHTML',
    'insertAdjacentHTML',
    'document.write',
    'eval(',
    'new Function',
    'srcDoc',
    'javascript:',
  ];
  const files = await listFiles('ui/src');
  expect(files.length).toBeGreaterThan(5);
  for (const file of files) {
    const src = await readFile(file, 'utf8');
    for (const word of banned) expect(src, `${file} uses ${word}`).not.toContain(word);
  }
});

/**
 * What is wrong with the links in one component's source. Every href in the UI is an
 * in-app hash route built by the UI itself: a '#/...' literal, a call to one of the href
 * helpers, or a name that the same file types as `HashHref`. The one exception is the
 * Feedback link, built by `feedbackHref` from the repository's address and the version
 * (see the test after the next).
 */
function linkProblems(src: string): string[] {
  const problems: string[] = [];
  for (const [, value] of src.matchAll(/href=\{([^}]*)\}/g)) {
    if (/^(`#\/|'#\/|"#\/|groupHref\(|groupCallHref\(|callHref\(|runHref\(|feedbackHref\()/.test(value)) continue;
    // `href={closeHref}` or `href={item.href}`: that name (the last part) must be declared
    // `HashHref` here, as a variable, a parameter or a field
    const name = /^[\w.]+$/.test(value) ? value.split('.').pop()! : null;
    if (name && new RegExp(`\\b${name}\\??\\s*:\\s*HashHref\\b`).test(src)) continue;
    problems.push(`href={${value}}`);
  }
  for (const [, value] of src.matchAll(/href="([^"]*)"/g)) if (!value.startsWith('#/')) problems.push(`href="${value}"`);
  return problems;
}

it('never links recorded text as a URL', async () => {
  let links = 0;
  for (const file of (await listFiles('ui/src')).filter((f) => f.endsWith('.tsx'))) {
    const src = await readFile(file, 'utf8');
    links += [...src.matchAll(/href=/g)].length;
    expect(linkProblems(src), file).toEqual([]);
  }
  expect(links).toBeGreaterThan(10);
  // the type is what makes a name safe: an address that is not '#/...' does not compile
  expect(await readFile('ui/src/format.ts', 'utf8')).toContain('export type HashHref = `#/${string}`;');
});

// The one link out of the app. It opens GitHub's bug form in a new tab, which must learn
// nothing of the app: no window.opener to reach back with, and no Referer naming its address.
it('links out of the app only to the bug form, in a new tab with no opener and no referrer', async () => {
  const links: string[] = [];
  for (const file of (await listFiles('ui/src')).filter((f) => f.endsWith('.tsx'))) {
    const src = await readFile(file, 'utf8');
    let here = 0;
    for (const [element] of src.matchAll(/<a\b[^>]*?href=\{feedbackHref\([^)]*\)\}[^>]*>/g)) {
      here += 1;
      links.push(file);
      for (const attribute of ['target="_blank"', 'rel="noopener noreferrer"', 'referrerPolicy="no-referrer"']) {
        expect(element, `${file}: a Feedback link without ${attribute}`).toContain(attribute);
      }
      // filled in with the version the app was given, and nothing else it knows
      expect(element, file).toContain('href={feedbackHref(state.version)}');
    }
    // every use of the helper is such a link
    expect([...src.matchAll(/feedbackHref\(/g)].length, file).toBe(here);
  }
  expect(links).toEqual([join('ui', 'src', 'components', 'StatusBar.tsx')]);
  // the helper builds the bug form's address from the version alone
  expect(await readFile('ui/src/format.ts', 'utf8')).toContain(
    "export const feedbackHref = (version: string): FeedbackUrl => feedbackUrl('bug', { version });",
  );
});

it('accepts a link by name only when that very name is typed as an in-app address', () => {
  const header = "import { type HashHref } from '../format';\n";
  // a field of recorded data is not a link, whatever else in the file is typed
  expect(linkProblems(`${header}function Row({ row }: { row: { url: string } }) { return <a href={row.url}>x</a>; }`)).toEqual(['href={row.url}']);
  expect(linkProblems(`${header}const link = row.url;\n<a href={link}>x</a>`)).toEqual(['href={link}']);
  // a prop or field typed HashHref is
  expect(linkProblems(`${header}function Close({ closeHref }: { closeHref: HashHref }) { return <a href={closeHref}>x</a>; }`)).toEqual([]);
  expect(linkProblems(`${header}interface TabItem { href?: HashHref }\n<a href={item.href}>x</a>`)).toEqual([]);
  expect(linkProblems(`${header}const href: HashHref = \`#/\${path}\`;\n<a href={href}>x</a>`)).toEqual([]);
  // helpers and literals, and nothing from another place
  expect(linkProblems('<a href={runHref(id)}>x</a><a href="#/runs">y</a>')).toEqual([]);
  const remote = linkProblems('<a href="https://example.com">x</a><a href={`https://${host}`}>y</a>');
  expect(remote).toHaveLength(2);
  expect(remote.every((problem) => problem.includes('https://'))).toBe(true);
});

// An API key typed into the page goes to POST /api/keys and nowhere else: the page keeps
// nothing in the browser, where it would outlive the session.
it('keeps nothing in the browser’s storage', async () => {
  const files = (await listFiles('ui/src')).filter((f) => /\.tsx?$/.test(f));
  for (const file of files) {
    const src = await readFile(file, 'utf8');
    for (const word of ['localStorage', 'sessionStorage', 'indexedDB', 'document.cookie', 'caches.', 'history.pushState', 'history.replaceState']) {
      expect(src, `${file} uses ${word}`).not.toContain(word);
    }
  }
});

// A password field in a form that goes away after a save is what a browser takes for a
// login: it offers to keep the "password" (the API key) in its store, on disk and maybe synced.
it('keeps a key field out of the browser’s and password managers’ stores', async () => {
  let fields = 0;
  for (const file of (await listFiles('ui/src')).filter((f) => f.endsWith('.tsx'))) {
    const src = await readFile(file, 'utf8');
    const passwords = [...src.matchAll(/<(?:TextInput|input)\b(?:(?!\/>)[\s\S])*?\/>/g)]
      .map((match) => match[0])
      .filter((element) => element.includes('type="password"'));
    if (passwords.length === 0) continue;
    expect(src, `${file} has a password field and a form`).not.toMatch(/<form\b|onSubmit=/);
    for (const element of passwords) {
      fields += 1;
      for (const attribute of ['autoComplete="off"', 'data-1p-ignore', 'data-lpignore="true"', 'data-bwignore']) {
        expect(element, `${file}: a password field without ${attribute}`).toContain(attribute);
      }
    }
  }
  expect(fields).toBeGreaterThan(0);
});

it('talks to the server only through api.ts', async () => {
  const files = (await listFiles('ui/src')).filter((f) => /\.tsx?$/.test(f) && !f.endsWith(join('ui', 'src', 'api.ts')));
  expect(files.length).toBeGreaterThan(5);
  for (const file of files) {
    const src = await readFile(file, 'utf8');
    for (const word of ['fetch(', 'XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource', "'/api/", '`/api/', '"/api/']) {
      expect(src, `${file} uses ${word}`).not.toContain(word);
    }
  }
  // the key goes in the body of POST /api/keys, never in an address
  const api = await readFile('ui/src/api.ts', 'utf8');
  expect(api).toMatch(/saveKey: \(provider: TargetProvider, key: string\) => request<\{ ok: true \}>\('POST', '\/api\/keys', \{ provider, key \}\)/);
});

it('ships the token placeholder in index.html', async () => {
  expect(await readFile('ui/index.html', 'utf8')).toContain(
    '<meta name="depthchart-token" content="__DEPTHCHART_TOKEN__">',
  );
});

// The page is served with `style-src 'self'`: the browser drops an inline style, so the
// layout would break without any error in the code. Styles live in ui/src/styles only.
it('never sets an inline style', async () => {
  const files = [...(await listFiles('ui/src')), 'ui/index.html'].filter((f) => /\.(tsx?|svg|html)$/.test(f));
  expect(files.length).toBeGreaterThan(5);
  for (const file of files) {
    const src = await readFile(file, 'utf8');
    for (const word of ['style=', '<style', '.style.', '.style[', 'cssText', 'adoptedStyleSheets', 'insertRule']) {
      expect(src, `${file} uses ${word}`).not.toContain(word);
    }
  }
});

it('loads nothing from another origin', async () => {
  const sources = [...(await listFiles('ui/src')), ...(await listFiles('ui/public')), 'ui/index.html'];
  for (const file of sources) {
    const src = await readFile(file, 'utf8');
    if (file.endsWith('.css')) {
      // no remote stylesheets, and a font or image the CSS uses is a file of this project
      expect(src, `${file} imports a stylesheet`).not.toMatch(/@import/);
      for (const match of src.matchAll(/url\(\s*['"]?([^'")]+)/g)) {
        expect(match[1], `${file}: url(${match[1]})`).toMatch(/^\.{1,2}\//);
      }
    }
    if (file.endsWith('.svg')) {
      const named = [...src.matchAll(/https?:\/\/[^\s"'<>)]+/g)].map((match) => match[0]);
      for (const address of named) expect(address, `${file} names ${address}`).toBe('http://www.w3.org/2000/svg');
      expect(src, file).not.toMatch(/<script|<foreignObject|<image|<use|\son[a-z]+=/i);
    }
    if (file.endsWith('.html') || file.endsWith('.tsx')) {
      expect(src, `${file} names another origin in src or href`).not.toMatch(/(src|href)=["'{`]*(https?:)?\/\//);
    }
    if (file.endsWith('.tsx')) {
      // icons are drawn inline (components/Icon.tsx); <use> could point at another document
      expect(src, `${file} uses <use>`).not.toMatch(/<use\b/);
    }
  }
});

// Colour pairs the stylesheets use, as [foreground, background]. Each side is a token
// name, a literal colour, or `a@b`: a see-through `a` painted over `b` (see `resolve`).
// docs/brand.md gives the lowest ratio each colour reaches over these pairs.
// The surfaces text sits on: the page, the sidebar and status bar, a dialog or menu, a code
// block, and a row of the page, the sidebar or a dialog that is hovered or selected.
const SURFACES = ['bg', 'side', 'raised', 'code', 'hover@bg', 'sel@bg', 'hover@side', 'sel@side', 'hover@raised', 'sel@raised'];
const on = (fg: string, backgrounds: string[]): Array<[string, string]> => backgrounds.map((bg) => [fg, bg]);
/**
 * The selected cell of the run's grid. It is always in the selected row, so its wash lies
 * over the row's selection, which lies over the page. (A selected row keeps its colour when
 * hovered: `tr.on` comes after `tr:hover` in components.css.)
 */
const CELL = 'accent-wash@sel@bg';
/** A table row of the page: plain, hovered and selected. */
const ROWS = ['bg', 'hover@bg', 'sel@bg'];

const TEXT_PAIRS: Array<[string, string]> = [
  // the three greys of text, everywhere text goes
  ...on('text', SURFACES),
  ...on('text-2', SURFACES.filter((s) => s !== 'sel@raised')),
  ...on('text-3', SURFACES.filter((s) => s !== 'sel@raised')),
  // a selected row of "Go to prompt or run", and of the model picker, sets its quiet words in --text-2 (components.css)
  ['text-2', 'sel@raised'],
  // the model picker, floating on a dialog: each model's cost against the starter, and the starter's mark, on any of its rows
  ...on('good', ['raised', 'hover@raised', 'sel@raised']),
  ...on('fail', ['hover@raised', 'sel@raised']),
  ...on('accent', ['raised', 'hover@raised', 'sel@raised']),
  // the starter replayed on itself in the Models tab (tr.ref): its words in --text-2, on a row of any kind
  ...on('text-2', ROWS),
  // the starter's mark and the cost and time differences, in a table row of any kind
  ...on('accent', ROWS),
  ...on('good', [...ROWS, 'side']),
  // how each answer compares: in a row, and in the selected cell
  ...on('same', [...ROWS, CELL]),
  ...on('differs', [...ROWS, CELL]),
  ...on('flag', [...ROWS, CELL]),
  ...on('fail', [...ROWS, CELL, 'raised', 'side']),
  // changed words, in an answer and in a code block
  ['add-ink', 'add@bg'], ['add-ink', 'add@code'], ['del-ink', 'del@bg'], ['del-ink', 'del@code'],
  // the main button
  ['btn-text', 'btn'],
];
// Borders that make a control, the focus ring wherever it can sit, and the dots that carry a state.
const GRAPHIC_PAIRS: Array<[string, string]> = [
  ...on('edge', ['bg', 'side', 'raised', 'code']),
  // the focus ring, and the selected cell's outline on its own wash
  ...on('accent', [...SURFACES, CELL]),
  // the line under added words
  ['add-ink', 'add@bg'], ['add-ink', 'add@code'],
  ['rec', 'side'], ['good', 'side'], ['good', 'bg'], ['differs', 'side'], ['fail', 'side'], ['text-3', 'side'],
];

/** Every colour a stylesheet sets as `color:` that is not decoration. */
async function textColours(): Promise<Set<string>> {
  const used = new Set<string>();
  for (const file of (await listFiles('ui/src/styles')).filter((f) => f.endsWith('.css'))) {
    const css = await readFile(file, 'utf8');
    for (const match of css.matchAll(/(?<![-\w])color:\s*([^;}]+)/g)) {
      const value = match[1].trim();
      const token = value.match(/^var\(--([a-z0-9-]+)\)$/);
      if (token) used.add(token[1]);
      else if (!/^(inherit|currentColor|transparent)$/i.test(value)) used.add(value);
    }
  }
  return used;
}

/** Red, green and blue from 0 to 255, and opacity from 0 to 1. */
type Rgba = [number, number, number, number];

/** A colour written #rrggbb or rgba(r, g, b, a); null for anything else. */
function parseColour(value: string): Rgba | null {
  const hex = value.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgba = value.match(/^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/i);
  return rgba ? [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4])] : null;
}

/**
 * `top` painted over `under`, the way a browser blends a see-through colour: each channel
 * comes out a whole number, as a pixel on screen does, so a pair that only passes before
 * rounding does not pass here.
 */
const over = (top: Rgba, under: Rgba): Rgba => {
  const a = top[3];
  return [0, 1, 2].map((i) => Math.round(top[i] * a + under[i] * (1 - a))).concat(under[3]) as Rgba;
};

/**
 * One side of a pair as the colour on screen. `a@b@c` is a over b over c. A background
 * must end in an opaque colour, since a see-through one with nothing under it has no
 * contrast; a see-through foreground is blended over the background by `contrast`.
 */
function resolve(spec: string, colours: Record<string, string>, side: 'fg' | 'bg'): Rgba {
  const layers = spec.split('@').map((part) => {
    const colour = parseColour(colours[part] ?? part);
    if (!colour) throw new Error(`${part} is not a colour`);
    return colour;
  });
  const bottom = layers.pop()!;
  if (side === 'bg' && bottom[3] !== 1) throw new Error(`${spec} has nothing opaque under it`);
  return layers.reduceRight((under, top) => over(top, under), bottom);
}

/** WCAG 2 contrast ratio. A see-through foreground is first blended over the background. */
function contrast(fg: Rgba, bg: Rgba): number {
  const luminance = ([r, g, b]: Rgba) => {
    const channel = (value: number) => {
      const c = value / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const [hi, lo] = [luminance(over(fg, bg)), luminance(bg)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

it('blends see-through colours over what is under them before measuring contrast', () => {
  const none = {};
  // half-black over white is a mid grey (127.5, drawn as 128), on either side of the pair
  expect(contrast(resolve('#000000', none, 'fg'), resolve('rgba(0, 0, 0, .5)@#ffffff', none, 'bg'))).toBeCloseTo(5.32, 2);
  expect(contrast(resolve('rgba(0,0,0,.5)', none, 'fg'), resolve('#ffffff', none, 'bg'))).toBeCloseTo(3.95, 2);
  // layers stack from the bottom up, and tokens resolve by name
  expect(resolve('wash@wash@base', { wash: 'rgba(0,0,0,.5)', base: '#ffffff' }, 'bg')).toEqual(
    resolve('rgba(0,0,0,.75)@#ffffff', none, 'bg'),
  );
  expect(() => resolve('rgba(0,0,0,.5)', none, 'bg')).toThrow(/nothing opaque/);
  expect(() => resolve('no-such-token', none, 'fg')).toThrow(/not a colour/);
});

/** The colour tokens in a stretch of the token file: values that are one colour, opaque or see-through. */
const colourTokens = (block: string): Record<string, string> =>
  Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6}|rgba\([^)]*\))\s*;/gi)].map((m) => [m[1], m[2]]));

/** The light theme (the default) and the dark one, as the token file defines them. */
async function themes() {
  const css = await readFile('ui/src/styles/tokens.css', 'utf8');
  const darkAt = css.indexOf('@media (prefers-color-scheme: dark)');
  expect(darkAt, 'a dark theme under prefers-color-scheme').toBeGreaterThan(0);
  const light = colourTokens(css.slice(0, darkAt));
  const darkOnly = colourTokens(css.slice(darkAt));
  return { light, dark: { ...light, ...darkOnly }, darkOnly };
}

it('gives the dark theme its own value for every colour of the light one', async () => {
  const { light, darkOnly } = await themes();
  expect(Object.keys(light).length).toBeGreaterThan(10);
  expect(Object.keys(darkOnly).sort()).toEqual(Object.keys(light).sort());
  // a second set of colours, not the first one again
  expect(darkOnly.bg).not.toBe(light.bg);
});

// Text needs 4.5:1 against what is behind it; borders, the focus ring and the marks
// that carry meaning need 3:1. Checked from the token file, for both themes, with each
// see-through colour blended over what is under it.
it('keeps text and controls readable in both themes', async () => {
  const { light, dark } = await themes();
  for (const [theme, colours] of Object.entries({ light, dark })) {
    for (const [pairs, minimum] of [[TEXT_PAIRS, 4.5], [GRAPHIC_PAIRS, 3]] as const) {
      for (const [fg, bg] of pairs) {
        const ratio = contrast(resolve(fg, colours, 'fg'), resolve(bg, colours, 'bg'));
        expect(ratio, `${theme}: ${fg} on ${bg} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(minimum);
      }
    }
  }
});

it('measures every colour the stylesheets give to text', async () => {
  const measured = new Set(TEXT_PAIRS.map(([fg]) => fg));
  const used = await textColours();
  expect(used.size).toBeGreaterThan(5);
  for (const colour of used) expect([...measured], `color: ${colour} is in no text pair`).toContain(colour);
});

// Added and removed words are told apart by a line as well as a tint: through for removed,
// under for added. The underline is --add-ink, measured against its tint (GRAPHIC_PAIRS).
it('marks changed words with a line as well as a colour', async () => {
  const css = await readFile('ui/src/styles/components.css', 'utf8');
  const ins = css.match(/(?:^|\n)ins\s*\{([^}]*)\}/)?.[1] ?? '';
  const del = css.match(/(?:^|\n)del\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(ins).toMatch(/text-decoration:\s*underline/);
  expect(ins).toMatch(/text-decoration-color:\s*var\(--add-ink\)/);
  expect(del).toMatch(/text-decoration:\s*line-through/);
  expect(GRAPHIC_PAIRS).toContainEqual(['add-ink', 'add@bg']);
});

// A verdict is what the selected cell holds, so each verdict's colour is measured on it.
it('measures every verdict colour on the selected cell', async () => {
  const css = await readFile('ui/src/styles/components.css', 'utf8');
  const verdicts = [...css.matchAll(/\.v\.[a-z]+\s*\{\s*color:\s*var\(--([a-z0-9-]+)\)/g)].map((m) => m[1]);
  expect(verdicts.length).toBeGreaterThanOrEqual(5);
  for (const colour of verdicts) {
    expect(TEXT_PAIRS.some(([fg, bg]) => fg === colour && bg === CELL), `--${colour} on the selected cell is not measured`).toBe(true);
  }
});

it('draws focus as a ring outside the element, never by changing its shape', async () => {
  expect(await readFile('ui/src/styles/base.css', 'utf8')).toContain(':focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }');
  for (const file of (await listFiles('ui/src/styles')).filter((f) => f.endsWith('.css'))) {
    const css = await readFile(file, 'utf8');
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!selector.includes(':focus')) continue;
      expect(body, `${file}: ${selector.trim()} changes a shape`).not.toMatch(/(^|;|\s)(border-radius|border|width|height|padding|margin)\s*:/);
    }
  }
});

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

it('stops every animation for someone who asks for less motion', async () => {
  let animated = 0;
  for (const file of (await listFiles('ui/src/styles')).filter((f) => f.endsWith('.css'))) {
    const css = await readFile(file, 'utf8');
    const reduced = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([^]*?\})\s*\}/)?.[1] ?? '';
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/\banimation:\s*(?!none)/.test(body)) continue;
      animated += 1;
      expect(reduced, `${file}: ${selector.trim()} keeps moving`).toMatch(new RegExp(`${escaped(selector.trim())}[^{]*\\{[^}]*animation:\\s*none`));
    }
  }
  expect(animated).toBeGreaterThan(0);
});

/** Each <rect> of a drawing as "x y width height rx opacity", in the order drawn. */
const rects = (src: string) =>
  [...src.matchAll(/<rect\b([^>]*?)\/?>/g)].map(([, attrs]) => {
    const attr = (name: string) => attrs.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
    return [attr('x') ?? '0', attr('y') ?? '0', attr('width'), attr('height'), attr('rx'), attr('fill-opacity') ?? attr('fillOpacity') ?? '1'].join(' ');
  });

// One drawing of the mark: the sidebar's, the file's and the favicon's bars are the same
// three bars. A change to one cannot leave another behind.
it('uses one drawing of the mark', async () => {
  const mark = await readFile('ui/src/brand/mark.svg', 'utf8');
  const bars = rects(mark);
  expect(bars).toEqual(['1 2.5 16 3 1.2 1', '1 7.5 11 3 1.2 .6', '1 12.5 6.5 3 1.2 .32']);
  // in the colour of the text around it
  expect(mark.match(/fill="currentColor"/g)).toHaveLength(3);

  const logo = await readFile('ui/src/components/Logo.tsx', 'utf8');
  expect(rects(logo), 'the sidebar draws the same bars').toEqual(bars);
  expect(logo.match(/fill="currentColor"/g)).toHaveLength(3);

  // the favicon: a square that fills its view, then the same bars
  const favicon = await readFile('ui/public/favicon.svg', 'utf8');
  const [square, ...faviconBars] = rects(favicon);
  expect(faviconBars).toEqual(bars);
  const viewBox = favicon.match(/viewBox="([^"]+)"/)?.[1].split(/\s+/);
  expect(square.split(' ').slice(0, 4)).toEqual(viewBox);
});

