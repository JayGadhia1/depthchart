import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

/** Sent with the UI. Recorded prompts are untrusted, so nothing inline and nothing off-origin may run. */
export const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'cross-origin-resource-policy': 'same-origin',
};

/** On every answer of Depth Chart's own, API and page alike: no other site may load one. */
export const CORP = { name: 'cross-origin-resource-policy', value: 'same-origin' } as const;

/**
 * Only the names Depth Chart is reached by. This is what stops DNS rebinding: a
 * page on evil.example that resolves to 127.0.0.1 still sends its own Host.
 */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  const name = host?.toLowerCase();
  return name === `127.0.0.1:${port}` || name === `localhost:${port}`;
}

/** No Origin header (not a browser, or a same-origin GET), or Depth Chart's own origin. */
export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (origin === undefined) return true;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

const fetchSite = (req: IncomingMessage): string | undefined => {
  const site = req.headers['sec-fetch-site'];
  return (Array.isArray(site) ? site[0] : site)?.trim().toLowerCase();
};

/** A browser saying the request was started by another site. */
export function isCrossSiteFetch(req: IncomingMessage): boolean {
  const site = fetchSite(req);
  return site !== undefined && site !== 'same-origin' && site !== 'none';
}

/**
 * Did a browser make this request at all? Browsers send Sec-Fetch-Site on every request, typed
 * addresses included, with Sec-Fetch-Dest (and Sec-Fetch-User on a navigation); SDKs send none of
 * them, nor Origin. Sec-Fetch-Mode alone is not a browser's: Node's own fetch, which SDKs use, sends it.
 */
export function isFromBrowser(req: IncomingMessage): boolean {
  return req.headers.origin !== undefined || Object.keys(req.headers).some((name) => name.startsWith('sec-fetch-') && name !== 'sec-fetch-mode');
}

const digest = (text: string) => createHash('sha256').update(text).digest();

/** Constant-time comparison. */
export function tokenMatches(given: string | undefined, token: string): boolean {
  if (!given) return false;
  return timingSafeEqual(digest(given), digest(token));
}
