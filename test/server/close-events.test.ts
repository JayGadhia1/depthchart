// Stopping Depth Chart while a call is still being recorded, with the app open: closing ends the
// app's event stream first, and the recording, finished afterwards, says so to every listener. A
// write after the end is an 'error' event on the response, which nothing handles: it would end the
// process with a stack trace, as Ctrl+C on `depthchart demo` can while its calls are being sent.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { handleApi, type ApiContext } from '../../src/server/api.js';
import { createEventHub } from '../../src/server/events.js';

it('writes nothing to an event stream that has ended, so an event raised while closing throws nothing', async () => {
  const events = createEventHub();
  const streams = new Set<http.ServerResponse>();
  const ctx = { events, streams, takePendingNotices: () => [] } as unknown as ApiContext;
  const server = http.createServer((req, res) => void handleApi(req, res, '/api/events', ctx));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const errors: unknown[] = [];
  const onError = (err: unknown) => void errors.push(err);
  process.on('uncaughtException', onError);
  try {
    const client = http.get(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/events`);
    const ended = new Promise<void>((resolve) => client.once('response', (res) => (res.resume(), res.once('end', resolve))));
    await new Promise<void>((resolve) => {
      const wait = () => (streams.size > 0 ? resolve() : setTimeout(wait, 5));
      wait();
    });
    // as the server's close() does, then a recording that finishes meanwhile
    for (const stream of streams) stream.end();
    events.emit({ type: 'groups' });
    await ended;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off('uncaughtException', onError);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  expect(errors).toEqual([]);
});
