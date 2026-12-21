// Credentials sometimes travel outside the usual headers: in a URL, or in the
// request body. Nothing from here may reach disk, so both are cleaned before a
// recording is stored. The app's real request is never touched.

import type { IncomingHttpHeaders } from 'node:http';
import type { Recording } from '../shared/types.js';

export const REDACTED = 'REDACTED';

/** Query parameters whose values are known to be harmless. Every other value is blanked. */
const SAFE_QUERY_NAMES = new Set(['api-version', 'beta']);

/** Body fields that hold HTTP headers for someone else's server; every value is treated as a credential. */
const HEADER_BAG = /^(headers|extra[-_]?headers|default[-_]?headers)$/i;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function decoded(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * A request path with its query values replaced by REDACTED, apart from a short
 * list of harmless ones. An allow-list, because credential parameters have too
 * many names to enumerate.
 */
export function redactPath(path: string): string {
  const q = path.indexOf('?');
  if (q === -1) return path;
  const query = path
    .slice(q + 1)
    .split('&')
    .map((pair) => {
      if (pair === '') return pair;
      const eq = pair.indexOf('=');
      if (eq === -1) return REDACTED;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (value === '') return pair;
      // a ';' can hide a second parameter inside the value
      const safe = SAFE_QUERY_NAMES.has(decoded(name).toLowerCase()) && !value.includes(';');
      return safe ? pair : `${name}=${REDACTED}`;
    })
    .join('&');
  return `${path.slice(0, q)}?${query}`;
}

/** An upstream base URL as origin and path only: no user:password, query or fragment. */
export function safeUpstream(url: URL): string {
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

/**
 * The URL requests to an upstream are built from: origin and path only. User info, query and
 * fragment can carry a key, and a fetch to a URL with user info fails with an error quoting it.
 */
export function bareUpstream(url: URL): URL {
  return new URL(safeUpstream(url));
}

interface State {
  redacted: boolean;
}

/** While a body is redacted: also every value that was blanked, so an answer echoing one can be scrubbed of it. */
interface BodyState extends State {
  removed: Set<string>;
}

/** Notes that `original` was blanked, as sent and percent-decoded. */
function blanked(state: BodyState, ...originals: string[]): void {
  state.redacted = true;
  for (const original of originals) {
    if (original === '') continue;
    state.removed.add(original);
    state.removed.add(decoded(original));
  }
}

/**
 * Where a field is: at the top of the body (blanked by name, never walked), in a tool
 * definition (walked, strings blanked by name), or in an MCP server definition (also
 * every string inside a credential-named object, and the tokens a server URL carries).
 */
type Place = 'top' | 'tool' | 'mcp';

/** The words of a field name: `X-API-Key`, `api_key` and `apiKey` all read as api, key. */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const CREDENTIAL_WORDS = new Set(['authorization', 'token', 'secret', 'password', 'passwd', 'credential', 'credentials', 'apikey']);
/** Names written as one word, read with case and separators removed: `accesstoken`, `ClientSecret`, `x.api.key`. */
const CREDENTIAL_COMPOUND =
  /(apikey|accesstoken|authtoken|authorizationtoken|bearertoken|refreshtoken|sessiontoken|idtoken|clientsecret|secretkey|privatekey|password|passwd|credential|authorization)/;
/** The exact names blanked before names were read by their words; kept so that none of them is ever let through. */
const CREDENTIAL_KEY =
  /^(authorization|authorization[-_]?token|api[-_]?key|access[-_]?token|auth[-_]?token|bearer[-_]?token|token|password|secret|client[-_]?secret)$/i;

/** `authorization`, `x-api-key`, `refresh_token`, `clientsecret`, `Password`: in any case or spelling. Not `max_tokens`. */
function isCredentialName(name: string): boolean {
  const words = wordsOf(name);
  return (
    words.some((word, i) => CREDENTIAL_WORDS.has(word) || (word === 'api' && words[i + 1] === 'key')) ||
    CREDENTIAL_COMPOUND.test(name.toLowerCase().replace(/[^a-z0-9]/g, '')) ||
    CREDENTIAL_KEY.test(name)
  );
}

/** A path segment that reads as a token rather than a word: long, with letters and digits (a Zapier-style secret, a UUID). */
const looksLikeToken = (segment: string) => segment.length >= 16 && /[a-z]/i.test(segment) && /\d/.test(segment);

/** Path segments that look like tokens replaced by REDACTED. */
function cleanPath(path: string, state: BodyState): string {
  return path
    .split('/')
    .map((segment) => {
      if (!looksLikeToken(decoded(segment))) return segment;
      blanked(state, segment);
      return REDACTED;
    })
    .join('/');
}

/** A query string (without its '?') with every value replaced by REDACTED. */
function cleanQuery(query: string, state: BodyState): string {
  return query
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      const value = pair.slice(eq + 1);
      if (pair === '' || value === '') return pair;
      blanked(state, value);
      return eq === -1 ? REDACTED : `${pair.slice(0, eq)}=${REDACTED}`;
    })
    .join('&');
}

/**
 * An MCP server's URL with its user info, every query value, any fragment, and each path
 * segment that looks like a token replaced by REDACTED. Hosted MCP servers often put their
 * secret in one of those. Returned as given when there was nothing to blank.
 */
