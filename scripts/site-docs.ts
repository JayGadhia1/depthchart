// The docs pages of depthchart.dev (site/docs/*.html) and site/sitemap.xml, made from the
// Markdown in docs/ and the README's opening sections, so the docs on GitHub and on the site are
// one text. The Markdown is the source; never edit the pages by hand.
//
//   pnpm site:docs            writes them
//   pnpm site:docs --check    changes nothing; exits 1 if what is in site/ differs from what it makes
//
// test/site.test.ts fails while the committed pages differ from what this makes. The pages are
// plain HTML: marked renders the Markdown here, at build time, and the only script a page loads
// is site/copy.js, for the Copy buttons on code.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Lexer, Parser, Renderer, type Token, type Tokens } from 'marked';

export const ORIGIN = 'https://depthchart.dev';
export const REPO = 'https://github.com/JayGadhia1/depthchart';
const README = 'README.md';
const GUIDE = 'docs/guide.md';

interface PageSpec {
  /** The page's address under /docs: '' is /docs itself. */
  slug: string;
  /** The Markdown it is made from, from the repository's root. */
  source: string;
  /** For a page that is one `##` section of its source, that section's anchor. */
  section?: string;
  /** The page's name in the menu and its h1, when not its heading's. */
  title?: string;
  /** Its meta description, and its line in the overview's list of pages. */
  description?: string;
}
interface GroupSpec {
  name: string;
  pages: PageSpec[];
}

/**
 * The menu, in order. The guide is one page per `##` section; a section added to docs/guide.md
 * and not named here gets a page of its own at the end of the Guide, named after its heading.
 */
export const GROUPS: GroupSpec[] = [
  {
    name: 'Getting started',
    pages: [
      {
        slug: '',
        source: README,
        title: 'Overview',
        description:
          'Depth Chart records the model calls your app makes and replays them on other models. Install it, record, replay and read the result, with what each library needs.',
      },
      { slug: 'demo', source: GUIDE, section: 'try-the-demo', description: 'Try Depth Chart in one command, depthchart demo: a fake model provider and a sample app\'s calls, no API key, no app, nothing billed.' },
    ],
  },
  {
    name: 'Guide',
    pages: [
      { slug: 'recording', source: GUIDE, section: 'recording', description: 'How Depth Chart records the calls your app makes, with depthchart run or on its own, and what the browser shows of them.' },
      { slug: 'grouping', source: GUIDE, section: 'how-grouping-works', description: 'How Depth Chart groups calls by the prompt they came from, how it names prompts, and how to name one yourself.' },
      { slug: 'replay', source: GUIDE, section: 'replay-and-the-estimate', description: 'What a replay sends, the estimate shown before anything is sent, retries and the cap, what can be replayed, prices, and what counts as the same.' },
      { slug: 'trust', source: GUIDE, section: 'kept-cases-and-trust', description: 'Keeping a call as a test case, how Depth Chart seals the recordings this machine made, and depthchart trust.' },
      { slug: 'storage', source: GUIDE, section: 'what-is-stored-and-where', description: 'Every file Depth Chart writes, where it is, and whether it belongs in git.' },
      { slug: 'privacy', source: GUIDE, section: 'privacy-and-safety', description: 'What Depth Chart sends, what it never stores, and how it keeps your keys and recorded data to your machine.' },
    ],
  },
  {
    name: 'Reference',
    pages: [
      { slug: 'cli', source: 'docs/cli.md', description: 'Every command and option of depthchart, how it stops, and one server per folder.' },
      { slug: 'windows', source: 'docs/windows.md', description: 'What depthchart run does differently on Windows: how it finds your command, .cmd programs, and Ctrl+C.' },
      { slug: 'limits', source: 'docs/limits.md', description: 'What Depth Chart does not do, or does only approximately: grouping, replay, estimates, prices, keys and shared machines.' },
    ],
  },
];

