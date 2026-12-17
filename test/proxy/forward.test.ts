import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { Route } from '../../src/proxy/upstream.js';
import { startFakeProvider, type FakeProvider } from '../fakes/provider.js';
import {
  chat,
  closedPort,
  post,
  rawRequest,
  readJson,
  startProxyHarness,
  waitFor,
  type ProxyHarness,
} from '../helpers.js';

const auth = { authorization: 'Bearer k' };
let fake: FakeProvider;
let harness: ProxyHarness;
let dead: ProxyHarness;
let proxy: string;

const routesFor = (openai: string, anthropic: string): Route[] => [
  { provider: 'openai', prefix: '/openai/v1', upstream: new URL(openai) },
  { provider: 'anthropic', prefix: '/anthropic', upstream: new URL(anthropic) },
];

beforeAll(async () => {
  fake = await startFakeProvider({ chunkDelayMs: 40 });
  harness = await startProxyHarness(routesFor(fake.openaiBase, fake.anthropicBase));
  const port = await closedPort();
  dead = await startProxyHarness(routesFor(`http://127.0.0.1:${port}/v1`, `http://127.0.0.1:${port}`));
  proxy = harness.url;
});
afterEach(async () => {
  await harness.idle();
  await dead.idle();
});
afterAll(async () => {
  await harness.close();
  await dead.close();
  await fake.close();
});

/** The exchange produced by the request made inside `fn`. */
async function exchangeOf<T>(h: ProxyHarness, fn: () => Promise<T>) {
  const index = h.exchanges.length;
  const result = await fn();
  return { result, exchange: await waitFor(() => h.exchanges[index]) };
}

it('returns the same status, content type and body as a direct call', async () => {
  const direct = await post(`${fake.openaiBase}/chat/completions`, chat, auth);
  const via = await post(`${proxy}/openai/v1/chat/completions`, chat, auth);
  expect(via.status).toBe(direct.status);
  expect(via.headers.get('content-type')).toBe(direct.headers.get('content-type'));
  expect(await via.text()).toBe(await direct.text());
});

it('sends the body unchanged and passes credentials through', async () => {
  const raw = Buffer.from(JSON.stringify(chat));
  await fetch(`${proxy}/openai/v1/chat/completions`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'x-depthchart-prompt': 'p' },
    body: raw,
  });
  const seen = fake.seen.at(-1)!;
  expect(seen.body.equals(raw)).toBe(true);
  expect(seen.headers.authorization).toBe('Bearer k');
  expect(seen.headers['x-depthchart-prompt']).toBeUndefined();
  expect(seen.url).toBe('/v1/chat/completions');
});

it('keeps the query string', async () => {
  await post(`${proxy}/openai/v1/chat/completions?api-version=2026-01-01`, chat, auth);
  expect(fake.seen.at(-1)!.url).toBe('/v1/chat/completions?api-version=2026-01-01');
});

it('passes through endpoints it knows nothing about', async () => {
  const res = await fetch(`${proxy}/openai/v1/models`, { headers: auth });
  expect(res.status).toBe(200);
  expect(await readJson(res)).toEqual({ object: 'list', data: [] });
});

it('delivers stream chunks as they arrive', async () => {
  const res = await post(`${proxy}/openai/v1/chat/completions`, { ...chat, stream: true }, auth);
  const t0 = Date.now();
  const reader = res.body!.getReader();
  await reader.read();
  const first = Date.now() - t0;
  while (!(await reader.read()).done) {
    /* drain */
  }
  const total = Date.now() - t0;
  expect(first).toBeLessThan(total / 2);
});

it('a streamed response through the proxy has the same bytes as a direct one', async () => {
  const body = { ...chat, stream: true, max_tokens: 50 };
  const direct = await (await post(`${fake.anthropicBase}/v1/messages`, body, { 'x-api-key': 'k' })).text();
  const via = await (await post(`${proxy}/anthropic/v1/messages`, body, { 'x-api-key': 'k' })).text();
  expect(via).toBe(direct);
});

