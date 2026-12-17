import type { EndpointKind } from '../../src/shared/types.js';

/** One message of a recorded request, as text. Every field comes from the recording, so it is only ever shown as text. */
export interface Turn {
  role: string;
  text: string;
  toolCalls: Array<{ name: string; arguments: string }>;
}

type Item = Record<string, unknown>;

const isObject = (x: unknown): x is Item => typeof x === 'object' && x !== null && !Array.isArray(x);
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const str = (x: unknown) => (typeof x === 'string' ? x : '');

const ROLES: Record<string, string> = {
  system: 'System',
  developer: 'Developer',
  user: 'User',
  assistant: 'Assistant',
  model: 'Assistant',
  tool: 'Tool result',
  function: 'Tool result',
};

const roleOf = (role: unknown) => (typeof role === 'string' ? (ROLES[role] ?? role) : 'Message');

/** Tool arguments as indented JSON; a string that is not JSON as it is. */
export function argumentsText(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** A part that is not text, named by its type: an image, a file, a tool result. */
const placeholder = (type: string) => (/image/.test(type) ? '[image]' : /audio/.test(type) ? '[audio]' : /file|document/.test(type) ? '[file]' : `[${type}]`);

/**
 * The text and tool calls of a message's content, in any of the three formats: a
 * string, or a list of parts (text, images, tool calls and tool results).
 */
function contentOf(content: unknown): { text: string; toolCalls: Turn['toolCalls']; onlyResults: boolean } {
  if (typeof content === 'string') return { text: content, toolCalls: [], onlyResults: false };
  const texts: string[] = [];
  const toolCalls: Turn['toolCalls'] = [];
  let results = 0;
  let others = 0;
  for (const part of list(content)) {
    if (!isObject(part)) continue;
    const type = str(part.type);
    if (type === 'tool_use') {
      toolCalls.push({ name: str(part.name), arguments: argumentsText(part.input) });
      others += 1;
    } else if (type === 'tool_result') {
      texts.push(contentOf(part.content).text);
      results += 1;
    } else if (typeof part.text === 'string') {
      texts.push(part.text);
      others += 1;
    } else if (type) {
      texts.push(placeholder(type));
      others += 1;
    }
  }
  return { text: texts.join('\n'), toolCalls, onlyResults: results > 0 && others === 0 };
}

/** A Chat Completions or Messages message. */
function messageTurn(message: unknown): Turn | null {
  if (!isObject(message)) return null;
  const { text, toolCalls, onlyResults } = contentOf(message.content);
  for (const call of list(message.tool_calls)) {
    if (!isObject(call)) continue;
    const fn = isObject(call.function) ? call.function : isObject(call.custom) ? call.custom : null;
    if (fn) toolCalls.push({ name: str(fn.name), arguments: argumentsText(fn.arguments ?? fn.input) });
  }
  if (isObject(message.function_call)) {
    toolCalls.push({ name: str(message.function_call.name), arguments: argumentsText(message.function_call.arguments) });
  }
  return { role: onlyResults ? 'Tool result' : roleOf(message.role), text, toolCalls };
}

/** A Responses API input item: a message, a tool call, a tool's output, or something else named by its type. */
function itemTurn(item: unknown): Turn | null {
  if (!isObject(item)) return null;
  const type = str(item.type);
  if (type === 'function_call' || type === 'custom_tool_call') {
    return { role: 'Assistant', text: '', toolCalls: [{ name: str(item.name), arguments: argumentsText(item.arguments ?? item.input) }] };
  }
  if (type === 'function_call_output' || type === 'custom_tool_call_output') {
    return { role: 'Tool result', text: typeof item.output === 'string' ? item.output : contentOf(item.output).text, toolCalls: [] };
  }
  if (type === '' || type === 'message') return messageTurn(item);
  return { role: type, text: `[${type}]`, toolCalls: [] };
}

const present = (turn: Turn | null): turn is Turn => turn !== null;

/** A turn as one text: its words, then each tool call as name(arguments). */
const turnText = (turn: Turn) => [turn.text, ...turn.toolCalls.map((call) => `${call.name}(${call.arguments})`)].filter(Boolean).join('\n\n');

/**
 * The answer a recorded response gave, as text: what the model said, then the tools it
 * called. Empty when the body holds no answer (an error, say). Never throws.
 */
export function answerTextOf(kind: EndpointKind, body: unknown): string {
  if (!isObject(body)) return '';
  if (kind === 'anthropic.messages') {
    const { text, toolCalls } = contentOf(body.content);
    return turnText({ role: 'Assistant', text, toolCalls });
  }
  if (kind === 'openai.responses') {
    const said = list(body.output).filter((item) => isObject(item) && ['message', 'function_call', 'custom_tool_call'].includes(str(item.type)));
    return said.map(itemTurn).filter(present).map(turnText).filter(Boolean).join('\n\n');
  }
  const choice = list(body.choices)[0];
  const turn = isObject(choice) ? messageTurn(choice.message) : null;
  return turn ? turnText(turn) : '';
}
