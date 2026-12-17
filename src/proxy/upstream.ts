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
