import { expect, it } from 'vitest';
import { AssemblyError, assembleStream, isStreamComplete } from '../../src/record/assemble.js';
import { SseParser, type SseEvent } from '../../src/record/sse.js';
import type { EndpointKind } from '../../src/shared/types.js';
import { fakeNonStreamBody, fakeStreamBytes } from '../../src/demo/fake.js';
import { text, tool, USER_TEXT } from '../helpers.js';

const kinds: EndpointKind[] = ['openai.chat', 'openai.responses', 'anthropic.messages'];

const parse = (bytes: Buffer, size: number) => {
  const p = new SseParser();
  const events: SseEvent[] = [];
  for (let i = 0; i < bytes.length; i += size) events.push(...p.push(bytes.subarray(i, i + size)));
  events.push(...p.end());
  return events;
};

for (const kind of kinds) {
  for (const size of [1, 7, 4096]) {
    it(`${kind}: assembled stream equals the non-streamed body (chunks of ${size})`, () => {
      expect(assembleStream(kind, parse(fakeStreamBytes(text, kind), size))).toEqual(fakeNonStreamBody(text, kind));
    });
  }
}

it('openai.chat: joins tool-call argument pieces', () => {
  const out: any = assembleStream('openai.chat', parse(fakeStreamBytes(tool, 'openai.chat'), 64));
  expect(out.choices[0].finish_reason).toBe('tool_calls');
  expect(JSON.parse(out.choices[0].message.tool_calls[0].function.arguments)).toEqual({
    query: USER_TEXT.slice(0, 20),
  });
  expect(out).toEqual(fakeNonStreamBody(tool, 'openai.chat'));
});

it('anthropic.messages: parses tool input and tolerates ping', () => {
  const out: any = assembleStream('anthropic.messages', parse(fakeStreamBytes(tool, 'anthropic.messages'), 64));
  expect(out.stop_reason).toBe('tool_use');
  expect(out.content[0]).toMatchObject({
    type: 'tool_use',
    name: 'lookup_order',
    input: { query: USER_TEXT.slice(0, 20) },
  });
  expect(out).toEqual(fakeNonStreamBody(tool, 'anthropic.messages'));
});

it('openai.chat: omits usage when the stream carried none', () => {
  const body = { ...text, stream_options: undefined };
  const out: any = assembleStream('openai.chat', parse(fakeStreamBytes(body, 'openai.chat'), 64));
  expect(out).not.toHaveProperty('usage');
});

it('openai.chat: keeps several choices apart', () => {
  const chunk = (index: number, delta: unknown, finish: string | null = null) => ({
    data: JSON.stringify({ id: 'c', created: 1, model: 'm', choices: [{ index, delta, finish_reason: finish }] }),
  });
  const out: any = assembleStream('openai.chat', [
    chunk(1, { role: 'assistant', content: 'B' }),
    chunk(0, { role: 'assistant', content: 'A' }),
    chunk(0, { content: 'a' }, 'stop'),
    chunk(1, { content: 'b' }, 'length'),
    { data: '[DONE]' },
  ]);
  expect(out.choices).toEqual([
    { index: 0, message: { role: 'assistant', content: 'Aa' }, finish_reason: 'stop' },
    { index: 1, message: { role: 'assistant', content: 'Bb' }, finish_reason: 'length' },
  ]);
});

it('openai.chat: an error chunk fails assembly', () => {
  expect(() =>
    assembleStream('openai.chat', [{ data: '{"error":{"message":"The server had an error","type":"server_error"}}' }]),
  ).toThrow(/The server had an error/);
});

it('anthropic.messages: collects thinking text and its signature', () => {
  const ev = (type: string, data: Record<string, unknown>) => ({ event: type, data: JSON.stringify({ type, ...data }) });
  const out: any = assembleStream('anthropic.messages', [
    ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], usage: { input_tokens: 1, output_tokens: 0 } } }),
    ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
    ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Let me ' } }),
    ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'think.' } }),
    ev('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig' } }),
    ev('content_block_stop', { index: 0 }),
    ev('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
    ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Done.' } }),
    ev('content_block_stop', { index: 1 }),
    ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } }),
    ev('message_stop', {}),
  ]);
  expect(out.content).toEqual([
    { type: 'thinking', thinking: 'Let me think.', signature: 'sig' },
    { type: 'text', text: 'Done.' },
  ]);
  expect(out.usage).toEqual({ input_tokens: 1, output_tokens: 9 });
});