it('passes compressed bodies through byte for byte (Review Focus 1)', async () => {
  const body = { ...chat, model: 'gzip' };
  const headers = { ...auth, 'accept-encoding': 'gzip' };
  const direct = await rawRequest('POST', `${fake.openaiBase}/chat/completions`, { body, headers });
  const via = await rawRequest('POST', `${proxy}/openai/v1/chat/completions`, { body, headers });
  expect(direct.headers['content-encoding']).toBe('gzip');
  expect(via.headers['content-encoding']).toBe('gzip');
  expect(via.body.equals(direct.body)).toBe(true);
});

it('closes the upstream request when the client disconnects (Review Focus 2)', async () => {
  const ac = new AbortController();
  const { exchange } = await exchangeOf(harness, async () => {
    const res = await fetch(`${proxy}/openai/v1/chat/completions`, {
      method: 'POST',
      signal: ac.signal,
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ ...chat, stream: true }),
    });
    await res.body!.getReader().read();
    ac.abort();
  });
  expect(exchange.outcome).toBe('client-aborted');
  // what arrived before the disconnect is handed over; the recorder decides if it is a whole answer
  expect(exchange.responseBody!.toString()).toContain('chat.completion.chunk');
  expect(exchange.responseBody!.toString()).not.toContain('[DONE]');
  expect((await post(`${proxy}/openai/v1/chat/completions`, chat, auth)).status).toBe(200);
});

it('answers 502 JSON when the upstream is unreachable (Review Focus 4)', async () => {
  const { result: res, exchange } = await exchangeOf(dead, () =>
    post(`${dead.url}/openai/v1/chat/completions`, chat, auth),
  );
  expect(res.status).toBe(502);
  expect(res.headers.get('x-depthchart-error')).toBe('upstream-unreachable');
  expect((await readJson(res)).error.type).toBe('depthchart_upstream_unreachable');
  expect(exchange.outcome).toBe('upstream-error');
});

it('ends the client response when the upstream drops mid-stream', async () => {
  const { exchange } = await exchangeOf(harness, async () => {
    const res = await post(`${proxy}/openai/v1/chat/completions`, { ...chat, model: 'drop', stream: true }, auth);
    await expect(res.text()).rejects.toThrow();
  });
  expect(exchange.outcome).toBe('upstream-error');
});

it('stops capturing past the cap but still delivers the whole body', async () => {
  const { result: res, exchange } = await exchangeOf(harness, () =>
    post(`${proxy}/openai/v1/chat/completions`, { ...chat, model: 'big' }, auth),
  );
  expect((await readJson(res)).choices[0].message.content.length).toBe(300000);
  expect(exchange.responseBody).toBeNull();
  expect(exchange.outcome).toBe('complete');
});

it('captures the exchange with timings', async () => {
  const { exchange: e } = await exchangeOf(harness, () =>
    post(`${proxy}/anthropic/v1/messages`, { ...chat, max_tokens: 50 }, { 'x-api-key': 'k' }),
  );
  expect(e).toMatchObject({ outcome: 'complete', status: 200, method: 'POST', path: '/v1/messages' });
  expect(e.firstByteAt! >= e.startedAt && e.endedAt >= e.firstByteAt!).toBe(true);
  expect(JSON.parse(e.responseBody!.toString()).content[0].text).toContain('Fake answer');
  expect(JSON.parse(e.requestBody.toString())).toEqual({ ...chat, max_tokens: 50 });
  expect(e.requestHeaders['x-api-key']).toBe('k');
});

it('reports each exchange exactly once', async () => {
  const before = harness.exchanges.length;
  await post(`${proxy}/openai/v1/chat/completions`, chat, auth);
  await post(`${proxy}/openai/v1/chat/completions`, { ...chat, model: 'fail-500' }, auth);
  await harness.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(harness.exchanges.length).toBe(before + 2);
  expect(harness.exchanges.at(-1)!.status).toBe(500);
});

