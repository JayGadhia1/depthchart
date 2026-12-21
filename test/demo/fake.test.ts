import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFakeProvider as startShippedFake } from '../../src/demo/fake.js';
import { chat, closedPort, post, rawRequest, readJson } from '../helpers.js';
import { FAKE_MARK, fakeAnswer, fakeNonStreamBody, startFakeProvider, type FakeProvider } from '../fakes.js';

let fake: FakeProvider;
beforeAll(async () => {
  fake = await startFakeProvider();
});
afterAll(async () => {
  await fake.close();
});

it('answers a non-streamed chat completion deterministically', async () => {
  const res = await post(`${fake.openaiBase}/chat/completions`, chat, { authorization: 'Bearer k' });
  expect(res.status).toBe(200);
  const json = await readJson(res);
  expect(json.choices[0].message.content).toBe('Fake answer from fake-small to: Hello there');
  expect(json).toEqual(fakeNonStreamBody(chat, 'openai.chat'));
});

it('rejects a request with no credentials', async () => {
  expect((await post(`${fake.openaiBase}/chat/completions`, chat, {})).status).toBe(401);
  expect((await post(`${fake.anthropicBase}/v1/messages`, chat, {})).status).toBe(401);
});

it('accepts an Anthropic key as x-api-key or as a Bearer token', async () => {
  const body = { ...chat, max_tokens: 50 };
  expect((await post(`${fake.anthropicBase}/v1/messages`, body, { 'x-api-key': 'k' })).status).toBe(200);
  expect((await post(`${fake.anthropicBase}/v1/messages`, body, { authorization: 'Bearer k' })).status).toBe(200);
});

it('streams chat chunks ending in [DONE], with usage only when asked', async () => {
  const plain = await (
    await post(`${fake.openaiBase}/chat/completions`, { ...chat, stream: true }, { authorization: 'Bearer k' })
  ).text();
  expect(plain.trimEnd().endsWith('data: [DONE]')).toBe(true);
  expect(plain).not.toContain('"usage"');
  const asked = await (
    await post(
      `${fake.openaiBase}/chat/completions`,
      { ...chat, stream: true, stream_options: { include_usage: true } },
      { authorization: 'Bearer k' },
    )
  ).text();
  expect(asked).toContain('"prompt_tokens"');
});

it('streams Anthropic events in the documented order', async () => {
  const text = await (
    await post(`${fake.anthropicBase}/v1/messages`, { ...chat, stream: true, max_tokens: 100 }, { 'x-api-key': 'k' })
  ).text();
  const names = [...text.matchAll(/^event: (.+)$/gm)].map((m) => m[1]);
  expect(names[0]).toBe('message_start');
  expect(names.at(-2)).toBe('message_delta');
  expect(names.at(-1)).toBe('message_stop');
});

it('calls the first tool when tools are present', () => {
  const body = { ...chat, tools: [{ type: 'function', function: { name: 'lookup_order' } }] };
  expect(fakeAnswer(body, 'openai.chat').toolCall).toEqual({
    name: 'lookup_order',
    arguments: { query: 'Hello there' },
  });
});

it('answers with text despite tools when the model says ignore-tools', () => {
  const body = { ...chat, model: 'ignore-tools', tools: [{ type: 'function', function: { name: 'lookup_order' } }] };
  expect(fakeAnswer(body, 'openai.chat')).toEqual({ text: 'Fake answer from ignore-tools to: Hello there' });
  const gemini = { model: 'ignore-tools', contents: [{ role: 'user', parts: [{ text: 'Hi' }] }], tools: [{ functionDeclarations: [{ name: 'f' }] }] };
  expect(fakeAnswer(gemini, 'google.generateContent')).toEqual({ text: 'Fake answer from ignore-tools to: Hi' });
});

it('obeys the model switches', async () => {
  const run = (model: string) =>
    post(`${fake.openaiBase}/chat/completions`, { ...chat, model }, { authorization: 'Bearer k' });
  expect((await run('fail-500')).status).toBe(500);
  const limited = await run('fail-429');
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('1');
  const html = await run('html');
  expect(html.status).toBe(502);
  expect(await html.text()).toBe('<html>bad gateway</html>');
  const big = await readJson(await run('big'));
  expect(big.choices[0].message.content.length).toBe(300000);
});

