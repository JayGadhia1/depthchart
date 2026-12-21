// Where an app's SDK sends its calls, as each library builds the path from the base URL it is
// given, and what Depth Chart forwards and records for each (test B C1 and M1, test D #5).
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { generateText } from 'ai';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../../src/server/server.js';
import { startFakeProvider } from '../fakes/provider.js';
import { FIXTURE_UI_DIR, post, rawRequest, readJson, startStack, tmpDir, waitFor, type Stack } from '../helpers.js';

let s: Stack;
beforeEach(async () => {
  s = await startStack();
});
afterEach(async () => {
  await s.close();
});

const anthropicBody = { model: 'fake-claude', max_tokens: 50, system: 'Route test.', messages: [{ role: 'user', content: 'Hi' }] };
const get = async (path: string) => readJson(await s.api(path));

/** The recordings the app has made, once there are `count`, oldest first. */
async function recordings(count: number): Promise<any[]> {
  const ids = await waitFor(async () => {
    const groups: any[] = await get('/api/groups');
    const calls = (await Promise.all(groups.map((group) => get(`/api/groups/${group.id}/calls`)))).flat();
    return calls.length === count ? calls.map((call: any) => call.id as string).sort() : null;
  });
  return Promise.all(ids.map(async (id) => (await get(`/api/calls/${id}`)).recording));
}

it('records the AI SDK Anthropic provider at the documented ANTHROPIC_BASE_URL, forwarding it to /v1/messages (C1)', async () => {
  // @ai-sdk/anthropic takes any base other than Anthropic's own as ending in /v1, and appends /messages
  const anthropic = createAnthropic({ baseURL: s.anthropicUrl, apiKey: 'sk-ant-made-up-route-key-0123456789' });
  const result = await generateText({ model: anthropic('fake-claude'), system: 'Route test.', prompt: 'Hi', maxRetries: 0 });
  expect(result.text).not.toBe('');
  expect(s.fake.seen.at(-1)!.url).toBe('/v1/messages');
  const [rec] = await recordings(1);
  expect(rec).toMatchObject({ provider: 'anthropic', kind: 'anthropic.messages', path: '/v1/messages' });
});

it('takes the official SDKs pointed at …/anthropic/v1, which send /v1/v1/messages, to /v1/messages', async () => {
  const res = await post(`${s.anthropicUrl}/v1/v1/messages`, anthropicBody, { 'x-api-key': 'sk-ant-made-up-route-key-0123456789', 'anthropic-version': '2023-06-01' });
  expect(res.status).toBe(200);
  expect(s.fake.seen.at(-1)!.url).toBe('/v1/messages');
  const [rec] = await recordings(1);
  expect(rec).toMatchObject({ kind: 'anthropic.messages', path: '/v1/messages' });
});

it('keeps forwarding the rest of the Anthropic API with or without /v1 (models, token counting)', async () => {
  await rawRequest('GET', s.app.url, { path: '/anthropic/v1/models', headers: { host: `127.0.0.1:${s.app.port}` } });
  expect(s.fake.seen.at(-1)!.url).toBe('/v1/models');
  await rawRequest('POST', s.app.url, { path: '/anthropic/messages/count_tokens', headers: { host: `127.0.0.1:${s.app.port}` }, body: anthropicBody });
  expect(s.fake.seen.at(-1)!.url).toBe('/v1/messages/count_tokens');
});

it('records the OpenAI SDKs at …/openai without /v1, as at …/openai/v1', async () => {
  const openai = createOpenAI({ baseURL: `${s.app.url}/openai`, apiKey: 'sk-made-up-route-key-0123456789' });
  await generateText({ model: openai.chat('fake-small'), prompt: 'Chat without v1', maxRetries: 0 });
  expect(s.fake.seen.at(-1)!.url).toBe('/v1/chat/completions');
  await generateText({ model: openai('fake-small'), prompt: 'Responses without v1', maxRetries: 0 });
  expect(s.fake.seen.at(-1)!.url).toBe('/v1/responses');
  const recs = await recordings(2);
  expect(recs.map((rec) => [rec.kind, rec.path])).toEqual([
    ['openai.chat', '/chat/completions'],
    ['openai.responses', '/responses'],
  ]);
});