it('refuses a path that escapes the upstream base', async () => {
  const before = fake.seen.length;
  const res = await rawRequest('GET', proxy, { path: '/openai/v1/../../secret', headers: auth });
  expect(res.status).toBe(400);
  expect(fake.seen.length).toBe(before);
});

it('survives an onExchange that throws', async () => {
  const throwing = await startProxyHarness(routesFor(fake.openaiBase, fake.anthropicBase), {
    onExchange: () => {
      throw new Error('boom');
    },
  });
  expect((await post(`${throwing.url}/openai/v1/chat/completions`, chat, auth)).status).toBe(200);
  expect((await post(`${throwing.url}/openai/v1/chat/completions`, chat, auth)).status).toBe(200);
  await throwing.idle();
  await throwing.close();
});

/** A bare TCP upstream: `onRequest` is called with the socket for each complete HTTP request it receives. */
async function tcpUpstream(onRequest: (socket: net.Socket, nth: number) => void) {
  let count = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', (data) => {
      buffer += data.toString('latin1');
      for (;;) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end === -1) return;
        const length = Number(/content-length: (\d+)/i.exec(buffer.slice(0, end))?.[1] ?? 0);
        if (buffer.length < end + 4 + length) return;
        buffer = buffer.slice(end + 4 + length);
        count += 1;
        onRequest(socket, count);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const via = await startProxyHarness(routesFor(`${base}/v1`, base));
  return {
    via,
    requests: () => count,
    close: async () => {
      await via.idle();
      await via.close();
      // the proxy keeps its upstream connections alive, so end them or close() never returns
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
const OK = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}';

it('never sends a request to the provider twice', async () => {
  // The second request arrives whole on the kept-alive connection, then the connection is reset:
  // the provider may already be working on it, so re-sending could bill the call twice.
  const up = await tcpUpstream((socket, nth) => (nth === 2 ? socket.resetAndDestroy() : socket.write(OK)));
  try {
    expect((await post(`${up.via.url}/openai/v1/chat/completions`, chat, auth)).status).toBe(200);
    const second = await post(`${up.via.url}/openai/v1/chat/completions`, chat, auth);
    expect(second.status).toBe(502);
    expect(up.requests()).toBe(2);
  } finally {
    await up.close();
  }
});

it('fails one call, not the process, when the upstream sends a status line it cannot relay', async () => {
  const up = await tcpUpstream((socket, nth) =>
    socket.write(nth === 1 ? 'HTTP/1.1 099 Odd\r\ncontent-length: 0\r\n\r\n' : OK),
  );
  try {
    const { result: odd, exchange } = await exchangeOf(up.via, () => post(`${up.via.url}/openai/v1/chat/completions`, chat, auth));
    expect(odd.status).toBe(502);
    expect(odd.headers.get('x-depthchart-error')).toBe('upstream-invalid-response');
    expect(exchange.outcome).toBe('upstream-error');
    expect((await post(`${up.via.url}/openai/v1/chat/completions`, chat, auth)).status).toBe(200);
  } finally {
    await up.close();
  }
});

it("keeps the provider's reason phrase", async () => {
  const up = await tcpUpstream((socket) => socket.write('HTTP/1.1 429 Slow Down Please\r\ncontent-length: 0\r\n\r\n'));
  try {
    const res = await rawRequest('POST', `${up.via.url}/openai/v1/chat/completions`, { body: chat, headers: auth });
    expect([res.status, res.statusMessage]).toEqual([429, 'Slow Down Please']);
  } finally {
    await up.close();
  }
});

it('forwards a doubled slash in the path unchanged', async () => {
  const res = await post(`${proxy}/openai/v1//chat/completions`, chat, auth);
  expect(res.status).toBe(200);
  expect(fake.seen.at(-1)!.url).toBe('/v1//chat/completions');
});
