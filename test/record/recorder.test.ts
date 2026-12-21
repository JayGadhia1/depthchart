import { readFile } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createGrouper } from '../../src/group/grouper.js';
import type { Exchange } from '../../src/proxy/forward.js';
import type { Route } from '../../src/proxy/upstream.js';
import { detectKind } from '../../src/record/detect.js';
import { createRecorder, STORED_REQUEST_HEADERS, type Recorder } from '../../src/record/recorder.js';
import { estimateTokens, estimateUsage, extractUsage } from '../../src/record/usage.js';
import { createEventHub } from '../../src/server/events.js';
import type { ServerEvent } from '../../src/shared/types.js';
import { recordingPath } from '../../src/store/paths.js';
import { createStore, TooLargeToStoreError, type Store } from '../../src/store/store.js';
import {
  fakeAnswer,
  fakeNonStreamBody,
  fakeStreamEvents,
  startFakeProvider,
  type FakeProvider,
} from '../fakes/provider.js';
import { closedPort, post, startProxyHarness, text, tmpDir, tool, USER_TEXT, waitFor, type ProxyHarness } from '../helpers.js';

const KEY = 'sk-test-SECRET';
const cases = [
  { kind: 'openai.chat', path: '/openai/v1/chat/completions', headers: { authorization: `Bearer ${KEY}` } },
  { kind: 'openai.responses', path: '/openai/v1/responses', headers: { authorization: `Bearer ${KEY}` } },
  {
    kind: 'anthropic.messages',
    path: '/anthropic/v1/messages',
    headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
  },
] as const;

const routesFor = (openai: string, anthropic: string): Route[] => [
  { provider: 'openai', prefix: '/openai/v1', upstream: new URL(openai) },
  { provider: 'anthropic', prefix: '/anthropic', upstream: new URL(anthropic) },
];

let fake: FakeProvider;
let harness: ProxyHarness;
let dead: ProxyHarness;
let dir: string;
let store: Store;
let recorder: Recorder;
let events: ServerEvent[];
const notices = () => events.filter((e): e is Extract<ServerEvent, { type: 'notice' }> => e.type === 'notice');

beforeAll(async () => {
  fake = await startFakeProvider();
  harness = await startProxyHarness(routesFor(fake.openaiBase, fake.anthropicBase));
  const port = await closedPort();
  dead = await startProxyHarness(routesFor(`http://127.0.0.1:${port}/v1`, `http://127.0.0.1:${port}`));
});
afterAll(async () => {
  await harness.close();
  await dead.close();
  await fake.close();
});
beforeEach(async () => {
  dir = await tmpDir();
  store = createStore(dir);
  await store.init();
  const grouper = createGrouper(store);
  await grouper.load([]);
  const hub = createEventHub();
  events = [];
  hub.subscribe((e) => events.push(e));
  recorder = createRecorder({ store, grouper, events: hub });
});
afterEach(async () => {
  await harness.idle();
  await dead.idle();
});

/** Makes the call through the proxy and returns what the proxy captured. */
async function exchangeFor(
  path: string,
  body: unknown,
  headers: Record<string, string>,
  via: ProxyHarness = harness,
): Promise<Exchange> {
  const index = via.exchanges.length;
  const res = await post(`${via.url}${path}`, body, headers);
  await res.arrayBuffer().catch(() => {});
  return waitFor(() => via.exchanges[index]);
}

for (const c of cases) {
  for (const stream of [false, true]) {
    it(`${c.kind} ${stream ? 'streamed' : 'non-streamed'}: stores the full answer`, async () => {
      const body = {
        ...text,
        stream,
        stream_options: stream && c.kind === 'openai.chat' ? { include_usage: true } : undefined,
      };
      const r = (await recorder.handle(await exchangeFor(c.path, body, c.headers)))!;
      expect(r.kind).toBe(c.kind);
      expect(r.provider).toBe(c.kind === 'anthropic.messages' ? 'anthropic' : 'openai');
      expect(r.response.streamed).toBe(stream);
      expect(r.model).toBe('fake-small');
      expect(r.response.body).toEqual(fakeNonStreamBody(body, c.kind));
      expect(r.request.body).toEqual(JSON.parse(JSON.stringify(body)));
      expect(r.usage).toMatchObject({ estimated: false });
      expect(r.timing.totalMs).toBeGreaterThanOrEqual(0);
      expect((await store.readCall(r.id))!.recording).toEqual(r);
    });
  }
}

