import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { mayResend, newWire, watchedFetch, type Wire } from '../../src/replay/wire.js';
import { closedPort } from '../helpers.js';

// What becomes of a request on its connection decides whether it may be sent again (0.3, F M2),
// and Node's HTTP client must never send it again by itself (round 2, M2).

let server: http.Server;
let base: string;
let hits = 0;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume().on('end', () => {
      hits += 1;
      // reads the whole request, then closes the connection with no answer: the provider has it
      if (req.url === '/vanish') return void req.socket.destroy();
      // Node's fetch answers a 421 by sending the request again on a new connection
      if (req.url === '/misdirected') return void res.writeHead(421).end('{}');
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function attempt(url: string): Promise<{ wire: Wire; error: unknown; status: number | null }> {
  const wire = newWire();
  try {
    const res = await watchedFetch(wire, url, { method: 'POST', body: '{"model":"m"}' });
    await res.text();
    return { wire, error: null, status: res.status };
  } catch (error) {
    return { wire, error, status: null };
  }
}

it('may send again a request whose connection was refused: none of it was written', async () => {
  const { wire, error } = await attempt(`http://127.0.0.1:${await closedPort()}/v1/x`);
  expect(wire).toMatchObject({ seen: true, started: false, resendRefused: false });
  expect(mayResend(wire, error)).toBe(true);
});

it('never sends again a request that was written to a connection that then closed', async () => {
  const { wire, error } = await attempt(`${base}/vanish`);
  expect(error).toBeTruthy();
  expect(wire).toMatchObject({ seen: true, started: true });
  expect(mayResend(wire, error)).toBe(false);
});

it('stops Node’s HTTP client from sending a request again after a 421: the upstream sees it once', async () => {
  hits = 0;
  const { wire, error } = await attempt(`${base}/misdirected`);
  expect(error).toBeTruthy();
  expect(hits).toBe(1);
  expect(wire).toMatchObject({ seen: true, started: true, status: 421, resendRefused: true });
  expect(mayResend(wire, error)).toBe(false);
});

it('tells each attempt’s request apart when several are going at once, each on its own connection', async () => {
  const closed = `http://127.0.0.1:${await closedPort()}/x`;
  const all = await Promise.all([attempt(`${base}/ok`), attempt(closed), attempt(`${base}/vanish`), attempt(`${base}/ok`), attempt(closed)]);
  expect(all.map(({ wire, status }) => [wire.started, status ?? wire.status])).toEqual([
    [true, 200],
    [false, null],
    [true, null],
    [true, 200],
    [false, null],
  ]);
});

it('without word from the client, sends again only after an error that comes before anything is written', () => {
  const unseen = newWire();
  const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  const closed = new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  expect(mayResend(unseen, refused)).toBe(true);
  expect(mayResend(unseen, closed)).toBe(false);
  expect(mayResend(unseen, new Error('no code'))).toBe(false);
});
