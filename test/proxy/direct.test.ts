// What Depth Chart sends to this machine goes straight there, even when Node's fetch is told to
// send everything through a proxy (NODE_USE_ENV_PROXY=1 or --use-env-proxy, with HTTP_PROXY): a
// request to its own server, the demo's fake provider or a gateway on 127.0.0.1 carries a session
// token, a key or a prompt, none of which may go to that proxy.
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { directDispatcher, isLoopbackUrl, noProxyForLoopback } from '../../src/proxy/direct.js';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => (server.closeAllConnections(), server.close(resolve)));
});

async function listen(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** A proxy that answers everything itself, 599 with a Via header, and notes what it was handed. */
async function loggingProxy(): Promise<{ url: string; seen: string[] }> {
  const seen: string[] = [];
  const port = await listen((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(599, { via: 'test-proxy' }).end();
  });
  servers.at(-1)!.on('connect', (req, socket) => {
    seen.push(`CONNECT ${req.url}`);
    socket.end('HTTP/1.1 599 Proxy\r\nvia: test-proxy\r\n\r\n');
  });
  return { url: `http://127.0.0.1:${port}`, seen };
}

it('sends to 127.0.0.1 straight, never through the proxy Node’s env proxy names', async () => {
  const target = await listen((_req, res) => res.end('direct'));
  const proxy = await loggingProxy();
  const child = spawn(process.execPath, ['--import', 'tsx', 'test/fixtures/direct-probe.ts', `http://127.0.0.1:${target}`], {
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy.url, http_proxy: proxy.url, NO_PROXY: '', no_proxy: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  const killer = setTimeout(() => child.kill(), 20_000);
  expect(await new Promise((resolve) => child.once('exit', resolve)), err).toBe(0);
  clearTimeout(killer);
  const lines = out.trim().split('\n');
  expect(lines.slice(1)).toEqual(['direct 200 -', 'wire 200 -']);
  // plain fetch shows whether this Node has the env proxy: where it does, the proxy was handed that
  // one request alone (forwarded, or as a tunnel, as this Node's undici does it), and nothing else
  if (lines[0] === 'plain 200 -') expect(proxy.seen).toEqual([]);
  else {
    expect(lines[0]).toMatch(/^plain (599 test-proxy|failed)$/);
    expect(proxy.seen).toHaveLength(1);
    expect(proxy.seen[0]).toMatch(new RegExp(`^(GET http://127\\.0\\.0\\.1:${target}/plain|CONNECT 127\\.0\\.0\\.1:${target})$`));
  }
}, 30_000);

it('adds this machine to NO_PROXY and no_proxy, keeping what they held, as one variable on Windows', () => {
  const posix: NodeJS.ProcessEnv = { NO_PROXY: 'corp.example, localhost', PATH: '/bin' };
  noProxyForLoopback(posix, 'linux');
  expect(posix).toEqual({ NO_PROXY: 'corp.example,localhost,127.0.0.1,::1', no_proxy: 'corp.example,localhost,127.0.0.1,::1', PATH: '/bin' });
  // a list in either spelling reaches both, since programs read one or the other first
  const lower: NodeJS.ProcessEnv = { no_proxy: 'internal.test', NO_PROXY: 'corp.example' };
  noProxyForLoopback(lower, 'linux');
  expect(lower).toEqual({ no_proxy: 'corp.example,internal.test,127.0.0.1,localhost,::1', NO_PROXY: 'corp.example,internal.test,127.0.0.1,localhost,::1' });
  // everything already passes the proxy by
  const all: NodeJS.ProcessEnv = { NO_PROXY: '*' };
  noProxyForLoopback(all, 'linux');
  expect(all).toEqual({ NO_PROXY: '*', no_proxy: '*' });
  const windows: NodeJS.ProcessEnv = { No_Proxy: 'corp.example', no_proxy: '.internal' };
  noProxyForLoopback(windows, 'win32');
  expect(windows).toEqual({ NO_PROXY: 'corp.example,.internal,127.0.0.1,localhost,::1' });
});

it('knows an address on this machine', () => {
  for (const url of ['http://127.0.0.1:4664/x', 'http://localhost:9/', 'http://[::1]:80/', 'http://127.1.2.3/', 'http://api.localhost/']) expect(isLoopbackUrl(url), url).toBe(true);
  for (const url of ['https://api.openai.com/v1', 'http://127.0.0.1.example.com/', 'http://10.0.0.1/', 'not a url']) expect(isLoopbackUrl(url), url).toBe(false);
  // with no env proxy the dispatcher fetch uses is already direct, and is the one handed out
  expect(directDispatcher()).toBeDefined();
});
