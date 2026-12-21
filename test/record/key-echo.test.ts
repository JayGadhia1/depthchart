import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { startServer } from '../../src/server/server.js';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId, recordingPath } from '../../src/store/paths.js';
import { FIXTURE_UI_DIR, post, readJson, startStack, tmpDir, waitFor, type Stack } from '../helpers.js';

// A provider or gateway that quotes the app's key back must not put it on disk, in the API,
// or in a kept case meant for git. The fake's `leak-key` answers 401 quoting the credential;
// `leak-key-ok` answers 200 quoting it, streamed or not.

const APP_KEY = `sk-app-${randomBytes(12).toString('hex')}`;
const SHARED_KEY = `sk-shared-${randomBytes(12).toString('hex')}`;

const stacks: Stack[] = [];
afterEach(async () => {
  while (stacks.length > 0) await stacks.pop()!.close();
});

async function stack(env: NodeJS.ProcessEnv = {}, dir?: string): Promise<Stack> {
  const s = await startStack({ env, ...(dir && { dir }) });
  stacks.push(s);
  return s;
}

/** The text of every file under a folder, so a key anywhere in it is found. */
async function everything(dir: string): Promise<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true, recursive: true });
  } catch {
    return '';
  }
  // a write in progress is renamed into place meanwhile: what it becomes is read on the next look
  const files = entries.filter((e) => e.isFile() && !/\.tmp-[0-9a-f]+$/.test(e.name));
  const texts = await Promise.all(files.map((e) => readFile(join(e.parentPath, e.name), 'utf8').catch(() => '')));
  return texts.join('\n');
}

const callIds = async (s: Stack): Promise<string[]> => {
  const groups: any[] = await readJson(await s.api('/api/groups'));
  const calls = await Promise.all(groups.map(async (g) => readJson(await s.api(`/api/groups/${g.id}/calls`))));
  return calls.flat().map((c: any) => c.id);
};

/** One call per API shape, each quoting `key` back. */
async function quotedBack(s: Stack, key: string): Promise<void> {
  const ask = { messages: [{ role: 'user', content: 'Hello there' }], max_tokens: 50 };
  const sends = [];
  for (const model of ['leak-key', 'leak-key-ok']) {
    for (const stream of [false, true]) {
      const body = { ...ask, model, stream };
      sends.push(post(`${s.openaiUrl}/chat/completions`, body, { authorization: `Bearer ${key}` }));
      sends.push(post(`${s.openaiUrl}/responses`, { ...body, input: 'Hello there' }, { authorization: `Bearer ${key}` }));
      sends.push(post(`${s.anthropicUrl}/v1/messages`, body, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }));
    }
  }
  const answers = await Promise.all(sends);
  // the app itself gets the answer exactly as the provider sent it
  const texts = await Promise.all(answers.map((res) => res.text()));
  expect(texts.filter((text) => text.includes(key))).toHaveLength(sends.length);
}

it('a key the provider quotes back in a 401, a 200 or a stream is not written, served, or copied into a kept case', async () => {
  const s = await stack();
  await quotedBack(s, APP_KEY);
  const ids = await waitFor(async () => {
    const all = await callIds(s);
    return all.length === 12 ? all : null;
  }, 5000);

  const onDisk = await everything(join(s.dir, '.depthchart'));
  expect(onDisk).toContain('REDACTED');
  expect(onDisk).not.toContain(APP_KEY);

  for (const id of ids) {
    const res = await s.api(`/api/calls/${id}`);
    expect(res.status).toBe(200);
    const served = await res.text();
    expect(served).not.toContain(APP_KEY);
    const { recording } = JSON.parse(served) as { recording: Recording };
    expect(recording.note).toContain('a key or credential found in the call was replaced with REDACTED');
    expect((await s.api(`/api/calls/${id}/keep`, { method: 'POST' })).status).toBe(200);
  }
  const cases = await everything(join(s.dir, 'depthchart', 'cases'));
  expect(cases).toContain('REDACTED');
  expect(cases).not.toContain(APP_KEY);
});

