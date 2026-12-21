import { inflateSync } from 'node:zlib';
import type { TargetProvider } from './types.js';

// Depth Chart's own count of what a request will cost to send, made before it is sent. A kept
// case is a file anyone could have written, so its recorded token counts are checked against
// this count of the request itself.

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * The most each provider counts for one image, whatever its size: a provider prices an image by
 * its pixels, not by the bytes it is written in, so an image is never counted from its bytes,
 * and its size is not read either. Anthropic: current Claude models at their largest image,
 * 2,576 pixels on the long edge. OpenAI: gpt-4o-mini at high detail, 2,833 tokens and 5,667
 * for each of up to 8 tiles. Google: Gemini's 258 tokens for each 768-pixel tile, up to 3,072
 * pixels a side.
 */
export const IMAGE_TOKENS_AT_MOST: Record<TargetProvider, number> = { anthropic: 4784, openai: 48169, google: 4128 };

/** What one PDF page is counted as: its text, and the image of the page a provider also reads. */
export const PDF_PAGE_TOKENS = { text: 3000, image: 1600 };
const PAGE_TOKENS = PDF_PAGE_TOKENS.text + PDF_PAGE_TOKENS.image;

/**
 * The most pages a PDF's worst case counts, by target provider, whatever the file shows: a PDF
 * can hide its pages from a reader in many ways, and the ceiling must not depend on reading it.
 * 600 is the most pages Anthropic documents for one request; Google may accept more pages for
 * one PDF, so its figure is 1,000, the most any provider documents.
 */
export const MAX_PDF_PAGES: Record<TargetProvider, number> = { anthropic: 600, openai: 600, google: 1000 };

/**
 * Added to the ceiling of a request that declares tools: a provider adds its own instructions
 * for using them, which the request's bytes do not show. Where a provider documents this it is
 * a few hundred tokens; 1,000 leaves a margin for those that do not say.
 */
export const TOOLS_OVERHEAD_TOKENS = 1000;

/** The only images Depth Chart can cost: the media types the providers document for images. */
export const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic', 'image/heif']);

/**
 * An image's media type as the providers write it, or null when it is not one Depth Chart can
 * cost. `image/jpg`, which code that builds the type from a `.jpg` name produces, is `image/jpeg`.
 */
export function imageMediaType(type: string): string | null {
  const lower = type.trim().toLowerCase();
  const named = lower === 'image/jpg' ? 'image/jpeg' : lower;
  return IMAGE_MEDIA_TYPES.has(named) ? named : null;
}

/** A Responses reasoning item that carries no `encrypted_content`: the provider looks it up by its id, and may bill it. */
export const isStoredReasoning = (item: unknown): boolean =>
  isObject(item) && item.type === 'reasoning' && typeof item.encrypted_content !== 'string';

/** Past this size a PDF's pages are not looked for; the expected figure then counts one page. */
const MAX_PDF_SCAN_BYTES = 64 * 1024 * 1024;
/**
 * A PDF can come from a file anyone could have written (a kept case, a planted recording), so
 * reading its object streams stays linear and bounded: past this many bytes inflated, this many
 * object streams, or this many bytes looked through for their ends, it is not read further, and
 * has no count (the worst case then gives it the most pages).
 */
const MAX_PDF_INFLATED_BYTES = 16 * 1024 * 1024;
const MAX_OBJECT_STREAMS = 2000;
const MAX_STREAM_SCAN_BYTES = 128 * 1024 * 1024;
/** How many objects are looked at, in plain sight and in object streams together. */
const MAX_PDF_OBJECTS = 200_000;
/** How much of an object is read for its dictionary: the start of it, up to its `stream` keyword. */
const DICT_WINDOW = 64 * 1024;
/** A page tree's /Count past this is not a page count any provider takes: the PDF has no count. */
const MAX_TREE_COUNT = 10_000;

/** The fields that hold the picture in an image part, by the part's type, in each API format and in a converted request. */
const IMAGE_FIELDS = new Map([
  ['image_url', ['image_url']],
  ['input_image', ['image_url', 'file_id']],
  ['image', ['source', 'url']],
]);