it('fails only the first request for a flaky model, each model name on its own', async () => {
  const run = (model: string) =>
    post(`${fake.openaiBase}/chat/completions`, { ...chat, model }, { authorization: 'Bearer k' });
  const first = await run('flaky-429-a');
  expect(first.status).toBe(429);
  expect(first.headers.get('retry-after')).toBe('1');
  expect((await run('flaky-429-a')).status).toBe(200);
  expect((await run('flaky-429-a')).status).toBe(200);
  expect((await run('flaky-503-a')).status).toBe(503);
  expect((await run('flaky-503-a')).status).toBe(200);
});

it('echoes the credential it was given in a 401 for leak-key, as a careless provider might', async () => {
  const res = await post(`${fake.openaiBase}/chat/completions`, { ...chat, model: 'leak-key' }, { authorization: 'Bearer sk-secret' });
  expect(res.status).toBe(401);
  expect((await readJson(res)).error.message).toContain('Bearer sk-secret');
  const google = await post(`${fake.googleBase}/models/leak-key:generateContent`, { contents: [] }, { 'x-goog-api-key': 'g-secret' });
  expect((await readJson(google)).error.message).toContain('g-secret');
});

it('never answers a hang model, until the client gives up', async () => {
  const controller = new AbortController();
  const pending = fetch(`${fake.openaiBase}/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
    body: JSON.stringify({ ...chat, model: 'hang' }),
    signal: controller.signal,
  });
  const outcome = await Promise.race([pending.then(() => 'answered'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 100))]);
  expect(outcome).toBe('waiting');
  controller.abort();
  await expect(pending).rejects.toThrow();
});

describe('the Google route', () => {
  const gemini = {
    systemInstruction: { parts: [{ text: 'Be brief.' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Earlier question' }] },
      { role: 'model', parts: [{ text: 'Earlier answer' }] },
      { role: 'user', parts: [{ text: 'Hello there' }] },
    ],
  };
  const generate = (model: string, body: unknown, headers: Record<string, string> = { 'x-goog-api-key': 'k' }) =>
    post(`${fake.googleBase}/models/${model}:generateContent`, body, headers);

  it('answers with the canned text for the model in the path, and counts tokens', async () => {
    const res = await generate('fake-small', gemini);
    expect(res.status).toBe(200);
    const json = await readJson(res);
    expect(json.candidates).toEqual([
      {
        content: { role: 'model', parts: [{ text: 'Fake answer from fake-small to: Hello there' }] },
        finishReason: 'STOP',
        index: 0,
      },
    ]);
    const usage = json.usageMetadata;
    expect(usage.promptTokenCount).toBeGreaterThan(0);
    expect(usage.candidatesTokenCount).toBeGreaterThan(0);
    expect(usage.totalTokenCount).toBe(usage.promptTokenCount + usage.candidatesTokenCount);
  });

  it('wants the key in x-goog-api-key', async () => {
    expect((await generate('fake-small', gemini, {})).status).toBe(401);
    expect((await generate('fake-small', gemini, { authorization: 'Bearer k' })).status).toBe(401);
  });

  it('calls the first declared function when tools declare any', async () => {
    const tools = [{ functionDeclarations: [{ name: 'lookup_order', parameters: { type: 'object' } }] }];
    const json = await readJson(await generate('fake-small', { ...gemini, tools }));
    expect(json.candidates[0].content.parts).toEqual([
      { functionCall: { name: 'lookup_order', args: { query: 'Hello there' } } },
    ]);
    expect(json.candidates[0].finishReason).toBe('STOP');
    const noFunctions = await readJson(await generate('fake-small', { ...gemini, tools: [{ functionDeclarations: [] }] }));
    expect(noFunctions.candidates[0].content.parts[0].text).toContain('Fake answer');
  });

  it('answers JSON when JSON output is asked for', async () => {
    const json = await readJson(
      await generate('fake-small', { ...gemini, generationConfig: { responseMimeType: 'application/json' } }),
    );
    expect(JSON.parse(json.candidates[0].content.parts[0].text)).toEqual({ ok: true, echo: 'Hello there' });
  });

  it('obeys the model switches, with errors in Google’s shape', async () => {
    const failed = await generate('fail-500', gemini);
    expect(failed.status).toBe(500);
    expect((await readJson(failed)).error).toMatchObject({ code: 500, status: 'INTERNAL' });
    const limited = await generate('fail-429', gemini);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('1');
    expect((await readJson(limited)).error).toMatchObject({ code: 429, status: 'RESOURCE_EXHAUSTED' });
    // a connection cut part way through the answer
    await expect(generate('drop', gemini).then((res) => res.json())).rejects.toThrow();
  });

  it('has no other Google routes', async () => {
    expect((await post(`${fake.googleBase}/models/fake-small:streamGenerateContent`, gemini, { 'x-goog-api-key': 'k' })).status).toBe(404);
    expect((await post(`${fake.url}/v1/models/fake-small:generateContent`, gemini, { 'x-goog-api-key': 'k' })).status).toBe(404);
  });
});

it('records what it saw', async () => {
  await post(`${fake.openaiBase}/chat/completions`, chat, { authorization: 'Bearer k' });
  expect(fake.seen.at(-1)!.headers.authorization).toBe('Bearer k');
  expect(JSON.parse(fake.seen.at(-1)!.body.toString())).toEqual(chat);
});

// ---- the demo's models: each changes the normal answer in one way a replay can show

describe('the demo models', () => {
  const asJson = { response_format: { type: 'json_object' } };
  const tools = [{ type: 'function', function: { name: 'lookup_order' } }];
  const text = (model: string, extra: Record<string, unknown> = {}, kind: 'openai.chat' | 'anthropic.messages' = 'openai.chat') =>
    fakeAnswer({ ...chat, model, ...extra }, kind).text;
  const send = (model: string) => post(`${fake.openaiBase}/chat/completions`, { ...chat, model }, { authorization: 'Bearer k' });

  it('fake-terse keeps the first six words of the normal answer', () => {
    expect(text('fake-terse')).toBe('Fake answer from fake-terse to: Hello');
    // a JSON answer of six words or fewer is left whole
    expect(text('fake-terse', asJson)).toBe('{"ok":true,"echo":"Hello there"}');
  });

  it('fake-wordy gives the normal answer three times', () => {
    const once = 'Fake answer from fake-wordy to: Hello there';
    expect(text('fake-wordy')).toBe(`${once} ${once} ${once}`);
  });

  it('fake-json-broken drops the last character of an answer that was asked to be JSON, and only then', () => {
    const broken = text('fake-json-broken', asJson)!;
    expect(broken).toBe('{"ok":true,"echo":"Hello there"');
    expect(() => JSON.parse(broken)).toThrow();
    expect(text('fake-json-broken')).toBe('Fake answer from fake-json-broken to: Hello there');
    const gemini = {
      model: 'fake-json-broken',
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      generationConfig: { responseMimeType: 'application/json' },
    };
    expect(fakeAnswer(gemini, 'google.generateContent').text).toBe('{"ok":true,"echo":"Hi"');
  });

  it('fake-other-tool calls a tool named other_tool when there are tools, and answers in words when there are none', () => {
    expect(fakeAnswer({ ...chat, model: 'fake-other-tool', tools }, 'openai.chat').toolCall).toEqual({
      name: 'other_tool',
      arguments: { query: 'Hello there' },
    });
    expect(text('fake-other-tool')).toBe('Fake answer from fake-other-tool to: Hello there');
  });

  it('fake-other-tool does the same in the Anthropic, Google and Responses formats', () => {
    const other = { name: 'other_tool', arguments: { query: 'Hi' } };
    const anthropic = { model: 'fake-other-tool', max_tokens: 50, messages: [{ role: 'user', content: 'Hi' }], tools: [{ name: 'lookup_order', input_schema: { type: 'object' } }] };
    expect(fakeAnswer(anthropic, 'anthropic.messages').toolCall).toEqual(other);
    const gemini = { model: 'fake-other-tool', contents: [{ role: 'user', parts: [{ text: 'Hi' }] }], tools: [{ functionDeclarations: [{ name: 'lookup_order' }] }] };
    expect(fakeAnswer(gemini, 'google.generateContent').toolCall).toEqual(other);
    const responses = { model: 'fake-other-tool', input: 'Hi', tools: [{ type: 'function', name: 'lookup_order' }] };
    expect(fakeAnswer(responses, 'openai.responses').toolCall).toEqual(other);
    // and in the body a client reads
    const body: any = fakeNonStreamBody(anthropic, 'anthropic.messages');
    expect(body.content[0]).toMatchObject({ type: 'tool_use', name: 'other_tool' });
  });

  it('fake-json-broken breaks JSON in the Responses format, and leaves Anthropic, which has no JSON mode here, alone', () => {
    const responses = { model: 'fake-json-broken', input: 'Hi', text: { format: { type: 'json_object' } } };
    expect(fakeAnswer(responses, 'openai.responses').text).toBe('{"ok":true,"echo":"Hi"');
    const anthropic = { model: 'fake-json-broken', max_tokens: 50, messages: [{ role: 'user', content: 'Hi' }], response_format: { type: 'json_object' } };
    expect(fakeAnswer(anthropic, 'anthropic.messages').text).toBe('Fake answer from fake-json-broken to: Hi');
  });

  it('fake-terse and fake-wordy work in the Anthropic format too, streamed or not', () => {
    const ask = (model: string) => ({ model, max_tokens: 50, messages: [{ role: 'user', content: 'Where is my order today?' }] });
    expect(fakeAnswer(ask('fake-terse'), 'anthropic.messages').text).toBe('Fake answer from fake-terse to: Where');
    const once = 'Fake answer from fake-wordy to: Where is my order today?';
    const wordy: any = fakeNonStreamBody(ask('fake-wordy'), 'anthropic.messages');
    expect(wordy.content[0].text).toBe(`${once} ${once} ${once}`);
  });

  it('a model name can carry several of them', () => {
    const terse = 'Fake answer from fake-terse-wordy to: Hello';
    expect(text('fake-terse-wordy')).toBe(`${terse} ${terse} ${terse}`);
    expect(text('fake-json-broken-terse', asJson)).toBe('{"ok":true,"echo":"Hello there"');
    // only a name that starts with fake- is read this way
    expect(text('terse')).toBe('Fake answer from terse to: Hello there');
  });

  it('fake-slow takes about 300 ms longer to answer than the same request to fake-small', async () => {
    const timed = async (model: string) => {
      const started = performance.now();
      expect((await send(model)).status).toBe(200);
      return performance.now() - started;
    };
    // the fastest of three, so a busy machine's pauses count against neither
    const best = async (model: string) => Math.min(await timed(model), await timed(model), await timed(model));
    const small = await best('fake-small');
    for (const model of ['fake-slow', 'fake-terse-slow']) {
      const slow = await best(model);
      // Never under its 300 ms: a busy machine can only add to a time, so this bound is exact.
      // It is all extra, since fake-small answers at once here (test/demo.test.ts checks that).
      // Taking fake-small's time from it instead would fail whenever fake-small alone was slowed.
      expect(slow, model).toBeGreaterThanOrEqual(295);
      // and not far over: a loose ceiling on the difference, both measured on the same machine
      expect(slow - small, model).toBeLessThan(1_500);
    }
  });

  it('fake-flaky answers every third request to a provider and model with a 500, and never fails one call twice', async () => {
    const auth = { authorization: 'Bearer k', 'x-api-key': 'k' };
    const ask = (model: string, n: number) => post(`${fake.openaiBase}/chat/completions`, { ...chat, model, messages: [{ role: 'user', content: `Question ${n}` }] }, auth);
    const askAnthropic = (model: string, n: number) =>
      post(`${fake.anthropicBase}/v1/messages`, { model, max_tokens: 50, messages: [{ role: 'user', content: `Question ${n}` }] }, auth);
    const statuses = async (send: (n: number) => Promise<Response>, calls: number[]) => {
      const out: number[] = [];
      for (const n of calls) out.push((await send(n)).status);
      return out;
    };
    expect(await statuses((n) => ask('fake-flaky', n), [1, 2, 3, 4, 5, 6])).toEqual([200, 200, 500, 200, 200, 500]);
    // each call fails at most once: sent again, call 3 and call 6 are answered, whatever the count
    expect(await statuses((n) => ask('fake-flaky', n), [3, 6, 3])).toEqual([200, 200, 200]);
    // Anthropic's requests to a model of the same name are counted on their own
    expect(await statuses((n) => askAnthropic('fake-flaky', n), [1, 2, 3])).toEqual([200, 200, 500]);
    expect(await statuses((n) => ask('fake-flaky-terse', n), [1, 2, 3])).toEqual([200, 200, 500]);
    const failed = await ask('fake-flaky-wordy', 1).then(() => ask('fake-flaky-wordy', 2)).then(() => ask('fake-flaky-wordy', 3));
    expect((await readJson(failed)).error.message).toBe('fake flaky failure');
  });

  it('fake-flaky lets every call through within three attempts, however many are sent at once', async () => {
    const auth = { authorization: 'Bearer k', 'x-api-key': 'k' };
    const attempt = (provider: 'openai' | 'anthropic', n: number) =>
      provider === 'openai'
        ? post(`${fake.openaiBase}/chat/completions`, { ...chat, model: 'fake-flaky-many', messages: [{ role: 'user', content: `Many ${n}` }] }, auth)
        : post(`${fake.anthropicBase}/v1/messages`, { model: 'fake-flaky-many', max_tokens: 50, messages: [{ role: 'user', content: `Many ${n}` }] }, auth);
    const call = async (provider: 'openai' | 'anthropic', n: number) => {
      for (let tries = 0; tries < 3; tries += 1) if ((await attempt(provider, n)).status === 200) return true;
      return false;
    };
    const calls = Array.from({ length: 60 }, (_, n) => call(n % 2 === 0 ? 'openai' : 'anthropic', n));
    expect((await Promise.all(calls)).every(Boolean)).toBe(true);
  });
});

it('marks every answer as the fake provider’s, so a script can tell it from a real one', async () => {
  const listed = await fetch(`${fake.url}/v1/models`);
  expect(listed.headers.get(FAKE_MARK)).toBe('1');
  expect((await post(`${fake.openaiBase}/chat/completions`, chat, { authorization: 'Bearer k' })).headers.get(FAKE_MARK)).toBe('1');
  expect((await post(`${fake.openaiBase}/chat/completions`, { ...chat, stream: true }, { authorization: 'Bearer k' })).headers.get(FAKE_MARK)).toBe('1');
  expect((await post(`${fake.openaiBase}/chat/completions`, chat, {})).headers.get(FAKE_MARK)).toBe('1');
});

it('listens on the port it is given, so the demo can write its address down', async () => {
  const port = await closedPort();
  const fixed = await startFakeProvider({ port });
  try {
    expect(fixed.url).toBe(`http://127.0.0.1:${port}`);
    expect(fixed.googleBase).toBe(`http://127.0.0.1:${port}/v1beta`);
    expect((await post(`${fixed.openaiBase}/chat/completions`, chat, { authorization: 'Bearer k' })).status).toBe(200);
  } finally {
    await fixed.close();
  }
});

