import type { EndpointKind, Usage } from '../shared/types.js';

const isObject = (x: unknown): x is Record<string, any> => typeof x === 'object' && x !== null && !Array.isArray(x);
const list = (x: unknown): any[] => (Array.isArray(x) ? x : []);
const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0);

/** Token usage as the provider reported it, or null when it reported none. */
export function extractUsage(kind: EndpointKind, responseBody: unknown): Usage | null {
  const raw = isObject(responseBody) ? responseBody.usage : undefined;
  if (!isObject(raw)) return null;
  if (kind === 'openai.chat') {
    if (typeof raw.prompt_tokens !== 'number') return null;
    return { inputTokens: raw.prompt_tokens, outputTokens: num(raw.completion_tokens), estimated: false, raw };
  }
  if (typeof raw.input_tokens !== 'number') return null;
  if (kind === 'openai.responses') {
    return { inputTokens: raw.input_tokens, outputTokens: num(raw.output_tokens), estimated: false, raw };
  }
  // Anthropic reports cached input separately; together they are the prompt.
  return {
    inputTokens: raw.input_tokens + num(raw.cache_creation_input_tokens) + num(raw.cache_read_input_tokens),
    outputTokens: num(raw.output_tokens),
    estimated: false,
    raw,
  };
}

/** A rough count: about four characters per token. Only ever shown as an estimate. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const json = (x: unknown): string => (x === undefined ? '' : typeof x === 'string' ? x : JSON.stringify(x));

function answerText(kind: EndpointKind, body: Record<string, any>): string {
  if (kind === 'openai.chat') {
    return list(body.choices)
      .map((choice) => {
        const message = isObject(choice?.message) ? choice.message : {};
        const calls = list(message.tool_calls).map((call) => json(call?.function?.arguments));
        return json(message.content ?? '') + calls.join('');
      })
      .join('');
  }
  if (kind === 'openai.responses') {
    return list(body.output)
      .map((item) =>
        item?.type === 'function_call'
          ? json(item.arguments)
          : list(item?.content)
              .map((part) => (typeof part?.text === 'string' ? part.text : ''))
              .join(''),
      )
      .join('');
  }
  return list(body.content)
    .map((block) => (block?.type === 'tool_use' ? json(block.input) : typeof block?.text === 'string' ? block.text : ''))
    .join('');
}

/** Used only when the provider reported no usage. Always marked estimated. */
export function estimateUsage(kind: EndpointKind, requestBody: unknown, responseBody: unknown): Usage {
  const request = isObject(requestBody) ? requestBody : {};
  const response = isObject(responseBody) ? responseBody : {};
  const input = json(request.messages ?? request.input) + json(request.system ?? request.instructions) + json(request.tools);
  return {
    inputTokens: estimateTokens(input),
    outputTokens: estimateTokens(answerText(kind, response)),
    estimated: true,
  };
}