it('stores a streamed tool call as the provider would have sent it whole', async () => {
  const r = (await recorder.handle(await exchangeFor(cases[2].path, tool, cases[2].headers)))!;
  expect(r.response.body).toEqual(fakeNonStreamBody(tool, 'anthropic.messages'));
});

it('never stores credentials', async () => {
  const r = (await recorder.handle(
    await exchangeFor(cases[2].path, text, { ...cases[2].headers, cookie: 'session=abc', authorization: `Bearer ${KEY}` }),
  ))!;
  const onDisk = await readFile(recordingPath(dir, r.id), 'utf8');
  for (const secret of [KEY, 'Bearer', 'x-api-key', 'session=abc', 'cookie', 'authorization']) {
    expect(onDisk).not.toContain(secret);
  }
  const stored = Object.keys(r.request.headers);
  expect(stored).toEqual(expect.arrayContaining(['anthropic-version', 'content-type']));
  expect(stored.every((name) => (STORED_REQUEST_HEADERS as readonly string[]).includes(name))).toBe(true);
});

it('never stores credentials that ride in the URL', async () => {
  const index = harness.exchanges.length;
  const res = await post(
    `${harness.url}${cases[0].path}?api-version=2026-01-01&api-key=${KEY}&sig=abc123`,
    { ...text, stream: false },
    cases[0].headers,
  );
  await res.arrayBuffer();
  const e = await waitFor(() => harness.exchanges[index]);
  const withCredentials = { ...e, route: { ...e.route, upstream: new URL('http://user:hunter2@127.0.0.1:1/v1?key=zzz') } };
  const r = (await recorder.handle(withCredentials))!;
  expect(r.path).toBe('/chat/completions?api-version=2026-01-01&api-key=REDACTED&sig=REDACTED');
  expect(r.upstream).toBe('http://127.0.0.1:1/v1');
  const onDisk = await readFile(recordingPath(dir, r.id), 'utf8');
  for (const secret of [KEY, 'abc123', 'hunter2', 'zzz']) expect(onDisk).not.toContain(secret);
});

it('never stores credentials an app put in the request body', async () => {
  const body = {
    ...text,
    stream: false,
    mcp_servers: [{ type: 'url', url: 'https://mcp.example/sse', name: 'crm', authorization_token: 'MCP-SECRET-123' }],
    tools: [{ type: 'mcp', server_label: 'crm', name: 'crm', authorization: 'OAUTH-SECRET-456', headers: { Authorization: 'Bearer HDR-SECRET-789' } }],
  };
  const r = (await recorder.handle(await exchangeFor(cases[2].path, body, cases[2].headers)))!;
  const onDisk = await readFile(recordingPath(dir, r.id), 'utf8');
  for (const secret of ['MCP-SECRET-123', 'OAUTH-SECRET-456', 'HDR-SECRET-789']) expect(onDisk).not.toContain(secret);
  expect((r.request.body as any).mcp_servers[0].authorization_token).toBe('REDACTED');
  expect(r.note).toBe('credentials in the request body were replaced with REDACTED');
  // the provider still received the real values
  expect(fake.seen.at(-1)!.body.toString()).toContain('MCP-SECRET-123');
});

it('labels usage as estimated when a chat stream reports none', async () => {
  const body = { ...text, stream: true, stream_options: undefined };
  const r = (await recorder.handle(await exchangeFor(cases[0].path, body, cases[0].headers)))!;
  expect(r.usage).toMatchObject({ estimated: true });
  expect(r.usage!.outputTokens).toBe(Math.ceil(fakeAnswer(text, 'openai.chat').text!.length / 4));
  expect(r.usage!.inputTokens).toBeGreaterThan(0);
});

it('does not change the request to get usage', async () => {
  const body = { ...text, stream: true, stream_options: undefined };
  await exchangeFor(cases[0].path, body, cases[0].headers);
  expect(JSON.parse(fake.seen.at(-1)!.body.toString())).not.toHaveProperty('stream_options');
});