it('keeps no request, and so no key, when told not to, as depthchart demo runs it', async () => {
  const forgetful = await startFakeProvider({ remember: false });
  try {
    const key = 'fake-key-that-must-not-be-kept-anywhere';
    expect((await post(`${forgetful.openaiBase}/chat/completions`, chat, { authorization: `Bearer ${key}` })).status).toBe(200);
    const message = { model: 'fake-small', max_tokens: 9, messages: [{ role: 'user', content: 'Hi' }] };
    expect((await post(`${forgetful.anthropicBase}/v1/messages`, message, { 'x-api-key': key })).status).toBe(200);
    expect(forgetful.seen).toEqual([]);
  } finally {
    await forgetful.close();
  }
});

it('listens on 127.0.0.1 only, never on every address', async () => {
  const src = await readFile('src/demo/fake.ts', 'utf8');
  expect(src.match(/\.listen\(/g)).toHaveLength(1);
  expect(src).toContain("server.listen(opts.port ?? 0, '127.0.0.1', resolve)");
  expect(new URL(fake.url).hostname).toBe('127.0.0.1');
});

// ---- the copy depthchart demo ships: the demo's models alone, and nothing a test asks for by name

describe('as the demo runs it', () => {
  let shipped: FakeProvider;
  beforeAll(async () => {
    shipped = await startShippedFake({ maxBodyBytes: 4096 });
  });
  afterAll(async () => {
    await shipped.close();
  });
  const ask = (model: string) => post(`${shipped.openaiBase}/chat/completions`, { ...chat, model }, { authorization: 'Bearer k' });

  it('answers the demo’s models, alone or combined, and any other model with a 404 the SDKs show', async () => {
    for (const model of ['fake-small', 'fake-terse', 'fake-json-broken', 'fake-other-tool', 'fake-terse-slow', 'fake-flaky-wordy']) expect((await ask(model)).status, model).toBe(200);
    for (const model of ['gpt-5', 'claude-opus-5-5', 'fake-hang', 'fake-leak-key', 'fake-leak-key-ok', 'fake-vanish', 'fake-drop', 'fake-html', 'fake-fail-500', 'fake-flaky-429', 'fake-gzip', 'fake-big', 'fake-small-misdirected', 'fake-']) {
      const res = await ask(model);
      expect(res.status, model).toBe(404);
      expect(await readJson(res), model).toEqual({ error: { message: `The Depth Chart demo's fake provider has no model named ${model}.`, type: 'not_found_error' } });
    }
    const anthropic = await post(`${shipped.anthropicBase}/v1/messages`, { model: 'claude-haiku-5-5', max_tokens: 9, messages: [{ role: 'user', content: 'Hi' }] }, { 'x-api-key': 'k' });
    expect(anthropic.status).toBe(404);
    const google = await post(`${shipped.googleBase}/models/gemini-3:generateContent`, { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }, { 'x-goog-api-key': 'k' });
    expect(google.status).toBe(404);
  });

  it('refuses a body over its limit with 413, and keeps none of it', async () => {
    const res = await post(`${shipped.openaiBase}/chat/completions`, { ...chat, padding: 'x'.repeat(8192) }, { authorization: 'Bearer k' }).catch((err: Error) => err);
    // a client may see the 413, or the connection end while it is still sending
    if (res instanceof Response) expect(res.status).toBe(413);
    else expect(res).toBeInstanceOf(Error);
    expect((await ask('fake-small')).status).toBe(200);
    expect(await readFile('src/demo/fake.ts', 'utf8')).toContain('export const MAX_BODY_BYTES = 25 * 1024 * 1024;');
  });

  it('answers only requests addressed to 127.0.0.1 or localhost at its port, and never a web page’s', async () => {
    const port = new URL(shipped.url).port;
    const body = { ...chat, model: 'fake-small' };
    expect((await rawRequest('POST', `${shipped.openaiBase}/chat/completions`, { headers: { host: 'evil.example', authorization: 'Bearer k' }, body })).status).toBe(403);
    expect((await rawRequest('POST', `${shipped.openaiBase}/chat/completions`, { headers: { host: `127.0.0.1:${port}`, authorization: 'Bearer k' }, body })).status).toBe(200);
    expect((await rawRequest('POST', `${shipped.openaiBase}/chat/completions`, { headers: { host: `localhost:${port}`, authorization: 'Bearer k' }, body })).status).toBe(200);
    for (const browser of [{ origin: 'http://evil.example' }, { 'sec-fetch-site': 'cross-site' }] as Array<Record<string, string>>) {
      expect((await rawRequest('POST', `${shipped.openaiBase}/chat/completions`, { headers: { ...browser, authorization: 'Bearer k' }, body })).status).toBe(403);
    }
  });
});
