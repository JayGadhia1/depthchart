import { detectKind } from '../record/detect.js';
import { resolveUpstream, splitRequestUrl, type Route } from '../proxy/upstream.js';
import type { EndpointKind, Recording } from '../shared/types.js';
import { contentParts, imageMediaType, inlineFile, isStoredReasoning, parseDataUrl } from './count.js';
import { ASKED_NOTHING, askedOf, type Asked } from './prices.js';
import type { HttpRequest, Target } from './types.js';

export type Replayable = { ok: true } | { ok: false; reason: string };

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Recorder notes that mean the stored call is not a faithful copy of what the app sent or received. */
const BAD_NOTES: Array<[string, string]> = [
  ['credentials in the request body were replaced', 'credentials in the request were redacted, so the request cannot be sent again'],
  ['the stream ended before its final event', 'the recorded stream was cut short'],
  ['stream could not be assembled', 'the recorded stream could not be assembled'],
  ['request body was not json', 'the recorded request body was not JSON'],
  ['response could not be decoded', 'the recorded response could not be decoded'],
];

function hostedTools(rec: Recording, body: Record<string, unknown>): boolean {
  if (!Array.isArray(body.tools)) return false;
  return body.tools.some((tool) => {
    if (!isObject(tool)) return true;
    if (rec.provider === 'openai') return tool.type !== 'function' && tool.type !== 'custom';
    // a tool is the caller's own only when untyped or 'custom'; a typed one runs on the provider's side
    return tool.type !== undefined && tool.type !== 'custom';
  });
}

/** Deeper than any real conversation; past it nothing more is looked at. */
const MAX_DEPTH = 32;

/**
 * The parts each API format may hold in a content list that Depth Chart can cost before
 * sending: text, images, PDFs and text files, audio (counted by its bytes), and the history of
 * tool calls and thinking (counted as text). Anything else is never sent, so the estimate
 * never leaves out what the provider bills, and the converter never meets it.
 */
