// Loaded with `node --import` into a Depth Chart a test starts as a program (test/build/demo.test.ts).
// Writes to the file DEPTHCHART_TEST_CONNECTIONS names, one JSON line each: every connection the
// process makes or tries to make, every host name it looks up, and every request a server in it is
// sent, with its headers. For tests only: nothing in Depth Chart reads that variable.
import dc from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';

const file = process.env.DEPTHCHART_TEST_CONNECTIONS;
const write = (entry) => appendFileSync(file, `${JSON.stringify(entry)}\n`);

if (file) {
  dc.subscribe('net.client.socket', ({ socket }) => {
    let open = false;
    socket.once('lookup', (_err, _address, _family, host) => write({ lookup: String(host) }));
    socket.once('connect', () => {
      open = true;
      write({ to: `${socket.remoteAddress}:${socket.remotePort}` });
    });
    // a connection that could not be made was tried all the same
    socket.once('error', (err) => {
      if (!open) write({ tried: `${err.address}:${err.port}`, code: err.code });
    });
  });
  dc.subscribe('http.server.request.start', ({ request, server }) => {
    write({ served: server.address()?.port ?? null, url: request.url, headers: request.headers });
  });
}
