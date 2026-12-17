import type { EndpointKind } from '../shared/types.js';
import type { SseEvent } from './sse.js';

/** The stream could not be turned into one final response. */
export class AssemblyError extends Error {}

/** Events that carry something: not an empty data line, and not the [DONE] marker some gateways add everywhere. */
const meaningful = (events: SseEvent[]) => events.filter((event) => event.data !== '' && event.data !== '[DONE]');

function parse(event: SseEvent): any {
  try {
    return JSON.parse(event.data);
  } catch {
    throw new AssemblyError('a stream event was not valid JSON');
  }
}

function errorMessage(error: any): string {
  return typeof error?.message === 'string' ? error.message : 'the provider reported an error mid-stream';
}

/** OpenAI Chat Completions chunks -> one chat.completion object. */
function assembleChat(events: SseEvent[]): unknown {
  const chunks = meaningful(events).map(parse);
  if (chunks.length === 0) throw new AssemblyError('the stream had no chunks');

  // Taken from the first chunk that has them: Azure opens with a content-filter chunk whose id and model are empty.
  const firstWith = (pick: (chunk: any) => unknown) => chunks.map(pick).find((value) => value !== undefined && value !== '' && value !== 0);
  const out: any = {
    id: firstWith((chunk) => chunk?.id) ?? chunks[0]?.id,
    object: 'chat.completion',
    created: firstWith((chunk) => chunk?.created) ?? chunks[0]?.created,
    model: firstWith((chunk) => chunk?.model) ?? chunks[0]?.model,
  };
  const choices = new Map<number, any>();
  let usage: unknown;

  for (const chunk of chunks) {
    if (chunk?.error) throw new AssemblyError(errorMessage(chunk.error));
    if (chunk.system_fingerprint != null) out.system_fingerprint = chunk.system_fingerprint;
    if (chunk.service_tier != null) out.service_tier = chunk.service_tier;
    if (chunk.usage != null) usage = chunk.usage;

    for (const part of Array.isArray(chunk.choices) ? chunk.choices : []) {
      const index = typeof part.index === 'number' ? part.index : 0;
      let choice = choices.get(index);
      if (!choice) {
        choice = { index, message: { role: 'assistant', content: null }, finish_reason: null, toolCalls: new Map() };
        choices.set(index, choice);
      }
      const delta = part.delta ?? {};
      const message = choice.message;
      if (typeof delta.role === 'string') message.role = delta.role;
      if (typeof delta.content === 'string') message.content = (message.content ?? '') + delta.content;
      if (typeof delta.refusal === 'string') message.refusal = (message.refusal ?? '') + delta.refusal;
      if (typeof delta.reasoning_content === 'string') {
        message.reasoning_content = (message.reasoning_content ?? '') + delta.reasoning_content;
      }
      // the older single-function form of a tool call
      if (delta.function_call && typeof delta.function_call === 'object') {
        const call = (message.function_call ??= { name: '', arguments: '' });
        if (typeof delta.function_call.name === 'string') call.name += delta.function_call.name;
        if (typeof delta.function_call.arguments === 'string') call.arguments += delta.function_call.arguments;
      }
      for (const piece of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        let slot: number;
        if (typeof piece.index === 'number') slot = piece.index;
        else {
          // No index: some providers send one whole call per chunk. A new id starts a new call.
          const last = choice.toolCalls.size - 1;
          const lastId = choice.toolCalls.get(last)?.id;
          slot = last < 0 ? 0 : piece.id != null && lastId != null && piece.id !== lastId ? last + 1 : last;
        }
        let call = choice.toolCalls.get(slot);
        if (!call) {
          call = { function: { name: '', arguments: '' } };
          choice.toolCalls.set(slot, call);
        }
        if (piece.id != null) call.id = piece.id;
        if (piece.type != null) call.type = piece.type;
        if (typeof piece.function?.name === 'string') call.function.name += piece.function.name;
        if (typeof piece.function?.arguments === 'string') call.function.arguments += piece.function.arguments;
      }
      if (part.finish_reason != null) choice.finish_reason = part.finish_reason;
      if (part.logprobs != null) choice.logprobs = part.logprobs;
    }
  }

  out.choices = [...choices.values()]
    .sort((a, b) => a.index - b.index)
    .map(({ toolCalls, ...choice }) => {
      if (toolCalls.size > 0) {
        choice.message.tool_calls = [...toolCalls.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, call]) => ({ id: call.id, type: call.type, function: call.function }));
      }
      return choice;
    });
  if (usage !== undefined) out.usage = usage;
  return out;
}