function cleanUrl(text: string, state: BodyState): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return cleanUnparsed(text, state);
  }
  let changed = false;
  if (url.username || url.password) {
    blanked(state, url.username, url.password, `${url.username}:${url.password}`);
    url.username = REDACTED;
    url.password = '';
    changed = true;
  }
  const path = cleanPath(url.pathname, state);
  if (path !== url.pathname) {
    url.pathname = path;
    changed = true;
  }
  const query = url.search.slice(1);
  if (query !== '') {
    const clean = cleanQuery(query, state);
    if (clean !== query) {
      url.search = clean;
      changed = true;
    }
  }
  if (url.hash.length > 1) {
    blanked(state, url.hash.slice(1));
    url.hash = REDACTED;
    changed = true;
  }
  return changed ? url.href : text;
}

/**
 * A URL that `new URL` refuses fails closed: only its scheme is kept, and all after it becomes
 * REDACTED. What the parser rejected is not split by hand, since a server may still read it in
 * a way a hand split would not foresee. The text and its pieces are still noted as blanked, so
 * an answer echoing any of them is scrubbed of it.
 */
function cleanUnparsed(text: string, state: BodyState): string {
  const scheme = /^https?:[/\\]*/i.exec(text)?.[0].length ?? 0;
  const rest = text.slice(scheme);
  blanked(state, rest, ...rest.split(/[/\\@?#&=:;]+/));
  return `${text.slice(0, scheme)}${REDACTED}`;
}

/**
 * A string as a URL parser takes it: C0 controls and spaces at either end dropped, and tabs and
 * line breaks anywhere. `https:host` and `https:/host` are URLs to it too, hence `^https?:` and no slashes.
 */
// eslint-disable-next-line no-control-regex
const asParsed = (text: string) => text.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');

/** Invisible characters other readers strip from the ends too: C1 controls (U+0085 among them), U+200B, U+180E. */
const INVISIBLE_ENDS = /^[\u0080-\u009f\u200b\u180e]+|[\u0080-\u009f\u200b\u180e]+$/g;

/**
 * The address any reader could take from a string: as a URL parser reads it, and also with Unicode
 * whitespace (a no-break space, a byte-order mark) and other invisible characters trimmed, as other
 * readers do before use.
 */
function asAddress(text: string): string {
  let out = text;
  for (let before = ''; before !== out; ) {
    before = out;
    out = asParsed(out).trim().replace(INVISIBLE_ENDS, '');
  }
  return out;
}

/** Every string in a value, however deep, as REDACTED: a `credentials` object holds nothing else. */
function blankStrings(value: unknown, state: BodyState): unknown {
  if (typeof value === 'string' && value !== '') {
    blanked(state, value);
    return REDACTED;
  }
  if (Array.isArray(value)) return value.map((item) => blankStrings(item, state));
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) out[key] = blankStrings(v, state);
  return out;
}

/** One field: blanked if it is a credential, otherwise walked unless it is at the top. */
function field(key: string, value: unknown, place: Place, state: BodyState): unknown {
  if (HEADER_BAG.test(key) && isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [name, v] of Object.entries(value)) {
      out[name] = typeof v === 'string' ? REDACTED : v;
      if (typeof v === 'string') blanked(state, v);
    }
    return out;
  }
  if (isCredentialName(key)) {
    if (typeof value === 'string' && value !== '') {
      blanked(state, value);
      return REDACTED;
    }
    // not in a tool: there a `password` object is the schema of an argument, not a secret
    if (place !== 'tool' && typeof value === 'object' && value !== null) return blankStrings(value, state);
  }
  return place === 'top' ? value : walk(value, place, state);
}

function walk(value: unknown, place: Exclude<Place, 'top'>, state: BodyState): unknown {
  if (place === 'mcp' && typeof value === 'string') {
    // read as a URL parser reads it: what it ignores must not stop the cleaning
    const address = asAddress(value);
    if (/^https?:/i.test(address)) {
      const clean = cleanUrl(address, state);
      return clean === address ? value : clean;
    }
  }
  if (Array.isArray(value)) return value.map((item) => walk(item, place, state));
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) out[key] = field(key, v, place, state);
  return out;
}

const isMcpTool = (tool: unknown) => isObject(tool) && tool.type === 'mcp';

/**
 * A copy of a request body with the credentials an app can put there blanked:
 * top-level key fields, header bags, anything credential-named inside tool and MCP
 * server definitions (for example an MCP `authorization_token`), and the tokens an
 * MCP server's URL carries. The conversation itself (messages, input, system) is
 * never altered: it is what is being recorded. `removed` holds every value blanked,
 * so that the answer can be scrubbed of any the provider or an MCP server echoes.
 */
export function redactBody(body: unknown): { body: unknown; redacted: boolean; removed: string[] } {
  if (!isObject(body)) return { body, redacted: false, removed: [] };
  const state: BodyState = { redacted: false, removed: new Set() };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'mcp_servers' && Array.isArray(value)) out[key] = value.map((server) => walk(server, 'mcp', state));
    else if (key === 'tools' && Array.isArray(value)) out[key] = value.map((tool) => walk(tool, isMcpTool(tool) ? 'mcp' : 'tool', state));
    else if (key === 'tools' || key === 'mcp_servers') out[key] = walk(value, 'tool', state);
    else out[key] = field(key, value, 'top', state);
  }
  return state.redacted ? { body: out, redacted: true, removed: [...state.removed] } : { body, redacted: false, removed: [] };
}

/** Headers whose whole value is a credential. */
const KEY_HEADERS = ['x-api-key', 'api-key', 'x-goog-api-key'];
/** Headers holding a scheme and then a credential, as in `Bearer <key>`. */
const AUTH_HEADERS = ['authorization', 'proxy-authorization'];
/**
 * A value shorter than this is not scrubbed from a recording: no real key is that short,
 * and replacing a short word everywhere would cut ordinary text out of the call.
 */