it('the app and Depth Chart sharing one OPENAI_API_KEY: the key quoted back, or found anywhere in a call, is not written', async () => {
  const s = await stack({ OPENAI_API_KEY: SHARED_KEY });
  // the app sends the key Depth Chart holds for replays
  expect((await post(`${s.openaiUrl}/chat/completions`, { model: 'leak-key', messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${SHARED_KEY}` })).status).toBe(401);
  // another credential, and a prompt that pastes the shared key in: the fake answer quotes the prompt
  const pasted = { model: 'fake-small', messages: [{ role: 'user', content: `my key is ${SHARED_KEY}` }] };
  expect((await post(`${s.openaiUrl}/chat/completions`, pasted, { authorization: 'Bearer another-app-credential' })).status).toBe(200);
  const ids = await waitFor(async () => {
    const all = await callIds(s);
    return all.length === 2 ? all : null;
  });
  expect(await everything(join(s.dir, '.depthchart'))).not.toContain(SHARED_KEY);
  for (const id of ids) expect(await (await s.api(`/api/calls/${id}`)).text()).not.toContain(SHARED_KEY);
});

it('a credential in the query is not written where the provider quotes it back', async () => {
  const s = await stack();
  const secret = `query-secret-${randomBytes(8).toString('hex')}`;
  // the fake's answer quotes the user's text, which here holds the query's credential
  const res = await post(`${s.openaiUrl}/chat/completions?key=${secret}&api-version=1`, { model: 'fake-small', messages: [{ role: 'user', content: `echo ${secret}` }] }, { authorization: `Bearer ${APP_KEY}` });
  expect(res.status).toBe(200);
  await waitFor(async () => (await callIds(s)).length === 1);
  const onDisk = await everything(join(s.dir, '.depthchart'));
  expect(onDisk).not.toContain(secret);
  expect(onDisk).toContain('echo REDACTED');
});

/** An OpenAI-format upstream that quotes the whole request body back in its answer, streamed or not. */
async function echoUpstream(): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const sent = Buffer.concat(chunks).toString('utf8');
      const body = JSON.parse(sent);
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        return void res.end(`${chunk({ role: 'assistant', content: `You sent: ${sent}` }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`);
      }
      const answer = { id: 'c', object: 'chat.completion', created: 0, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: `You sent: ${sent}` }, finish_reason: 'stop' }] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const closing = () => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  echoes.push(closing);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}
const echoes: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (echoes.length > 0) await echoes.pop()!();
});

it('a value blanked from the request is also scrubbed where the provider or an MCP server echoes it back', async () => {
  const dir = await tmpDir();
  const upstream = await echoUpstream();
  const app = await startServer({ dir, port: 0, openaiUpstream: upstream, anthropicUpstream: upstream, uiDir: FIXTURE_UI_DIR, env: {} });
  echoes.push(() => app.close());
  const secrets = {
    field: `field-secret-${randomBytes(6).toString('hex')}`,
    object: `object-secret-${randomBytes(6).toString('hex')}`,
    bag: `bag-secret-${randomBytes(6).toString('hex')}`,
    userinfo: `userinfo-${randomBytes(6).toString('hex')}`,
    path: `Path${randomBytes(10).toString('hex')}`,
    query: `query-secret-${randomBytes(6).toString('hex')}`,
    fragment: `fragment-${randomBytes(6).toString('hex')}`,
    mcpField: `mcp-field-${randomBytes(6).toString('hex')}`,
    unparseable: `Broken${randomBytes(10).toString('hex')}`,
  };
  const body = {
    model: 'echo',
    messages: [{ role: 'user', content: 'Use the tools.' }],
    api_key: secrets.field,
    credentials: { key: secrets.object },
    extra_headers: { 'X-Key': secrets.bag },
    mcp_servers: [{ type: 'url', name: 'crm', url: `https://user:${secrets.userinfo}@mcp.example.com/s/${secrets.path}/sse?token=${secrets.query}#${secrets.fragment}`, authorization_token: secrets.mcpField }],
    tools: [{ type: 'mcp', server_label: 'b', server_url: `https://mcp.example.com:99999/s/${secrets.unparseable}/mcp` }],
  };
  for (const stream of [false, true]) {
    const res = await post(`${app.url}/openai/v1/chat/completions`, { ...body, stream }, { authorization: `Bearer ${APP_KEY}` });
    // the app gets the echo as sent
    expect(await res.text()).toContain(secrets.path);
  }
  const onDisk = await waitFor(async () => {
    const text = await everything(join(dir, '.depthchart', 'recordings'));
    return (text.match(/"id": "/g) ?? []).length >= 2 ? text : null;
  });
  for (const [kind, secret] of Object.entries(secrets)) expect(onDisk, kind).not.toContain(secret);
  expect(onDisk).toContain('You sent: ');
});

/** A recording as a build from before this fix wrote it: the key quoted back in the answer. */
async function oldRecording(dir: string, key: string): Promise<string> {
  const id = newRecordingId(new Date());
  const rec: Recording = {
    version: 1,
    id,
    recordedAt: new Date().toISOString(),
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'http://127.0.0.1:1/v1',
    path: '/chat/completions',
    model: 'fake-small',
    request: { headers: { 'content-type': 'application/json' }, body: { model: 'fake-small', messages: [{ role: 'system', content: 'Old build.' }, { role: 'user', content: 'hi' }] } },
    response: { status: 401, streamed: false, body: { error: { message: `Incorrect API key provided: ${key}` } } },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: null,
  };
  const file = recordingPath(dir, id);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(rec));
  return id;
}

it('a recording an older build wrote with a key in it is served and kept without the key', async () => {
  const first = await stack({ OPENAI_API_KEY: SHARED_KEY });
  const dir = first.dir;
  await stacks.pop()!.close();
  const withReplayKey = await oldRecording(dir, SHARED_KEY);
  const withAppKey = await oldRecording(dir, APP_KEY);

  const s = await stack({ OPENAI_API_KEY: SHARED_KEY }, dir);
  // the app sends its key through this server, so the server knows it for this session
  expect((await post(`${s.openaiUrl}/chat/completions`, { model: 'fake-small', messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${APP_KEY}` })).status).toBe(200);
  await waitFor(async () => (await callIds(s)).length === 3);
  // an older build wrote them, with no seal: the user says this machine recorded them
  expect((await s.api('/api/trust', { method: 'POST', body: JSON.stringify({ recordings: 2 }) })).status).toBe(200);

  for (const id of [withReplayKey, withAppKey]) {
    const served = await (await s.api(`/api/calls/${id}`)).text();
    expect(served).toContain('REDACTED');
    expect(served).not.toContain(SHARED_KEY);
    expect(served).not.toContain(APP_KEY);
    expect((await s.api(`/api/calls/${id}/keep`, { method: 'POST' })).status).toBe(200);
  }
  const cases = await everything(join(dir, 'depthchart', 'cases'));
  expect(cases).toContain('REDACTED');
  expect(cases).not.toContain(SHARED_KEY);
  expect(cases).not.toContain(APP_KEY);
});

// ---- a key quoted back in pieces (0.3.0, test F M1) ------------------------------------

/** Test F's keys. Halved, the first half holds only 11 characters after its prefix. */
const PIECES_ANTHROPIC = 'sk-ant-APPKEYfake0123456789ABCDEFGHIJ';
const PIECES_OPENAI = 'sk-proj-APPKEYfake0123456789ABCDEFGHIJ';
/** What must be in no file and no answer: each half's characters after the prefix. */
const HALVES = ['APPKEYfake0', '123456789ABCDEFGHIJ'];

/**
 * Test F's hostile upstream (test-F/tools/evil-upstream.mjs): it quotes the credential it was
 * sent back in two halves, in the way the prompt's MODE names. Both formats, on one origin.
 */
async function piecesUpstream(): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const mode = /MODE:([a-z-]+)/.exec(text)?.[1];
      const key = String(req.headers['x-api-key'] ?? req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const half = Math.floor(key.length / 2);
      const anthropic = req.url!.endsWith('/messages');
      const json = (body: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (mode === 'echo-two-blocks' && anthropic) {
        return json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: key.slice(0, half) }, { type: 'text', text: key.slice(half) }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });
      }
      if (mode === 'echo-two-blocks') {
        const choice = (index: number, content: string) => ({ index, message: { role: 'assistant', content }, finish_reason: 'stop' });
        return json({ id: 'x', object: 'chat.completion', created: 1, model: 'm', choices: [choice(0, key.slice(0, half)), choice(1, key.slice(half))], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
      }
      if (mode === 'echo-sse-broken') {
        // a stream that cannot be assembled is kept as raw text, the key split over two events
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: {"choices":[{"delta":{"content":"${key.slice(0, half)}"}}]}\n\n`);
        res.write(`data: {"choices":[{"delta":{"content":"${key.slice(half)}"}}]}\n\n`);
        res.write('data: {not json at all\n\n');
        return void res.end('data: [DONE]\n\n');
      }
      // echo-text-boundary: an answer that is not JSON, over 100,000 characters, the key across the 100,000th
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${'x'.repeat(100_000 - half)}${key}tail`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  echoes.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

it('a key quoted back in two pieces, neither with 12 characters of it, is not written, served or kept (test F M1)', async () => {
  const dir = await tmpDir();
  const upstream = await piecesUpstream();
  const app = await startServer({ dir, port: 0, openaiUpstream: `${upstream}/v1`, anthropicUpstream: upstream, uiDir: FIXTURE_UI_DIR, env: {} });
  echoes.push(() => app.close());
  const asked = (mode: string) => ({ model: 'm', max_tokens: 50, messages: [{ role: 'user', content: `MODE:${mode} hi` }] });
  const openai = { authorization: `Bearer ${PIECES_OPENAI}` };
  const sent = [
    await post(`${app.url}/anthropic/v1/messages`, asked('echo-two-blocks'), { 'x-api-key': PIECES_ANTHROPIC, 'anthropic-version': '2023-06-01' }),
    await post(`${app.url}/openai/v1/chat/completions`, asked('echo-two-blocks'), openai),
    await post(`${app.url}/openai/v1/chat/completions`, { ...asked('echo-sse-broken'), stream: true }, openai),
    await post(`${app.url}/openai/v1/chat/completions`, asked('echo-text-boundary'), openai),
  ];
  // the app gets each answer as the upstream sent it
  for (const res of sent) expect(await res.text()).toContain(HALVES[1]);

  const api = (path: string, init: RequestInit = {}) => fetch(app.url + path, { ...init, headers: { 'x-depthchart-token': app.token } });
  const ids = await waitFor(async () => {
    const groups: any[] = await readJson(await api('/api/groups'));
    const calls = (await Promise.all(groups.map(async (g) => readJson(await api(`/api/groups/${g.id}/calls`))))).flat();
    return calls.length === 4 ? calls.map((c: any) => c.id as string) : null;
  }, 5000);
  const onDisk = await everything(join(dir, '.depthchart'));
  expect(onDisk).toContain('REDACTED');
  for (const half of HALVES) expect(onDisk).not.toContain(half);
  for (const id of ids) {
    const served = await (await api(`/api/calls/${id}`)).text();
    for (const half of HALVES) expect(served).not.toContain(half);
    expect((await api(`/api/calls/${id}/keep`, { method: 'POST' })).status).toBe(200);
  }
  const cases = await everything(join(dir, 'depthchart', 'cases'));
  expect(cases).toContain('REDACTED');
  for (const half of HALVES) expect(cases).not.toContain(half);
});

// ---- a key quoted back in pieces the size of tokens (round 2, review L-1) -----------------

/** The key cut into pieces of 3 and 4 characters, as a model streams it token by token. */
const tokensOf = (key: string) => {
  const out: string[] = [];
  for (let i = 0; i < key.length; ) {
    const n = 3 + (out.length % 2);
    out.push(key.slice(i, i + n));
    i += n;
  }
  return out;
};

/** The review's hostile upstream (p1rev/tools/evil.mjs): `echo-sse-tokens` with BROKEN, and `echo-blocks-n` with GRP:5. */
async function tokensUpstream(): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const key = String(req.headers['x-api-key'] ?? req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const anthropic = req.url!.endsWith('/messages');
      if (text.includes('MODE:echo-sse-tokens')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = (content: string) => res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
        delta('Your key is ');
        for (const token of tokensOf(key)) delta(token);
        // one event that is not JSON: the stream cannot be assembled, and is kept as raw text
        res.write('data: {oops\n\n');
        return void res.end('data: [DONE]\n\n');
      }
      const parts = key.match(/.{1,5}/g)!;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (anthropic) {
        return void res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: parts.map((part) => ({ type: 'text', text: part })), stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }));
      }
      const choices = parts.map((content, index) => ({ index, message: { role: 'assistant', content }, finish_reason: 'stop' }));
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: 'm', choices, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  echoes.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Every string in a value, joined in order: what someone reading the file could put back together. */
const joined = (value: unknown): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? value.map(joined).join('') : value && typeof value === 'object' ? Object.values(value).map(joined).join('') : '';

it('a key quoted back token by token in a stream that cannot be assembled, or in 5-character blocks and choices, cannot be put back together from what is stored (review L-1)', async () => {
  const dir = await tmpDir();
  const upstream = await tokensUpstream();
  const app = await startServer({ dir, port: 0, openaiUpstream: `${upstream}/v1`, anthropicUpstream: upstream, uiDir: FIXTURE_UI_DIR, env: {} });
  echoes.push(() => app.close());
  const asked = (mode: string) => ({ model: 'm', max_tokens: 50, messages: [{ role: 'user', content: `MODE:${mode} hi` }] });
  const openai = { authorization: `Bearer ${PIECES_OPENAI}` };
  await (await post(`${app.url}/openai/v1/chat/completions`, { ...asked('echo-sse-tokens'), stream: true }, openai)).text();
  await (await post(`${app.url}/openai/v1/chat/completions`, asked('echo-blocks-n'), openai)).text();
  await (await post(`${app.url}/anthropic/v1/messages`, asked('echo-blocks-n'), { 'x-api-key': PIECES_ANTHROPIC, 'anthropic-version': '2023-06-01' })).text();

  const api = (path: string) => fetch(app.url + path, { headers: { 'x-depthchart-token': app.token } });
  const ids = await waitFor(async () => {
    const groups: any[] = await readJson(await api('/api/groups'));
    const calls = (await Promise.all(groups.map(async (g) => readJson(await api(`/api/groups/${g.id}/calls`))))).flat();
    return calls.length === 3 ? calls.map((c: any) => c.id as string) : null;
  }, 5000);
  for (const id of ids) {
    const { recording } = await readJson(await api(`/api/calls/${id}`));
    const all = joined(recording.response);
    for (const run of ['APPKEYfake01', '0123456789AB', '6789ABCDEFGH']) expect(all, id).not.toContain(run);
    const onDisk = joined(JSON.parse(await readFile(recordingPath(dir, id), 'utf8')).response);
    for (const run of ['APPKEYfake01', '0123456789AB', '6789ABCDEFGH']) expect(onDisk, id).not.toContain(run);
    if (recording.response.streamed) {
      // the raw text is not kept, and the note says why
      expect(recording.response.text).toBeUndefined();
      expect(recording.note).toContain('raw text was not kept: it may hold a key in pieces');
    }
  }
});

/**
 * Event streams that cannot be assembled, the key in tokens: alternating between JSON events and
 * events that are not JSON; all in events that are not JSON; as JSON scalars (strings, numbers);
 * as JSON that is not an object (arrays); spread across different fields in event order; and in a
 * streamed 400 and 500. (The review's cases, round 2.)
 */
async function mixedEventsUpstream(): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const key = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const tokens = tokensOf(key);
      const json = (content: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;
      const raw = (data: string) => `data: ${data}\n\n`;
      const mode = /MODE:([a-z0-9-]+)/.exec(text)?.[1];
      res.writeHead(mode === 'stream-400' ? 400 : mode === 'stream-500' ? 500 : 200, { 'content-type': 'text/event-stream' });
      if (mode === 'json-and-raw') res.write(tokens.map((token, i) => (i % 2 === 0 ? json(token) : raw(token))).join(''));
      else if (mode === 'raw-only') res.write(tokens.map(raw).join(''));
      else if (mode === 'scalars') res.write(tokens.map((token, i) => raw(i % 3 === 0 && /^\d+$/.test(token) ? token : JSON.stringify(token))).join('') + raw('{oops'));
      else if (mode === 'arrays') res.write(tokens.map((token) => raw(JSON.stringify([token]))).join('') + raw('{oops'));
      else if (mode === 'places') res.write(tokens.map((token, i) => raw(JSON.stringify({ [`f${i}`]: token }))).join('') + raw('{oops'));
      else res.write(tokens.map(json).join(''));
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  echoes.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

it('a stream that cannot be read keeps no raw text: a key in tokens in any arrangement, or in a streamed 4xx or 5xx, never reaches recordings, the API or Keep (review L-1, round 2)', async () => {
  const dir = await tmpDir();
  const upstream = await mixedEventsUpstream();
  const app = await startServer({ dir, port: 0, openaiUpstream: `${upstream}/v1`, anthropicUpstream: upstream, uiDir: FIXTURE_UI_DIR, env: {} });
  echoes.push(() => app.close());
  const modes = ['json-and-raw', 'raw-only', 'scalars', 'arrays', 'places', 'stream-400', 'stream-500'];
  for (const mode of modes) {
    const res = await post(`${app.url}/openai/v1/chat/completions`, { model: 'm', stream: true, messages: [{ role: 'user', content: `MODE:${mode} hi` }] }, { authorization: `Bearer ${PIECES_OPENAI}` });
    await res.text();
  }
  const api = (path: string, init: RequestInit = {}) => fetch(app.url + path, { ...init, headers: { 'x-depthchart-token': app.token } });
  const ids = await waitFor(async () => {
    const groups: any[] = await readJson(await api('/api/groups'));
    const calls = (await Promise.all(groups.map(async (g) => readJson(await api(`/api/groups/${g.id}/calls`))))).flat();
    return calls.length === modes.length ? calls.map((c: any) => c.id as string) : null;
  }, 5000);
  /** What a reader gets by joining up every letter and digit: the tokens, whatever stands between them. */
  const letters = (value: unknown) => JSON.stringify(value).replace(/[^A-Za-z0-9]/g, '');
  const runs = ['APPKEYfake0123', '0123456789ABCD', '6789ABCDEFGHIJ'];
  for (const id of ids) {
    const served = await readJson(await api(`/api/calls/${id}`));
    expect(served.recording.response.text, id).toBeUndefined();
    expect(served.recording.note, id).toContain('raw text was not kept: it may hold a key in pieces');
    expect(served.recording.note, id).toMatch(/\(status \d{3}, \d+ events?\)/);
    for (const run of runs) expect(letters(served), id).not.toContain(run);
  }
  for (const run of runs) expect(letters(await everything(join(dir, '.depthchart')))).not.toContain(run);
  for (const id of ids) expect((await api(`/api/calls/${id}/keep`, { method: 'POST' })).status).toBe(200);
  for (const run of runs) expect(letters(await everything(join(dir, 'depthchart', 'cases')))).not.toContain(run);
});

it('a gateway’s own credential header quoted back is not written (review L-3)', async () => {
  const gatewayHeaders = {
    'helicone-auth': 'Bearer sk-helicone-abcdef123456',
    'cf-aig-authorization': 'Bearer cfaig-token-123456789',
    'x-portkey-api-key': 'pk-1234567890abcdef',
    'openai-organization': 'org-ABCDEFGH12345678',
  };
  // a gateway that quotes the headers it was sent back in its answer
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const quoted = Object.keys(gatewayHeaders).map((name) => `${name}=${String(req.headers[name])}`).join(' ');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: `You sent ${quoted}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  echoes.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const dir = await tmpDir();
  const upstream = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await startServer({ dir, port: 0, openaiUpstream: `${upstream}/v1`, anthropicUpstream: upstream, uiDir: FIXTURE_UI_DIR, env: {} });
  echoes.push(() => app.close());
  const res = await post(`${app.url}/openai/v1/chat/completions`, { model: 'm', messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${APP_KEY}`, ...gatewayHeaders });
  expect(await res.text()).toContain('pk-1234567890abcdef');
  await waitFor(async () => (await everything(join(dir, '.depthchart', 'recordings'))).includes('You sent'));
  const onDisk = await everything(join(dir, '.depthchart'));
  expect(onDisk).toContain('REDACTED');
  for (const value of ['sk-helicone-abcdef123456', 'cfaig-token-123456789', 'pk-1234567890abcdef', 'org-ABCDEFGH12345678']) expect(onDisk).not.toContain(value);
});

it('keeps a prompt and a 5,000-line answer as they are when an app sends OpenRouter’s and Helicone’s plain headers (round 3, N-2)', async () => {
  const answerText = Array.from(
    { length: 5000 },
    (_, i) => `${i}. The Customer Support Assistant for our production store at https://www.mysite.example says: see https://docs.python.org/3/library/ for help.`,
  ).join('\n');
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: answerText }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  echoes.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const dir = await tmpDir();
  const upstream = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await startServer({ dir, port: 0, openaiUpstream: `${upstream}/v1`, anthropicUpstream: upstream, uiDir: FIXTURE_UI_DIR, env: {} });
  echoes.push(() => app.close());
  const system = 'You are the Customer Support Assistant for our production store at https://www.mysite.example. Point people to https://docs.python.org/3/ when they ask about Python.';
  const body = { model: 'm', messages: [{ role: 'system', content: system }, { role: 'user', content: 'Where are the docs?' }] };
  const headers = {
    authorization: `Bearer ${APP_KEY}`,
    'HTTP-Referer': 'https://www.mysite.example',
    'X-Title': 'Customer Support Assistant',
    'Helicone-Property-Environment': 'production',
  };
  // read whole, as an app reads it: a proxy passes a large answer on only as fast as the app takes it, and records it once it has (an answer nobody reads fills a socket's buffer, which on Windows is small enough to stall this one)
  const answered = await post(`${app.url}/openai/v1/chat/completions`, body, headers);
  expect(answered.status).toBe(200);
  await answered.text();
  await waitFor(async () => (await everything(join(dir, '.depthchart', 'recordings'))).includes('Customer Support'), 5000);
  const files = await readdir(join(dir, '.depthchart', 'recordings'), { recursive: true });
  const file = files.find((name) => name.endsWith('.json'))!;
  const recording = JSON.parse(await readFile(join(dir, '.depthchart', 'recordings', file), 'utf8'));
  expect(recording.request.body).toEqual(body);
  expect(recording.response.body.choices[0].message.content).toBe(answerText);
  expect(recording.note).toBeUndefined();
});

it('keeps a prompt that says what Helicone’s session headers, an API version and an idempotency key say, word for word (integration re-check of N-2)', async () => {
  const prompt = 'Customer Support Chat for /support/billing as of 2024-10-21. Handle retry-of-order-1234 carefully.';
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      // the answer says it back
      res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: `Noted: ${prompt}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  echoes.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const dir = await tmpDir();
  const upstream = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await startServer({ dir, port: 0, openaiUpstream: `${upstream}/v1`, anthropicUpstream: upstream, uiDir: FIXTURE_UI_DIR, env: {} });
  echoes.push(() => app.close());
  const body = { model: 'm', messages: [{ role: 'user', content: prompt }] };
  const headers = {
    authorization: `Bearer ${APP_KEY}`,
    'Helicone-Session-Name': 'Customer Support Chat',
    'Helicone-Session-Path': '/support/billing',
    'X-Api-Version': '2024-10-21',
    'Idempotency-Key': 'retry-of-order-1234',
  };
  expect((await post(`${app.url}/openai/v1/chat/completions`, body, headers)).status).toBe(200);
  await waitFor(async () => (await everything(join(dir, '.depthchart', 'recordings'))).includes('Noted'), 5000);
  const files = await readdir(join(dir, '.depthchart', 'recordings'), { recursive: true });
  const file = files.find((name) => name.endsWith('.json'))!;
  const recording = JSON.parse(await readFile(join(dir, '.depthchart', 'recordings', file), 'utf8'));
  expect(recording.request.body).toEqual(body);
  expect(recording.response.body.choices[0].message.content).toBe(`Noted: ${prompt}`);

  // a random idempotency key is a secret by its value, wherever it is quoted
  const random = '3f2a6c1e-9b7d-4e21-8a5f-0c6d2b9e1a74';
  const quoted = { model: 'm', messages: [{ role: 'user', content: `Retry ${random} once.` }] };
  expect((await post(`${app.url}/openai/v1/chat/completions`, quoted, { authorization: `Bearer ${APP_KEY}`, 'Idempotency-Key': random })).status).toBe(200);
  const stored = await waitFor(async () => {
    const all = await everything(join(dir, '.depthchart', 'recordings'));
    return all.includes('Retry REDACTED once.') ? all : null;
  }, 5000);
  expect(stored).not.toContain(random);
});