/** The README's sections on /docs, in this order, after its opening paragraphs. The list of the other pages goes before the last. */
const README_SECTIONS = ['quick-start', 'what-each-library-needs', 'install', 'feedback-and-support'];
/** Code in these languages gets a Copy button; other blocks are a program's output. */
const COPYABLE = new Set(['sh', 'bash', 'shell', 'json']);
const SHELL = new Set(['sh', 'bash', 'shell']);
/** The site's own ids on every page, which no heading may take. */
const RESERVED_IDS = ['content', 'toc-label'];
const OG_IMAGE_ALT = 'Depth Chart: a run in the demo, with the recorded answer beside a replayed one for each model.';

// ---------------------------------------------------------------------------------------------
// Markdown in

/** GitHub's anchors: lower case, punctuation dropped, spaces to hyphens, a repeat numbered. */
class Slugger {
  private readonly seen = new Map<string, number>();
  slug(text: string): string {
    const base = text
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
      .replace(/ /g, '-');
    let id = base;
    while (this.seen.has(id)) {
      const n = this.seen.get(base)! + 1;
      this.seen.set(base, n);
      id = `${base}-${n}`;
    }
    this.seen.set(id, 0);
    return id;
  }
}

/** The text of inline tokens, as GitHub reads a heading for its anchor. */
function plain(tokens: Token[] | undefined): string {
  return (tokens ?? [])
    .map((token) => {
      if ('tokens' in token && Array.isArray(token.tokens) && token.tokens.length > 0) return plain(token.tokens);
      if (token.type === 'text' || token.type === 'codespan' || token.type === 'escape') return token.text;
      return '';
    })
    .join('');
}

interface Heading {
  token: Tokens.Heading;
  index: number;
  depth: number;
  text: string;
  id: string;
}
interface Source {
  path: string;
  tokens: Token[];
  headings: Heading[];
}

function lex(root: string, path: string): Source {
  const tokens = [...new Lexer({ gfm: true }).lex(readFileSync(join(root, path), 'utf8'))];
  const slugger = new Slugger();
  const headings: Heading[] = [];
  tokens.forEach((token, index) => {
    if (token.type !== 'heading') return;
    const heading = token as Tokens.Heading;
    const text = plain(heading.tokens).trim();
    headings.push({ token: heading, index, depth: heading.depth, text, id: slugger.slug(text) });
  });
  return { path, tokens, headings };
}

/** A heading's section: its tokens, from the heading to the next heading as high or higher. */
function sectionOf(source: Source, heading: Heading): Token[] {
  const next = source.headings.find((h) => h.index > heading.index && h.depth <= heading.depth);
  return source.tokens.slice(heading.index, next?.index ?? source.tokens.length);
}

function findSection(source: Source, id: string, depth: number): Heading {
  const heading = source.headings.find((h) => h.id === id && h.depth === depth);
  if (!heading) throw new Error(`${source.path} has no ${'#'.repeat(depth)} section with the anchor #${id}, which the docs site takes (scripts/site-docs.ts).`);
  return heading;
}

/** Every token in a list, and the tokens inside each, depth first. */
function* walk(tokens: Token[]): Generator<Token> {
  for (const token of tokens) {
    yield token;
    if ('tokens' in token && Array.isArray(token.tokens)) yield* walk(token.tokens);
    if (token.type === 'list') for (const item of (token as Tokens.List).items) yield* walk([item]);
    if (token.type === 'table') {
      const table = token as Tokens.Table;
      for (const cell of [...table.header, ...table.rows.flat()]) yield* walk(cell.tokens);
    }
  }
}

/** The README's opening paragraphs: its prose, without the logo, the animation, the badge or the website line. */
function readmeIntro(readme: Source): Token[] {
  const title = readme.headings.find((h) => h.depth === 1);
  const first = readme.headings.find((h) => h.depth === 2);
  if (!title || !first) throw new Error('README.md needs a # title and ## sections.');
  return readme.tokens.slice(title.index + 1, first.index).filter((token) => {
    if (token.type !== 'paragraph') return false;
    const inner = [...walk((token as Tokens.Paragraph).tokens)];
    if (inner.some((t) => t.type === 'image' || t.type === 'html')) return false;
    return !/^Website:/.test((token as Tokens.Paragraph).text);
  });
}