/** Depth Chart's own answer to a path it does not forward: a JSON error that says what to set. */
async function expectHint(method: string, path: string, body?: unknown): Promise<string> {
  const res = await rawRequest(method, s.app.url, { path, headers: { host: `127.0.0.1:${s.app.port}`, authorization: 'Bearer k' }, body });
  expect(res.status, `${method} ${path}`).toBe(404);
  expect(res.headers['content-type'], path).toMatch(/^application\/json/);
  const parsed = JSON.parse(res.body.toString());
  expect(parsed.error.type, path).toBe('depthchart_unknown_path');
  expect(parsed.error.message, path).toContain(`OPENAI_BASE_URL=${s.app.url}/openai/v1`);
  expect(parsed.error.message, path).toContain(`ANTHROPIC_BASE_URL=${s.app.url}/anthropic`);
  return parsed.error.message;
}

it('answers a path under /openai or /anthropic that names nothing with a JSON error saying what to set, and forwards nothing', async () => {
  const before = s.fake.seen.length;
  for (const path of ['/openai', '/openai/', '/openai/v1', '/openai/v1/', '/anthropic', '/anthropic/', '/anthropic/v1', '/anthropic/v1/', '/anthropic/v1/v1']) {
    await expectHint('POST', path, anthropicBody);
    await expectHint('GET', path);
  }
  expect(s.fake.seen.length).toBe(before);
});

it('answers an SDK pointed at the bare address with a 404 that says what to set, not an empty 405 (M1)', async () => {
  const before = s.fake.seen.length;
  for (const path of ['/v1/chat/completions', '/chat/completions', '/v1/messages', '/responses', '/foo/bar', '/']) {
    await expectHint('POST', path, anthropicBody);
  }
  await expectHint('GET', '/v1/models');
  await expectHint('GET', '/v1');
  // a HEAD answer has no body: the status says it
  expect((await rawRequest('HEAD', s.app.url, { path: '/v1/models', headers: { host: `127.0.0.1:${s.app.port}` } })).status).toBe(404);
  expect(s.fake.seen.length).toBe(before);
  // the page is still the page
  const page = await fetch(`${s.app.url}/group/whatever`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('<title>fixture</title>');
});

it('never repeats a query string in the hint, which can carry a key', async () => {
  const message = await expectHint('POST', '/v1/chat/completions?api_key=sk-made-up-query-secret-0123456789', anthropicBody);
  expect(message).not.toContain('sk-made-up-query-secret');
  expect(message).not.toContain('?');
});

it('takes an Anthropic upstream given with /v1 as the API root, so nothing goes to /v1/v1', async () => {
  const fake = await startFakeProvider();
  let app: RunningServer | undefined;
  try {
    app = await startServer({
      dir: await tmpDir(),
      port: 0,
      openaiUpstream: fake.openaiBase,
      anthropicUpstream: `${fake.anthropicBase}/v1/`,
      uiDir: FIXTURE_UI_DIR,
      env: {},
    });
    const res = await post(`${app.url}/anthropic/v1/messages`, anthropicBody, { 'x-api-key': 'sk-ant-made-up-route-key-0123456789' });
    expect(res.status).toBe(200);
    expect(fake.seen.at(-1)!.url).toBe('/v1/messages');
    const state = await readJson(await fetch(`${app.url}/api/state`, { headers: { 'x-depthchart-token': app.token } }));
    expect(state.upstreams.anthropic).toBe(fake.anthropicBase);
  } finally {
    await app?.close();
    await fake.close();
  }
});
