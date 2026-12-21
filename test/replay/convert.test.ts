import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { APICallError } from 'ai';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fetchOnlyTo, sendConverted, toNeutral, usageFrom, type Neutral } from '../../src/replay/convert.js';
import { makeTarget, type TargetProvider } from '../../src/replay/types.js';
import type { EndpointKind, Recording } from '../../src/shared/types.js';
import { fakeNonStreamBody, startFakeProvider, type FakeKind, type FakeProvider } from '../fakes/provider.js';

const KEY = 'sk-test-secret-0123456789';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const IMAGE_URL = 'https://images.example.invalid/cat.png';
const SCHEMA = { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] };

function recording(kind: EndpointKind, body: Record<string, unknown>): Recording {
  const path = kind === 'openai.chat' ? '/chat/completions' : kind === 'openai.responses' ? '/responses' : '/v1/messages';
  return {
    version: 1,
    id: 'r1',
    recordedAt: '2026-12-16T00:00:00Z',
    provider: kind === 'anthropic.messages' ? 'anthropic' : 'openai',
    kind,
    // a recording is untrusted: nothing here may decide where a converted call goes
    upstream: 'https://evil.example',
    path,
    model: String(body.model),
    request: { headers: { authorization: 'Bearer REDACTED' }, body },
    response: { status: 200, streamed: false, body: {} },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: null,
  };
}

/** The same small conversation in each recorded format. */
const simple: Record<EndpointKind, Record<string, unknown>> = {
  'openai.chat': {
    model: 'gpt-x',
    messages: [
      { role: 'system', content: 'Answer briefly.' },
      { role: 'user', content: 'What is my order status?' },
    ],
  },
  'openai.responses': {
    model: 'gpt-x',
    instructions: 'Answer briefly.',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'What is my order status?' }] }],
  },
  'anthropic.messages': {
    model: 'claude-x',
    max_tokens: 200,
    system: 'Answer briefly.',
    messages: [{ role: 'user', content: 'What is my order status?' }],
  },
};

const toolsFor: Record<EndpointKind, unknown[]> = {
  'openai.chat': [{ type: 'function', function: { name: 'lookup_order', description: 'Look up an order', parameters: SCHEMA } }],
  'openai.responses': [{ type: 'function', name: 'lookup_order', description: 'Look up an order', parameters: SCHEMA }],
  'anthropic.messages': [{ name: 'lookup_order', description: 'Look up an order', input_schema: SCHEMA }],
};

const NEUTRAL_SIMPLE: Neutral = {
  system: 'Answer briefly.',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'What is my order status?' }] }],
  tools: [],
  notCarriedOver: [],
};