const MIN_SECRET_LENGTH = 8;

/** Request headers known to hold no secret, whose values are left in answers that quote them. */
const NOT_SECRET_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'anthropic-beta',
  'anthropic-version',
  'cache-control',
  'connection',
  'content-length',
  'content-type',
  'expect',
  'host',
  'keep-alive',
  'openai-beta',
  'pragma',
  'te',
  'transfer-encoding',
  'upgrade',
  'user-agent',
  'x-depthchart-prompt',
  'x-sapphire-prompt',
]);
/** The same, by prefix: the official SDKs' own `x-stainless-*` (package, runtime, OS, retries, timeout), and a browser's `sec-*`. */
const NOT_SECRET_HEADER_PREFIXES = ['x-stainless-', 'sec-'];
/**
 * A header name that says its value is a credential, deny by default: a credential stem anywhere in
 * it (helicone-auth, cf-aig-authorization, x-authtoken-v2, x-bearer, x-portkey-api-key, x-session-id),
 * or `key` as a whole part of it (x-client-key).
 */
const CREDENTIAL_STEMS = /auth|token|secret|passw|credential|cookie|bearer|apikey|api-key|api_key|signature|session[-_]?(?:id|token|key)/;
const nameHasKey = (lower: string) => lower.split(/[-_]/).includes('key');
/**
 * Names a stem above would catch that are known to hold no credential: Helicone's session name, path
 * and id, an API's version, and the idempotency key a client picks so a retry is not done twice. Like
 * any other header, they count when their value looks like a key (a random session id or idempotency key).
 */
const HARMLESS_HEADER_NAMES = new Set(['helicone-session-name', 'helicone-session-path', 'helicone-session-id', 'x-api-version', 'idempotency-key']);
const credentialNamed = (lower: string) => !HARMLESS_HEADER_NAMES.has(lower) && (CREDENTIAL_STEMS.test(lower) || nameHasKey(lower));
/**
 * The harmless headers whose value may be what people write and still be long: a session's name or
 * path, an API's version, an idempotency key such as retry-of-order-1234. Only in these does a value
 * of words and short numbers (see readable) pass for no key; in every other header a long value of
 * letters and digits is one.
 */
const READABLE_HEADER_NAMES = new Set(['helicone-session-name', 'helicone-session-path', 'x-api-version', 'idempotency-key']);
/**
 * What people write between separators, words and short numbers (retry-of-order-1234, 2024-10-21),
 * as no key is: a key has a part mixing letters and digits, a long run of digits, or a run of
 * letters no word is as long as.
 */
const readable = (value: string) =>
  value
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .every((part) => /^[A-Za-z]{1,24}$/.test(part) || /^\d{1,6}$/.test(part));
/** A value that looks like a key whatever its header is called: long, no spaces, letters and digits. */
const looksLikeKey = (value: string) => value.length >= 16 && !/\s/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value);

const headerValues = (headers: IncomingHttpHeaders, name: string): string[] => {
  const value = headers[name];
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
};

/**
 * Every credential value a request carried, so that an answer quoting one back can be
 * cleaned before it is stored: the token in `authorization` (after its scheme), the key
 * headers, cookie values, and each query value `redactPath` blanks, as sent and decoded.
 */
export function credentialsIn(headers: IncomingHttpHeaders, path: string): string[] {
  const found = new Set<string>();
  for (const name of AUTH_HEADERS) {
    for (const value of headerValues(headers, name)) {
      const trimmed = value.trim();
      const space = trimmed.search(/\s/);
      found.add(space === -1 ? trimmed : trimmed.slice(space).trim());
    }
  }
  for (const name of KEY_HEADERS) {
    // a header sent twice arrives joined with ', '
    for (const value of headerValues(headers, name)) for (const part of [value, ...value.split(',')]) found.add(part.trim());
  }
  for (const value of headerValues(headers, 'cookie')) {
    for (const pair of value.split(';')) {
      const eq = pair.indexOf('=');
      if (eq !== -1) found.add(pair.slice(eq + 1).trim());
    }
  }
  // Other headers too: gateways take their own keys in headers of their own (helicone-auth,
  // cf-aig-authorization, x-portkey-api-key, …), too many to name. But a header's value is a secret
  // only when its name says so (the value whole, and its last word after a scheme) or it looks like
  // a key. Every other value is no secret: a site's address, an app's title, an environment's name
  // appear in prompts and answers, which must not be rewritten.
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    // the credential headers above are read their own way: a scheme word alone is no secret
    const readAbove = AUTH_HEADERS.includes(lower) || KEY_HEADERS.includes(lower) || lower === 'cookie';
    if (value === undefined || readAbove || NOT_SECRET_HEADERS.has(lower) || NOT_SECRET_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))) continue;
    const named = credentialNamed(lower);
    for (const one of Array.isArray(value) ? value : [value]) {
      const trimmed = one.trim();
      if (named) {
        found.add(trimmed);
        const words = trimmed.split(/\s+/);
        if (words.length > 1) found.add(words[words.length - 1]);
      } else if (looksLikeKey(trimmed) && !(READABLE_HEADER_NAMES.has(lower) && readable(trimmed))) found.add(trimmed);
    }
  }
  const q = path.indexOf('?');
  if (q !== -1) {
    for (const pair of path.slice(q + 1).split(/[&;]/)) {
      const eq = pair.indexOf('=');
      const name = eq === -1 ? '' : pair.slice(0, eq);
      const value = eq === -1 ? pair : pair.slice(eq + 1);
      if (SAFE_QUERY_NAMES.has(decoded(name).toLowerCase())) continue;
      found.add(value);
      found.add(decoded(value.replace(/\+/g, ' ')));
    }
  }
  return [...found].filter((value) => value.length >= MIN_SECRET_LENGTH);
}