function firstSentence(tokens: Token[]): string {
  const paragraph = tokens.find((t) => t.type === 'paragraph') as Tokens.Paragraph | undefined;
  const text = plain(paragraph?.tokens).replace(/\s+/g, ' ').trim();
  return /^(.*?[.!?])(?:\s|$)/.exec(text)?.[1] ?? text;
}

// ---------------------------------------------------------------------------------------------
// The pages

interface Part {
  tokens?: Token[];
  html?: string;
}
interface TocEntry {
  level: 2 | 3;
  id: string;
  text: string;
}
interface Page {
  slug: string;
  route: string;
  source: string;
  group: string;
  title: string;
  description: string;
  h1Id: string;
  parts: Part[];
  /** Each heading's level on the page and its id. */
  headings: Map<Tokens.Heading, { level: number; id: string; text: string }>;
  toc: TocEntry[];
}

const routeOf = (slug: string) => (slug === '' ? '/docs' : `/docs/${slug}`);

/** Puts a page's headings one level under the one before at most, from h2, and lists h2 and h3 as its contents. */
function levelHeadings(page: Page, sourceDepth: number, headings: Heading[]): void {
  let previous = 1;
  for (const heading of headings) {
    const level = Math.max(2, Math.min(heading.depth - sourceDepth + 1, previous + 1));
    page.headings.set(heading.token, { level, id: heading.id, text: heading.text });
    if (level === 2 || level === 3) page.toc.push({ level, id: heading.id, text: heading.text });
    previous = level;
  }
}

function headingsIn(source: Source, tokens: Token[]): Heading[] {
  const set = new Set(tokens);
  return source.headings.filter((h) => set.has(h.token));
}

interface Site {
  pages: Page[];
  sources: Map<string, Source>;
  /** Where each anchor of each source is on the site: `${source}#${id}` to an address. */
  anchors: Map<string, string>;
  /** Where a link to a whole source file goes. */
  files: Map<string, string>;
}