/** OpenAI Responses events -> the response object carried by the terminal event. */
function assembleResponses(events: SseEvent[]): unknown {
  let last: unknown;
  for (const event of meaningful(events)) {
    const data = parse(event);
    const type = data?.type ?? event.event;
    if (type === 'error') throw new AssemblyError(errorMessage(data.error ?? data));
    if (RESPONSES_TERMINAL.has(type) && data.response) last = data.response;
  }
  if (last === undefined) throw new AssemblyError('the stream ended before the response was complete');
  return last;
}

/** Anthropic Messages events -> one message object. */
function assembleMessages(events: SseEvent[]): unknown {
  let message: any = null;
  const blocks: any[] = [];
  const inputJson = new Map<number, string>();

  for (const event of meaningful(events)) {
    const data = parse(event);
    const type = data?.type ?? event.event;
    switch (type) {
      case 'message_start':
        message = { ...data.message };
        break;
      case 'content_block_start': {
        const block = { ...data.content_block };
        blocks[data.index] = block;
        if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
          inputJson.set(data.index, '');
        }
        break;
      }
      case 'content_block_delta': {
        const block = blocks[data.index];
        const delta = data.delta ?? {};
        if (!block) break;
        if (delta.type === 'text_delta') block.text = (block.text ?? '') + delta.text;
        else if (delta.type === 'input_json_delta') {
          inputJson.set(data.index, (inputJson.get(data.index) ?? '') + delta.partial_json);
        } else if (delta.type === 'thinking_delta') block.thinking = (block.thinking ?? '') + delta.thinking;
        else if (delta.type === 'signature_delta') block.signature = delta.signature;
        else if (delta.type === 'citations_delta') (block.citations ??= []).push(delta.citation);
        break;
      }
      case 'content_block_stop': {
        const json = inputJson.get(data.index);
        if (json !== undefined && blocks[data.index]) {
          try {
            blocks[data.index].input = json === '' ? {} : JSON.parse(json);
          } catch {
            throw new AssemblyError('a tool call had arguments that were not valid JSON');
          }
          inputJson.delete(data.index);
        }
        break;
      }
      case 'message_delta':
        if (message) {
          Object.assign(message, data.delta);
          message.usage = { ...message.usage, ...data.usage };
        }
        break;
      case 'error':
        throw new AssemblyError(errorMessage(data.error));
      default:
        // ping, message_stop and event types added later carry nothing to keep
        break;
    }
  }

  if (!message) throw new AssemblyError('the stream had no message_start event');
  message.content = blocks.filter((block) => block !== undefined);
  return message;
}

const RESPONSES_TERMINAL = new Set(['response.completed', 'response.incomplete', 'response.failed']);

function eventType(event: SseEvent): string | undefined {
  if (event.event !== undefined) return event.event;
  try {
    const type = JSON.parse(event.data)?.type;
    return typeof type === 'string' ? type : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Did the stream reach its final event? Some SDKs hang up the moment they have
 * read it, before the provider closes the response; that is still a whole answer.
 */
export function isStreamComplete(kind: EndpointKind, events: SseEvent[]): boolean {
  if (kind === 'openai.chat') {
    // [DONE], or a finish reason: some OpenAI-compatible providers close the response without [DONE]
    return events.some((event) => {
      if (event.data === '[DONE]') return true;
      try {
        const choices = JSON.parse(event.data)?.choices;
        return Array.isArray(choices) && choices.some((choice) => choice?.finish_reason != null);
      } catch {
        return false;
      }
    });
  }
  if (kind === 'anthropic.messages') return events.some((event) => eventType(event) === 'message_stop');
  return events.some((event) => RESPONSES_TERMINAL.has(eventType(event) ?? ''));
}

/** Turns a recorded stream into the provider's non-streamed response shape. */
export function assembleStream(kind: EndpointKind, events: SseEvent[]): unknown {
  switch (kind) {
    case 'openai.chat':
      return assembleChat(events);
    case 'openai.responses':
      return assembleResponses(events);
    case 'anthropic.messages':
      return assembleMessages(events);
  }
}