/** Each secret, longest first so no tail of a longer one survives, with the form it takes inside a JSON string. */
function forms(secrets: string[]): string[] {
  const all = new Set<string>();
  for (const secret of secrets) {
    if (secret.length < MIN_SECRET_LENGTH) continue;
    all.add(secret);
    all.add(JSON.stringify(secret).slice(1, -1));
  }
  return [...all].sort((a, b) => b.length - a.length);
}

function scrubText(text: string, patterns: string[], replacement: string, state: State): string {
  let out = text;
  for (const pattern of patterns) {
    if (!out.includes(pattern)) continue;
    out = out.replaceAll(pattern, replacement);
    state.redacted = true;
  }
  return out;
}

/** Sets an own property, `__proto__` included, which a plain assignment would take for the prototype. */
function put(out: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

/** `value` with `change` applied to every string and field name in it; the same object where nothing changed. */
function mapStrings(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = mapStrings(item, change);
      changed ||= next !== item;
      return next;
    });
    return changed ? out : value;
  }
  if (!isObject(value)) return value;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    const name = change(key);
    const next = mapStrings(v, change);
    changed ||= name !== key || next !== v;
    put(out, name, next);
  }
  return changed ? out : value;
}

/** Every string and field name in `value`, each once. */
function stringsIn(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === 'string') into.add(value);
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, into);
  else if (isObject(value)) {
    for (const [key, v] of Object.entries(value)) {
      into.add(key);
      stringsIn(v, into);
    }
  }
  return into;
}

// ---- pieces of a key ---------------------------------------------------------------------
//
// A provider or gateway can quote a key back cut up: half in one text block and half in the
// next, across two choices or two stream events, or cut off at the end of a long answer. Any
// run of PIECE_CHARS characters of a key's body, wherever it is, is taken for a piece of the key.
// Two shorter runs that join up where one string ends and another begins are taken together,
// when together they reach PIECE_CHARS. A key split into many runs each shorter than
// ANCHOR_CHARS, or written in another form (encoded, reversed), is not found: an upstream that
// means to hide a key can always do so, and this is for one that quotes it back.

/**
 * Prefixes many keys share: they are no secret, so text that only repeats one proves nothing.
 * Longest first; only one is taken off.
 */
const KEY_PREFIXES = ['sk-ant-admin01-', 'sk-ant-api03-', 'sk-svcacct-', 'sk-admin-', 'sk-proj-', 'sk-ant-', 'sk-', 'AIza'];
/** A run of this many characters of a key's body is a piece of the key, wherever it is found. */
export const PIECE_CHARS = 12;
/** Of two runs that join up across strings, the longer has at least this many characters... */
const ANCHOR_CHARS = 6;
/** ...and the shorter at least this many: one shorter beside it could be chance. */
const PARTNER_CHARS = 3;

/**
 * Whether a secret's body is random enough to look for pieces of: at least PIECE_CHARS long, no
 * spaces, letters and digits mixed, and about as varied as a random string (3 bits a character or
 * more). Anything else (a word, a phrase, an address, a date) is only ever replaced whole: a run of
 * 12 of its characters is ordinary text, and searching for it would rewrite prompts and answers.
 */
export function randomEnough(body: string): boolean {
  if (body.length < PIECE_CHARS || /\s/.test(body) || !/[A-Za-z]/.test(body) || !/\d/.test(body)) return false;
  const counts = new Map<string, number>();
  for (const char of body) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / body.length;
    bits -= p * Math.log2(p);
  }
  return bits >= 3;
}

/** A key's characters after any prefix it shares with other keys of its kind. */
function bodyOf(secret: string): string {
  const prefix = KEY_PREFIXES.find((p) => secret.startsWith(p));
  return prefix ? secret.slice(prefix.length) : secret;
}

const HASH_BASE = 0x01000193;
/** HASH_BASE to the power PIECE_CHARS - 1, mod 2^32: what the character leaving a rolling window weighs. */
const HASH_TOP = (() => {
  let p = 1;
  for (let i = 1; i < PIECE_CHARS; i += 1) p = Math.imul(p, HASH_BASE);
  return p;
})();
/** A filter is a set of 2^FILTER_BITS bits (128 KB): a hash whose bit is clear is certainly not wanted. */
const FILTER_BITS = 20;
const newFilter = () => new Uint32Array(1 << (FILTER_BITS - 5));
const filterSlot = (hash: number) => Math.imul(hash, 0x9e3779b1) >>> (32 - FILTER_BITS);
const mark = (filter: Uint32Array, hash: number) => {
  const slot = filterSlot(hash);
  filter[slot >>> 5] |= 1 << (slot & 31);
};
const maybe = (filter: Uint32Array, hash: number) => {
  const slot = filterSlot(hash);
  return (filter[slot >>> 5] & (1 << (slot & 31))) !== 0;
};