describe('toNeutral', () => {
  it.each(Object.keys(simple) as EndpointKind[])('reads the system prompt and the question (%s)', (kind) => {
    const neutral = toNeutral(recording(kind, simple[kind]));
    expect(neutral).toEqual(kind === 'anthropic.messages' ? { ...NEUTRAL_SIMPLE, maxTokens: 200 } : NEUTRAL_SIMPLE);
  });

  it.each(Object.keys(toolsFor) as EndpointKind[])('reads tool definitions (%s)', (kind) => {
    const neutral = toNeutral(recording(kind, { ...simple[kind], tools: toolsFor[kind] }));
    expect(neutral.tools).toEqual([{ name: 'lookup_order', description: 'Look up an order', parameters: SCHEMA }]);
  });

  it('reads an OpenAI chat call: history, tool calls and results, images, settings', () => {
    const neutral = toNeutral(
      recording('openai.chat', {
        model: 'gpt-x',
        stream: true,
        stream_options: { include_usage: true },
        messages: [
          { role: 'developer', content: [{ type: 'text', text: 'Be kind.' }] },
          { role: 'system', content: 'Answer briefly.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Is this my parcel?' },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } },
              { type: 'image_url', image_url: { url: IMAGE_URL } },
            ],
          },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup_order', arguments: '{"order_id":"42"}' } }],
          },
          { role: 'tool', tool_call_id: 'call_1', content: '{"status":"shipped"}' },
          { role: 'assistant', content: 'It has shipped.' },
          { role: 'user', content: 'When will it arrive?' },
        ],
        tools: toolsFor['openai.chat'],
        tool_choice: { type: 'function', function: { name: 'lookup_order' } },
        temperature: 0.3,
        top_p: 0.9,
        max_completion_tokens: 123,
        stop: 'END',
        response_format: { type: 'json_object' },
      }),
    );
    expect(neutral).toEqual({
      system: 'Be kind.\n\nAnswer briefly.',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Is this my parcel?' },
            { type: 'image', url: `data:image/png;base64,${PNG}` },
            { type: 'image', url: IMAGE_URL },
          ],
        },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'lookup_order', arguments: { order_id: '42' } }] },
        { role: 'tool', content: [{ type: 'tool-result', id: 'call_1', name: 'lookup_order', content: [{ type: 'text', text: '{"status":"shipped"}' }] }] },
        { role: 'assistant', content: [{ type: 'text', text: 'It has shipped.' }] },
        { role: 'user', content: [{ type: 'text', text: 'When will it arrive?' }] },
      ],
      tools: [{ name: 'lookup_order', description: 'Look up an order', parameters: SCHEMA }],
      toolChoice: { type: 'tool', toolName: 'lookup_order' },
      temperature: 0.3,
      topP: 0.9,
      maxTokens: 123,
      stop: ['END'],
      json: true,
      notCarriedOver: [],
    });
  });

  it('reads an OpenAI Responses call: instructions, items, function calls and outputs', () => {
    const neutral = toNeutral(
      recording('openai.responses', {
        model: 'gpt-x',
        instructions: 'Answer briefly.',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'Is this my parcel?' },
              { type: 'input_image', image_url: IMAGE_URL, detail: 'auto' },
            ],
          },
          { type: 'function_call', call_id: 'call_1', name: 'lookup_order', arguments: '{"order_id":"42"}' },
          { type: 'function_call_output', call_id: 'call_1', output: '{"status":"shipped"}' },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It has shipped.', annotations: [] }] },
          { role: 'user', content: 'When will it arrive?' },
        ],
        tools: toolsFor['openai.responses'],
        tool_choice: 'required',
        temperature: 0.5,
        max_output_tokens: 300,
        text: { format: { type: 'json_schema', name: 'eta', schema: SCHEMA } },
      }),
    );
    expect(neutral).toEqual({
      system: 'Answer briefly.',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Is this my parcel?' }, { type: 'image', url: IMAGE_URL }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'lookup_order', arguments: { order_id: '42' } }] },
        { role: 'tool', content: [{ type: 'tool-result', id: 'call_1', name: 'lookup_order', content: [{ type: 'text', text: '{"status":"shipped"}' }] }] },
        { role: 'assistant', content: [{ type: 'text', text: 'It has shipped.' }] },
        { role: 'user', content: [{ type: 'text', text: 'When will it arrive?' }] },
      ],
      tools: [{ name: 'lookup_order', description: 'Look up an order', parameters: SCHEMA }],
      toolChoice: 'required',
      temperature: 0.5,
      maxTokens: 300,
      json: true,
      // the schema goes along with JSON mode (0.3, test B I3)
      jsonSchema: { schema: SCHEMA, name: 'eta' },
      notCarriedOver: [],
    });
  });

  it('reads a Responses call whose input is a string', () => {
    expect(toNeutral(recording('openai.responses', { model: 'gpt-x', input: 'Hi' })).messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
    ]);
  });

  it('reads an Anthropic call: system blocks, images, tool use and results, settings', () => {
    const neutral = toNeutral(
      recording('anthropic.messages', {
        model: 'claude-x',
        system: [
          { type: 'text', text: 'Be kind.' },
          { type: 'text', text: 'Answer briefly.', cache_control: { type: 'ephemeral' } },
        ],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Is this my parcel?' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
              { type: 'image', source: { type: 'url', url: IMAGE_URL } },
            ],
          },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Let me check.' },
              { type: 'tool_use', id: 'toolu_1', name: 'lookup_order', input: { order_id: '42' } },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'not found' }], is_error: true },
              { type: 'text', text: 'Try again?' },
            ],
          },
        ],
        tools: toolsFor['anthropic.messages'],
        tool_choice: { type: 'any' },
        max_tokens: 400,
        temperature: 0.2,
        top_p: 0.8,
        stop_sequences: ['END', 'STOP'],
      }),
    );
    expect(neutral).toEqual({
      system: 'Be kind.\n\nAnswer briefly.',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Is this my parcel?' },
            { type: 'image', url: `data:image/png;base64,${PNG}` },
            { type: 'image', url: IMAGE_URL },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Let me check.' },
            { type: 'tool-call', id: 'toolu_1', name: 'lookup_order', arguments: { order_id: '42' } },
          ],
        },
        {
          role: 'tool',
          content: [{ type: 'tool-result', id: 'toolu_1', name: 'lookup_order', content: [{ type: 'text', text: 'not found' }], isError: true }],
        },
        { role: 'user', content: [{ type: 'text', text: 'Try again?' }] },
      ],
      tools: [{ name: 'lookup_order', description: 'Look up an order', parameters: SCHEMA }],
      toolChoice: 'required',
      temperature: 0.2,
      topP: 0.8,
      maxTokens: 400,
      stop: ['END', 'STOP'],
      notCarriedOver: [],
    });
  });

  it('carries Anthropic structured output as JSON mode with its schema', () => {
    const neutral = toNeutral(
      recording('anthropic.messages', {
        ...simple['anthropic.messages'],
        output_config: { format: { type: 'json_schema', schema: SCHEMA }, effort: 'low' },
      }),
    );
    expect(neutral.json).toBe(true);
    expect(neutral.jsonSchema).toEqual({ schema: SCHEMA });
    expect(neutral.notCarriedOver).toEqual(['output_config.effort']);
    // the older beta field, output_format, the same way
    const beta = toNeutral(recording('anthropic.messages', { ...simple['anthropic.messages'], output_format: { type: 'json_schema', schema: SCHEMA } }));
    expect(beta).toMatchObject({ json: true, jsonSchema: { schema: SCHEMA }, notCarriedOver: [] });
  });

  it('carries the schema of OpenAI structured output, its name, description and strictness, and says when none was recorded (0.3, test B I3)', () => {
    const chat = toNeutral(
      recording('openai.chat', {
        ...simple['openai.chat'],
        response_format: { type: 'json_schema', json_schema: { name: 'order', description: 'An order', schema: SCHEMA, strict: true } },
      }),
    );
    expect(chat).toMatchObject({ json: true, jsonSchema: { schema: SCHEMA, name: 'order', description: 'An order', strict: true }, notCarriedOver: [] });
    const bare = toNeutral(recording('openai.chat', { ...simple['openai.chat'], response_format: { type: 'json_schema', json_schema: { name: 'order' } } }));
    expect(bare.json).toBe(true);
    expect(bare.jsonSchema).toBeUndefined();
    expect(bare.notCarriedOver).toEqual(['response_format.json_schema: no schema was recorded, so only JSON mode was asked for']);
  });

  it('names every set field it does not carry, and never model, stream or stream_options', () => {
    const chat = toNeutral(
      recording('openai.chat', {
        ...simple['openai.chat'],
        stream: true,
        stream_options: { include_usage: true },
        seed: 7,
        logit_bias: { '50256': -100 },
        user: 'u1',
        metadata: { a: 'b' },
        service_tier: 'flex',
        parallel_tool_calls: false,
        n: 2,
        reasoning_effort: 'low',
        frequency_penalty: null,
        response_format: { type: 'json_schema', json_schema: { name: 'x', schema: SCHEMA } },
      }),
    );
    expect(chat.notCarriedOver).toEqual([
      'seed',
      'logit_bias',
      'user',
      'metadata',
      'service_tier',
      'parallel_tool_calls',
      'n',
      'reasoning_effort',
    ]);
    expect(chat.json).toBe(true);
    expect(chat.jsonSchema).toEqual({ schema: SCHEMA, name: 'x' });

    const responses = toNeutral(
      recording('openai.responses', {
        ...simple['openai.responses'],
        stream: true,
        reasoning: { effort: 'high' },
        store: false,
        text: { verbosity: 'low' },
      }),
    );
    expect(responses.notCarriedOver).toEqual(['reasoning', 'store', 'text.verbosity']);
    expect(responses.json).toBeUndefined();

    const anthropic = toNeutral(
      recording('anthropic.messages', {
        ...simple['anthropic.messages'],
        stream: true,
        thinking: { type: 'enabled', budget_tokens: 1000 },
        metadata: { user_id: 'u1' },
        top_k: 5,
        tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      }),
    );
    expect(anthropic.notCarriedOver).toEqual(['thinking', 'metadata', 'top_k', 'tool_choice.disable_parallel_tool_use']);
    expect(anthropic.toolChoice).toBe('auto');
  });

  it('does not carry fast mode to another provider, and says so', () => {
    const fast = toNeutral(recording('anthropic.messages', { ...simple['anthropic.messages'], speed: 'fast', inference_geo: 'us' }));
    expect(fast.notCarriedOver).toEqual(['speed', 'inference_geo']);
    expect(JSON.stringify(fast)).not.toContain('fast');
  });

  it('names content it cannot carry instead of dropping it silently', () => {
    const chat = toNeutral(
      recording('openai.chat', {
        model: 'gpt-x',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Listen' }, { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }] },
          { role: 'assistant', content: 'Hi' },
          { role: 'system', content: 'Late instruction.' },
          { role: 'user', content: 'Again' },
        ],
      }),
    );
    expect(chat.system).toBe('Late instruction.');
    expect(chat.notCarriedOver).toEqual([
      'messages: input_audio content',
      'messages: a system message inside the conversation was moved to the system prompt',
    ]);

    const anthropic = toNeutral(
      recording('anthropic.messages', {
        model: 'claude-x',
        max_tokens: 10,
        messages: [
          { role: 'user', content: [{ type: 'document', source: { type: 'text', data: 'x' } }, { type: 'text', text: 'Read it' }] },
          { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: 's' }, { type: 'text', text: 'Done' }] },
          { role: 'user', content: 'Thanks' },
        ],
      }),
    );
    expect(anthropic.notCarriedOver).toEqual(['messages: document content', 'messages: thinking content']);
  });

  it('carries an inline PDF from each format, and names a document it cannot carry (0.3, test B I4)', () => {
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n%%EOF').toString('base64');
    const file = { type: 'file', mediaType: 'application/pdf', data: pdf };
    const chat = toNeutral(
      recording('openai.chat', {
        model: 'gpt-x',
        messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'a.pdf', file_data: `data:application/pdf;base64,${pdf}` } }, { type: 'text', text: 'Sum it up' }] }],
      }),
    );
    expect(chat.messages).toEqual([{ role: 'user', content: [{ ...file, filename: 'a.pdf' }, { type: 'text', text: 'Sum it up' }] }]);
    expect(chat.notCarriedOver).toEqual([]);
    const responses = toNeutral(
      recording('openai.responses', {
        model: 'gpt-x',
        input: [{ role: 'user', content: [{ type: 'input_file', filename: 'b.pdf', file_data: `data:application/pdf;base64,${pdf}` }, { type: 'input_text', text: 'Sum it up' }] }],
      }),
    );
    expect(responses.messages).toEqual([{ role: 'user', content: [{ ...file, filename: 'b.pdf' }, { type: 'text', text: 'Sum it up' }] }]);
    expect(responses.notCarriedOver).toEqual([]);
    const anthropic = toNeutral(
      recording('anthropic.messages', {
        model: 'claude-x',
        max_tokens: 10,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf }, title: 'Invoice', citations: { enabled: true } },
              { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'plain' } },
              { type: 'text', text: 'Sum it up' },
            ],
          },
        ],
      }),
    );
    expect(anthropic.messages).toEqual([{ role: 'user', content: [file, { type: 'text', text: 'Sum it up' }] }]);
    expect(anthropic.notCarriedOver).toEqual(['messages: document title', 'messages: document citations', 'messages: document content']);
    // a PDF in a tool result is not carried
    const inResult = toNeutral(
      recording('anthropic.messages', {
        model: 'claude-x',
        max_tokens: 10,
        messages: [
          { role: 'user', content: 'Fetch it' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'fetch', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } }] }] },
        ],
      }),
    );
    expect(inResult.notCarriedOver).toEqual(['messages: document content']);
  });

  it('does not change the recording', () => {
    const rec = recording('anthropic.messages', { ...simple['anthropic.messages'], tools: toolsFor['anthropic.messages'] });
    const before = JSON.stringify(rec);
    toNeutral(rec);
    expect(JSON.stringify(rec)).toBe(before);
  });
});