function plan(root: string): Site {
  const sources = new Map<string, Source>();
  const sourceOf = (path: string) => {
    if (!sources.has(path)) sources.set(path, lex(root, path));
    return sources.get(path)!;
  };
  const groups = GROUPS.map((group) => ({ name: group.name, pages: [...group.pages] }));

  // a section added to the guide and not in GROUPS gets its own page at the end of the Guide
  const guide = sourceOf(GUIDE);
  const taken = new Set(groups.flatMap((g) => g.pages).filter((p) => p.source === GUIDE).map((p) => p.section));
  for (const heading of guide.headings.filter((h) => h.depth === 2 && !taken.has(h.id))) {
    groups.find((g) => g.name === 'Guide')!.pages.push({ slug: heading.id, source: GUIDE, section: heading.id });
  }

  const pages: Page[] = [];
  const anchors = new Map<string, string>();
  const files = new Map<string, string>([[GUIDE, '/docs#guide']]);
  for (const group of groups) {
    for (const spec of group.pages) {
      const source = sourceOf(spec.source);
      const route = routeOf(spec.slug);
      const page: Page = { slug: spec.slug, route, source: spec.source, group: group.name, title: '', description: '', h1Id: '', parts: [], headings: new Map(), toc: [] };
      if (spec.source === README) {
        // /docs: the README's opening paragraphs and its first sections
        const title = source.headings.find((h) => h.depth === 1)!;
        page.title = spec.title ?? title.text;
        page.h1Id = new Slugger().slug(page.title);
        anchors.set(`${README}#${title.id}`, route);
        files.set(README, route);
        page.parts.push({ tokens: readmeIntro(source) });
        const sections = README_SECTIONS.map((id) => sectionOf(source, findSection(source, id, 2)));
        sections.forEach((tokens, i) => {
          if (i === sections.length - 1) page.parts.push({ html: '' }); // the list of pages, filled in below
          page.parts.push({ tokens });
        });
        levelHeadings(page, 1, headingsIn(source, sections.flat()));
        page.description = spec.description ?? firstSentence(readmeIntro(source));
      } else if (spec.section !== undefined) {
        // one ## section of the guide: its heading is the page's h1
        const heading = findSection(source, spec.section, 2);
        const tokens = sectionOf(source, heading);
        page.title = spec.title ?? heading.text;
        page.h1Id = heading.id;
        anchors.set(`${spec.source}#${heading.id}`, route);
        page.parts.push({ tokens: tokens.slice(1) });
        levelHeadings(page, 2, headingsIn(source, tokens.slice(1)));
        page.description = spec.description ?? firstSentence(tokens);
      } else {
        // a whole file: its # heading is the page's h1
        const title = source.headings.find((h) => h.depth === 1);
        if (!title) throw new Error(`${spec.source} needs a # title.`);
        page.title = spec.title ?? title.text;
        page.h1Id = title.id;
        anchors.set(`${spec.source}#${title.id}`, route);
        files.set(spec.source, route);
        const tokens = source.tokens.filter((t) => t !== title.token);
        page.parts.push({ tokens });
        levelHeadings(page, 1, headingsIn(source, tokens));
        page.description = spec.description ?? firstSentence(tokens);
      }
      for (const { id } of page.headings.values()) anchors.set(`${spec.source}#${id}`, `${route}#${id}`);
      pages.push(page);
    }
  }

  const routes = pages.map((p) => p.route);
  const twice = routes.filter((route, i) => routes.indexOf(route) !== i);
  if (twice.length > 0) throw new Error(`Two docs pages would be at ${twice.join(', ')}: give one another slug in GROUPS (scripts/site-docs.ts).`);

  // the overview lists every other page, by group; "Guide" is where a link to the whole guide lands
  const overview = pages.find((p) => p.slug === '')!;
  const list = overviewList(groups.map((g) => ({ name: g.name, pages: pages.filter((p) => p.group === g.name && p.slug !== '') })));
  const at = overview.parts.findIndex((part) => part.html === '');
  overview.parts[at] = { html: list.html };
  const before = overview.toc.findIndex((entry) => entry.id === README_SECTIONS.at(-1));
  overview.toc.splice(before, 0, ...list.toc);
  return { pages, sources, anchors, files };
}

function overviewList(groups: Array<{ name: string; pages: Page[] }>): { html: string; toc: TocEntry[] } {
  const toc: TocEntry[] = [{ level: 2, id: 'in-these-docs', text: 'In these docs' }];
  let html = headingHtml(2, 'in-these-docs', 'In these docs', 'In these docs');
  for (const group of groups.filter((g) => g.pages.length > 0)) {
    const id = new Slugger().slug(group.name);
    toc.push({ level: 3, id, text: group.name });
    html += headingHtml(3, id, esc(group.name), group.name);
    html += '<ul class="pages">\n';
    for (const page of group.pages) html += `<li><a href="${page.route}">${esc(page.title)}</a><span>${esc(page.description)}</span></li>\n`;
    html += '</ul>\n';
  }
  return { html, toc };
}

// ---------------------------------------------------------------------------------------------
// Links

/**
 * Where a link in the Markdown goes on the site: a page and anchor for the files the docs are
 * made from, GitHub for any other file of the repository, and anywhere else as written.
 */