/** The hash of `length` characters of `text` from `start` (PIECE_CHARS unless given), as the rolling window computes it. */
function hashAt(text: string, start: number, length = PIECE_CHARS): number {
  let h = 0;
  for (let i = 0; i < length; i += 1) h = (Math.imul(h, HASH_BASE) + text.charCodeAt(start + i)) | 0;
  return h;
}

/** What finding pieces of a set of keys needs, worked out once per set. */
interface Matcher {
  bodies: string[];
  /** Each PIECE_CHARS-character window of the bodies, by its rolling hash: [body, offset] pairs, flattened. */
  windows: Map<number, number[]>;
  /** A quick "maybe" for a hash, before the map is asked. */
  filter: Uint32Array;
  /** Characters a body holds, by char code: the runs a piece can be part of. Never `"` or `\`. */
  alphabet: Uint8Array;
  /** Each run of ANCHOR_CHARS to PIECE_CHARS - 1 characters of the bodies, and where it starts: [body, start] pairs, flattened. */
  runs: Map<string, number[]>;
  /** A quick "maybe" for the hash of ANCHOR_CHARS characters, before a string is made to ask `runs`. */
  runFilter: Uint32Array;
}

/** A piece may not hold `"` or `\`: so one is never found across a JSON string's edge, in a raw body or a stream's text. */
const OUTSIDE = (code: number) => code === 0x22 || code === 0x5c;

function buildMatcher(secrets: string[]): Matcher | null {
  // only a body random enough that a run of it is no word: a phrase or an address would match prose
  const bodies = [...new Set(secrets.map(bodyOf).filter(randomEnough))];
  if (bodies.length === 0) return null;
  const windows = new Map<number, number[]>();
  const filter = newFilter();
  const alphabet = new Uint8Array(65536);
  const runs = new Map<string, number[]>();
  const runFilter = newFilter();
  bodies.forEach((body, b) => {
    for (let i = 0; i < body.length; i += 1) if (!OUTSIDE(body.charCodeAt(i))) alphabet[body.charCodeAt(i)] = 1;
    for (let off = 0; off + PIECE_CHARS <= body.length; off += 1) {
      const window = body.slice(off, off + PIECE_CHARS);
      if (window.includes('"') || window.includes('\\')) continue;
      const hash = hashAt(body, off);
      mark(filter, hash);
      const list = windows.get(hash);
      if (list) list.push(b, off);
      else windows.set(hash, [b, off]);
    }
    for (let length = ANCHOR_CHARS; length < PIECE_CHARS; length += 1) {
      for (let start = 0; start + length <= body.length; start += 1) {
        const run = body.slice(start, start + length);
        if (run.includes('"') || run.includes('\\')) continue;
        if (length === ANCHOR_CHARS) mark(runFilter, hashAt(body, start, ANCHOR_CHARS));
        const list = runs.get(run);
        if (list) list.push(b, start);
        else runs.set(run, [b, start]);
      }
    }
  });
  return { bodies, windows, filter, alphabet, runs, runFilter };
}

/** The last few sets of keys asked about, newest last: the recorder, the store and the engine each keep asking about one. */
const matchers = new Map<string, Matcher | null>();
const MATCHERS_KEPT = 4;

function matcherFor(secrets: string[]): Matcher | null {
  const id = [...new Set(secrets)].sort().join('\0');
  if (matchers.has(id)) {
    const known = matchers.get(id)!;
    matchers.delete(id);
    matchers.set(id, known);
    return known;
  }
  const made = buildMatcher(secrets);
  matchers.set(id, made);
  while (matchers.size > MATCHERS_KEPT) matchers.delete(matchers.keys().next().value!);
  return made;
}

type Span = [start: number, end: number];

/** Where in `text` a run of PIECE_CHARS or more characters of a body is: one pass, whatever the text's length. */
function windowSpans(text: string, m: Matcher, spans: Span[]): void {
  const n = text.length;
  if (n < PIECE_CHARS) return;
  let i = 0;
  let h = hashAt(text, 0);
  for (;;) {
    const hits = maybe(m.filter, h) ? m.windows.get(h) : undefined;
    let found: Span | null = null;
    for (let k = 0; hits && k < hits.length; k += 2) {
      const body = m.bodies[hits[k]];
      const off = hits[k + 1];
      let same = true;
      for (let j = 0; j < PIECE_CHARS && same; j += 1) same = text.charCodeAt(i + j) === body.charCodeAt(off + j);
      if (!same) continue;
      // the whole run this window is part of
      let start = i;
      let from = off;
      while (start > 0 && from > 0 && text.charCodeAt(start - 1) === body.charCodeAt(from - 1) && !OUTSIDE(body.charCodeAt(from - 1))) {
        start -= 1;
        from -= 1;
      }
      let end = i + PIECE_CHARS;
      let to = off + PIECE_CHARS;
      while (end < n && to < body.length && text.charCodeAt(end) === body.charCodeAt(to) && !OUTSIDE(body.charCodeAt(to))) {
        end += 1;
        to += 1;
      }
      if (!found || end - start > found[1] - found[0]) found = [start, end];
    }
    if (found) {
      spans.push(found);
      i = found[1];
      if (i + PIECE_CHARS > n) return;
      h = hashAt(text, i);
      continue;
    }
    if (i + PIECE_CHARS >= n) return;
    h = (Math.imul(h - Math.imul(text.charCodeAt(i), HASH_TOP), HASH_BASE) + text.charCodeAt(i + PIECE_CHARS)) | 0;
    i += 1;
  }
}