export interface RequestCount {
  /** The rough count of the whole request: its text, and each image and PDF page at its allowance. */
  tokens: number;
  /** The most it can be: every byte of its text a token (no tokenizer makes more), and the same allowances. */
  ceiling: number;
  images: number;
  /** PDF pages the expected figure counts: the page objects each PDF shows, at least one. */
  pages: number;
  /** PDFs, each counted at MAX_PDF_PAGES in the ceiling. */
  pdfs: number;
  /** Of them, the PDFs whose pages could not be counted: none shows, or a stream that may hold them cannot be read. */
  uncountedPdfs: number;
  /** Inline files that are neither a PDF nor UTF-8 text: their cost has no bound before sending. */
  unboundedFiles: number;
  /** Other inline files, counted by their text. */
  textFiles: number;
  /** Responses reasoning items the provider looks up by id, which the request's bytes do not show. */
  storedReasoning: number;
  /** TOOLS_OVERHEAD_TOKENS when the request declares tools, else 0: in the ceiling, and not in `tokens`. */
  toolsOverhead: number;
}

/**
 * A rough count of the tokens in a text: four characters of ASCII to a token, and each other
 * character a token of its own, so that a language written without spaces is not undercounted.
 */
export function roughTokens(text: string): number {
  let other = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) > 0x7f) other += 1;
  return Math.ceil((text.length - other) / 4) + other;
}

/** Deeper than any real conversation nests its content; past it nothing more is visited. */
const MAX_PART_DEPTH = 8;

/** Parts that hold a list of parts of their own, and where. */
const NESTED_PARTS: Array<[string, (part: Record<string, unknown>) => unknown]> = [
  ['tool_result', (part) => part.content],
  ['tool-result', (part) => part.content],
  ['search_result', (part) => part.content],
  ['document', (part) => (isObject(part.source) && part.source.type === 'content' ? part.source.content : undefined)],
];

/**
 * Every part in every content list a provider reads, in each API format and in a converted
 * request: message content (and Anthropic's system blocks), Responses items' content and the
 * output of function and custom tool calls, and the parts nested in a tool's result, a search
 * result or a document's content. Only these are read as images or files: anything shaped like
 * one elsewhere, such as in a tool call's arguments, is text the provider reads as text.
 */
export function contentParts(body: Record<string, unknown>): unknown[] {
  const parts: unknown[] = [];
  const add = (list: unknown, depth: number) => {
    if (!Array.isArray(list) || depth > MAX_PART_DEPTH) return;
    for (const part of list) {
      parts.push(part);
      if (!isObject(part)) continue;
      for (const [type, nested] of NESTED_PARTS) if (part.type === type) add(nested(part), depth + 1);
    }
  };
  for (const list of [body.messages, body.input]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isObject(item)) continue;
      add(item.content, 0);
      if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') add(item.output, 0);
    }
  }
  add(body.system, 0);
  return parts;
}

export type InlineFile = { kind: 'pdf'; bytes: Buffer } | { kind: 'text'; text: string } | { kind: 'other' };

/**
 * A data URL as RFC 2397 writes it, `data:[<media type>][;<parameter>]*[;base64],<data>`:
 * its media type (lowercase, '' when none) and its bytes. Null when it is not one, or its data
 * cannot be decoded.
 */
export function parseDataUrl(text: string): { type: string; bytes: Buffer } | null {
  if (!/^data:/i.test(text)) return null;
  const comma = text.indexOf(',');
  if (comma === -1) return null;
  const [type = '', ...parameters] = text.slice('data:'.length, comma).split(';');
  const base64 = parameters.some((parameter) => parameter.trim().toLowerCase() === 'base64');
  const payload = text.slice(comma + 1);
  try {
    return { type: type.trim().toLowerCase(), bytes: base64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload)) };
  } catch {
    return null;
  }
}

/**
 * What a file written inline is, for counting: a PDF when its bytes, its media type or its
 * name says so (any one is enough: a misleading type does not make a PDF cheaper), UTF-8 text,
 * or something else. Null when it cannot be decoded; it is then counted as the text it is
 * written in.
 */
