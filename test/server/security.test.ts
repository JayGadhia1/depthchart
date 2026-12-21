import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  isAllowedHost,
  isAllowedOrigin,
  SECURITY_HEADERS,
  tokenMatches,
} from '../../src/server/security.js';
import { PortInUseError, startServer } from '../../src/server/server.js';
import { chat, FIXTURE_UI_DIR, post, rawRequest, startStack, tmpDir, type Stack } from '../helpers.js';

let s: Stack;
let host: string;
beforeAll(async () => {
  s = await startStack();
  host = `127.0.0.1:${s.app.port}`;
});
afterAll(async () => {
  await s.close();
});

const raw = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
  rawRequest(method, s.app.url, { path, headers, body });

it('binds to loopback only', () => {
  expect(s.app.url).toBe(`http://127.0.0.1:${s.app.port}`);
});

it('rejects a foreign Host on every kind of route', async () => {
  for (const path of ['/', '/api/state', '/openai/v1/models']) {
    for (const bad of ['evil.example', `evil.example:${s.app.port}`, '127.0.0.1:1', `127.0.0.1.evil.example:${s.app.port}`]) {
      expect((await raw('GET', path, { host: bad, 'x-depthchart-token': s.app.token })).status).toBe(403);
    }
  }
});

it('accepts localhost and 127.0.0.1 hosts', async () => {
  for (const good of [host, `localhost:${s.app.port}`]) {
    expect((await raw('GET', '/', { host: good })).status).toBe(200);
  }
});

it('the API needs the session token', async () => {
  expect((await fetch(`${s.app.url}/api/state`)).status).toBe(401);
  expect((await fetch(`${s.app.url}/api/state`, { headers: { 'x-depthchart-token': 'wrong' } })).status).toBe(401);
  expect((await fetch(`${s.app.url}/api/state?token=${s.app.token}`)).status).toBe(401);
  expect((await fetch(`${s.app.url}/api/events`)).status).toBe(401);
  expect((await s.api('/api/state')).status).toBe(200);
});