it('anthropic.messages: an error event fails assembly', () => {
  expect(() =>
    assembleStream('anthropic.messages', [
      { event: 'error', data: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}' },
    ]),
  ).toThrow(/Overloaded/);
});

it('openai.responses: a stream with no terminal event fails assembly', () => {
  expect(() =>
    assembleStream('openai.responses', [
      { event: 'response.created', data: '{"type":"response.created","response":{}}' },
    ]),
  ).toThrow(AssemblyError);
});

it('an empty stream fails assembly', () => {
  for (const k of kinds) expect(() => assembleStream(k, [])).toThrow(AssemblyError);
});

it('data that is not JSON fails assembly instead of crashing', () => {
  for (const k of kinds) expect(() => assembleStream(k, [{ data: '{not json' }])).toThrow(AssemblyError);
});

it('knows a whole stream from one that was cut short', () => {
  for (const kind of kinds) {
    const events = parse(fakeStreamBytes(text, kind), 4096);
    expect(isStreamComplete(kind, events), kind).toBe(true);
    // chat ends with: the finish_reason chunk, the usage chunk, [DONE]
    const cut = kind === 'openai.chat' ? events.slice(0, -3) : events.slice(0, -1);
    expect(isStreamComplete(kind, cut), `${kind} without its ending`).toBe(false);
    expect(isStreamComplete(kind, []), `${kind} empty`).toBe(false);
  }
  // Anthropic's last event is message_stop; message_delta alone is not the end
  const anthropic = parse(fakeStreamBytes(text, 'anthropic.messages'), 4096);
  expect(anthropic.at(-1)!.event).toBe('message_stop');
});

it('openai.chat: a stream with a finish reason is whole even without [DONE]', () => {
  // some OpenAI-compatible providers just close the response after the last chunk
  const events = parse(fakeStreamBytes(text, 'openai.chat'), 4096).filter((e) => e.data !== '[DONE]');
  expect(isStreamComplete('openai.chat', events)).toBe(true);
});

it('ignores empty data lines and a stray [DONE] on every endpoint', () => {
  for (const kind of kinds) {
    const events = parse(fakeStreamBytes(text, kind), 4096);
    const noisy = [{ data: '' }, ...events, { data: '[DONE]' }];
    expect(assembleStream(kind, noisy), kind).toEqual(fakeNonStreamBody(text, kind));
  }
});

const chatChunk = (delta: unknown, finish: string | null = null) => ({
  data: JSON.stringify({ id: 'c', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] }),
});

it('openai.chat: keeps a legacy function_call', () => {
  const out: any = assembleStream('openai.chat', [
    chatChunk({ role: 'assistant', content: null, function_call: { name: 'get_weather', arguments: '' } }),
    chatChunk({ function_call: { arguments: '{"city":' } }),
    chatChunk({ function_call: { arguments: '"Leeds"}' } }),
    chatChunk({}, 'function_call'),
  ]);
  expect(out.choices[0]).toEqual({
    index: 0,
    message: { role: 'assistant', content: null, function_call: { name: 'get_weather', arguments: '{"city":"Leeds"}' } },
    finish_reason: 'function_call',
  });
});

it('openai.chat: keeps tool calls apart when chunks carry no index', () => {
  const call = (id: string, name: string, args: string) => ({ id, type: 'function', function: { name, arguments: args } });
  const out: any = assembleStream('openai.chat', [
    chatChunk({ role: 'assistant', tool_calls: [call('call_1', 'get_weather', '{"city":"Leeds"}')] }),
    chatChunk({ tool_calls: [call('call_2', 'get_time', '{}')] }),
    chatChunk({}, 'tool_calls'),
  ]);
  expect(out.choices[0].message.tool_calls).toEqual([
    call('call_1', 'get_weather', '{"city":"Leeds"}'),
    call('call_2', 'get_time', '{}'),
  ]);
});

it('openai.chat: takes id, model and created from the first chunk that has them', () => {
  // Azure opens with a content-filter chunk whose id and model are empty
  const out: any = assembleStream('openai.chat', [
    { data: JSON.stringify({ id: '', object: 'chat.completion.chunk', created: 0, model: '', choices: [], prompt_filter_results: [{}] }) },
    { data: JSON.stringify({ id: 'chatcmpl-9', created: 1765, model: 'gpt-x', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' }, finish_reason: null }] }) },
    { data: JSON.stringify({ id: 'chatcmpl-9', created: 1765, model: 'gpt-x', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) },
    { data: '[DONE]' },
  ]);
  expect(out).toMatchObject({ id: 'chatcmpl-9', model: 'gpt-x', created: 1765 });
});
