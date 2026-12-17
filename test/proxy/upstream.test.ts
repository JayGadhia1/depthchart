import { expect, it } from 'vitest';
import {
  matchRoute,
  requestHeadersForUpstream,
  resolveUpstream,
  responseHeadersForClient,
  splitRequestUrl,
  UpstreamEscapeError,
  type Route,
} from '../../src/proxy/upstream.js';

const route: Route = { provider: 'openai', prefix: '/openai/v1', upstream: new URL('https://api.openai.com/v1') };
const bare: Route = { provider: 'anthropic', prefix: '/anthropic', upstream: new URL('https://api.anthropic.com') };

it('matches a prefix and returns the rest', () => {
  expect(matchRoute([route], '/openai/v1/chat/completions')).toEqual({ route, rest: '/chat/completions' });
  expect(matchRoute([route], '/openai/v1')).toEqual({ route, rest: '' });
  expect(matchRoute([route], '/openai/v10/x')).toBeNull();
  expect(matchRoute([route], '/api/state')).toBeNull();
});

it('joins the rest onto the upstream path and keeps the query', () => {
  expect(resolveUpstream(route, '/deployments/d1/chat/completions', '?api-version=2026-01-01').href).toBe(
    'https://api.openai.com/v1/deployments/d1/chat/completions?api-version=2026-01-01',
  );
  expect(resolveUpstream(bare, '/v1/messages', '').href).toBe('https://api.anthropic.com/v1/messages');
});

it('refuses a path that would leave the upstream base', () => {
  expect(() => resolveUpstream(route, '/../../etc/passwd', '')).toThrow(UpstreamEscapeError);
  expect(() => resolveUpstream(route, '/%2e%2e/%2e%2e/x', '')).toThrow(UpstreamEscapeError);
  expect(() => resolveUpstream(route, '/..\\..\\x', '')).toThrow(UpstreamEscapeError);
  expect(() => resolveUpstream(bare, '@evil.example/x', '')).toThrow(UpstreamEscapeError);
});

it('forwards a doubled slash as it is, still to the configured host', () => {
  // a base URL ending in "/" joined to "/chat/completions": a direct call would send the same path
  expect(resolveUpstream(route, '//chat/completions', '').href).toBe('https://api.openai.com/v1//chat/completions');
  expect(resolveUpstream(route, '//evil.example/x', '').host).toBe('api.openai.com');
  expect(resolveUpstream(bare, '//evil.example/x', '').host).toBe('api.anthropic.com');
});

it('drops hop-by-hop headers and the prompt header, keeps credentials', () => {
  const out = requestHeadersForUpstream(
    {
      authorization: 'Bearer k',
      connection: 'keep-alive',
      'x-depthchart-prompt': 'p',
      'accept-encoding': 'gzip',
      host: '127.0.0.1:4664',
    },
    route.upstream,
  );
  expect(out).toMatchObject({ authorization: 'Bearer k', 'accept-encoding': 'gzip', host: 'api.openai.com' });
  expect(out).not.toHaveProperty('connection');
  expect(out).not.toHaveProperty('x-depthchart-prompt');
});

it('drops the prompt header 0.1.0 named, x-sapphire-prompt, too', () => {
  const out = requestHeadersForUpstream({ authorization: 'Bearer k', 'x-sapphire-prompt': 'Ticket triage' }, route.upstream);
  expect(out).not.toHaveProperty('x-sapphire-prompt');
  expect(out).toMatchObject({ authorization: 'Bearer k' });
});

it('drops hop-by-hop headers from the response and keeps the rest', () => {
  const out = responseHeadersForClient({
    'content-type': 'application/json',
    'content-encoding': 'gzip',
    'transfer-encoding': 'chunked',
    connection: 'keep-alive',
    'set-cookie': ['a=1', 'b=2'],
  });
  expect(out).toEqual({ 'content-type': 'application/json', 'content-encoding': 'gzip', 'set-cookie': ['a=1', 'b=2'] });
});

it('splits a request URL into path and query without normalising it', () => {
  expect(splitRequestUrl('/openai/v1/../x?a=1?b')).toEqual({ pathname: '/openai/v1/../x', search: '?a=1?b' });
  expect(splitRequestUrl('/plain')).toEqual({ pathname: '/plain', search: '' });
});
