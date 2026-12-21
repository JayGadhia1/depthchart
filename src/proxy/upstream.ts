import type { IncomingHttpHeaders } from 'node:http';
import type { Provider } from '../shared/types.js';

export interface Route {
  provider: Provider;
  /** Path prefix on Depth Chart, for example '/openai/v1' or '/anthropic'. */
  prefix: string;
  /** Base URL requests under the prefix are forwarded to. */
  upstream: URL;
}

/** The request path would leave the configured upstream. */
export class UpstreamEscapeError extends Error {}

/** Headers that describe one connection and must not be forwarded. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Splits a raw request target into path and query. Nothing is normalised. */
export function splitRequestUrl(url: string): { pathname: string; search: string } {
  const q = url.indexOf('?');
  return q === -1 ? { pathname: url, search: '' } : { pathname: url.slice(0, q), search: url.slice(q) };
}

export function matchRoute(routes: Route[], pathname: string): { route: Route; rest: string } | null {
  for (const route of routes) {
    if (pathname === route.prefix) return { route, rest: '' };
    if (pathname.startsWith(`${route.prefix}/`)) return { route, rest: pathname.slice(route.prefix.length) };
  }
  return null;
}

/** `path` without one leading `/v1` segment, or as it is when it has none. */
const withoutV1 = (path: string): string => (path === '/v1' || path.startsWith('/v1/') ? path.slice(3) : path);

/**
 * The provider's own path for what an app sent under a proxy prefix (`/openai` or `/anthropic`),
 * or null when it names nothing (the prefix alone, or with only `/v1`). Libraries build the path
 * from the base URL they are given in different ways, so both prefixes are taken with or without
 * `/v1`:
 * - OpenAI: relative to the OpenAI upstream, which ends in /v1 as OpenAI's own address does.
 *   `/openai/v1/chat/completions` and `/openai/chat/completions` are both `/chat/completions`.
 * - Anthropic: from the API's root, always under /v1. The official SDKs send `/anthropic/v1/messages`;
 *   the Vercel AI SDK takes the base as ending in /v1 already and sends `/anthropic/messages`; an
 *   official SDK given `…/anthropic/v1` sends `/anthropic/v1/v1/messages`. Each is `/v1/messages`.
 */
export function providerPath(provider: Provider, rest: string): string | null {
  if (provider === 'openai') {
    const path = withoutV1(rest);
    return path === '' || path === '/' ? null : path;
  }
  const path = withoutV1(withoutV1(rest));
  return path === '' || path === '/' ? null : `/v1${path}`;
}

/**
 * An Anthropic upstream as the root of the API: one given as `https://gateway.example/anthropic/v1`
 * is taken as `https://gateway.example/anthropic`, since every path Depth Chart sends there,
 * forwarded or replayed, already starts with /v1.
 */
export function anthropicRoot(upstream: URL): URL {
  const path = upstream.pathname.replace(/\/+$/, '');
  if (!path.endsWith('/v1')) return upstream;
  const root = new URL(upstream.href);
  root.pathname = path.slice(0, -3) || '/';
  return root;
}

/** At most this much of a request path is said back in the hint. */
const SHOWN_PATH_CHARS = 100;

/**
 * What Depth Chart answers, as `error.message`, to a request for a path it does not forward: an
 * app pointed at the wrong base URL (the bare address, or a prefix with nothing after it). It says
 * what to set. The path is said back without its query, which can carry a key, and only in
 * printable characters.
 */
export function unknownPathMessage(baseUrl: string, method: string, pathname: string): string {
  const path = pathname.replace(/[^\x21-\x7e]/g, '').slice(0, SHOWN_PATH_CHARS);
  const shownMethod = /^[A-Z]{1,10}$/.test(method) ? method : 'a request';
  return (
    `Depth Chart does not forward ${shownMethod} ${path || '/'}. Point your app at it with ` +
    `OPENAI_BASE_URL=${baseUrl}/openai/v1 for OpenAI or ANTHROPIC_BASE_URL=${baseUrl}/anthropic for Anthropic. ` +
    `Model calls go to ${baseUrl}/openai/v1/chat/completions, ${baseUrl}/openai/v1/responses and ${baseUrl}/anthropic/v1/messages.`
  );
}

/** The body of that answer, in the shape both providers' SDKs read an error from. */
export function unknownPathBody(baseUrl: string, method: string, pathname: string) {
  return { type: 'error', error: { type: 'depthchart_unknown_path', message: unknownPathMessage(baseUrl, method, pathname) } };
}

/**
 * The upstream URL for a request. Throws UpstreamEscapeError when the result
 * would not be under the upstream's own origin and path.
 */
export function resolveUpstream(route: Route, rest: string, search: string): URL {
  const base = route.upstream;
  const basePath = base.pathname.replace(/\/+$/, '');
  if (rest !== '' && !rest.startsWith('/')) throw new UpstreamEscapeError('path must start with /');
  // A doubled slash is forwarded as it is, like a direct call: the origin is fixed above the path, so it cannot change host.
  if (rest.includes('\\')) throw new UpstreamEscapeError('path is not allowed');

  let url: URL;
  try {
    url = new URL(base.origin + basePath + rest + search);
  } catch {
    throw new UpstreamEscapeError('path is not a valid URL');
  }
  const inside = url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
  if (url.origin !== base.origin || !inside) throw new UpstreamEscapeError('path leaves the upstream base');
  return url;
}

/** Header names the Connection header marks as hop-by-hop for this message. */
function connectionTokens(headers: IncomingHttpHeaders): Set<string> {
  const value = headers.connection;
  const text = Array.isArray(value) ? value.join(',') : (value ?? '');
  return new Set(
    text
      .split(',')
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  );
}

function withoutHopByHop(headers: IncomingHttpHeaders, alsoDrop: string[] = []): Record<string, string | string[]> {
  const listed = connectionTokens(headers);
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name) || listed.has(name) || alsoDrop.includes(name)) continue;
    out[name] = value;
  }
  return out;
}

/** Depth Chart's own prompt header, and the name 0.1.0 (Sapphire) gave it, still honoured for this release. */
export const PROMPT_HEADERS = ['x-depthchart-prompt', 'x-sapphire-prompt'];

/**
 * Headers to send upstream. Credentials and encodings pass through untouched;
 * only connection-level headers and Depth Chart's own prompt headers are removed.
 */
export function requestHeadersForUpstream(
  headers: IncomingHttpHeaders,
  upstream: URL,
): Record<string, string | string[]> {
  const out = withoutHopByHop(headers, PROMPT_HEADERS);
  out.host = upstream.host;
  return out;
}

export function responseHeadersForClient(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  return withoutHopByHop(headers);
}
