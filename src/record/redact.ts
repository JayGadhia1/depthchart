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

function scrubText(text: string, patterns: string[], state: State): string {
  let out = text;
  for (const pattern of patterns) {
    if (!out.includes(pattern)) continue;
    out = out.replaceAll(pattern, REDACTED);
    state.redacted = true;
  }
  return out;
}

function scrubWalk(value: unknown, patterns: string[], state: State): unknown {
  if (typeof value === 'string') return scrubText(value, patterns, state);
  if (Array.isArray(value)) return value.map((item) => scrubWalk(item, patterns, state));
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) out[scrubText(key, patterns, state)] = scrubWalk(v, patterns, state);
  return out;
}

/**
 * A copy of `value` with every secret replaced by REDACTED, in every string and field name,
 * as it is and as it reads inside a JSON string (a raw body or a tool call's arguments hold
 * JSON as text). Walked rather than replaced in the serialised text, so the result keeps its
 * shape whatever a secret contains. When none was found, `value` itself comes back.
 */
export function scrubSecrets<T>(value: T, secrets: string[]): { value: T; scrubbed: boolean } {
  const patterns = forms(secrets);
  if (patterns.length === 0) return { value, scrubbed: false };
  const state: State = { redacted: false };
  const out = scrubWalk(value, patterns, state) as T;
  return state.redacted ? { value: out, scrubbed: true } : { value, scrubbed: false };
}

/** Added to a recording's note when a key or credential was found in it and replaced. */
export const SCRUBBED_NOTE = 'a key or credential found in the call was replaced with REDACTED';

/** The recording with `secrets` scrubbed out of it, noted when one was found. */
export function scrubbed(rec: Recording, secrets: string[]): Recording {
  const { value, scrubbed: found } = scrubSecrets(rec, secrets);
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
