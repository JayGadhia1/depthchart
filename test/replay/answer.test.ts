import { describe, expect, it } from 'vitest';
import { answerOf } from '../../src/replay/answer.js';
import { makeTarget } from '../../src/replay/types.js';
import type { EndpointKind } from '../../src/shared/types.js';
import { fakeNonStreamBody } from '../../src/demo/fake.js';

const KINDS: EndpointKind[] = ['openai.chat', 'openai.responses', 'anthropic.messages'];
const ask = (extra: object = {}) => ({ model: 'm', messages: [{ role: 'user', content: 'hello there' }], input: 'hello there', ...extra });

describe('answerOf', () => {
  it.each(KINDS)('reads a text answer (%s)', (kind) => {
    const answer = answerOf(kind, fakeNonStreamBody(ask(), kind));
    expect(answer).toEqual({ text: 'Fake answer from m to: hello there', toolCalls: [], finish: 'stop' });
  });

  it.each(KINDS)('reads a tool call with parsed arguments (%s)', (kind) => {
    const body = ask({ tools: [{ type: 'function', name: 'lookup', function: { name: 'lookup' } }] });
    const answer = answerOf(kind, fakeNonStreamBody(body, kind));
    expect(answer).toEqual({ text: '', toolCalls: [{ name: 'lookup', arguments: { query: 'hello there' } }], finish: 'tool' });
  });

  it.each(KINDS)('reads JSON text as text (%s)', (kind) => {
    const body = ask({ response_format: { type: 'json_object' }, text: { format: { type: 'json_object' } } });
    const answer = answerOf(kind, fakeNonStreamBody(body, kind));
    if (kind === 'anthropic.messages') return expect(answer?.text).toContain('Fake answer');
    expect(JSON.parse(answer!.text)).toEqual({ ok: true, echo: 'hello there' });
  });

  it('keeps raw arguments that do not parse', () => {
    const body = {
      choices: [{ message: { content: null, tool_calls: [{ function: { name: 'f', arguments: '{oops' } }] }, finish_reason: 'tool_calls' }],
    };
    expect(answerOf('openai.chat', body)?.toolCalls).toEqual([{ name: 'f', arguments: '{oops' }]);
  });

  it('reads custom tool calls', () => {
    const chat = {
      choices: [{ message: { content: null, tool_calls: [
        { type: 'custom', custom: { name: 'patch', input: 'raw text' } },
        { type: 'custom', custom: { name: 'j', input: '{"a":1}' } },
      ] }, finish_reason: 'tool_calls' }],
    };
    expect(answerOf('openai.chat', chat)).toEqual({
      text: '',
      toolCalls: [{ name: 'patch', arguments: 'raw text' }, { name: 'j', arguments: { a: 1 } }],
      finish: 'tool',
    });
    const responses = { status: 'completed', output: [{ type: 'custom_tool_call', name: 'patch', input: 'raw text' }] };
    expect(answerOf('openai.responses', responses)).toEqual({ text: '', toolCalls: [{ name: 'patch', arguments: 'raw text' }], finish: 'tool' });
  });

  it('maps a Responses status that is not finished to other', () => {
    for (const status of ['queued', 'in_progress', 'failed', 'cancelled']) {
      expect(answerOf('openai.responses', { status, output: [] })?.finish).toBe('other');
    }
    expect(answerOf('openai.responses', { status: 'completed', output: [] })?.finish).toBe('stop');
  });

  it('maps refusals', () => {
    expect(
      answerOf('openai.chat', { choices: [{ message: { content: null, refusal: 'No.' }, finish_reason: 'stop' }] })?.finish,
    ).toBe('refusal');
    expect(answerOf('openai.chat', { choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] })?.finish).toBe('refusal');
    expect(
      answerOf('openai.responses', { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No.' }] }] })?.finish,
    ).toBe('refusal');
    expect(answerOf('anthropic.messages', { type: 'message', content: [], stop_reason: 'refusal' })?.finish).toBe('refusal');
  });

  it('maps truncation', () => {
    expect(answerOf('openai.chat', { choices: [{ message: { content: 'ab' }, finish_reason: 'length' }] })).toMatchObject({ text: 'ab', finish: 'length' });
    expect(
      answerOf('openai.responses', { status: 'incomplete', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ab' }] }] }),
    ).toMatchObject({ text: 'ab', finish: 'length' });
    expect(answerOf('anthropic.messages', { type: 'message', content: [{ type: 'text', text: 'ab' }], stop_reason: 'max_tokens' })).toMatchObject({
      finish: 'length',
    });
  });

  it('joins text parts in order and maps unknown reasons to other', () => {
    const body = { type: 'message', content: [{ type: 'text', text: 'a' }, { type: 'thinking', thinking: 'x' }, { type: 'text', text: 'b' }], stop_reason: 'pause_turn' };
    expect(answerOf('anthropic.messages', body)).toMatchObject({ text: 'ab', finish: 'other' });
    expect(
      answerOf('openai.chat', { choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }, finish_reason: 'stop' }] })?.text,
    ).toBe('ab');
  });

  it('returns null for bodies that are not responses', () => {
    for (const kind of KINDS) {
      expect(answerOf(kind, { error: { message: 'bad' } })).toBeNull();
      expect(answerOf(kind, null)).toBeNull();
      expect(answerOf(kind, 'text')).toBeNull();
    }
    expect(answerOf('anthropic.messages', { type: 'error', error: {} })).toBeNull();
  });
});

describe('makeTarget', () => {
  it('builds a lowercase slug id, with a short hash when the slug changed the name', () => {
    expect(makeTarget('openai', 'GPT-5.1 mini/x')).toEqual({ id: expect.stringMatching(/^openai-gpt-5\.1-mini-x-[0-9a-f]{8}$/), provider: 'openai', model: 'GPT-5.1 mini/x' });
    expect(makeTarget('openai', 'gpt-5.1-mini')).toEqual({ id: 'openai-gpt-5.1-mini', provider: 'openai', model: 'gpt-5.1-mini' });
  });
});