/** Calls `each(start, end)` for every run of `text` made only of characters a body holds, at least `least` long. */
function segments(text: string, m: Matcher, least: number, each: (start: number, end: number) => void): void {
  const n = text.length;
  let start = -1;
  for (let i = 0; i <= n; i += 1) {
    const inside = i < n && m.alphabet[text.charCodeAt(i)] === 1;
    if (inside) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      if (i - start >= least) each(start, i);
      start = -1;
    }
  }
}

/**
 * Whether `at` is inside one of `spans`, which windowSpans makes in order and apart: a binary
 * search, so a text holding many pieces costs no more per question than one holding few.
 */
function covered(spans: Span[], at: number): boolean {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const [start, end] = spans[middle];
    if (at < start) high = middle - 1;
    else if (at >= end) low = middle + 1;
    else return true;
  }
  return false;
}

/** A run of ANCHOR_CHARS to PIECE_CHARS - 1 characters of a body at one end of a segment, which may join up with another elsewhere. */
interface Anchor {
  text: string;
  /** At the start of its segment (it may follow on from another's end), or at the end (another may follow on from it). */
  side: 'head' | 'tail';
  span: Span;
  /** Where in the bodies the run is: [body, start] pairs, flattened. */
  places: number[];
}

/** The longest run of `m.runs` at the start (or end) of a segment, at most PIECE_CHARS - 1 long, or null. */
function edgeRun(text: string, start: number, end: number, side: 'head' | 'tail', m: Matcher): { span: Span; places: number[] } | null {
  // most segments are dismissed here, by a hash of their first (or last) characters, before any string is made
  if (!maybe(m.runFilter, hashAt(text, side === 'head' ? start : end - ANCHOR_CHARS, ANCHOR_CHARS))) return null;
  const slice = (length: number) => (side === 'head' ? text.slice(start, start + length) : text.slice(end - length, end));
  if (!m.runs.has(slice(ANCHOR_CHARS))) return null;
  let length = ANCHOR_CHARS;
  const most = Math.min(PIECE_CHARS - 1, end - start);
  while (length < most && m.runs.has(slice(length + 1))) length += 1;
  return { span: side === 'head' ? [start, start + length] : [end - length, end], places: m.runs.get(slice(length))! };
}

/**
 * More anchors than this in one value is no quoted key but a flood (a hostile upstream, a planted
 * recording): every one of them is then redacted as it is, with no search for what joins them up.
 * That fails closed, and stays linear in the size of the value.
 */
export const MAX_ANCHORS = 10_000;

/** What a partner must be to join up with some anchors: the same body, at the same place. */
interface Wanted {
  body: number;
  /** Where in the body the partner starts (a head) or ends (a tail). */
  at: number;
  anchors: Anchor[];
  /** Set once its anchors are redacted, so that each is redacted once however many partners it has. */
  done: boolean;
}

/**
 * Where in each string pieces of the keys are: runs of PIECE_CHARS or more characters of a
 * body, and two shorter runs that join up across strings (one string's end and another's start,
 * or two runs inside one, as a stream's text holds its events). Linear in the size of the strings.
 */
function pieceSpans(texts: Iterable<string>, m: Matcher): Map<string, Span[]> {
  const found = new Map<string, Span[]>();
  const anchors: Anchor[] = [];
  const all = [...texts];
  for (const text of all) {
    const spans: Span[] = [];
    windowSpans(text, m, spans);
    if (text.length >= ANCHOR_CHARS) {
      segments(text, m, ANCHOR_CHARS, (start, end) => {
        for (const side of ['head', 'tail'] as const) {
          const run = edgeRun(text, start, end, side, m);
          if (run && !covered(spans, run.span[0]) && !covered(spans, run.span[1] - 1)) anchors.push({ text, side, ...run });
        }
      });
    }
    if (spans.length > 0) found.set(text, spans);
  }
  if (anchors.length === 0) return found;
  const add = (text: string, span: Span) => {
    const spans = found.get(text) ?? [];
    spans.push(span);
    found.set(text, spans);
  };
  if (anchors.length > MAX_ANCHORS) {
    for (const anchor of anchors) add(anchor.text, anchor.span);
    return found;
  }

  // What would join each anchor up: the run of the same body right after it (for a tail) or right
  // before it (for a head). Kept once per run, body and place, however many anchors want it.
  const wanted = { head: new Map<string, Map<number, Wanted>>(), tail: new Map<string, Map<number, Wanted>>() };
  const lengths = { head: new Set<number>(), tail: new Set<number>() };
  /** The hashes of what is wanted, so that a segment that holds none of it is passed over without a string being made. */
  const hashes = { head: new Set<number>(), tail: new Set<number>() };
  for (const anchor of anchors) {
    const length = anchor.span[1] - anchor.span[0];
    const need = Math.max(PARTNER_CHARS, PIECE_CHARS - length);
    for (let k = 0; k < anchor.places.length; k += 2) {
      const bodyIndex = anchor.places[k];
      const body = m.bodies[bodyIndex];
      const begins = anchor.places[k + 1];
      // a tail anchor is followed by a head elsewhere, and a head anchor follows a tail
      const side = anchor.side === 'tail' ? 'head' : 'tail';
      const at = anchor.side === 'tail' ? begins + length : begins;
      const from = side === 'head' ? at : at - need;
      if (from < 0 || from + need > body.length) continue;
      const run = body.slice(from, from + need);
      if (run.includes('"') || run.includes('\\')) continue;
      let byPlace = wanted[side].get(run);
      if (!byPlace) wanted[side].set(run, (byPlace = new Map()));
      // body and place in one number: a body is far shorter than 2^20 characters
      const place = bodyIndex * 0x100000 + at;
      const entry = byPlace.get(place);
      if (entry) entry.anchors.push(anchor);
      else byPlace.set(place, { body: bodyIndex, at, anchors: [anchor], done: false });
      lengths[side].add(need);
      hashes[side].add(hashAt(run, 0, need));
    }
  }
  if (wanted.head.size === 0 && wanted.tail.size === 0) return found;
  const joined = (entry: Wanted) => {
    if (entry.done) return;
    entry.done = true;
    for (const anchor of entry.anchors) add(anchor.text, anchor.span);
  };
  for (const text of all) {
    segments(text, m, PARTNER_CHARS, (start, end) => {
      for (const length of lengths.head) {
        if (end - start < length || !hashes.head.has(hashAt(text, start, length))) continue;
        for (const entry of wanted.head.get(text.slice(start, start + length))?.values() ?? []) {
          // the whole run that follows on, as far as it goes
          const source = m.bodies[entry.body];
          let stop = start + length;
          while (stop < end && entry.at + (stop - start) < source.length && text.charCodeAt(stop) === source.charCodeAt(entry.at + (stop - start))) stop += 1;
          add(text, [start, stop]);
          joined(entry);
        }
      }
      for (const length of lengths.tail) {
        if (end - start < length || !hashes.tail.has(hashAt(text, end - length, length))) continue;
        for (const entry of wanted.tail.get(text.slice(end - length, end))?.values() ?? []) {
          const source = m.bodies[entry.body];
          let begin = end - length;
          while (begin > start && entry.at - (end - begin) > 0 && text.charCodeAt(begin - 1) === source.charCodeAt(entry.at - (end - begin) - 1)) begin -= 1;
          add(text, [begin, end]);
          joined(entry);
        }
      }
    });
  }
  return found;
}