const COSTABLE_PARTS: Record<EndpointKind, Set<string>> = {
  'openai.chat': new Set(['text', 'refusal', 'image_url', 'input_audio', 'file']),
  'openai.responses': new Set(['input_text', 'output_text', 'text', 'refusal', 'input_image', 'input_file', 'input_audio', 'reasoning_text']),
  'anthropic.messages': new Set(['text', 'image', 'document', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking', 'search_result', 'compaction']),
};

/** The items a Responses input may list, besides messages; their content and output lists are checked as parts. */
const RESPONSES_ITEMS = new Set(['message', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output', 'reasoning']);

const short = (x: unknown) => String(x).slice(0, 40);
const cannotCost = (what: string) => `contains a part Depth Chart cannot cost before sending: ${what}`;

/** Null when an image's picture is one Depth Chart can cost: an image by URL, or inline with a listed image type. */
function imageProblem(type: string, picture: unknown, mediaType?: unknown): string | null {
  if (typeof picture === 'string' && /^https?:\/\//i.test(picture)) return null;
  const stated = typeof picture === 'string' ? parseDataUrl(picture)?.type : typeof mediaType === 'string' ? mediaType.toLowerCase() : undefined;
  if (stated !== undefined && imageMediaType(stated) !== null) return null;
  return stated ? `${type} (${short(stated)})` : type;
}

/** Null when an inline file is one Depth Chart can cost: a PDF, or UTF-8 text. */
function fileProblem(type: string, data: unknown, mediaType: unknown, filename: unknown): string | null {
  const file = inlineFile(data, mediaType, filename);
  if (file && file.kind !== 'other') return null;
  const stated = typeof data === 'string' ? (parseDataUrl(data)?.type ?? mediaType) : mediaType;
  return typeof stated === 'string' && stated !== '' ? `${type} (${short(stated.toLowerCase())})` : type;
}

/** What in a part Depth Chart could not cost, or null. A part's own nested lists are checked as parts of their own. */
function partProblem(kind: EndpointKind, part: unknown): string | null {
  if (!isObject(part)) return 'a part that is not an object';
  const type = typeof part.type === 'string' ? part.type : 'a part with no type';
  if (!COSTABLE_PARTS[kind].has(type)) return short(type);
  if (type === 'image_url') return imageProblem(type, isObject(part.image_url) ? part.image_url.url : part.image_url);
  if (type === 'input_image') return imageProblem(type, part.image_url);
  if (type === 'image') {
    const source = isObject(part.source) ? part.source : {};
    if (source.type === 'url') return imageProblem(type, source.url);
    if (source.type === 'base64') return imageProblem(type, undefined, source.media_type);
    return type;
  }
  if (type === 'file') return fileProblem(type, isObject(part.file) ? part.file.file_data : undefined, undefined, isObject(part.file) ? part.file.filename : undefined);
  if (type === 'input_file') return fileProblem(type, part.file_data, undefined, part.filename);
  if (type === 'document') {
    const source = isObject(part.source) ? part.source : {};
    if (source.type === 'base64') return fileProblem(type, source.data, source.media_type, undefined);
    // plain text, or a list of parts checked on its own
    return source.type === 'text' || source.type === 'content' ? null : type;
  }
  return null;
}

/**
 * Beta features known not to change what a call costs (long context among them: the 1M window
 * is at standard pricing, apart from Claude Haiku 5.5's prices by prompt length, which do not
 * depend on the beta), or whose price the estimate's worst case takes in (caching). A kept
 * case asking for any other cannot be costed: a beta can change prices in ways no table here knows.
 */
const PRICED_BETAS: Record<'anthropic-beta' | 'openai-beta', RegExp[]> = {
  'anthropic-beta': [
    /^prompt-caching-2024-07-31$/,
    /^extended-cache-ttl-2025-04-11$/,
    /^token-efficient-tools-2025-02-19$/,
    /^fine-grained-tool-streaming-2025-05-14$/,
    /^interleaved-thinking-2025-05-14$/,
    /^output-128k-2025-02-19$/,
    /^pdfs-2024-09-25$/,
    /^context-1m-\d{4}-\d{2}-\d{2}$/,
  ],
  'openai-beta': [/^assistants=v2$/],
};

/** The values of a recorded beta header, whatever its case; a header lists several, separated by commas. */
export function betaValues(headers: Record<string, string>, name: 'anthropic-beta' | 'openai-beta'): string[] {
  return Object.entries(headers ?? {})
    .filter(([key, value]) => key.toLowerCase() === name && typeof value === 'string')
    .flatMap(([, value]) => value.split(','))
    .map((value) => value.trim())
    .filter((value) => value !== '');
}

/** What a kept case asks of the provider that Depth Chart cannot cost: a stored reasoning item, an unknown beta, a fallback model. */
function keptProblem(rec: Recording, body: Record<string, unknown>): string | null {
  if (Array.isArray(body.input) && body.input.some(isStoredReasoning)) return 'refers to reasoning stored with the provider';
  for (const name of ['anthropic-beta', 'openai-beta'] as const) {
    const unknown = betaValues(rec.request.headers, name).find((value) => !PRICED_BETAS[name].some((known) => known.test(value)));
    if (unknown !== undefined) return `uses a beta feature Depth Chart cannot cost: ${short(unknown)}`;
  }
  // a fallback runs the request again on another model, at that model's price
  if (body.fallbacks != null) return 'uses a beta feature Depth Chart cannot cost: fallbacks';
  return null;
}

/**
 * OpenAI request fields that turn on a feature billed beyond the text tokens the estimate prices:
 * audio output (priced at audio rates, far above text), web search (a fee for each search), and
 * predicted outputs (rejected prediction tokens are billed as output). A call that sets one is
 * not replayed: its cost could not be bounded. Null means not set; text-only modalities ask for nothing.
 */
const UNPRICED_FIELDS: Array<{ field: string; asks: (value: unknown) => boolean; what: string }> = [
  { field: 'modalities', asks: (v) => !(Array.isArray(v) && v.every((m) => m === 'text')), what: 'audio output' },
  { field: 'audio', asks: () => true, what: 'audio output' },
  { field: 'web_search_options', asks: () => true, what: 'web search, billed for each search' },
  { field: 'prediction', asks: () => true, what: 'predicted outputs, whose rejected tokens are billed' },
];

/** Why an OpenAI call asks for a billed feature Depth Chart cannot price, or null. */
function unpriced(rec: Recording, body: Record<string, unknown>): string | null {
  if (rec.provider !== 'openai') return null;
  // an earlier audio answer given by its id: the provider reads it back, billed at audio rates
  if (Array.isArray(body.messages) && body.messages.some((message) => isObject(message) && message.audio != null)) {
    return 'it refers to an earlier audio answer kept at the provider (audio.id), billed at audio rates, which Depth Chart cannot price';
  }
  for (const { field, asks, what } of UNPRICED_FIELDS) {
    if (body[field] != null && asks(body[field])) return `it asks for ${what} (${field}), which Depth Chart cannot price`;
  }
  return null;
}

/** Why a call holds content Depth Chart cannot cost before sending, or null. */
function uncostable(kind: EndpointKind, body: Record<string, unknown>): string | null {
  if (kind === 'openai.responses' && Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!isObject(item)) return cannotCost('an input item that is not an object');
      const type = item.type ?? (item.role !== undefined ? 'message' : undefined);
      if (typeof type !== 'string' || !RESPONSES_ITEMS.has(type)) return cannotCost(typeof type === 'string' ? short(type) : 'an input item with no type');
    }
  }
  for (const part of contentParts(body)) {
    const problem = partProblem(kind, part);
    if (problem) return cannotCost(problem);
  }
  return null;
}

/** The reason for a document the provider fetches itself: its pages, and so its cost, are unknown until it has. */
export const DOCUMENT_BY_URL = 'a document given by URL cannot be costed before sending';

/**
 * Why the conversation cannot be replayed as recorded, or null: it needs something only the
 * provider holds for the account that made the call (stored items or files), which a replay
 * with another key, or on another provider, cannot have; or it hands the provider a document
 * by URL, whose cost cannot be estimated. A tool call's arguments are the app's own data, so a
 * `file_id` there is not one.
 */
function storedAtProvider(node: unknown, depth = 0): string | null {
  if (depth > MAX_DEPTH) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const reason = storedAtProvider(item, depth + 1);
      if (reason) return reason;
    }
    return null;
  }
  if (!isObject(node)) return null;
  if (node.type === 'document' && isObject(node.source) && node.source.type === 'url') return DOCUMENT_BY_URL;
  if (node.type === 'input_file' && node.file_url != null) return DOCUMENT_BY_URL;
  if (node.type === 'item_reference') return 'it refers to items stored at the provider (item_reference)';
  if (node.file_id != null || (isObject(node.file) && node.file.file_id != null)) return 'it uses a file stored at the provider (file_id)';
  if (isObject(node.source) && node.source.type === 'file') return 'it uses a file stored at the provider (a file source)';
  for (const [key, value] of Object.entries(node)) {
    if (node.type === 'tool_use' && key === 'input') continue;
    const reason = storedAtProvider(value, depth + 1);
    if (reason) return reason;
  }
  return null;
}

/**
 * Whether a recording can be replayed, and why not. `kept`: the call is a kept case, a file
 * anyone could have written, so whatever in it the estimate cannot cost is refused too.
 */
export function replayable(rec: Recording, opts: { kept?: boolean } = {}): Replayable {
  if (rec.response.status >= 400) return { ok: false, reason: `the call failed with status ${rec.response.status}` };
  const body = rec.request.body;
  if (!isObject(body)) return { ok: false, reason: 'the recorded request body is not a JSON object' };
  // The endpoint must follow from the kind: a planted case must not aim the key at another POST endpoint.
  if (detectKind(rec.provider, 'POST', splitRequestUrl(rec.path).pathname) !== rec.kind) {
    return { ok: false, reason: 'the recorded path is not the endpoint of its kind' };
  }
  const note = (rec.note ?? '').toLowerCase();
  for (const [needle, reason] of BAD_NOTES) if (note.includes(needle)) return { ok: false, reason };
  if (rec.kind === 'openai.responses') {
    if (body.previous_response_id != null) return { ok: false, reason: 'it continues an earlier response (previous_response_id)' };
    if (body.conversation != null) return { ok: false, reason: 'it belongs to a stored conversation' };
    if (body.prompt != null) return { ok: false, reason: 'it is made from a prompt template stored at the provider (prompt)' };
  }
  if (rec.kind === 'anthropic.messages' && body.container != null) {
    return { ok: false, reason: 'it runs in a container kept at the provider (container)' };
  }
  // the conversation only: a tool's schema may well name a field file_id
  const stored = storedAtProvider([body.messages, body.input, body.system, body.instructions]);
  if (stored) return { ok: false, reason: stored };
  // on both paths, before any conversion: nothing is sent that the estimate did not cost
  const problem = uncostable(rec.kind, body) ?? unpriced(rec, body);
  if (problem) return { ok: false, reason: problem };
  const kept = opts.kept ? keptProblem(rec, body) : null;
  if (kept) return { ok: false, reason: kept };
  if (body.background === true) return { ok: false, reason: 'it runs in the background, where the provider keeps running and billing it' };
  if (body.mcp_servers != null) return { ok: false, reason: 'it uses MCP servers' };
  if (hostedTools(rec, body)) return { ok: false, reason: 'it uses provider-hosted tools' };
  return { ok: true };
}

export function pathFor(rec: Recording, target: Target): 'same-format' | 'converted' {
  return target.provider === rec.provider ? 'same-format' : 'converted';
}

/**
 * What the request a replay of `rec` on `target` sends asks for that changes its price: US-only
 * inference, which only a same-format request carries. None asks for fast mode: sameFormatRequest
 * drops `speed`, and a converted request does not carry it.
 */
export function replayAsks(rec: Recording, target: Target): Asked {
  if (pathFor(rec, target) !== 'same-format') return ASKED_NOTHING;
  return { ...askedOf(target, rec.request.body), fast: false };
}

/** The first header with this name, whatever its case, when its value is safe to forward. */
function recordedHeader(headers: Record<string, string>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === 'string' && /^[\x20-\x7e]+$/.test(value)) return value;
  }
  return undefined;
}