function resolveLink(root: string, site: Site, from: string, href: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return href;
  const [pathPart, hash = ''] = href.split('#', 2);
  const target = pathPart === '' ? from : posix.normalize(posix.join(posix.dirname(from), pathPart));
  if (target.startsWith('../') || target.startsWith('/')) throw new Error(`${from}: the link ${href} leaves the repository.`);
  if (!site.files.has(target)) {
    const file = join(root, target);
    if (!existsSync(file)) throw new Error(`${from}: the link ${href} names ${target}, which is not in the repository.`);
    const kind = statSync(file).isDirectory() ? 'tree' : 'blob';
    return `${REPO}/${kind}/main/${target}${hash ? `#${hash}` : ''}`;
  }
  if (hash === '') return site.files.get(target)!;
  const exact = site.anchors.get(`${target}#${hash}`);
  if (exact) return exact;
  if (target === README && site.sources.get(README)!.headings.some((h) => h.id === hash)) {
    // a README section the site leaves out: the guide's section of the same name, or the README on GitHub
    const same = site.anchors.get(`${GUIDE}#${hash}`);
    return same ?? `${REPO}#${hash}`;
  }
  throw new Error(`${from}: the link ${href} names an anchor that ${target} does not have.`);
}

/** The shortest form of an address from a page: an anchor alone when it is on the same page. */
function fromPage(route: string, address: string): string {
  if (!address.startsWith('/')) return address;
  const [path, hash] = address.split('#', 2);
  if (path === route && hash) return `#${hash}`;
  return address;
}

// ---------------------------------------------------------------------------------------------
// HTML out

const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function headingHtml(level: number, id: string, inner: string, text: string): string {
  return `<div class="h l${level}"><h${level} id="${id}">${inner}</h${level}><a class="anchor" href="#${id}"><span aria-hidden="true">#</span><span class="vh">Link to this section: ${esc(text)}</span></a></div>\n`;
}

/** A line of shell, its comment set quieter. */
function shellLine(line: string): string {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return `${esc(line.slice(0, i))}<span class="c">${esc(line.slice(i))}</span>`;
    }
  }
  return esc(line);
}

const COPY_BUTTON = '<button type="button" data-copy hidden><span aria-live="polite">Copy</span></button>';

class DocsRenderer extends Renderer {
  constructor(
    private readonly page: Page,
    private readonly resolve: (href: string) => string,
  ) {
    super();
  }

  override heading(token: Tokens.Heading): string {
    const meta = this.page.headings.get(token);
    if (!meta) throw new Error(`${this.page.source}: a heading the page did not expect: ${token.text}`);
    return headingHtml(meta.level, meta.id, this.parser.parseInline(token.tokens), meta.text);
  }

  override link({ href, title, tokens }: Tokens.Link): string {
    const titleAttr = title ? ` title="${esc(title)}"` : '';
    return `<a href="${esc(this.resolve(href))}"${titleAttr}>${this.parser.parseInline(tokens)}</a>`;
  }

  /** Inline code may wrap where it must, but an option keeps its dashes with its name. */
  override codespan({ text }: Tokens.Codespan): string {
    return `<code>${esc(text).replace(/(^|[\s[(])(--?[A-Za-z0-9][A-Za-z0-9-]*)/g, '$1<span class="nw">$2</span>')}</code>`;
  }

  override code({ text, lang }: Tokens.Code): string {
    const language = (lang ?? '').trim().split(/\s+/)[0].toLowerCase();
    const body = SHELL.has(language) ? text.split('\n').map(shellLine).join('\n') : esc(text);
    return `<div class="code"><pre><code>${body}</code></pre>${COPYABLE.has(language) ? COPY_BUTTON : ''}</div>\n`;
  }

  /**
   * A table in a box that scrolls sideways if it must. On a phone docs.css sets each row out as
   * a block, its cells under one another, each named by its column (data-label); the roles keep
   * it a table to a screen reader, which a table's own display would no longer say.
   */
  override table(token: Tokens.Table): string {
    const labels = token.header.map((cell) => plain(cell.tokens).trim());
    const head = token.header.map((cell) => `<th role="columnheader">${this.parser.parseInline(cell.tokens)}</th>`).join('');
    const rows = token.rows
      .map((row) => `<tr role="row">${row.map((cell, i) => `<td role="cell" data-label="${esc(labels[i] ?? '')}">${this.parser.parseInline(cell.tokens)}</td>`).join('')}</tr>`)
      .join('\n');
    return `<div class="table${labels.length === 2 ? ' two' : ''}"><table role="table">\n<thead role="rowgroup"><tr role="row">${head}</tr></thead>\n<tbody role="rowgroup">\n${rows}\n</tbody>\n</table></div>\n`;
  }