// ---- sent through the AI SDK to the fake provider ---------------------------

let fake: FakeProvider;
let requested: string[] = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  fake = await startFakeProvider();
});
afterAll(async () => {
  await fake.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Records every URL the code under test fetches; only requests to the fake go out. */
function watchFetch() {
  requested = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    requested.push(url);
    if (!url.startsWith(`${fake.url}/`)) return Promise.reject(new TypeError(`test blocked a request to ${url}`));
    return realFetch(input, init);
  });
}

const baseFor = (provider: TargetProvider) =>
  provider === 'openai' ? fake.openaiBase : provider === 'anthropic' ? fake.anthropicBase : fake.googleBase;

const send = (neutral: Neutral, provider: TargetProvider, model = 'fake-target') =>
  sendConverted(neutral, makeTarget(provider, model), { key: KEY, baseUrl: baseFor(provider), signal: new AbortController().signal });

const lastSeen = () => {
  const seen = fake.seen.at(-1)!;
  return { ...seen, json: JSON.parse(seen.body.toString('utf8')) };
};

const PAIRS: Array<[EndpointKind, TargetProvider]> = [
  ['openai.chat', 'anthropic'],
  ['openai.chat', 'google'],
  ['openai.responses', 'anthropic'],
  ['openai.responses', 'google'],
  ['anthropic.messages', 'openai'],
  ['anthropic.messages', 'google'],
];

