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
  // an older build wrote them before this version first ran and made its key: adopted as this machine's own
  process.env.XDG_CONFIG_HOME = await tmpDir();

  const s = await stack({ OPENAI_API_KEY: SHARED_KEY }, dir);
  // the app sends its key through this server, so the server knows it for this session
  expect((await post(`${s.openaiUrl}/chat/completions`, { model: 'fake-small', messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${APP_KEY}` })).status).toBe(200);
  await waitFor(async () => (await callIds(s)).length === 3);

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