export function inlineFile(data: unknown, mediaType: unknown, filename: unknown): InlineFile | null {
  if (typeof data !== 'string') return null;
  const url = parseDataUrl(data);
  if (!url && /^data:/i.test(data)) return null;
  const type = url ? url.type : String(mediaType ?? '').toLowerCase();
  const bytes = url ? url.bytes : Buffer.from(data, 'base64');
  const pdf =
    bytes.subarray(0, 5).toString('latin1') === '%PDF-' || type === 'application/pdf' || (typeof filename === 'string' && /\.pdf$/i.test(filename));
  if (pdf) return { kind: 'pdf', bytes };
  try {
    return { kind: 'text', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { kind: 'other' };
  }
}

/**
 * The `/Type /Page` objects a PDF shows (not the `/Pages` tree), for the expected figure only:
 * a PDF can hide its pages from a reader, so the worst case never rests on this. 0 when it
 * shows none or is too large to look through.
 */
export function pdfPages(bytes: Buffer): number {
  return pdfPageCount(bytes).pages;
}

const pageObjects = (text: string) => text.match(/\/Type\s*\/Page(?![A-Za-z0-9])/g)?.length ?? 0;

/** A PDF name may write any character as `#xx`: `/Pa#67e` is `/Page`. Decoded before names are read. */
const decodeNames = (text: string) => text.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** What the objects of a PDF say about its pages. */
interface PageTally {
  /** The largest /Count of a node of the page tree. */
  treeCount: number;
  /** Objects that look like pages, typed or not: a /Parent, and a /MediaBox or /Contents given by reference, and no /Kids. */
  pageLike: number;
  objects: number;
}

/**
 * Reads one object's dictionary, its names decoded, into the tally. Not a page: a node of the
 * tree (it has /Kids), an annotation (whose /Contents is its text), an outline item (no
 * /MediaBox or /Contents). Says whether the object is an object stream.
 */
function readObject(dict: string, tally: PageTally): boolean {
  tally.objects += 1;
  const isTreeNode = /\/Type\s*\/Pages(?![A-Za-z0-9])/.test(dict);
  if (isTreeNode) {
    const count = /\/Count\s+(\d+)/.exec(dict);
    if (count) tally.treeCount = Math.max(tally.treeCount, Number(count[1]));
  }
  const looksLikePage =
    !isTreeNode &&
    !/\/Kids(?![A-Za-z0-9])/.test(dict) &&
    !/\/Type\s*\/Annot(?![A-Za-z0-9])/.test(dict) &&
    /\/Parent\s+\d+\s+\d+\s+R/.test(dict) &&
    (/\/MediaBox(?![A-Za-z0-9])/.test(dict) || /\/Contents\s*(\d+\s+\d+\s+R|\[)/.test(dict));
  if (looksLikePage) tally.pageLike += 1;
  return /\/Type\s*\/ObjStm(?![A-Za-z0-9])/.test(dict);
}

/** Reads the objects an inflated object stream holds, each where its header says it starts. */
function readObjectStream(inflated: string, first: number | null, tally: PageTally): void {
  const pairs = first === null ? [] : inflated.slice(0, first).trim().split(/\s+/).map(Number);
  const offsets = pairs.filter((_, i) => i % 2 === 1);
  if (first === null || offsets.length === 0 || offsets.some((n) => !Number.isSafeInteger(n) || n < 0)) {
    readObject(inflated, tally);
    return;
  }
  for (let i = 0; i < offsets.length && tally.objects <= MAX_PDF_OBJECTS; i++) {
    readObject(inflated.slice(first + offsets[i], i + 1 < offsets.length ? first + offsets[i + 1] : undefined), tally);
  }
}

/**
 * How many pages a PDF has, and whether that is a count. Every object is read, those in plain
 * sight and those inside its compressed object streams (PDF 1.5 writers put them there by
 * default), with names decoded (`/Pa#67e` is `/Page`). The pages are the larger of the `/Type
 * /Page` objects and the largest /Count of the page tree. `known` is false when none shows; when
 * objects that look like pages (a /Parent, and a /MediaBox or /Contents) outnumber them; or when
 * an object stream cannot be read (a filter other than FlateDecode alone, a declared /Length that
 * does not end at its endstream, data that does not inflate) or a limit is passed. A PDF can come
 * from a file anyone could have written, so the work is linear and bounded: each object is read
 * once, a few KB of it, and at most so many objects, object streams and bytes inflated or scanned.
 * The expected figure counts the pages; a PDF with no count gets the most pages in the worst case.
 */
export function pdfPageCount(bytes: Buffer): { pages: number; known: boolean } {
  if (bytes.length > MAX_PDF_SCAN_BYTES) return { pages: 0, known: false };
  const text = bytes.toString('latin1');
  let typed = pageObjects(decodeNames(text));
  const tally: PageTally = { treeCount: 0, pageLike: 0, objects: 0 };
  const pages = () => Math.max(typed, Math.min(tally.treeCount, MAX_TREE_COUNT));
  // anything that cannot be read ends the count: the PDF then has none, so reading on is no use
  const unknown = () => ({ pages: pages(), known: false });
  let budget = MAX_PDF_INFLATED_BYTES;
  let scanned = 0;
  let streams = 0;

  /** One object in plain sight: its text from after `n g obj` to the next object's header. */
  const readPlain = (start: number, next: number): boolean => {
    const raw = text.slice(start, Math.min(next, start + DICT_WINDOW));
    // the keyword is a word of its own (not the end of an `endstream`) with its end of line
    const keyword = /(?<![A-Za-z])stream(\r\n|\n|\r| )/.exec(raw);
    const dict = decodeNames(keyword ? raw.slice(0, keyword.index) : raw);
    if (!readObject(dict, tally) || !keyword) return true;
    streams += 1;
    if (streams > MAX_OBJECT_STREAMS) return false;
    const from = start + keyword.index + keyword[0].length;
    // The data ends at the first endstream after it, looked for within the bounded scan. A length
    // given directly is believed only when that endstream follows where it says the data ends:
    // one that stops short, or runs past it or past the file, could hide what follows. A length
    // given by reference (`n g R`) is not looked up.
    const end = text.indexOf('endstream', from);
    scanned += (end === -1 ? text.length : end) - from;
    if (end === -1 || scanned > MAX_STREAM_SCAN_BYTES) return false;
    const length = /\/Length\s+(\d+)(\s+\d+\s+R)?/.exec(dict);
    let to = end;
    if (length && length[2] === undefined) {
      to = from + Number(length[1]);
      if (to > end || !/^\s*$/.test(text.slice(to, end))) return false;
    }
    const filter = /\/Filter\s*(\/[A-Za-z0-9]+|\[[^\]]*\])/.exec(dict)?.[1];
    let data = text.slice(from, to);
    if (filter !== undefined) {
      if (filter.replace(/[[\]\s]/g, '') !== '/FlateDecode' || /\/DecodeParms/.test(dict)) return false;
      try {
        // a stream that would pass what is left of the limit fails here, and ends the count
        const inflated = inflateSync(bytes.subarray(from, to), { maxOutputLength: budget });
        budget -= inflated.length;
        data = inflated.toString('latin1');
      } catch {
        return false;
      }
      // an object stream's own pages; one not compressed was read with the rest of the file
      typed += pageObjects(decodeNames(data));
    }
    const first = /\/First\s+(\d+)/.exec(dict);
    readObjectStream(decodeNames(data), first ? Number(first[1]) : null, tally);
    return budget > 0;
  };

  // every object's header, `n g obj`; each object runs to the next header
  const header = /\d+\s+\d+\s+obj(?![A-Za-z0-9])/g;
  let start = -1;
  for (let found = header.exec(text); ; found = header.exec(text)) {
    const next = found ? found.index : text.length;
    if (start !== -1 && !readPlain(start, next)) return unknown();
    if (!found) break;
    if (tally.objects > MAX_PDF_OBJECTS) return unknown();
    start = found.index + found[0].length;
  }
  if (tally.treeCount > MAX_TREE_COUNT || tally.pageLike > pages()) return unknown();
  return { pages: pages(), known: pages() > 0 };
}

/**
 * Depth Chart's own count of the input tokens in a request body: all of it but the model's
 * name and the stream switch, so that nothing a provider reads can hide in a field a count of
 * the messages would skip. In the conversation's content parts, the picture in an image counts
 * `imageTokens`; an inline PDF counts the pages it shows, and in the ceiling the most pages a
 * request may hold; any other inline file counts by its text when it is UTF-8 text, and is
 * unbounded when it is not. Whatever else a part carries, and everything outside them, counts as text.
 */
export function requestTokens(body: Record<string, unknown>, imageTokens: number, pdfPagesAtMost: number): RequestCount {
  const { model: _model, stream: _stream, ...rest } = body;
  const parts = new Set(contentParts(rest).filter(isObject));
  const count: RequestCount = { tokens: 0, ceiling: 0, images: 0, pages: 0, pdfs: 0, uncountedPdfs: 0, unboundedFiles: 0, textFiles: 0, storedReasoning: 0, toolsOverhead: 0 };
  if (Array.isArray(rest.input)) count.storedReasoning = rest.input.filter(isStoredReasoning).length;
  /** Text read out of inline files, counted alongside the request's own text. */
  const fileTexts: string[] = [];

  /** A part with its file taken out, and the file counted. */
  const withoutFile = (part: Record<string, unknown>, file: InlineFile | null, take: () => Record<string, unknown>) => {
    if (!file) return part;
    if (file.kind === 'pdf') {
      count.pdfs += 1;
      const { pages, known } = pdfPageCount(file.bytes);
      count.pages += Math.max(1, pages);
      if (!known) count.uncountedPdfs += 1;
    } else if (file.kind === 'text') {
      count.textFiles += 1;
      fileTexts.push(file.text);
    } else count.unboundedFiles += 1;
    return take();
  };

  const text = JSON.stringify(rest, (_key, value: unknown) => {
    if (!isObject(value) || !parts.has(value) || typeof value.type !== 'string') return value;
    const fields = IMAGE_FIELDS.get(value.type);
    if (fields && fields.some((field) => value[field] !== undefined)) {
      count.images += 1;
      const others = { ...value };
      for (const field of fields) delete others[field];
      return others;
    }
    if (value.type === 'document' && isObject(value.source) && value.source.type === 'base64') {
      const source = value.source;
      return withoutFile(value, inlineFile(source.data, source.media_type, undefined), () => ({ ...value, source: { ...source, data: '' } }));
    }
    // a converted request's PDF: its bytes in base64 beside its media type
    if (value.type === 'file' && !isObject(value.file) && typeof value.data === 'string') {
      return withoutFile(value, inlineFile(value.data, value.mediaType, value.filename), () => ({ ...value, data: '' }));
    }
    if (value.type === 'file' && isObject(value.file)) {
      const file = value.file;
      return withoutFile(value, inlineFile(file.file_data, undefined, file.filename), () => ({ ...value, file: { ...file, file_data: '' } }));
    }
    if (value.type === 'input_file') {
      return withoutFile(value, inlineFile(value.file_data, undefined, value.filename), () => ({ ...value, file_data: '' }));
    }
    return value;
  });

  const all = [text, ...fileTexts];
  const images = count.images * imageTokens;
  count.tokens = all.reduce((sum, t) => sum + roughTokens(t), 0) + images + count.pages * PAGE_TOKENS;
  // no tokenizer makes more tokens than bytes; a PDF counts the most pages a request may hold
  count.toolsOverhead = Array.isArray(rest.tools) && rest.tools.length > 0 ? TOOLS_OVERHEAD_TOKENS : 0;
  count.ceiling = all.reduce((sum, t) => sum + Buffer.byteLength(t, 'utf8'), 0) + images + count.pdfs * pdfPagesAtMost * PAGE_TOKENS + count.toolsOverhead;
  return count;
}