it('records a decoded body for a compressed response (Review Focus 1)', async () => {
  const r = (await recorder.handle(
    await exchangeFor(cases[0].path, { ...text, model: 'gzip', stream: false }, { ...cases[0].headers, 'accept-encoding': 'gzip' }),
  ))!;
  expect((r.response.body as any).choices[0].message.content).toContain('Fake answer from gzip');
});

it('records failed calls with their status and body', async () => {
  const r = (await recorder.handle(
    await exchangeFor(cases[0].path, { ...text, model: 'fail-500', stream: false }, cases[0].headers),
  ))!;
  expect(r.response.status).toBe(500);
  expect((r.response.body as any).error.message).toBe('fake failure');
  expect(r.usage).toBeNull();
});

it('keeps non-JSON error text', async () => {
  const r = (await recorder.handle(
    await exchangeFor(cases[0].path, { ...text, model: 'html', stream: false }, cases[0].headers),
  ))!;
  expect(r.response.body).toBeNull();
  expect(r.response.text).toBe('<html>bad gateway</html>');
});

it('keeps no raw text of a stream that cannot be assembled while it knows a key, and says why; with none known, keeps it', async () => {
  const e = await exchangeFor(cases[2].path, text, cases[2].headers);
  const brokenBody = Buffer.from('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  // no credential in the request, and no replay key: nothing could be in it
  const bare = (await recorder.handle({ ...e, requestHeaders: { 'anthropic-version': '2023-06-01' }, responseBody: brokenBody }))!;
  expect(bare.response.body).toBeNull();
  expect(bare.response.text).toContain('message_stop');
  expect(bare.note).toBe(`stream could not be assembled: ${bare.note!.slice('stream could not be assembled: '.length)}`);
  expect(bare.usage).toBeNull();
  // the app's key: a key could be in it in pieces no scrubber can find, so the raw text goes
  const r = (await recorder.handle({ ...e, responseBody: brokenBody }))!;
  expect(r.response.body).toBeNull();
  expect(r.response.text).toBeUndefined();
  expect(r.note).toMatch(/^stream could not be assembled: /);
  expect(r.note).toContain('the stream could not be read, so its raw text was not kept: it may hold a key in pieces (status 200, 1 event)');
  expect(r.usage).toBeNull();
});

it('notes a stream the provider ended early, and does not trust its token counts', async () => {
  for (const c of cases) {
    const body = { ...text, stream: true, stream_options: c.kind === 'openai.chat' ? { include_usage: true } : undefined };
    const e = await exchangeFor(c.path, body, c.headers);
    // the provider closed the response cleanly, but half-way through the answer
    const events = fakeStreamEvents(body, c.kind);
    const half = Buffer.from(events.slice(0, Math.ceil(events.length / 2)).join(''));
    const r = (await recorder.handle({ ...e, responseBody: half }))!;
    if (c.kind === 'openai.responses') {
      // this endpoint only carries the answer in its final event
      expect(r.note, c.kind).toMatch(/^stream could not be assembled: /);
      expect(r.usage, c.kind).toBeNull();
    } else {
      expect(r.note, c.kind).toBe('the stream ended before its final event; the answer may be incomplete');
      expect(r.response.body, c.kind).not.toBeNull();
      expect(r.usage, c.kind).toMatchObject({ estimated: true });
    }
  }
});

it('ignores endpoints it does not record', async () => {
  expect(detectKind('openai', 'GET', '/models')).toBeNull();
  expect(detectKind('openai', 'POST', '/embeddings')).toBeNull();
  expect(detectKind('anthropic', 'POST', '/v1/messages/count_tokens')).toBeNull();
  expect(detectKind('anthropic', 'POST', '/v1/chat/completions')).toBeNull();
  expect(detectKind('openai', 'GET', '/chat/completions')).toBeNull();
  expect(detectKind('openai', 'POST', '/deployments/d1/chat/completions')).toBe('openai.chat');
  expect(detectKind('openai', 'POST', '/responses')).toBe('openai.responses');
  expect(detectKind('anthropic', 'POST', '/v1/messages')).toBe('anthropic.messages');

  const index = harness.exchanges.length;
  await fetch(`${harness.url}/openai/v1/models`, { headers: cases[0].headers });
  expect(await recorder.handle(await waitFor(() => harness.exchanges[index]))).toBeNull();
  expect(events).toEqual([]);
});

it('records nothing while paused', async () => {
  recorder.setPaused(true);
  expect(recorder.isPaused()).toBe(true);
  expect(await recorder.handle(await exchangeFor(cases[0].path, text, cases[0].headers))).toBeNull();
  expect((await store.loadAll()).calls).toHaveLength(0);
});

it('does not record a cancelled call, and says so (Review Focus 2)', async () => {
  const e = await exchangeFor(cases[0].path, text, cases[0].headers);
  expect(await recorder.handle({ ...e, outcome: 'client-aborted', responseBody: null })).toBeNull();
  expect(notices().at(-1)).toMatchObject({ level: 'info' });
  expect((await store.loadAll()).calls).toHaveLength(0);
});

/** Reads a stream through `via` until `until` returns true, then disconnects, as an SDK would. */
async function readThenDisconnect(via: ProxyHarness, path: string, body: unknown, headers: Record<string, string>, until: (soFar: string) => boolean) {
  const index = via.exchanges.length;
  const ac = new AbortController();
  const res = await fetch(`${via.url}${path}`, {
    method: 'POST',
    signal: ac.signal,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let soFar = '';
  while (!until(soFar)) {
    const { done, value } = await reader.read();
    if (done) break;
    soFar += decoder.decode(value, { stream: true });
  }
  ac.abort();
  return waitFor(() => via.exchanges[index]);
}

it('records a stream the client closed right after its last event', async () => {
  // The OpenAI SDK disconnects as soon as it reads [DONE], before the provider ends the response.
  const slow = await startFakeProvider({ chunkDelayMs: 40 });
  const via = await startProxyHarness(routesFor(slow.openaiBase, slow.anthropicBase));
  try {
    const body = { ...text, stream: true, stream_options: { include_usage: true } };
    const e = await readThenDisconnect(via, cases[0].path, body, cases[0].headers, (s) => s.includes('data: [DONE]'));
    expect(e.outcome).toBe('client-aborted');
    const r = (await recorder.handle(e))!;
    expect(r.response.body).toEqual(fakeNonStreamBody(body, 'openai.chat'));
    expect(r.response.streamed).toBe(true);
    expect(r.usage).toMatchObject({ estimated: false });
    expect(notices()).toEqual([]);
  } finally {
    await via.close();
    await slow.close();
  }
});

it('records a compressed stream, also when the client closes right after its last event', async () => {
  const slow = await startFakeProvider({ chunkDelayMs: 40 });
  const via = await startProxyHarness(routesFor(slow.openaiBase, slow.anthropicBase));
  try {
    const body = { ...text, model: 'gzip', stream: true, stream_options: { include_usage: true } };
    // read to the end
    const whole = await exchangeFor(cases[0].path, body, cases[0].headers, via);
    expect(whole.responseHeaders['content-encoding']).toBe('gzip');
    expect((await recorder.handle(whole))!.response.body).toEqual(fakeNonStreamBody(body, 'openai.chat'));
    // hang up at [DONE], before the gzip trailer arrives
    const e = await readThenDisconnect(via, cases[0].path, body, cases[0].headers, (s) => s.includes('data: [DONE]'));
    expect(e.outcome).toBe('client-aborted');
    expect((await recorder.handle(e))!.response.body).toEqual(fakeNonStreamBody(body, 'openai.chat'));
    expect(notices()).toEqual([]);
  } finally {
    await via.close();
    await slow.close();
  }
});

it('still does not record a stream that was cut midway', async () => {
  const slow = await startFakeProvider({ chunkDelayMs: 40 });
  const via = await startProxyHarness(routesFor(slow.openaiBase, slow.anthropicBase));
  try {
    for (const c of cases) {
      const e = await readThenDisconnect(via, c.path, { ...text, stream: true }, c.headers, (s) => s.length > 0);
      expect(e.outcome, c.kind).toBe('client-aborted');
      expect(await recorder.handle(e), c.kind).toBeNull();
    }
    expect(notices().map((n) => n.level)).toEqual(['info', 'info', 'info']);
    expect((await store.loadAll()).calls).toHaveLength(0);
  } finally {
    await via.close();
    await slow.close();
  }
});

it('reports an unreachable upstream as a notice (Review Focus 4)', async () => {
  const e = await exchangeFor(cases[0].path, text, cases[0].headers, dead);
  expect(e.outcome).toBe('upstream-error');
  expect(await recorder.handle(e)).toBeNull();
  expect(notices().at(-1)!.level).toBe('error');
  expect(notices().at(-1)!.message).toMatch(/^Could not reach http:\/\/127\.0\.0\.1:\d+; the call was not recorded\.$/);
});

it('reports a connection that broke mid-response as a notice', async () => {
  const e = await exchangeFor(cases[0].path, { ...text, model: 'drop', stream: true }, cases[0].headers);
  expect(e.outcome).toBe('upstream-error');
  expect(await recorder.handle(e)).toBeNull();
  expect(notices().at(-1)!.message).toMatch(/^The connection to http:\/\/127\.0\.0\.1:\d+ broke mid-response; the call was not recorded\.$/);
});

it('says so, naming the limit, when a call is too large to record', async () => {
  const e = await exchangeFor(cases[0].path, { ...text, model: 'big', stream: false }, cases[0].headers);
  expect(e.responseBody).toBeNull();
  expect(await recorder.handle(e)).toBeNull();
  // the harness captures answers of at most 200,000 bytes
  expect(notices().at(-1)).toEqual({ type: 'notice', level: 'error', message: 'A call whose answer is over 195 KB was not recorded.' });

  // a recording that would be too large to read back
  vi.spyOn(store, 'saveRecording').mockRejectedValueOnce(new TooLargeToStoreError());
  expect(await recorder.handle(await exchangeFor(cases[0].path, text, cases[0].headers))).toBeNull();
  expect(notices().at(-1)).toEqual({ type: 'notice', level: 'error', message: 'A call over 25 MB was not recorded.' });
});

it('fails open when the store throws', async () => {
  vi.spyOn(store, 'saveRecording').mockRejectedValueOnce(new Error('disk full'));
  expect(await recorder.handle(await exchangeFor(cases[0].path, text, cases[0].headers))).toBeNull();
  expect(notices().at(-1)).toEqual({ type: 'notice', level: 'error', message: 'Recording failed: disk full' });
});

it('fails open on a request body that is not JSON', async () => {
  const e = await exchangeFor(cases[0].path, text, cases[0].headers);
  const r = (await recorder.handle({ ...e, requestBody: Buffer.from('not json at all') }))!;
  expect(r.request.body).toBe('not json at all');
  expect(r.model).toBeNull();
  expect(r.note).toBe('request body was not JSON');
});

it('scrubs a key before it cuts what it keeps, so no part of a key across the cut stays (test F M1)', async () => {
  // the app's key, quoted across the 100,000th character of a request and an answer that are not JSON, and the 80th of the prompt's name
  const key = 'sk-proj-APPKEYfake0123456789ABCDEFGHIJ';
  const e = await exchangeFor(cases[0].path, text, { authorization: `Bearer ${key}` });
  const across = (at: number) => `${'x'.repeat(at - 19)}${key}${'y'.repeat(100)}`;
  e.requestHeaders['x-depthchart-prompt'] = across(80);
  const r = (await recorder.handle({
    ...e,
    requestBody: Buffer.from(across(100_000)),
    responseHeaders: { 'content-type': 'text/plain' },
    responseBody: Buffer.from(across(100_000)),
  }))!;
  expect(r.request.body).toHaveLength(100_000);
  expect(r.response.text).toHaveLength(100_000);
  expect(r.promptName).toHaveLength(80);
  const stored = await readFile(recordingPath(dir, r.id), 'utf8');
  expect(stored).not.toContain('APPKEYfake0');
  expect(stored).not.toContain('sk-proj-APP');
});

it('cleans the prompt name', async () => {
  const e = await exchangeFor(cases[0].path, text, cases[0].headers);
  // set on the captured exchange: an HTTP client cannot send a control character in a header
  e.requestHeaders['x-depthchart-prompt'] = `  check\u0007out ${'x'.repeat(200)}`;
  const r = (await recorder.handle(e))!;
  expect(r.promptName!.startsWith('checkout x')).toBe(true);
  expect(r.promptName!.length).toBe(80);
});

it('takes the prompt name from the header and leaves it out when blank', async () => {
  const named = (await recorder.handle(
    await exchangeFor(cases[0].path, text, { ...cases[0].headers, 'x-depthchart-prompt': 'checkout' }),
  ))!;
  expect(named.promptName).toBe('checkout');
  const plain = (await recorder.handle(await exchangeFor(cases[0].path, text, cases[0].headers)))!;
  expect(plain).not.toHaveProperty('promptName');
});

it('reads a prompt name sent as UTF-8 bytes as UTF-8, and drops C1 controls as well as C0', async () => {
  const name = 'Résumé grader – 要約';
  // as an HTTP client sends it: the UTF-8 bytes, which Node reads one character per byte
  const sent = (await recorder.handle(
    await exchangeFor(cases[0].path, text, { ...cases[0].headers, 'x-depthchart-prompt': Buffer.from(name, 'utf8').toString('latin1') }),
  ))!;
  expect(sent.promptName).toBe(name);

  const e = await exchangeFor(cases[0].path, text, cases[0].headers);
  // bytes that are not UTF-8 are read as they came: Latin-1
  e.requestHeaders['x-depthchart-prompt'] = 'café menu';
  expect((await recorder.handle(e))!.promptName).toBe('café menu');
  e.requestHeaders['x-depthchart-prompt'] = 'next\u0085line\u009b2J \u0007bell';
  expect((await recorder.handle(e))!.promptName).toBe('nextline2J bell');
  e.requestHeaders['x-depthchart-prompt'] = Buffer.from('café\u0085', 'utf8').toString('latin1');
  expect((await recorder.handle(e))!.promptName).toBe('café');
});

it('takes the prompt name from the header 0.1.0 named, x-sapphire-prompt, when the new one is not sent', async () => {
  const old = (await recorder.handle(await exchangeFor(cases[0].path, text, { ...cases[0].headers, 'x-sapphire-prompt': 'Ticket triage' })))!;
  expect(old.promptName).toBe('Ticket triage');
  const both = (await recorder.handle(
    await exchangeFor(cases[0].path, text, { ...cases[0].headers, 'x-sapphire-prompt': 'Old name', 'x-depthchart-prompt': 'New name' }),
  ))!;
  expect(both.promptName).toBe('New name');
  // and it never reaches the provider
  expect(fake.seen.at(-1)!.headers).not.toHaveProperty('x-sapphire-prompt');
});

it('announces each recorded call', async () => {
  const r = (await recorder.handle(await exchangeFor(cases[0].path, text, cases[0].headers)))!;
  expect(events.find((e) => e.type === 'call')).toMatchObject({ call: { id: r.id, preview: USER_TEXT } });
  expect(events.some((e) => e.type === 'groups')).toBe(true);
});

it('reads usage from each provider shape', () => {
  expect(extractUsage('openai.chat', { usage: { prompt_tokens: 7, completion_tokens: 3 } })).toMatchObject({
    inputTokens: 7,
    outputTokens: 3,
    estimated: false,
  });
  expect(extractUsage('openai.responses', { usage: { input_tokens: 5, output_tokens: 2 } })).toMatchObject({
    inputTokens: 5,
    outputTokens: 2,
  });
  expect(
    extractUsage('anthropic.messages', {
      usage: { input_tokens: 4, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 6 },
    }),
  ).toMatchObject({ inputTokens: 114, outputTokens: 6, estimated: false });
  expect(extractUsage('openai.chat', { choices: [] })).toBeNull();
  expect(extractUsage('openai.chat', null)).toBeNull();
});

it('estimates tokens as a quarter of the characters, tool arguments included', () => {
  expect(estimateTokens('')).toBe(0);
  expect(estimateTokens('abcde')).toBe(2);
  const usage = estimateUsage(
    'anthropic.messages',
    { system: 'S', messages: [{ role: 'user', content: 'hi' }] },
    { content: [{ type: 'text', text: 'abcd' }, { type: 'tool_use', input: { q: 'abcd' } }] },
  );
  expect(usage).toMatchObject({ estimated: true, outputTokens: Math.ceil(('abcd' + '{"q":"abcd"}').length / 4) });
  expect(usage).not.toHaveProperty('raw');
});