  override html({ text }: Tokens.HTML | Tokens.Tag): string {
    throw new Error(`${this.page.source}: raw HTML (${text.trim().slice(0, 40)}) is not put on the docs site; write it as Markdown.`);
  }

  override image({ href }: Tokens.Image): string {
    throw new Error(`${this.page.source}: an image (${href}) on a docs page is not supported yet.`);
  }
}

const MARK =
  '<svg viewBox="0 0 18 18" aria-hidden="true"><rect x="1" y="2.5" width="16" height="3" rx="1.2" fill="currentColor"/><rect x="1" y="7.5" width="11" height="3" rx="1.2" fill="currentColor" fill-opacity=".6"/><rect x="1" y="12.5" width="6.5" height="3" rx="1.2" fill="currentColor" fill-opacity=".32"/></svg>';
const CHEVRON = '<svg class="chev" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5 10.5 8 6 12.5"/></svg>';

function menu(site: Site, current: Page): string {
  const groups = [...new Set(site.pages.map((p) => p.group))];
  return groups
    .map((group) => {
      const items = site.pages
        .filter((p) => p.group === group)
        .map((p) => `<li><a href="${p.route}"${p === current ? ' aria-current="page"' : ''}>${esc(p.title)}</a></li>`)
        .join('\n');
      return `<p class="group">${esc(group)}</p>\n<ul>\n${items}\n</ul>`;
    })
    .join('\n');
}

function tocList(page: Page): string {
  return page.toc.map((entry) => `<li class="t${entry.level}"><a href="#${entry.id}">${esc(entry.text)}</a></li>`).join('\n');
}

function render(root: string, site: Site, page: Page, version: string): string {
  const renderer = new DocsRenderer(page, (href) => fromPage(page.route, resolveLink(root, site, page.source, href)));
  const parser = new Parser({ gfm: true, renderer });
  const body = page.parts.map((part) => (part.tokens ? parser.parse(part.tokens) : part.html!)).join('');

  const ids = [...body.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]).concat(page.h1Id, RESERVED_IDS);
  const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (twice.length > 0) throw new Error(`${page.route}: these ids are used twice: ${[...new Set(twice)].join(', ')}`);

  const index = site.pages.indexOf(page);
  const prev = site.pages[index - 1];
  const next = site.pages[index + 1];
  const url = `${ORIGIN}${page.route}`;
  const fullTitle = page.slug === '' ? 'Depth Chart docs' : `${page.title}: Depth Chart docs`;
  const hasToc = page.toc.length > 1;
  const pager = [
    prev ? `<a class="prev" href="${prev.route}"><span>Previous</span>${esc(prev.title)}</a>` : '<span></span>',
    next ? `<a class="next" href="${next.route}"><span>Next</span>${esc(next.title)}</a>` : '',
  ].join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(page.description)}">
<link rel="canonical" href="${url}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Depth Chart">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(page.description)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${ORIGIN}/assets/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(OG_IMAGE_ALT)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${ORIGIN}/assets/og.png">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/styles.css">
<link rel="stylesheet" href="/docs.css">
<script src="/copy.js" defer></script>
</head>
<body class="docs">
<!--
  Made by scripts/site-docs.ts from ${page.source}. Change the Markdown, then run pnpm site:docs;
  test/site.test.ts fails while this page differs from what the script makes.
-->
<a class="skip" href="#content">Skip to content</a>

<header class="nav"><div class="wrap">
  <a class="brand" href="/">${MARK}Depth Chart</a>
  <a class="l" href="/#how">How it works</a><a class="l" href="/#yours">Privacy</a><a class="l" href="/#price">Pricing</a><a class="l on" href="/docs">Docs</a>
  <span class="sp"></span>
  <a class="l" href="${REPO}">GitHub</a><a class="btn primary" href="/docs#quick-start">Get started</a>