/** `text` with each span (merged where they overlap or touch) replaced by `replacement`. */
function replaceSpans(text: string, spans: Span[], replacement: string): string {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  let out = '';
  let at = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    let [start, end] = sorted[i];
    if (start < at) start = at;
    while (i + 1 < sorted.length && sorted[i + 1][0] <= end) end = Math.max(end, sorted[++i][1]);
    if (end <= start) continue;
    out += text.slice(at, start) + replacement;
    at = end;
  }
  return out + text.slice(at);
}

export interface ScrubOptions {
  /** What a secret becomes. REDACTED unless given. */
  replacement?: string;
  /**
   * Top-level fields left out of the search for pieces (a whole secret is still replaced there):
   * a recording's id and time, which a value a request carried could share a run with by chance.
   */
  exempt?: string[];
}

/**
 * A copy of `value` with every secret replaced by REDACTED, in every string and field name,
 * as it is and as it reads inside a JSON string (a raw body or a tool call's arguments hold
 * JSON as text); and with every piece of a key found in it (see PIECE_CHARS) replaced too.
 * Walked rather than replaced in the serialised text, so the result keeps its shape whatever a
 * secret contains. When none was found, `value` itself comes back.
 */
export function scrubSecrets<T>(value: T, secrets: string[], opts: ScrubOptions = {}): { value: T; scrubbed: boolean } {
  const replacement = opts.replacement ?? REDACTED;
  const patterns = forms(secrets);
  if (patterns.length === 0) return { value, scrubbed: false };
  const state: State = { redacted: false };
  // whole secrets first, so a key quoted whole reads REDACTED, its prefix gone too
  let out = mapStrings(value, (text) => scrubText(text, patterns, replacement, state)) as T;
  const m = matcherFor(secrets);
  if (m) {
    const exempt = new Set(opts.exempt ?? []);
    const searched: unknown =
      exempt.size > 0 && isObject(out) ? Object.fromEntries(Object.entries(out).filter(([key]) => !exempt.has(key))) : out;
    const spans = pieceSpans(stringsIn(searched, new Set()), m);
    if (spans.size > 0) {
      state.redacted = true;
      const swap = (text: string) => {
        const found = spans.get(text);
        return found ? replaceSpans(text, found, replacement) : text;
      };
      out = (
        exempt.size > 0 && isObject(out)
          ? Object.fromEntries(Object.entries(out).map(([key, v]) => (exempt.has(key) ? [key, v] : [swap(key), mapStrings(v, swap)])))
          : mapStrings(out, swap)
      ) as T;
    }
  }
  return state.redacted ? { value: out, scrubbed: true } : { value, scrubbed: false };
}

// ---- pieces the size of tokens --------------------------------------------------------
//
// A key can come back cut finer than any piece above finds: as many 5-character text blocks or
// choices. Each part alone shows nothing, but a reader joins them up: so the parts are joined as a
// reader would, and the join is searched. (A stream streams its key a token at a time; one that is
// assembled holds the key whole in its text, and one that cannot be is not kept: see the recorder.)

/**
 * Where in the join of `parts` a secret is: whole (in either form), or as a run of PIECE_CHARS or
 * more characters of a key's body. Empty when the join holds none.
 */
function joinSpans(joined: string, secrets: string[]): Span[] {
  const spans: Span[] = [];
  for (const form of forms(secrets)) {
    for (let at = joined.indexOf(form); at !== -1; at = joined.indexOf(form, at + form.length)) spans.push([at, at + form.length]);
  }
  const m = matcherFor(secrets);
  if (m) windowSpans(joined, m, spans);
  return spans;
}