const PATH: Record<TargetProvider, string> = {
  openai: '/v1/chat/completions',
  anthropic: '/v1/messages',
  google: '/v1beta/models/fake-target:generateContent',
};

const FAKE_KIND: Record<TargetProvider, FakeKind> = {
  openai: 'openai.chat',
  anthropic: 'anthropic.messages',
  google: 'google.generateContent',
};

describe('sendConverted', () => {
  it.each(PAIRS)('replays a %s recording on %s and reads the answer', async (kind, provider) => {
    watchFetch();
    const result = await send(toNeutral(recording(kind, simple[kind])), provider);
    expect(result.answer).toEqual({ text: 'Fake answer from fake-target to: What is my order status?', toolCalls: [], finish: 'stop' });
    expect(result.usage).toMatchObject({ estimated: false });
    expect(result.usage!.inputTokens).toBeGreaterThan(0);
    expect(result.usage!.outputTokens).toBeGreaterThan(0);
    expect(result.usage!.raw).toBeTruthy();

    const seen = lastSeen();
    // the raw answer is the provider's own response body (for Google the fake reads the model from the path)
    expect(result.raw).toEqual(fakeNonStreamBody({ ...seen.json, model: 'fake-target' }, FAKE_KIND[provider]));
    expect(new URL(seen.url, fake.url).pathname).toBe(PATH[provider]);
    expect(requested).toEqual([`${fake.url}${PATH[provider]}`]);
    expect(JSON.stringify(seen.json)).toContain('Answer briefly.');
  });

  it.each(PAIRS)('sends the tool definitions of a %s recording to %s and reads the tool call', async (kind, provider) => {
    const result = await send(toNeutral(recording(kind, { ...simple[kind], tools: toolsFor[kind] })), provider);
    expect(result.answer).toEqual({
      text: '',
      toolCalls: [{ name: 'lookup_order', arguments: { query: 'What is my order sta' } }],
      finish: 'tool',
    });
    const body = lastSeen().json;
    const declared =
      provider === 'openai'
        ? body.tools.map((t: any) => [t.function.name, t.function.description, t.function.parameters])
        : provider === 'anthropic'
          ? body.tools.map((t: any) => [t.name, t.description, t.input_schema])
          : // @ai-sdk/google sends Gemini's parametersJsonSchema, which takes a plain JSON schema
            body.tools[0].functionDeclarations.map((f: any) => [f.name, f.description, f.parametersJsonSchema]);
    expect(declared).toHaveLength(1);
    expect(declared[0][0]).toBe('lookup_order');
    expect(declared[0][1]).toBe('Look up an order');
    expect(declared[0][2]).toMatchObject({ properties: { order_id: { type: 'string' } }, required: ['order_id'] });
  });

  it('carries history, tool results, images and settings to Anthropic', async () => {
    watchFetch();
    const neutral: Neutral = {
      system: 'Answer briefly.',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Is this my parcel?' }, { type: 'image', url: `data:image/png;base64,${PNG}` }, { type: 'image', url: IMAGE_URL }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'lookup_order', arguments: { order_id: '42' } }] },
        { role: 'tool', content: [{ type: 'tool-result', id: 'call_1', name: 'lookup_order', content: [{ type: 'text', text: 'shipped' }] }] },
        { role: 'user', content: [{ type: 'text', text: 'When will it arrive?' }] },
      ],
      tools: [{ name: 'lookup_order', parameters: SCHEMA }],
      toolChoice: 'auto',
      temperature: 0.3,
      topP: 0.9,
      maxTokens: 123,
      stop: ['END'],
      notCarriedOver: [],
    };
    await send(neutral, 'anthropic');
    const body = lastSeen().json;
    expect(body).toMatchObject({ model: 'fake-target', temperature: 0.3, top_p: 0.9, max_tokens: 123, stop_sequences: ['END'] });
    const blocks = body.messages.flatMap((m: any) => m.content.map((c: any) => ({ role: m.role, ...c })));
    expect(blocks).toContainEqual(expect.objectContaining({ role: 'user', type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }));
    expect(blocks).toContainEqual(expect.objectContaining({ role: 'user', type: 'image', source: { type: 'url', url: IMAGE_URL } }));
    expect(blocks).toContainEqual(expect.objectContaining({ role: 'assistant', type: 'tool_use', id: 'call_1', name: 'lookup_order', input: { order_id: '42' } }));
    expect(blocks).toContainEqual(expect.objectContaining({ role: 'user', type: 'tool_result', tool_use_id: 'call_1' }));
    expect(JSON.stringify(blocks)).toContain('shipped');
    // the image URL from the recording is handed to the provider, never fetched from this machine
    expect(requested).toEqual([`${fake.url}/v1/messages`]);
  });

  it('carries history, tool results, images, settings and JSON mode to Google', async () => {
    watchFetch();
    const neutral: Neutral = {
      system: 'Answer briefly.',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Is this my parcel?' }, { type: 'image', url: `data:image/png;base64,${PNG}` }, { type: 'image', url: IMAGE_URL }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'lookup_order', arguments: { order_id: '42' } }] },
        { role: 'tool', content: [{ type: 'tool-result', id: 'call_1', name: 'lookup_order', content: [{ type: 'text', text: 'shipped' }] }] },
        { role: 'user', content: [{ type: 'text', text: 'When will it arrive?' }] },
      ],
      tools: [],
      temperature: 0.3,
      topP: 0.9,
      maxTokens: 123,
      stop: ['END'],
      json: true,
      notCarriedOver: [],
    };
    const result = await send(neutral, 'google');
    expect(JSON.parse(result.answer.text)).toEqual({ ok: true, echo: 'When will it arrive?' });
    const body = lastSeen().json;
    expect(body.systemInstruction.parts).toEqual([{ text: 'Answer briefly.' }]);
    expect(body.generationConfig).toMatchObject({
      temperature: 0.3,
      topP: 0.9,
      maxOutputTokens: 123,
      stopSequences: ['END'],
      responseMimeType: 'application/json',
    });
    const parts = body.contents.flatMap((c: any) => c.parts.map((p: any) => ({ role: c.role, ...p })));
    expect(parts).toContainEqual(expect.objectContaining({ role: 'user', inlineData: { mimeType: 'image/png', data: PNG } }));
    expect(parts).toContainEqual(expect.objectContaining({ role: 'user', fileData: expect.objectContaining({ fileUri: IMAGE_URL }) }));
    expect(parts).toContainEqual(expect.objectContaining({ role: 'model', functionCall: expect.objectContaining({ name: 'lookup_order', args: { order_id: '42' } }) }));
    expect(parts).toContainEqual(expect.objectContaining({ functionResponse: expect.objectContaining({ name: 'lookup_order' }) }));
    expect(requested).toEqual([`${fake.url}/v1beta/models/fake-target:generateContent`]);
  });

  it('carries history and tool results from an Anthropic recording to OpenAI chat', async () => {
    const neutral = toNeutral(
      recording('anthropic.messages', {
        model: 'claude-x',
        max_tokens: 50,
        system: 'Answer briefly.',
        messages: [
          { role: 'user', content: 'Where is order 42?' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup_order', input: { order_id: '42' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'shipped' }] },
        ],
      }),
    );
    const result = await send(neutral, 'openai');
    const body = lastSeen().json;
    expect(body.max_tokens).toBe(50);
    expect(body.messages).toEqual([
      { role: 'system', content: 'Answer briefly.' },
      { role: 'user', content: 'Where is order 42?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'lookup_order', arguments: '{"order_id":"42"}' } }],
      },
      { role: 'tool', tool_call_id: 'toolu_1', content: 'shipped' },
    ]);
    // the fake echoes the last user message
    expect(result.answer.text).toBe('Fake answer from fake-target to: Where is order 42?');
  });

  it('gives each target the recorded JSON schema: Anthropic’s output format, Google’s response schema and OpenAI’s json_schema (0.3, test B I3)', async () => {
    const jsonSchema = { schema: SCHEMA, name: 'order' };
    const native = await send({ ...NEUTRAL_SIMPLE, maxTokens: 50, json: true, jsonSchema }, 'anthropic', 'claude-opus-5-5');
    expect(lastSeen().json.output_config).toMatchObject({ format: { type: 'json_schema', schema: expect.objectContaining({ properties: SCHEMA.properties }) } });
    expect(native.warnings).toEqual([]);

    await send({ ...NEUTRAL_SIMPLE, maxTokens: 50, json: true, jsonSchema }, 'google');
    expect(lastSeen().json.generationConfig).toMatchObject({ responseMimeType: 'application/json', responseJsonSchema: expect.objectContaining({ properties: SCHEMA.properties }) });

    await send({ ...NEUTRAL_SIMPLE, maxTokens: 50, json: true, jsonSchema: { ...jsonSchema, strict: true } }, 'openai');
    expect(lastSeen().json.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'order', strict: true, schema: expect.objectContaining({ properties: SCHEMA.properties }) } });
    // a schema recorded without strict is not made strict: the target could refuse it
    await send({ ...NEUTRAL_SIMPLE, maxTokens: 50, json: true, jsonSchema }, 'openai');
    expect(lastSeen().json.response_format.json_schema.strict).toBe(false);
  });

  it('says so when the target’s library sends the schema to Anthropic as a tool the answer must call, and keeps the answer as text', async () => {
    const result = await send({ ...NEUTRAL_SIMPLE, maxTokens: 50, json: true, jsonSchema: { schema: SCHEMA } }, 'anthropic');
    const body = lastSeen().json;
    expect(body.tools).toEqual([expect.objectContaining({ name: 'json', input_schema: expect.objectContaining({ properties: SCHEMA.properties }) })]);
    expect(body.output_config).toBeUndefined();
    // the fake calls the first tool it is given
    expect(JSON.parse(result.answer.text)).toEqual({ query: 'What is my order sta' });
    expect(result.warnings).toEqual([
      'JSON schema: sent to this model as a tool the answer must call, which the target’s library does for a model it does not know to take a schema directly',
    ]);
  });

  it('sends a PDF as each target takes one: an Anthropic document, an OpenAI file, Google inline data (0.3, test B I4)', async () => {
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n%%EOF').toString('base64');
    const neutral: Neutral = {
      ...NEUTRAL_SIMPLE,
      maxTokens: 50,
      messages: [{ role: 'user', content: [{ type: 'file', mediaType: 'application/pdf', data: pdf, filename: 'a.pdf' }, { type: 'text', text: 'Sum it up' }] }],
    };
    await send(neutral, 'anthropic');
    expect(lastSeen().json.messages[0].content).toContainEqual(expect.objectContaining({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } }));
    await send(neutral, 'openai');
    expect(lastSeen().json.messages.find((m: any) => m.role === 'user').content).toContainEqual({ type: 'file', file: { filename: 'a.pdf', file_data: `data:application/pdf;base64,${pdf}` } });
    await send(neutral, 'google');
    expect(lastSeen().json.contents[0].parts).toContainEqual({ inlineData: { mimeType: 'application/pdf', data: pdf } });
  });

  it('labels a .jpg image as image/jpeg for the target (round 5)', async () => {
    const jpg = `data:image/jpg;base64,${Buffer.from('jpeg bytes').toString('base64')}`;
    await send({ ...NEUTRAL_SIMPLE, messages: [{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image', url: jpg }] }], maxTokens: 50 }, 'anthropic');
    const blocks = lastSeen().json.messages.flatMap((m: any) => m.content);
    expect(blocks.find((b: any) => b.type === 'image').source.media_type).toBe('image/jpeg');
  });

  it('reports what the target could not take', async () => {
    const result = await send({ ...NEUTRAL_SIMPLE, json: true, maxTokens: 50 }, 'anthropic');
    expect(result.warnings.some((w) => w.startsWith('responseFormat'))).toBe(true);
    const plain = await send({ ...NEUTRAL_SIMPLE, maxTokens: 50 }, 'anthropic');
    expect(plain.warnings).toEqual([]);
  });

  it('says plainly when the target’s library capped the output', async () => {
    const result = await send({ ...NEUTRAL_SIMPLE, maxTokens: 32000 }, 'anthropic', 'claude-3-haiku-20240307');
    expect(lastSeen().json.max_tokens).toBe(4096);
    expect(result.warnings).toEqual([expect.stringMatching(/^Output was capped at 4096 tokens by the target’s library: /)]);
  });

  it('asks Anthropic for 16,000 tokens when the recording set no limit, and leaves the limit to the model elsewhere', async () => {
    const { maxTokens: _none, ...open } = { ...NEUTRAL_SIMPLE, maxTokens: undefined };
    const anthropic = await send(open, 'anthropic');
    expect(lastSeen().json.max_tokens).toBe(16000);
    expect(anthropic.warnings).toEqual([]);
    await send(open, 'openai');
    expect(lastSeen().json.max_tokens).toBeUndefined();
    expect(lastSeen().json.max_completion_tokens).toBeUndefined();
  });

  it('makes no request when the signal is already aborted', async () => {
    const before = fake.seen.length;
    const controller = new AbortController();
    controller.abort();
    await expect(
      sendConverted(NEUTRAL_SIMPLE, makeTarget('anthropic', 'fake-target'), { key: KEY, baseUrl: fake.anthropicBase, signal: controller.signal }),
    ).rejects.toThrow();
    expect(fake.seen.length).toBe(before);
  });

  it('does not retry, and passes the provider error through', async () => {
    const before = fake.seen.length;
    const error = await send(NEUTRAL_SIMPLE, 'google', 'fail-429').catch((e: unknown) => e);
    expect(APICallError.isInstance(error)).toBe(true);
    expect((error as APICallError).statusCode).toBe(429);
    expect((error as APICallError).responseHeaders?.['retry-after']).toBe('1');
    expect(fake.seen.length).toBe(before + 1);
  });
});

describe('the key', () => {
  it.each(['openai', 'anthropic', 'google'] as const)('reaches only the fake, in the %s auth header', async (provider) => {
    watchFetch();
    const result = await send(NEUTRAL_SIMPLE, provider);
    const seen = lastSeen();
    const header = { openai: 'authorization', anthropic: 'x-api-key', google: 'x-goog-api-key' }[provider];
    expect(seen.headers[header]).toBe(provider === 'openai' ? `Bearer ${KEY}` : KEY);
    const elsewhere = Object.entries(seen.headers).filter(([name, value]) => name !== header && String(value).includes(KEY));
    expect(elsewhere).toEqual([]);
    expect(seen.url).not.toContain(KEY);
    expect(seen.body.toString('utf8')).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(requested.every((url) => url.startsWith(`${fake.url}/`))).toBe(true);
  });

  it.each(['openai', 'anthropic', 'google'] as const)('is not in the error when the %s call fails', async (provider) => {
    const error = await send(NEUTRAL_SIMPLE, provider, 'fail-500').catch((e: unknown) => e);
    expect(APICallError.isInstance(error)).toBe(true);
    const e = error as APICallError;
    for (const text of [String(e), e.message, e.url, JSON.stringify(e.requestBodyValues), e.responseBody, JSON.stringify(e.responseHeaders)]) {
      expect(String(text)).not.toContain(KEY);
    }
  });

  it.each(['openai', 'anthropic'] as const)('is not sent to a default address when no base URL is given (%s)', async (provider) => {
    watchFetch();
    await expect(
      sendConverted(NEUTRAL_SIMPLE, makeTarget(provider, 'fake-target'), { key: KEY, signal: new AbortController().signal }),
    ).rejects.toThrow(/base URL/);
    expect(requested).toEqual([]);
  });

  it('goes to Google’s own address when no base URL is given', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      requested.push(input instanceof Request ? input.url : String(input));
      const body = fakeNonStreamBody({ model: 'gemini-x', contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }, 'google.generateContent');
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    requested = [];
    const result = await sendConverted(NEUTRAL_SIMPLE, makeTarget('google', 'gemini-x'), { key: KEY, signal: new AbortController().signal });
    expect(requested).toEqual(['https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent']);
    expect(result.answer.text).toBe('Fake answer from gemini-x to: Hi');
  });

  it('cannot be redirected by a recording', async () => {
    watchFetch();
    const rec = recording('openai.chat', simple['openai.chat']);
    await send(toNeutral(rec), 'anthropic');
    expect(requested).toEqual([`${fake.url}/v1/messages`]);
  });
});

describe('a hostile recording', () => {
  it('cannot turn a tool name into an object prototype', async () => {
    const neutral = toNeutral(
      recording('anthropic.messages', {
        ...simple['anthropic.messages'],
        tools: [{ name: '__proto__', input_schema: SCHEMA }, { name: 'constructor', input_schema: SCHEMA }],
      }),
    );
    const result = await send(neutral, 'openai');
    expect(lastSeen().json.tools.map((t: any) => t.function.name)).toEqual(['__proto__', 'constructor']);
    expect(result.answer.toolCalls).toEqual([{ name: '__proto__', arguments: { query: 'What is my order sta' } }]);
  });

  it('survives junk in place of messages, parts and tools', () => {
    const junk = recording('openai.chat', {
      model: 'gpt-x',
      messages: [null, 7, 'x', { role: 'user', content: [null, { type: 'text' }, { type: 'text', text: 'ok' }] }, { role: 'robot', content: 'x' }],
      tools: [null, { type: 'function' }, { type: 'function', function: { name: 7 } }],
      tool_choice: { type: 'mystery' },
      temperature: 'hot',
      stop: [1, 'END'],
    });
    const neutral = toNeutral(junk);
    expect(neutral.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'ok' }] }]);
    expect(neutral.tools).toEqual([]);
    expect(neutral.temperature).toBeUndefined();
    expect(neutral.stop).toEqual(['END']);
    expect(neutral.notCarriedOver).toEqual(expect.arrayContaining(['tool_choice', 'temperature']));
  });

  it('names an unknown field cut short, and at most twenty of them, counting the rest', () => {
    const long = `x${'y'.repeat(500)}`;
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`field_${String(i).padStart(2, '0')}`, 1]));
    const notes = toNeutral(recording('openai.chat', { ...simple['openai.chat'], [long]: 1, ...many })).notCarriedOver;
    expect(notes.every((note) => note.length <= 60)).toBe(true);
    expect(notes).toContain(long.slice(0, 40));
    expect(notes.filter((note) => note.startsWith('field_') || note === long.slice(0, 40))).toHaveLength(20);
    expect(notes).toContain('and 11 more not named here');
  });

  it('names at most twenty things from the request of any kind, counting the rest', () => {
    const many = Array.from({ length: 30 }, (_, i) => `k${String(i).padStart(2, '0')}`);
    const text = Object.fromEntries(many.map((key) => [key, 1]));
    const input = many.map((key) => ({ role: `role-${key}`, content: [{ type: `part-${key}`, data: 1 }] }));
    const notes = toNeutral(recording('openai.responses', { model: 'gpt-x', input, text })).notCarriedOver;
    const named = notes.filter((note) => /k\d\d/.test(note));
    expect(named).toHaveLength(20);
    // 30 text keys, 30 roles and 30 part types: 90 names, 20 shown
    expect(notes).toContain('and 70 more not named here');
    expect(notes.every((note) => note.length <= 80)).toBe(true);
  });

  it('counts a beta header’s note among the notes named from the request (round 4)', () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`field_${String(i).padStart(2, '0')}`, 1]));
    const withBeta = recording('anthropic.messages', { ...simple['anthropic.messages'], ...many });
    withBeta.request.headers = { 'anthropic-beta': 'a-beta' };
    const notes = toNeutral(withBeta).notCarriedOver;
    expect(notes.filter((note) => note !== 'and 1 more not named here')).toHaveLength(20);
    expect(notes).toContain('and 1 more not named here');
  });

  it('says when a recorded beta header is not sent', () => {
    const withBeta = recording('anthropic.messages', simple['anthropic.messages']);
    withBeta.request.headers = { 'Anthropic-Beta': 'files-api-2025-04-14,context-1m-2025-08-07' };
    expect(toNeutral(withBeta).notCarriedOver).toEqual(['anthropic-beta header: not sent (files-api-2025-04-14,context-1m-2025-08-)']);
    const openai = recording('openai.responses', simple['openai.responses']);
    openai.request.headers = { 'openai-beta': 'assistants=v2' };
    expect(toNeutral(openai).notCarriedOver).toEqual(['openai-beta header: not sent (assistants=v2)']);
  });

  it('names a tools field that is not a list, and does not name an empty stop list', () => {
    for (const kind of Object.keys(simple) as EndpointKind[]) {
      expect(toNeutral(recording(kind, { ...simple[kind], tools: { lookup_order: {} } })).notCarriedOver).toEqual(['tools']);
    }
    expect(toNeutral(recording('openai.chat', { ...simple['openai.chat'], stop: [] })).notCarriedOver).toEqual([]);
  });

  it('sends a recorded tool call with empty arguments as an empty object', () => {
    const neutral = toNeutral(
      recording('openai.chat', {
        model: 'gpt-x',
        messages: [
          { role: 'user', content: 'Ping' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ping', arguments: '' } }] },
          { role: 'tool', tool_call_id: 'c1', content: 'pong' },
        ],
      }),
    );
    expect(neutral.messages[1]).toEqual({ role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'ping', arguments: {} }] });
  });
});