/** Only these query parameters are forwarded; the key travels in a header and anything else is the recording's to invent. */
const FORWARDED_QUERY = new Set(['api-version', 'beta']);

function forwardedQuery(search: string): string {
  if (search === '' || search === '?') return '';
  const kept = search
    .slice(1)
    .split('&')
    .filter((pair) => {
      const eq = pair.indexOf('=');
      const name = eq === -1 ? pair : pair.slice(0, eq);
      const value = eq === -1 ? '' : pair.slice(eq + 1);
      return FORWARDED_QUERY.has(name) && value !== 'REDACTED';
    });
  return kept.length > 0 ? `?${kept.join('&')}` : '';
}

const BEARER_SINCE = '2026-10-21';

/**
 * Where a replay of each kind is sent: OpenAI's paths relative to its upstream (which ends in /v1),
 * Anthropic's from the API root. Never the recorded path: on an Azure-style upstream a recorded
 * `/deployments/<name>/chat/completions` would pick the model that is billed, whatever the target,
 * and a recording (a kept case from a repository) can name any deployment.
 */
export const STANDARD_PATH: Record<EndpointKind, string> = {
  'openai.chat': '/chat/completions',
  'openai.responses': '/responses',
  'anthropic.messages': '/v1/messages',
};

/** The betas for what a replay drops (fast mode, fallbacks): sent alone they do nothing, so none is sent. */
const DROPPED_BETAS = [/^fast-mode-/i, /^server-side-fallback-/i];