/** Whether the join of `parts` holds a secret, whole or as a piece of PIECE_CHARS or more characters. */
export function joinHoldsSecret(parts: string[], secrets: string[]): boolean {
  return parts.length > 1 && joinSpans(parts.join(''), secrets).length > 0;
}

/**
 * `parts` with whatever of a secret their join holds replaced, each part replacing its own share
 * of it; null when the join holds none.
 */
export function scrubJoined(parts: string[], secrets: string[], replacement = REDACTED): string[] | null {
  if (parts.length < 2) return null;
  const spans = joinSpans(parts.join(''), secrets);
  if (spans.length === 0) return null;
  let offset = 0;
  return parts.map((part) => {
    const start = offset;
    offset += part.length;
    const own: Span[] = [];
    for (const [from, to] of spans) {
      const a = Math.max(from, start);
      const b = Math.min(to, offset);
      if (a < b) own.push([a - start, b - start]);
    }
    return own.length > 0 ? replaceSpans(part, own, replacement) : part;
  });
}

/**
 * Where an answer's texts are, each list in the order a reader joins them: an Anthropic message's
 * text blocks, a chat completion's choices, and a Responses answer's output texts.
 */
function answerTextSlots(body: unknown): Array<Array<{ holder: Record<string, unknown>; field: string }>> {
  if (!isObject(body)) return [];
  const lists: Array<Array<{ holder: Record<string, unknown>; field: string }>> = [];
  const take = (items: unknown, pick: (item: unknown) => { holder: Record<string, unknown>; field: string } | null) => {
    if (!Array.isArray(items)) return;
    const slots = items.map(pick).filter((slot): slot is { holder: Record<string, unknown>; field: string } => slot !== null);
    if (slots.length > 1) lists.push(slots);
  };
  const textOf = (holder: unknown, field: string) => (isObject(holder) && typeof holder[field] === 'string' ? { holder, field } : null);
  take(body.content, (block) => (isObject(block) && block.type === 'text' ? textOf(block, 'text') : null));
  take(body.choices, (choice) => (isObject(choice) ? textOf(choice.message, 'content') : null));
  if (Array.isArray(body.output)) {
    const texts = body.output.flatMap((item) =>
      isObject(item) && Array.isArray(item.content) ? item.content.filter((part) => isObject(part) && part.type === 'output_text') : [],
    );
    take(texts, (part) => textOf(part, 'text'));
  }
  return lists;
}

/** The texts of an answer, each list in the order a reader joins them (see answerTextSlots). */
export function answerTexts(body: unknown): string[][] {
  return answerTextSlots(body).map((slots) => slots.map(({ holder, field }) => holder[field] as string));
}

/**
 * An answer body with whatever of a secret the join of its text blocks, its choices or its output
 * texts holds replaced; `changed` says whether any was. The body itself is never changed.
 */
export function scrubAnswerJoins(body: unknown, secrets: string[], replacement = REDACTED): { body: unknown; changed: boolean } {
  // looked at first, and copied only when something is to change: a recording can be 25 MB
  const lists = answerTextSlots(body).map((slots) => scrubJoined(slots.map(({ holder, field }) => holder[field] as string), secrets, replacement));
  if (lists.every((parts) => parts === null)) return { body, changed: false };
  const copy = structuredClone(body);
  answerTextSlots(copy).forEach((slots, i) => {
    const parts = lists[i];
    if (parts) slots.forEach(({ holder, field }, j) => void (holder[field] = parts[j]));
  });
  return { body: copy, changed: true };
}

/** Added to a recording's note when a key or credential was found in it and replaced. */
export const SCRUBBED_NOTE = 'a key or credential found in the call was replaced with REDACTED';

/**
 * The recording with `secrets` scrubbed out of it, noted when one was found: in every string, and
 * in the join of its answer's text blocks, choices or output texts.
 */
export function scrubbed(rec: Recording, secrets: string[]): Recording {
  const scrub = scrubSecrets(rec, secrets, { exempt: ['id', 'recordedAt'] });
  let value = scrub.value;
  let found = scrub.scrubbed;
  const joins = scrubAnswerJoins(value.response?.body, secrets);
  if (joins.changed) {
    value = { ...value, response: { ...value.response, body: joins.body } };
    found = true;
  }
  if (!found || value.note?.includes(SCRUBBED_NOTE)) return value;
  return { ...value, note: value.note ? `${value.note}; ${SCRUBBED_NOTE}` : SCRUBBED_NOTE };
}

/** How many of the credentials apps sent this session are remembered. */
const MAX_REMEMBERED = 50;

export interface Secrets {
  /** Notes credentials an app sent. Held in memory, for this session only, and never written down. */
  remember(values: string[]): void;
  /** Every value to keep out of what is stored and served: those remembered, and `extra`'s (the replay keys). */
  values(): string[];
}

/**
 * The secrets a server knows of. A recording an older build wrote with a key quoted back in it
 * is cleaned with these when it is served or kept.
 */
export function createSecrets(extra: () => string[] = () => [], limit = MAX_REMEMBERED): Secrets {
  // a Set keeps insertion order, so the oldest is forgotten first
  const seen = new Set<string>();
  return {
    remember(values) {
      for (const value of values) {
        if (value.length < MIN_SECRET_LENGTH) continue;
        seen.delete(value);
        seen.add(value);
        while (seen.size > limit) seen.delete(seen.values().next().value!);
      }
    },
    values() {
      return [...new Set([...seen, ...extra()])];
    },
  };
}
