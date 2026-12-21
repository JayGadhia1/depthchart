// Run by test/proxy/direct.test.ts as a program of its own, with Node's env proxy on: asks a server
// on 127.0.0.1 with plain fetch, with directFetch, and with the replay engine's watchedFetch, and
// prints what answered each (a proxy answers 599 and says so in a Via header).
import { directFetch } from '../../src/proxy/direct.js';
import { newWire, watchedFetch } from '../../src/replay/wire.js';

const url = process.argv[2];
const said = async (name: string, answer: Promise<Response>) => {
  try {
    const res = await answer;
    await res.arrayBuffer();
    console.log(`${name} ${res.status} ${res.headers.get('via') ?? '-'}`);
  } catch (err) {
    // a proxy that refuses the tunnel fails the request (undici tunnels plain http too on some Nodes)
    console.log(`${name} failed`);
  }
};
await said('plain', fetch(`${url}/plain`));
await said('direct', directFetch(`${url}/direct`));
await said('wire', watchedFetch(newWire(), `${url}/wire`));