</div></header>

<div class="wrap dmenu"><details>
<summary>${CHEVRON}Menu<span class="here">${esc(page.title)}</span></summary>
<nav aria-label="Docs">
${menu(site, page)}
</nav>
</details></div>

<div class="wrap layout">
<nav class="side" aria-label="Docs">
${menu(site, page)}
</nav>

<main id="content" tabindex="-1">
<article>
<p class="eyebrow">${esc(page.group)}</p>
<h1 id="${page.h1Id}">${esc(page.title)}</h1>
${
  hasToc
    ? `<details class="dtoc">
<summary>${CHEVRON}On this page</summary>
<ul>
${tocList(page)}
</ul>
</details>
`
    : ''
}${body}</article>
<p class="edit"><a href="${REPO}/edit/main/${page.source}">Edit this page on GitHub</a></p>
<nav class="pager" aria-label="Previous and next page">${pager}</nav>
</main>
${
  hasToc
    ? `
<nav class="toc" aria-labelledby="toc-label">
<p id="toc-label">On this page</p>
<ul>
${tocList(page)}
</ul>
</nav>
`
    : ''
}</div>

<footer><div class="wrap">
  <span>Depth Chart ${esc(version)}</span>
  <a href="/docs">Docs</a>
  <a href="${REPO}/blob/main/CHANGELOG.md">Changelog</a>
  <a href="${REPO}">GitHub</a>
  <a href="${REPO}/issues/new/choose">Feedback</a>
  <span class="sp"></span>
  <a href="${REPO}/blob/main/LICENSE">MIT licence</a>
</div></footer>
</body>
</html>
`;
}

function sitemap(site: Site): string {
  const urls = ['/', ...site.pages.map((p) => p.route)].map((path) => `  <url><loc>${ORIGIN}${path}</loc></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

/** The docs' addresses, in the menu's order: /docs first. */
export function docsRoutes(root: string): string[] {
  return plan(root).pages.map((p) => p.route);
}

/**
 * Every file this makes, by its path under site/: docs/index.html for /docs, docs/<page>.html
 * for /docs/<page>, and sitemap.xml.
 */
export function buildDocs(root: string): Map<string, string> {
  const site = plan(root);
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
  const out = new Map<string, string>();
  for (const page of site.pages) out.set(page.slug === '' ? 'docs/index.html' : `docs/${page.slug}.html`, render(root, site, page, version));
  out.set('sitemap.xml', sitemap(site));
  return out;
}

/** What differs between what this makes and what is in site/: files changed, missing or left over. */
export function staleDocs(root: string): string[] {
  const want = buildDocs(root);
  const site = join(root, 'site');
  const stale: string[] = [];
  for (const [path, content] of want) {
    const file = join(site, path);
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) stale.push(path);
  }
  const folder = join(site, 'docs');
  if (existsSync(folder)) for (const name of readdirSync(folder)) if (!want.has(`docs/${name}`)) stale.push(`docs/${name}`);
  return stale;
}

function main(argv: string[]): number {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  if (argv.includes('--check')) {
    const stale = staleDocs(root);
    if (stale.length === 0) {
      console.log('The docs pages in site/ match the Markdown.');
      return 0;
    }
    console.error(`These files in site/ differ from what the Markdown makes; run pnpm site:docs:\n${stale.map((p) => `  site/${p}`).join('\n')}`);
    return 1;
  }
  const files = buildDocs(root);
  const folder = join(root, 'site', 'docs');
  mkdirSync(folder, { recursive: true });
  for (const name of readdirSync(folder)) if (!files.has(`docs/${name}`)) rmSync(join(folder, name), { recursive: true, force: true });
  for (const [path, content] of files) writeFileSync(join(root, 'site', path), content);
  console.log(`Wrote ${files.size} files to site/: ${[...files.keys()].join(', ')}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  }
}