// ---- review fixes --------------------------------------------------------------

interface CountingServer {
  url: string;
  hits: number;
  close(): Promise<void>;
}

/** A local server that counts the requests it gets and answers each with `answer`. */
async function countingServer(answer: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<CountingServer> {
  const state = { hits: 0 };
  const server = http.createServer((req, res) => {
    state.hits += 1;
    req.resume();
    req.on('end', () => answer(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    get hits() {
      return state.hits;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('a redirect from the upstream', () => {
  it.each(['openai', 'anthropic', 'google'] as const)('is refused for a %s target, and the key goes no further', async (provider) => {
    const trap = await countingServer((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
    // 307 keeps the method, body and (for x-api-key and x-goog-api-key) the key on the way to another origin
    const redirector = await countingServer((req, res) => void res.writeHead(307, { location: `${trap.url}${req.url}` }).end());
    try {
      const baseUrl = provider === 'openai' ? `${redirector.url}/v1` : provider === 'anthropic' ? redirector.url : `${redirector.url}/v1beta`;
      const error = await sendConverted(NEUTRAL_SIMPLE, makeTarget(provider, 'fake-target'), {
        key: KEY,
        baseUrl,
        signal: new AbortController().signal,
      }).catch((e: unknown) => e);
      expect(String(error)).toMatch(/redirect/);
      expect(String(error)).not.toContain(KEY);
      // not a retryable network error: trying again would only be redirected again
      expect(APICallError.isInstance(error)).toBe(false);
      expect(redirector.hits).toBe(1);
      expect(trap.hits).toBe(0);
    } finally {
      await trap.close();
      await redirector.close();
    }
  });
});

describe('fetchOnlyTo', () => {
  it('refuses any other origin without sending anything', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const guarded = fetchOnlyTo('http://127.0.0.1:9');
    await expect(guarded('http://127.0.0.2:9/v1/messages', { method: 'POST' })).rejects.toThrow(/refused/);
    await expect(guarded('http://127.0.0.1:10/v1/messages')).rejects.toThrow(/refused/);
    await expect(guarded('https://127.0.0.1:9/v1/messages')).rejects.toThrow(/refused/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('never follows a redirect, whatever the caller asked for', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    await fetchOnlyTo('http://127.0.0.1:9')('http://127.0.0.1:9/v1/messages', { method: 'POST', redirect: 'follow' });
    expect(spy.mock.calls[0][1]).toMatchObject({ method: 'POST', redirect: 'error' });
  });
});

describe('a forced tool choice the target does not follow', () => {
  const withTool = (toolChoice: Neutral['toolChoice']): Neutral => ({
    ...NEUTRAL_SIMPLE,
    tools: [{ name: 'lookup_order', parameters: SCHEMA }, { name: 'other', parameters: SCHEMA }],
    toolChoice,
  });
  const WARNING = 'toolChoice: the target did not follow the forced tool choice';

  it.each(['openai', 'anthropic', 'google'] as const)('keeps the words a %s target answered with', async (provider) => {
    const result = await send(withTool('required'), provider, 'ignore-tools');
    expect(result.answer).toEqual({ text: 'Fake answer from ignore-tools to: What is my order status?', toolCalls: [], finish: 'stop' });
    expect(result.usage).toBeNull();
    expect(result.warnings).toEqual([WARNING]);
  });

  it('keeps a call to another tool than the one named', async () => {
    const result = await send(withTool({ type: 'tool', toolName: 'other' }), 'openai');
    expect(lastSeen().json.tool_choice).toEqual({ type: 'function', function: { name: 'other' } });
    expect(result.answer).toEqual({ text: '', toolCalls: [{ name: 'lookup_order', arguments: { query: 'What is my order sta' } }], finish: 'tool' });
    expect(result.usage).toBeNull();
    expect(result.warnings).toEqual([WARNING]);
  });

  it('keeps a tool call made although the choice was none', async () => {
    const result = await send(withTool('none'), 'openai');
    expect(lastSeen().json.tool_choice).toBe('none');
    expect(result.answer).toEqual({ text: '', toolCalls: [{ name: 'lookup_order', arguments: { query: 'What is my order sta' } }], finish: 'tool' });
    expect(result.warnings).toEqual([WARNING]);
  });

  it('still throws other errors', async () => {
    const error = await send(withTool('required'), 'anthropic', 'fail-500').catch((e: unknown) => e);
    expect(APICallError.isInstance(error)).toBe(true);
  });
});

describe('usageFrom', () => {
  it('is unknown, not zero, when the SDK reports only one of the counts', () => {
    expect(usageFrom({ inputTokens: 5, outputTokens: undefined })).toBeNull();
    expect(usageFrom({ inputTokens: undefined, outputTokens: 7 })).toBeNull();
    expect(usageFrom({ inputTokens: undefined, outputTokens: undefined })).toBeNull();
  });

  it('keeps both counts and the provider’s own usage', () => {
    expect(usageFrom({ inputTokens: 5, outputTokens: 7, raw: { a: 1 } })).toEqual({ inputTokens: 5, outputTokens: 7, estimated: false, raw: { a: 1 } });
    expect(usageFrom({ inputTokens: 0, outputTokens: 0 })).toEqual({ inputTokens: 0, outputTokens: 0, estimated: false });
  });
});

describe('a tool choice whose tool was not carried over', () => {
  const NOTE = 'tool_choice: dropped, the tool it requires was not carried over';

  it('is dropped with a note instead of naming a tool the target never sees', () => {
    const chat = toNeutral(
      recording('openai.chat', {
        ...simple['openai.chat'],
        tools: [{ type: 'function', function: { description: 'no name' } }, ...toolsFor['openai.chat']],
        tool_choice: { type: 'function', function: { name: 'search' } },
      }),
    );
    expect(chat.toolChoice).toBeUndefined();
    expect(chat.notCarriedOver).toEqual(['tools: an unreadable tool definition', NOTE]);

    const anthropic = toNeutral(
      recording('anthropic.messages', {
        ...simple['anthropic.messages'],
        tools: [{ type: 'web_search_20250305', name: 'web_search' }, ...toolsFor['anthropic.messages']],
        tool_choice: { type: 'tool', name: 'web_search' },
      }),
    );
    expect(anthropic.toolChoice).toBeUndefined();
    expect(anthropic.notCarriedOver).toEqual(['tools: web_search_20250305 tool', NOTE]);
  });

  it('is dropped with a note when it requires a tool and none was carried over', () => {
    const responses = toNeutral(
      recording('openai.responses', { ...simple['openai.responses'], tools: [{ type: 'custom', name: 'grep' }], tool_choice: 'required' }),
    );
    expect(responses.toolChoice).toBeUndefined();
    expect(responses.notCarriedOver).toEqual(['tools: custom tool', NOTE]);
  });

  it('is kept when its tool was carried over', () => {
    const anthropic = toNeutral(
      recording('anthropic.messages', { ...simple['anthropic.messages'], tools: toolsFor['anthropic.messages'], tool_choice: { type: 'tool', name: 'lookup_order' } }),
    );
    expect(anthropic.toolChoice).toEqual({ type: 'tool', toolName: 'lookup_order' });
    expect(anthropic.notCarriedOver).toEqual([]);
  });
});

describe('an image URL inside a recorded tool result', () => {
  it.each(['openai', 'google'] as const)('is not fetched from this machine when sending to %s', async (provider) => {
    const neutral = toNeutral(
      recording('anthropic.messages', {
        model: 'claude-x',
        max_tokens: 50,
        messages: [
          { role: 'user', content: 'Show me the parcel' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'photo', input: {} }] },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'here it is' }, { type: 'image', source: { type: 'url', url: IMAGE_URL } }] },
            ],
          },
        ],
      }),
    );
    expect(neutral.messages[2]).toEqual({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          id: 'toolu_1',
          name: 'photo',
          content: [{ type: 'text', text: 'here it is' }, { type: 'image', url: IMAGE_URL }],
        },
      ],
    });
    watchFetch();
    await send(neutral, provider);
    expect(requested).toEqual([`${fake.url}${PATH[provider]}`]);
  });
});