/**
 * The request that replays a recording on another model of the same API format.
 * A recording is an untrusted file: the URL comes only from the upstream the
 * caller passes in, never from `rec.upstream`, and a path that would leave it throws.
 */
export function sameFormatRequest(rec: Recording, target: Target, upstream: URL, key: string): HttpRequest {
  if (target.provider !== rec.provider) throw new Error('target is not of the recorded API format');
  const gate = replayable(rec);
  if (!gate.ok) throw new Error(`recording cannot be replayed: ${gate.reason}`);
  const recordedBody = rec.request.body;
  if (!isObject(recordedBody)) throw new Error('recorded request body is not an object');
  if (rec.path.includes('#')) throw new Error('recorded path is not allowed');

  const { pathname, search } = splitRequestUrl(rec.path);
  const route: Route = { provider: rec.provider, prefix: '', upstream };
  const standard = STANDARD_PATH[rec.kind];
  const url = resolveUpstream(route, standard, forwardedQuery(search));
  // resolveUpstream already guarantees this; checked again because everything here depends on it.
  if (url.origin !== upstream.origin || url.username !== '' || url.password !== '') {
    throw new Error('request would not go to the configured upstream');
  }
  if (detectKind(rec.provider, 'POST', url.pathname) !== rec.kind) throw new Error('recorded path is not the endpoint of its kind');

  const body: Record<string, unknown> = { ...recordedBody, model: target.model, stream: false };
  delete body.stream_options;
  // Fields that make one replay cost more than one call; the recording is an untrusted file.
  const adjusted: string[] = [];
  // the recorded path is not said: a path segment can hold a secret
  if (pathname !== standard) adjusted.push(`path: sent to the standard ${standard}, not the recorded one`);
  if ('n' in body && body.n !== 1) {
    body.n = 1;
    adjusted.push('n: sent as 1');
  }
  // A fallback would rerun a refused request on another model, billed at that model's prices.
  for (const field of ['service_tier', 'speed', 'fallbacks']) {
    if (field in body) {
      delete body[field];
      adjusted.push(`${field}: dropped`);
    }
  }

  const recorded = rec.request.headers;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (rec.provider === 'openai') {
    const beta = recordedHeader(recorded, 'openai-beta');
    if (beta) headers['openai-beta'] = beta;
    headers.authorization = `Bearer ${key}`;
  } else {
    const version = recordedHeader(recorded, 'anthropic-version');
    // Version dates compare as text. Newer API versions take the key as a Bearer token.
    if (version && /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= BEARER_SINCE) headers.authorization = `Bearer ${key}`;
    else headers['x-api-key'] = key;
    headers['anthropic-version'] = version ?? '2023-06-01';
    const beta = recordedHeader(recorded, 'anthropic-beta');
    const kept: string[] = [];
    for (const value of beta ? beta.split(',').map((v) => v.trim()).filter((v) => v !== '') : []) {
      if (DROPPED_BETAS.some((dropped) => dropped.test(value))) adjusted.push(`anthropic-beta ${value.slice(0, 40)}: dropped`);
      else kept.push(value);
    }
    if (kept.length > 0) headers['anthropic-beta'] = kept.join(',');
  }
  return { url, method: 'POST', headers, body: JSON.stringify(body), adjusted };
}