it('the API rejects another origin even with the token', async () => {
  expect((await s.api('/api/state', { headers: { origin: 'http://evil.example' } })).status).toBe(403);
  expect((await s.api('/api/state', { headers: { origin: 'null' } })).status).toBe(403);
  expect((await s.api('/api/state', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
  expect((await s.api('/api/state', { headers: { 'sec-fetch-site': 'Cross-Site' } })).status).toBe(403);
  expect((await s.api('/api/state', { headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(200);
  expect((await s.api('/api/state', { headers: { origin: s.app.url } })).status).toBe(200);
});

it('never sends CORS headers', async () => {
  const res = await fetch(`${s.app.url}/api/state`, {
    method: 'OPTIONS',
    headers: { origin: 'http://evil.example', 'access-control-request-method': 'GET' },
  });
  expect([...res.headers.keys()].filter((k) => k.startsWith('access-control-'))).toEqual([]);
  const ok = await s.api('/api/state');
  expect([...ok.headers.keys()].filter((k) => k.startsWith('access-control-'))).toEqual([]);
});

it('proxy routes refuse browser requests and forward nothing', async () => {
  const before = s.fake.seen.length;
  const cors = await post(`${s.openaiUrl}/chat/completions`, chat, { authorization: 'Bearer k', origin: 'http://evil.example' });
  expect(cors.status).toBe(403);
  const sameOrigin = await post(`${s.openaiUrl}/chat/completions`, chat, { authorization: 'Bearer k', origin: s.app.url });
  expect(sameOrigin.status).toBe(403);
  // any Sec-Fetch-Site header means a browser made the request, typed address included
  for (const site of ['cross-site', 'Cross-Site', 'same-site', 'same-origin', 'none']) {
    const res = await raw('GET', '/openai/v1/models', { host, 'sec-fetch-site': site, 'sec-fetch-mode': 'navigate' });
    expect(res.status, site).toBe(403);
  }
  expect(s.fake.seen.length).toBe(before);
  // Node's fetch, which the SDKs use, sends sec-fetch-mode but never sec-fetch-site
  expect((await raw('GET', '/openai/v1/models', { host, 'sec-fetch-mode': 'cors', authorization: 'Bearer k' })).status).toBe(200);
});

it('the proxy forwards only under its configured upstreams', async () => {
  let before = s.fake.seen.length;
  for (const path of ['/openai/v1/../../secret', '/openai/v1/%2e%2e/%2e%2e/x']) {
    expect((await raw('GET', path, { host, authorization: 'Bearer k' })).status).toBe(400);
  }
  expect(s.fake.seen.length).toBe(before);
  // a doubled slash is not an escape: it goes to the configured upstream, like a direct call
  await raw('GET', '/openai/v1//evil.example/x', { host, authorization: 'Bearer k' });
  expect(s.fake.seen.length).toBe(before + 1);
  expect(s.fake.seen.at(-1)!.url).toBe('/v1//evil.example/x');
  before = s.fake.seen.length;
  // an absolute-form target is not treated as a proxy request
  const absolute = await raw('GET', 'http://evil.example/openai/v1/models', { host });
  expect(s.fake.seen.length).toBe(before);
  expect(absolute.body.toString()).toContain('<title>fixture</title>');
});

it('serves the UI with the token and the security headers', async () => {
  const res = await fetch(`${s.app.url}/`);
  const html = await res.text();
  expect(html).toContain(`content="${s.app.token}"`);
  expect(html).not.toContain('__DEPTHCHART_TOKEN__');
  expect(res.headers.get('content-security-policy')).toBe(
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('content-type')).toMatch(/^text\/html/);
});

it('serves assets with their type and the page for unknown paths', async () => {
  const asset = await fetch(`${s.app.url}/app.js`);
  expect(asset.status).toBe(200);
  expect(asset.headers.get('content-type')).toMatch(/javascript/);
  expect(asset.headers.get('x-content-type-options')).toBe('nosniff');
  expect(await asset.text()).toContain('fixture asset');
  const deep = await fetch(`${s.app.url}/group/whatever`);
  expect(await deep.text()).toContain('<title>fixture</title>');
});

it('static paths cannot leave the UI folder', async () => {
  for (const path of ['/../../package.json', '/..%2f..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/..\\..\\package.json']) {
    const res = await raw('GET', path, { host });
    expect(res.body.toString()).not.toContain('devDependencies');
  }
});

it('static routes only answer GET and HEAD: any other method gets a 404 that says where model calls go, never the page', async () => {
  for (const [method, path] of [['POST', '/'], ['DELETE', '/app.js']]) {
    const res = await raw(method, path, { host }, method === 'POST' ? { a: 1 } : undefined);
    expect(res.status, path).toBe(404);
    expect(res.body.toString()).not.toContain('<title>fixture</title>');
    expect(res.body.toString()).not.toContain('fixture asset');
    expect(JSON.parse(res.body.toString()).error.type).toBe('depthchart_unknown_path');
  }
});

it('refuses to start on a port in use', async () => {
  await expect(
    startServer({
      dir: await tmpDir(),
      port: s.app.port,
      openaiUpstream: s.fake.openaiBase,
      anthropicUpstream: s.fake.anthropicBase,
      uiDir: FIXTURE_UI_DIR,
    }),
  ).rejects.toThrow(PortInUseError);
});

it('refuses an upstream that is not http or https', async () => {
  await expect(
    startServer({
      dir: await tmpDir(),
      port: 0,
      openaiUpstream: 'file:///etc/passwd',
      anthropicUpstream: s.fake.anthropicBase,
      uiDir: FIXTURE_UI_DIR,
    }),
  ).rejects.toThrow(/upstream/);
});

it('checks hosts, origins and tokens exactly', () => {
  expect(isAllowedHost('127.0.0.1:4664', 4664)).toBe(true);
  expect(isAllowedHost('localhost:4664', 4664)).toBe(true);
  expect(isAllowedHost('LOCALHOST:4664', 4664)).toBe(true);
  expect(isAllowedHost('127.0.0.1', 4664)).toBe(false);
  expect(isAllowedHost(undefined, 4664)).toBe(false);
  expect(isAllowedOrigin(undefined, 4664)).toBe(true);
  expect(isAllowedOrigin('http://127.0.0.1:4664', 4664)).toBe(true);
  expect(isAllowedOrigin('http://localhost:4664', 4664)).toBe(true);
  expect(isAllowedOrigin('https://127.0.0.1:4664', 4664)).toBe(false);
  expect(isAllowedOrigin('http://127.0.0.1:4665', 4664)).toBe(false);
  expect(isAllowedOrigin('null', 4664)).toBe(false);
  expect(tokenMatches('abc', 'abc')).toBe(true);
  expect(tokenMatches('abd', 'abc')).toBe(false);
  expect(tokenMatches('', 'abc')).toBe(false);
  expect(tokenMatches(undefined, 'abc')).toBe(false);
  expect(SECURITY_HEADERS['x-content-type-options']).toBe('nosniff');
});

it('every response from the UI and the API says Cross-Origin-Resource-Policy: same-origin; a proxied answer is passed on as sent', async () => {
  const token = { host, 'x-depthchart-token': s.app.token };
  const responses = [
    await raw('GET', '/', { host }),
    await raw('GET', '/index.html', { host }),
    await raw('GET', '/no/such/page', { host }),
    await raw('POST', '/', { host }),
    await raw('GET', '/api/state', token),
    await raw('GET', '/api/no-such-route', token),
    await raw('GET', '/api/state', { host }),
    await raw('GET', '/api/state', { ...token, origin: 'https://evil.example' }),
    await raw('POST', '/api/recording', token, { on: 'not a boolean' }),
    await raw('GET', '/healthz', { host }),
  ];
  for (const res of responses) expect(res.headers['cross-origin-resource-policy'], String(res.status)).toBe('same-origin');

  // the event stream as well
  const events = await fetch(`${s.app.url}/api/events`, { headers: { 'x-depthchart-token': s.app.token } });
  expect(events.headers.get('cross-origin-resource-policy')).toBe('same-origin');
  await events.body?.cancel();

  const proxied = await post(`${s.openaiUrl}/chat/completions`, chat, { authorization: 'Bearer k' });
  expect(proxied.status).toBe(200);
  expect(proxied.headers.get('cross-origin-resource-policy')).toBeNull();
});
