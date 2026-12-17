import type { EndpointKind } from '../shared/types.js';
import type { Answer } from './types.js';

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Text parts of a content value, in order. */
function textParts(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => isObject(part) && typeof part.text === 'string')
    .map((part) => (part as { text: string }).text)
    .join('');
}

function openaiChat(body: Record<string, unknown>): Answer | null {
  const choice = Array.isArray(body.choices) ? body.choices[0] : undefined;
  if (!isObject(choice) || !isObject(choice.message)) return null;
  const message = choice.message;
  const toolCalls: Answer['toolCalls'] = [];
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (isObject(call) && isObject(call.function)) {
        toolCalls.push({ name: String(call.function.name), arguments: parseArguments(call.function.arguments) });
      }
    }
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (isObject(call) && call.type === 'custom' && isObject(call.custom)) {
        toolCalls.push({ name: String(call.custom.name), arguments: parseArguments(call.custom.input) });
      }
    }
  }
  if (isObject(message.function_call)) {
    toolCalls.push({ name: String(message.function_call.name), arguments: parseArguments(message.function_call.arguments) });
  }
  const reasons: Record<string, Answer['finish']> = {
    stop: 'stop',
    length: 'length',
    tool_calls: 'tool',
    function_call: 'tool',
    content_filter: 'refusal',
  };
  const refused = typeof message.refusal === 'string' && message.refusal !== '';
  const finish = refused ? 'refusal' : (reasons[String(choice.finish_reason)] ?? 'other');
  return { text: textParts(message.content), toolCalls, finish };
}

function openaiResponses(body: Record<string, unknown>): Answer | null {
  if (!Array.isArray(body.output)) return null;
  let text = '';
  const toolCalls: Answer['toolCalls'] = [];
  let refused = false;
  for (const item of body.output) {
    if (!isObject(item)) continue;
    if (item.type === 'function_call') {
      toolCalls.push({ name: String(item.name), arguments: parseArguments(item.arguments) });
    } else if (item.type === 'custom_tool_call') {
      toolCalls.push({ name: String(item.name), arguments: parseArguments(item.input) });
    } else if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!isObject(part)) continue;
        if (part.type === 'refusal') refused = true;
        else if (typeof part.text === 'string') text += part.text;
      }
    }
  }
  // queued, in_progress, failed and cancelled bodies are not finished answers
  if (body.status !== 'completed' && body.status !== 'incomplete') return { text, toolCalls, finish: 'other' };
  const finish = toolCalls.length > 0 ? 'tool' : refused ? 'refusal' : body.status === 'incomplete' ? 'length' : 'stop';
  return { text, toolCalls, finish };
}

function anthropicMessages(body: Record<string, unknown>): Answer | null {
  if (!Array.isArray(body.content) || body.type === 'error') return null;
  let text = '';
  const toolCalls: Answer['toolCalls'] = [];
  for (const block of body.content) {
    if (!isObject(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') text += block.text;
    else if (block.type === 'tool_use') toolCalls.push({ name: String(block.name), arguments: block.input ?? {} });
  }
  const reasons: Record<string, Answer['finish']> = {
    end_turn: 'stop',
    stop_sequence: 'stop',
    max_tokens: 'length',
    tool_use: 'tool',
    refusal: 'refusal',
  };
  return { text, toolCalls, finish: reasons[String(body.stop_reason)] ?? 'other' };
}

/** An answer from a non-streaming response body, or null when the body is not a recognisable response. */
export function answerOf(kind: EndpointKind, responseBody: unknown): Answer | null {
  if (!isObject(responseBody)) return null;
  if (kind === 'openai.chat') return openaiChat(responseBody);
  if (kind === 'openai.responses') return openaiResponses(responseBody);
  return anthropicMessages(responseBody);
}
