import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { mayResend, newWire, watchedFetch, type Wire } from '../../src/replay/wire.js';
import { closedPort } from '../helpers.js';

// What becomes of a request on its connection decides whether it may be sent again (0.3, F M2).

let server: http.Server;
let base: string;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    // reads the whole request, then closes the connection with no answer: the provider has it
    if (req.url === '/vanish') return void req.resume().on('end', () => req.socket.destroy());
    req.resume().on('end', () => res.end('{}'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function attempt(url: string): Promise<{ wire: Wire; error: unknown }> {
  const wire = newWire();
  try {
    await (await watchedFetch(wire, url, { method: 'POST', body: '{"model":"m"}' })).text();
    return { wire, error: null };
  } catch (error) {
    return { wire, error };
  }
}

it('may send again a request whose connection was refused: none of it was written', async () => {
  const { wire, error } = await attempt(`http://127.0.0.1:${await closedPort()}/v1/x`);
  expect(wire).toEqual({ seen: true, started: false, whole: false });
  expect(mayResend(wire, error)).toBe(true);
});

it('never sends again a request whose connection closed after the whole of it was written', async () => {
  const { wire, error } = await attempt(`${base}/vanish`);
  expect(error).toBeTruthy();
  expect(wire).toEqual({ seen: true, started: true, whole: true });
  expect(mayResend(wire, error)).toBe(false);
});

it('tells each attempt’s requests apart when several are going at once', async () => {
  const closed = `http://127.0.0.1:${await closedPort()}/x`;
  const [ok, refused, vanished] = await Promise.all([attempt(`${base}/ok`), attempt(closed), attempt(`${base}/vanish`)]);
  expect(ok.wire.whole).toBe(true);
  expect(refused.wire.started).toBe(false);
  expect(vanished.wire.whole).toBe(true);
});

it('without word from the client, sends again only after an error that comes before anything is written', () => {
  const unseen = newWire();
  const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  const closed = new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  expect(mayResend(unseen, refused)).toBe(true);
  expect(mayResend(unseen, closed)).toBe(false);
  expect(mayResend(unseen, new Error('no code'))).toBe(false);
});
