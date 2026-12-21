import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import {
  generateText,
  isStepCount,
  jsonSchema,
  Output,
  tool,
  ToolChoiceViolationError,
  type CallWarning,
  type Experimental_DownloadFunction,
  type FinishReason,
  type JSONSchema7,
  type LanguageModel,
  type ModelMessage,
  type OutputInterface,
  type ToolResultPart,
  type ToolSet,
} from 'ai';
import type { Recording, Usage } from '../shared/types.js';
import { imageMediaType, inlineFile, parseDataUrl } from './count.js';
import { limitedResponse } from './limit.js';
import type { Answer, Target } from './types.js';
import { newWire, watchedFetch, type Wire } from './wire.js';

// ---- the provider-neutral request ------------------------------------------

/**
 * An image is a base64 data URL or an http(s) URL, as recorded. A file is an inline PDF, its
 * bytes in base64: every target takes one (Anthropic as a document, OpenAI as a file, Google as
 * inline data), and the estimate counts its pages.
 */
export type NeutralPart =
  | { type: 'text'; text: string }
  | { type: 'image'; url: string }
  | { type: 'file'; mediaType: 'application/pdf'; data: string; filename?: string };

export interface NeutralToolCall {
  type: 'tool-call';
  id: string;
  name: string;
  arguments: unknown;
}

export interface NeutralToolResult {
  type: 'tool-result';
  id: string;
  name: string;
  content: NeutralPart[];
  isError?: boolean;
}

export type NeutralMessage =
  | { role: 'user'; content: NeutralPart[] }
  | { role: 'assistant'; content: Array<{ type: 'text'; text: string } | NeutralToolCall> }
  | { role: 'tool'; content: NeutralToolResult[] };

export interface NeutralTool {
  name: string;
  description?: string;
  /** A JSON schema. */
  parameters: Record<string, unknown>;
  strict?: boolean;
}

export type NeutralToolChoice = 'auto' | 'none' | 'required' | { type: 'tool'; toolName: string };

/** The JSON schema structured output asked the answer to follow, as recorded. */
export interface NeutralJsonSchema {
  schema: Record<string, unknown>;
  name?: string;
  description?: string;
  /** OpenAI's strict mode, as recorded; a target is only asked for it when the recording was. */
  strict?: boolean;
}

/**
 * A recorded request in a shape no provider owns. It is plain JSON and does
 * not use the AI SDK's types, so an SDK upgrade only touches `sendConverted`.
 */
export interface Neutral {
  system: string;
  messages: NeutralMessage[];
  tools: NeutralTool[];
  toolChoice?: NeutralToolChoice;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stop?: string[];
  json?: boolean;
  /** The schema the answer was asked to follow, with `json`; left out for JSON mode without one. */
  jsonSchema?: NeutralJsonSchema;
  /** Request fields that were set and not sent, and things sent in a weaker form. */
  notCarriedOver: string[];
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isString = (x: unknown): x is string => typeof x === 'string';
const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** Never listed as lost: the replay sets the model, and always asks for one non-streamed answer. */
const NEVER_LISTED = new Set(['model', 'stream', 'stream_options']);

/** Names from a recording appear in notes; keep a hostile one short. */
const short = (x: unknown) => String(x).slice(0, 40);

/**
 * At most this many notes name something from the request (a field, a key, a role, a type of
 * content or tool); a recording can hold any number of names, and the rest are counted.
 */
const MAX_NAMED_NOTES = 20;

/** Beta headers name features of one provider's API; a converted call never sends them. */
const BETA_HEADERS = ['anthropic-beta', 'openai-beta'];

/** Tool input must be an object for Anthropic and Google; a call with no arguments may have been recorded as ''. */
function parseArguments(raw: unknown): unknown {
  if (!isString(raw)) return raw ?? {};
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Only images the provider can be handed as they are: inline base64, or a web address. */
function imageUrl(url: unknown): string | undefined {
  if (!isString(url)) return undefined;
  return /^data:[^;,]+;base64,/i.test(url) || (/^https?:\/\//i.test(url) && URL.canParse(url)) ? url : undefined;
}

/** An inline PDF as a neutral part, or undefined when the data is not one. */
function pdfPart(data: unknown, mediaType: unknown, filename: unknown): NeutralPart | undefined {
  const file = inlineFile(data, mediaType, filename);
  if (file?.kind !== 'pdf') return undefined;
  return { type: 'file', mediaType: 'application/pdf', data: file.bytes.toString('base64'), ...(isString(filename) && filename !== '' && { filename }) };
}

class Reader {
  readonly system: string[] = [];
  readonly messages: NeutralMessage[] = [];
  readonly tools: NeutralTool[] = [];
  readonly settings: Omit<Neutral, 'system' | 'messages' | 'tools' | 'notCarriedOver'> = {};
  private readonly notes = new Set<string>();
  /** Notes that name something from the request: those kept in `notes`, and those past the limit. */
  private namedNotes = 0;
  private readonly unnamed = new Set<string>();
  /** Tool call id to tool name: results in the OpenAI and Anthropic formats carry only the id. */
  private readonly callNames = new Map<string, string>();
  private conversationStarted = false;

  note(text: string) {
    this.notes.add(text);
  }

  /** A note that names something from the request: kept while there are fewer than MAX_NAMED_NOTES, else counted. */
  named(text: string) {
    if (this.notes.has(text)) return;
    if (this.namedNotes < MAX_NAMED_NOTES) {
      this.namedNotes += 1;
      this.notes.add(text);
    } else this.unnamed.add(text);
  }

  lostContent(where: string, type: unknown) {
    if (type === undefined) this.note(`${where}: unreadable content`);
    else this.named(`${where}: ${short(type)} content`);
  }

  addSystem(where: string, text: string) {
    if (this.conversationStarted) this.note(`${where}: a system message inside the conversation was moved to the system prompt`);
    if (text !== '') this.system.push(text);
  }

  addUser(content: NeutralPart[]) {
    this.conversationStarted = true;
    if (content.length > 0) this.messages.push({ role: 'user', content });
  }

  /** Consecutive assistant items (Responses lists text and each call separately) become one message. */
  addAssistant(content: Array<{ type: 'text'; text: string } | NeutralToolCall>) {
    this.conversationStarted = true;
    if (content.length === 0) return;
    for (const part of content) if (part.type === 'tool-call') this.callNames.set(part.id, part.name);
    const last = this.messages.at(-1);
    if (last?.role === 'assistant') last.content.push(...content);
    else this.messages.push({ role: 'assistant', content });
  }

  addToolResult(id: string, content: NeutralPart[], isError: boolean) {
    this.conversationStarted = true;
    const result: NeutralToolResult = { type: 'tool-result', id, name: this.callNames.get(id) ?? 'tool', content };
    if (isError) result.isError = true;
    const last = this.messages.at(-1);
    if (last?.role === 'tool') last.content.push(result);
    else this.messages.push({ role: 'tool', content: [result] });
  }

  addTool(name: unknown, description: unknown, parameters: unknown, strict: unknown) {
    if (!isString(name) || name === '') return this.note('tools: an unreadable tool definition');
    const tool: NeutralTool = { name, parameters: isObject(parameters) ? parameters : { type: 'object', properties: {} } };
    if (isString(description)) tool.description = description;
    if (strict === true) tool.strict = true;
    this.tools.push(tool);
  }

  /** Reads each set top-level field with its handler, and names every other one. */
  fields(body: Record<string, unknown>, handlers: Record<string, (value: unknown, field: string) => void>) {
    for (const [field, value] of Object.entries(body)) {
      if (value === undefined || value === null || NEVER_LISTED.has(field)) continue;
      const handle = Object.hasOwn(handlers, field) ? handlers[field] : undefined;
      if (handle) handle(value, field);
      else this.named(short(field));
    }
  }

  number(key: 'temperature' | 'topP' | 'maxTokens') {
    return (value: unknown, field: string) => {
      if (isNumber(value)) this.settings[key] = value;
      else this.note(field);
    };
  }

  json() {
    this.settings.json = true;
  }

  /**
   * Structured output: JSON mode and the schema the answer was asked to follow. `field` names
   * where it was recorded, for the note when no schema was.
   */
  jsonSchema(field: string, format: Record<string, unknown>) {
    this.settings.json = true;
    if (!isObject(format.schema)) return this.note(`${field}: no schema was recorded, so only JSON mode was asked for`);
    const schema: NeutralJsonSchema = { schema: format.schema };
    if (isString(format.name) && format.name !== '') schema.name = format.name;
    if (isString(format.description) && format.description !== '') schema.description = format.description;
    if (format.strict === true) schema.strict = true;
    this.settings.jsonSchema = schema;
  }

  build(): Neutral {
    // a choice that names, or requires, a tool the target never sees would only be rejected
    const choice = this.settings.toolChoice;
    const unmet =
      typeof choice === 'object' ? !this.tools.some((t) => t.name === choice.toolName) : choice === 'required' && this.tools.length === 0;
    if (unmet) {
      delete this.settings.toolChoice;
      this.note('tool_choice: dropped, the tool it requires was not carried over');
    }
    if (this.unnamed.size > 0) this.note(`and ${this.unnamed.size} more not named here`);
    return { system: this.system.join('\n\n'), messages: this.messages, tools: this.tools, ...this.settings, notCarriedOver: [...this.notes] };
  }
}

// ---- OpenAI Chat Completions -------------------------------------------------

/** `files`: a user's message, where an inline PDF is carried; anywhere else it is named as not carried. */
function chatParts(r: Reader, content: unknown, files = false): NeutralPart[] {
  if (isString(content)) return content === '' ? [] : [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  const parts: NeutralPart[] = [];
  for (const part of content) {
    if (!isObject(part)) {
      r.lostContent('messages', undefined);
    } else if ((part.type === 'text' || part.type === 'refusal') && isString(part.text ?? part.refusal)) {
      const text = String(part.text ?? part.refusal);
      if (text !== '') parts.push({ type: 'text', text });
    } else if (part.type === 'image_url') {
      const image = isObject(part.image_url) ? part.image_url : { url: part.image_url };
      const url = imageUrl(image.url);
      if (url) parts.push({ type: 'image', url });
      else r.lostContent('messages', 'image_url');
      if (image.detail != null && image.detail !== 'auto') r.note('messages: image detail');
    } else if (files && part.type === 'file' && isObject(part.file) && pdfPart(part.file.file_data, undefined, part.file.filename)) {
      parts.push(pdfPart(part.file.file_data, undefined, part.file.filename)!);
    } else {
      r.lostContent('messages', part.type === 'text' ? undefined : part.type);
    }
  }
  return parts;
}

function chatMessages(r: Reader, value: unknown) {
  if (!Array.isArray(value)) return r.note('messages');
  for (const message of value) {
    if (!isObject(message)) {
      r.note('messages: an unreadable message');
      continue;
    }
    if (message.name != null) r.note('messages: name');
    switch (message.role) {
      case 'system':
      case 'developer':
        r.addSystem('messages', chatParts(r, message.content).map((p) => (p.type === 'text' ? p.text : '')).join('\n'));
        break;
      case 'user':
        r.addUser(chatParts(r, message.content, true));
        break;
      case 'assistant': {
        const content: Array<{ type: 'text'; text: string } | NeutralToolCall> = [];
        for (const part of chatParts(r, message.content)) if (part.type === 'text') content.push(part);
        if (isString(message.refusal) && message.refusal !== '') content.push({ type: 'text', text: message.refusal });
        for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
          if (isObject(call) && isString(call.id) && isObject(call.function) && isString(call.function.name)) {
            content.push({ type: 'tool-call', id: call.id, name: call.function.name, arguments: parseArguments(call.function.arguments) });
          } else {
            r.lostContent('messages', isObject(call) ? `${short(call.type)} tool call` : undefined);
          }
        }
        if (message.function_call != null) r.lostContent('messages', 'function_call');
        if (message.audio != null) r.lostContent('messages', 'audio');
        r.addAssistant(content);
        break;
      }
      case 'tool':
        if (!isString(message.tool_call_id)) r.lostContent('messages', 'tool');
        else r.addToolResult(message.tool_call_id, chatParts(r, message.content), false);
        break;
      default:
        r.named(`messages: ${short(message.role)} message`);
    }
  }
}

function chatToolChoice(r: Reader, value: unknown, field: string) {
  if (value === 'auto' || value === 'none' || value === 'required') r.settings.toolChoice = value;
  else if (isObject(value) && value.type === 'function' && isObject(value.function) && isString(value.function.name)) {
    r.settings.toolChoice = { type: 'tool', toolName: value.function.name };
  } else r.note(field);
}

function readChat(r: Reader, body: Record<string, unknown>) {
  r.fields(body, {
    messages: (value) => chatMessages(r, value),
    tools: (value, field) => {
      if (!Array.isArray(value)) return r.note(field);
      for (const entry of value) {
        if (isObject(entry) && entry.type === 'function' && isObject(entry.function)) {
          r.addTool(entry.function.name, entry.function.description, entry.function.parameters, entry.function.strict);
        } else if (isObject(entry) && entry.type !== 'function') r.named(`tools: ${short(entry.type)} tool`);
        else r.note('tools: an unreadable tool definition');
      }
    },
    tool_choice: (value, field) => chatToolChoice(r, value, field),
    temperature: r.number('temperature'),
    top_p: r.number('topP'),
    max_tokens: (value, field) => {
      if (body.max_completion_tokens == null) r.number('maxTokens')(value, field);
    },
    max_completion_tokens: r.number('maxTokens'),
    stop: (value, field) => {
      const stop = (isString(value) ? [value] : Array.isArray(value) ? value : []).filter(isString);
      if (stop.length > 0) r.settings.stop = stop;
      else if (!Array.isArray(value)) r.note(field);
    },
    response_format: (value, field) => {
      const format = isObject(value) ? value : {};
      if (format.type === 'json_object') r.json();
      else if (format.type === 'json_schema') r.jsonSchema('response_format.json_schema', isObject(format.json_schema) ? format.json_schema : {});
      else if (format.type !== 'text') r.note(field);
    },
  });
}

// ---- OpenAI Responses --------------------------------------------------------

/** `files`: a user's message, where an inline PDF is carried; anywhere else it is named as not carried. */
function responsesParts(r: Reader, content: unknown, files = false): NeutralPart[] {
  if (isString(content)) return content === '' ? [] : [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  const parts: NeutralPart[] = [];
  for (const part of content) {
    if (!isObject(part)) {
      r.lostContent('input', undefined);
    } else if ((part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') && isString(part.text)) {
      if (part.text !== '') parts.push({ type: 'text', text: part.text });
    } else if (part.type === 'refusal' && isString(part.refusal)) {
      parts.push({ type: 'text', text: part.refusal });
    } else if (part.type === 'input_image') {
      const url = imageUrl(part.image_url);
      if (url) parts.push({ type: 'image', url });
      else r.lostContent('input', 'input_image');
      if (part.detail != null && part.detail !== 'auto') r.note('input: image detail');
    } else if (files && part.type === 'input_file' && pdfPart(part.file_data, undefined, part.filename)) {
      parts.push(pdfPart(part.file_data, undefined, part.filename)!);
    } else {
      r.lostContent('input', part.type);
    }
  }
  return parts;
}

function responsesInput(r: Reader, value: unknown) {
  if (isString(value)) return r.addUser(value === '' ? [] : [{ type: 'text', text: value }]);
  if (!Array.isArray(value)) return r.note('input');
  for (const item of value) {
    if (!isObject(item)) {
      r.note('input: an unreadable item');
    } else if (item.type === undefined || item.type === 'message') {
      const parts = responsesParts(r, item.content, item.role === 'user');
      if (item.role === 'system' || item.role === 'developer') {
        r.addSystem('input', parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n'));
      } else if (item.role === 'user') {
        r.addUser(parts);
      } else if (item.role === 'assistant') {
        r.addAssistant(parts.filter((p): p is { type: 'text'; text: string } => p.type === 'text'));
      } else {
        r.named(`input: ${short(item.role)} message`);
      }
    } else if (item.type === 'function_call' && isString(item.call_id) && isString(item.name)) {
      r.addAssistant([{ type: 'tool-call', id: item.call_id, name: item.name, arguments: parseArguments(item.arguments) }]);
    } else if (item.type === 'function_call_output' && isString(item.call_id)) {
      r.addToolResult(item.call_id, responsesParts(r, item.output), false);
    } else {
      r.lostContent('input', item.type);
    }
  }
}

function readResponses(r: Reader, body: Record<string, unknown>) {
  // instructions come before any system message in the input, whatever the field order
  if (isString(body.instructions) && body.instructions !== '') r.system.push(body.instructions);
  r.fields(body, {
    instructions: (value, field) => {
      if (!isString(value)) r.note(field);
    },
    input: (value) => responsesInput(r, value),
    tools: (value, field) => {
      if (!Array.isArray(value)) return r.note(field);
      for (const entry of value) {
        if (isObject(entry) && entry.type === 'function') r.addTool(entry.name, entry.description, entry.parameters, entry.strict);
        else if (isObject(entry)) r.named(`tools: ${short(entry.type)} tool`);
        else r.note('tools: an unreadable tool definition');
      }
    },
    tool_choice: (value, field) => {
      if (value === 'auto' || value === 'none' || value === 'required') r.settings.toolChoice = value;
      else if (isObject(value) && value.type === 'function' && isString(value.name)) {
        r.settings.toolChoice = { type: 'tool', toolName: value.name };
      } else r.note(field);
    },
    temperature: r.number('temperature'),
    top_p: r.number('topP'),
    max_output_tokens: r.number('maxTokens'),
    text: (value, field) => {
      if (!isObject(value)) return r.note(field);
      for (const [key, setting] of Object.entries(value)) {
        if (setting == null) continue;
        if (key !== 'format') {
          r.named(`${field}.${short(key)}`);
          continue;
        }
        const type = isObject(setting) ? setting.type : undefined;
        if (type === 'json_object') r.json();
        else if (type === 'json_schema') r.jsonSchema('text.format.json_schema', setting as Record<string, unknown>);
        else if (type !== 'text') r.note('text.format');
      }
    },
  });
}

// ---- Anthropic Messages ------------------------------------------------------

function anthropicImage(r: Reader, block: Record<string, unknown>): NeutralPart | undefined {
  const source = isObject(block.source) ? block.source : {};
  const url =
    source.type === 'base64' && isString(source.media_type) && isString(source.data)
      ? imageUrl(`data:${source.media_type};base64,${source.data}`)
      : source.type === 'url'
        ? imageUrl(source.url)
        : undefined;
  if (url) return { type: 'image', url };
  r.lostContent('messages', source.type === 'file' ? 'image file' : 'image');
  return undefined;
}

/** What a document block carries besides its file that a target is not given. */
const DOCUMENT_EXTRAS: Array<[string, (value: unknown) => boolean]> = [
  ['title', (value) => isString(value) && value !== ''],
  ['context', (value) => isString(value) && value !== ''],
  ['citations', (value) => isObject(value) && value.enabled === true],
];

/**
 * Text and images, and in a user's message (`files`) an inline PDF; anything else is named. Used
 * for user content and for tool results.
 */
function anthropicParts(r: Reader, content: unknown, files = false): NeutralPart[] {
  if (isString(content)) return content === '' ? [] : [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  const parts: NeutralPart[] = [];
  for (const block of content) {
    if (!isObject(block)) r.lostContent('messages', undefined);
    else if (block.type === 'text' && isString(block.text)) {
      if (block.text !== '') parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'image') {
      const image = anthropicImage(r, block);
      if (image) parts.push(image);
    } else if (files && block.type === 'document' && isObject(block.source) && block.source.type === 'base64' && pdfPart(block.source.data, block.source.media_type, undefined)) {
      parts.push(pdfPart(block.source.data, block.source.media_type, undefined)!);
      for (const [key, set] of DOCUMENT_EXTRAS) if (set(block[key])) r.note(`messages: document ${key}`);
    } else r.lostContent('messages', block.type);
  }
  return parts;
}

function anthropicMessages(r: Reader, value: unknown) {
  if (!Array.isArray(value)) return r.note('messages');
  for (const message of value) {
    if (!isObject(message)) {
      r.note('messages: an unreadable message');
      continue;
    }
    const blocks = isString(message.content) ? [{ type: 'text', text: message.content }] : Array.isArray(message.content) ? message.content : [];
    if (message.role === 'user') {
      // tool results travel inside a user message here; elsewhere they are their own message, before the user's words
      const rest: unknown[] = [];
      for (const block of blocks) {
        if (isObject(block) && block.type === 'tool_result' && isString(block.tool_use_id)) {
          r.addToolResult(block.tool_use_id, anthropicParts(r, block.content), block.is_error === true);
        } else rest.push(block);
      }
      r.addUser(anthropicParts(r, rest, true));
    } else if (message.role === 'assistant') {
      const content: Array<{ type: 'text'; text: string } | NeutralToolCall> = [];
      for (const block of blocks) {
        if (isObject(block) && block.type === 'text' && isString(block.text)) {
          if (block.text !== '') content.push({ type: 'text', text: block.text });
        } else if (isObject(block) && block.type === 'tool_use' && isString(block.id) && isString(block.name)) {
          content.push({ type: 'tool-call', id: block.id, name: block.name, arguments: block.input ?? {} });
        } else r.lostContent('messages', isObject(block) ? block.type : undefined);
      }
      r.addAssistant(content);
    } else {
      r.named(`messages: ${short(message.role)} message`);
    }
  }
}

function readAnthropic(r: Reader, body: Record<string, unknown>) {
  r.fields(body, {
    // its own field, so never "inside the conversation", whatever the field order
    system: (value, field) => {
      if (isString(value)) return void (value !== '' && r.system.push(value));
      if (!Array.isArray(value)) return r.note(field);
      for (const block of value) {
        if (isObject(block) && block.type === 'text' && isString(block.text)) {
          if (block.text !== '') r.system.push(block.text);
        } else r.lostContent(field, isObject(block) ? block.type : undefined);
      }
    },
    messages: (value) => anthropicMessages(r, value),
    tools: (value, field) => {
      if (!Array.isArray(value)) return r.note(field);
      for (const entry of value) {
        if (isObject(entry) && (entry.type === undefined || entry.type === 'custom')) {
          r.addTool(entry.name, entry.description, entry.input_schema, entry.strict);
        } else if (isObject(entry)) r.named(`tools: ${short(entry.type)} tool`);
        else r.note('tools: an unreadable tool definition');
      }
    },
    tool_choice: (value, field) => {
      const choice = isObject(value) ? value : {};
      if (choice.type === 'auto' || choice.type === 'none') r.settings.toolChoice = choice.type;
      else if (choice.type === 'any') r.settings.toolChoice = 'required';
      else if (choice.type === 'tool' && isString(choice.name)) r.settings.toolChoice = { type: 'tool', toolName: choice.name };
      else return r.note(field);
      if (choice.disable_parallel_tool_use === true) r.note(`${field}.disable_parallel_tool_use`);
    },
    max_tokens: r.number('maxTokens'),
    temperature: r.number('temperature'),
    top_p: r.number('topP'),
    stop_sequences: (value, field) => {
      const stop = (Array.isArray(value) ? value : []).filter(isString);
      if (stop.length > 0) r.settings.stop = stop;
      else if (!Array.isArray(value)) r.note(field);
    },
    output_config: (value, field) => {
      if (!isObject(value)) return r.note(field);
      for (const [key, setting] of Object.entries(value)) {
        if (setting == null) continue;
        if (key === 'format' && isObject(setting) && setting.type === 'json_schema') r.jsonSchema(`${field}.format.json_schema`, setting);
        else r.named(`${field}.${short(key)}`);
      }
    },
    // the structured outputs beta's name for output_config.format
    output_format: (value, field) => {
      if (isObject(value) && value.type === 'json_schema') r.jsonSchema(`${field}.json_schema`, value);
      else r.note(field);
    },
  });
}

/** What OpenAI's library does with an image in a tool result: it writes it into the tool message as base64 text. */
export const TOOL_RESULT_IMAGE_NOTE = 'an image in a tool result is not carried to this model';

/**
 * The neutral request as it goes to this target. OpenAI's chat format has no images in tool
 * results, and its library would send one as base64 text, billed by its length; so there the
 * image is left out, and the note says so. The estimate counts this same request.
 */
export function forTarget(neutral: Neutral, target: Target): Neutral {
  if (target.provider !== 'openai') return neutral;
  let dropped = false;
  const messages = neutral.messages.map((message): NeutralMessage => {
    if (message.role !== 'tool') return message;
    return {
      role: 'tool',
      content: message.content.map((result) => {
        const content = result.content.filter((part) => part.type !== 'image');
        if (content.length === result.content.length) return result;
        dropped = true;
        return { ...result, content };
      }),
    };
  });
  return dropped ? { ...neutral, messages, notCarriedOver: [...neutral.notCarriedOver, TOOL_RESULT_IMAGE_NOTE] } : neutral;
}

/** The recorded request as a neutral one, naming everything that does not come along. */
export function toNeutral(rec: Recording): Neutral {
  const body = isObject(rec.request.body) ? rec.request.body : {};
  const r = new Reader();
  for (const [name, value] of Object.entries(rec.request.headers ?? {})) {
    const header = name.toLowerCase();
    if (BETA_HEADERS.includes(header) && typeof value === 'string' && value !== '') r.named(`${header} header: not sent (${short(value)})`);
  }
  if (rec.kind === 'openai.chat') readChat(r, body);
  else if (rec.kind === 'openai.responses') readResponses(r, body);
  else readAnthropic(r, body);
  return r.build();
}

// ---- sending through the AI SDK ----------------------------------------------

export interface SdkResult {
  answer: Answer;
  usage: Usage | null;
  /** The provider's response body. */
  raw: unknown;
  /** What the target's provider package dropped or changed, for example JSON mode on Anthropic, in plain words. */
  warnings: string[];
}

const GOOGLE_ORIGIN = 'https://generativelanguage.googleapis.com';

/**
 * The output limit a converted call to Anthropic asks for when the recorded call set none.
 * Anthropic needs one, and without it the library would use 4,096 for a model it does not
 * know, cutting long answers short. 16,000 is the most Anthropic advises for an answer that
 * is not streamed, as a replay's is: a longer one can outlast the timeout after being billed.
 * For a model it knows to give fewer, the library lowers it and says so. OpenAI and Google
 * need none, so they get none, as the recorded call did: the model's own maximum.
 */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 16_000;

/** The output limit a converted request carries: the recorded one, else for Anthropic DEFAULT_ANTHROPIC_MAX_TOKENS. */
export function convertedOutputLimit(neutral: Pick<Neutral, 'maxTokens'>, target: Target): number | undefined {
  return neutral.maxTokens ?? (target.provider === 'anthropic' ? DEFAULT_ANTHROPIC_MAX_TOKENS : undefined);
}

/** undici's error for a redirect under `redirect: 'error'`: TypeError('fetch failed') caused by 'unexpected redirect'. */
const isRedirectRefusal = (err: unknown) => err instanceof TypeError && err.cause instanceof Error && /redirect/i.test(err.cause.message);

/**
 * The fetch the provider packages are given. A key may reach only the
 * configured upstream: any other origin is refused before sending, and a
 * redirect is an error, because fetch keeps x-api-key and x-goog-api-key on a
 * redirect to another origin. Both refusals are plain errors, so the engine
 * does not retry them as network failures.
 */
export function fetchOnlyTo(origin: string, onSend?: () => void, wire: Wire = newWire()): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== origin) throw new Error(`refused to send a key to ${url.origin}; it goes only to ${origin}`);
    // counted as it leaves: a request is sent, and may be billed, whatever happens to it next
    onSend?.();
    try {
      // one dispatch per attempt, and read through the cap, however the package reads it
      return limitedResponse(await watchedFetch(wire, input, { ...init, redirect: 'error' }));
    } catch (err) {
      if (isRedirectRefusal(err)) throw new Error(`${origin} answered with a redirect, which is not followed with a key`);
      throw err;
    }
  };
}

/**
 * Where the key goes. Never the provider package's default for OpenAI or
 * Anthropic: that default reads OPENAI_BASE_URL / ANTHROPIC_BASE_URL, and the
 * key may only go to the upstream the server was started with.
 */
function languageModel(target: Target, key: string, baseUrl: string | undefined, onSend?: () => void, wire?: Wire): LanguageModel {
  const required = (name: string) => {
    if (!baseUrl) throw new Error(`a converted call to ${name} needs the base URL of the configured upstream`);
    return baseUrl.replace(/\/+$/, '');
  };
  switch (target.provider) {
    case 'openai': {
      // The configured upstream already ends in /v1, as the package expects. Chat Completions,
      // because an OpenAI-compatible upstream may have nothing else.
      const base = required('OpenAI');
      return createOpenAI({ apiKey: key, baseURL: base, fetch: fetchOnlyTo(new URL(base).origin, onSend, wire) }).chat(target.model);
    }
    case 'anthropic': {
      // The configured upstream is the host (https://api.anthropic.com); the package wants .../v1.
      const base = required('Anthropic');
      return createAnthropic({ apiKey: key, baseURL: `${base}/v1`, fetch: fetchOnlyTo(new URL(base).origin, onSend, wire) })(target.model);
    }
    case 'google':
      // Ends in /v1beta. Omitted in production: the package then uses Google's own address and reads no
      // environment variable for it.
      return createGoogleGenerativeAI({
        apiKey: key,
        baseURL: baseUrl,
        fetch: fetchOnlyTo(baseUrl ? new URL(baseUrl).origin : GOOGLE_ORIGIN, onSend, wire),
      })(target.model);
  }
}

/** Recorded image URLs go to the provider as URLs; this machine never fetches an address from a recording. */
const neverDownload: Experimental_DownloadFunction = async (requested) => requested.map(() => null);

/**
 * JSON mode, with the recorded schema when there is one, but the answer stays text: an answer
 * that is not JSON, or does not follow the schema, is a difference to show, not an error.
 */
function jsonKeepingText(schema: NeutralJsonSchema | undefined): OutputInterface<string, string, never> {
  return {
    ...Output.text(),
    name: 'json-text',
    responseFormat: Promise.resolve(
      schema
        ? { type: 'json' as const, schema: schema.schema as JSONSchema7, ...(schema.name && { name: schema.name }), ...(schema.description && { description: schema.description }) }
        : { type: 'json' as const },
    ),
  };
}

/** The note on an answer whose JSON schema Anthropic's library sent as a tool rather than as an output format. */
export const JSON_TOOL_NOTE =
  'JSON schema: sent to this model as a tool the answer must call, which the target’s library does for a model it does not know to take a schema directly';

/**
 * The converted request as the estimate counts it: what it carries. To Anthropic, the target's
 * library may send the JSON schema as a tool the answer must call, so it is counted as one, and
 * so given the allowance for the instructions a provider adds for tools.
 */
export function countedRequest(neutral: Neutral, target: Target): Record<string, unknown> {
  const { notCarriedOver: _notes, jsonSchema, ...carried } = neutral;
  if (!jsonSchema) return carried;
  if (target.provider !== 'anthropic') return { ...carried, jsonSchema };
  return { ...carried, tools: [...carried.tools, { name: 'json', description: 'Respond with a JSON object.', parameters: jsonSchema.schema }] };
}

/** Whether a request body sent to Anthropic carried the JSON schema as the library's own `json` tool. */
function sentJsonTool(neutral: Neutral, body: unknown): boolean {
  const parsed = typeof body === 'string' ? safeParse(body) : body;
  if (!isObject(parsed) || !Array.isArray(parsed.tools)) return false;
  return parsed.tools.some((t) => isObject(t) && t.name === 'json') && !neutral.tools.some((t) => t.name === 'json');
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
};

/** Google needs a full media type for an image it is only given the address of. */
function imageFile(url: string): { data: { type: 'data'; data: string } | { type: 'url'; url: URL }; mediaType: string } {
  const inline = parseDataUrl(url);
  // a target checks the label: image/jpg, from a .jpg name, is sent as image/jpeg
  if (inline) return { data: { type: 'data', data: inline.bytes.toString('base64') }, mediaType: imageMediaType(inline.type) ?? inline.type };
  const address = new URL(url);
  const extension = address.pathname.split('.').at(-1)?.toLowerCase() ?? '';
  return { data: { type: 'url', url: address }, mediaType: (Object.hasOwn(IMAGE_TYPES, extension) && IMAGE_TYPES[extension]) || 'image' };
}

function toolOutput(result: NeutralToolResult): ToolResultPart['output'] {
  const [first, ...more] = result.content;
  if (more.length === 0 && (first === undefined || first.type === 'text')) {
    const value = first ? first.text : '';
    return result.isError ? { type: 'error-text', value } : { type: 'text', value };
  }
  return {
    type: 'content',
    value: result.content.map((part) => {
      if (part.type === 'text') return { type: 'text' as const, text: part.text };
      if (part.type === 'file') return { type: 'file-data' as const, data: part.data, mediaType: part.mediaType };
      const { data, mediaType } = imageFile(part.url);
      return data.type === 'data'
        ? { type: 'file-data' as const, data: data.data, mediaType }
        : { type: 'file-url' as const, url: part.url, mediaType };
    }),
  };
}

function toModelMessage(message: NeutralMessage): ModelMessage {
  switch (message.role) {
    case 'user':
      return {
        role: 'user',
        content: message.content.map((part) => {
          if (part.type === 'text') return part;
          if (part.type === 'image') return { type: 'file' as const, ...imageFile(part.url) };
          return { type: 'file' as const, data: { type: 'data' as const, data: part.data }, mediaType: part.mediaType, ...(part.filename && { filename: part.filename }) };
        }),
      };
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content.map((part) =>
          part.type === 'text' ? part : { type: 'tool-call' as const, toolCallId: part.id, toolName: part.name, input: part.arguments },
        ),
      };
    case 'tool':
      return {
        role: 'tool',
        content: message.content.map((result) => ({
          type: 'tool-result' as const,
          toolCallId: result.id,
          toolName: result.name,
          output: toolOutput(result),
        })),
      };
  }
}

/** No execute functions: a tool call is the answer, and nothing runs here. fromEntries keeps a tool named __proto__ an own key. */
function toolSet(tools: NeutralTool[]): ToolSet {
  return Object.fromEntries(
    tools.map((t) => [
      t.name,
      tool({ description: t.description, inputSchema: jsonSchema(t.parameters as JSONSchema7), ...(t.strict ? { strict: true } : {}) }),
    ]),
  );
}

const FINISH: Partial<Record<FinishReason, Answer['finish']>> = {
  stop: 'stop',
  length: 'length',
  'tool-calls': 'tool',
  'content-filter': 'refusal',
};

/** Unknown unless the SDK reports both counts: a 0 standing in for a missing count would understate the cost. */
export function usageFrom(usage: { inputTokens?: number; outputTokens?: number; raw?: unknown }): Usage | null {
  const { inputTokens, outputTokens, raw } = usage;
  if (inputTokens == null || outputTokens == null) return null;
  return { inputTokens, outputTokens, estimated: false, ...(raw !== undefined && { raw }) };
}

/**
 * With a forced tool choice the SDK throws when the answer does not comply,
 * including when the target hit its token limit or refused. That answer is
 * still the target's answer, so it is rebuilt from what the error carries.
 */
function answerOfViolation(error: ToolChoiceViolationError): Answer {
  let text = '';
  const toolCalls: Answer['toolCalls'] = [];
  for (const part of error.content) {
    if (part.type === 'text') text += part.text;
    else if (part.type === 'tool-call' && !part.providerExecuted) toolCalls.push({ name: part.toolName, arguments: parseArguments(part.input) });
  }
  return { text, toolCalls, finish: FINISH[error.finishReason] ?? 'other' };
}

function describeWarning(warning: CallWarning): string | null {
  const w = warning as { type?: string; feature?: string; details?: string; message?: string };
  // a deprecation is about this code's use of the SDK, not about the replayed call
  if (w.type === 'deprecated') return null;
  const detail = w.details ?? w.message ?? (w.type === 'compatibility' ? 'sent in a compatibility mode' : 'not supported by the target');
  // a cut-off answer would otherwise look like the model's own doing
  const capped = w.feature === 'maxOutputTokens' ? /limited to (\d+)/.exec(detail) : null;
  if (capped) return `Output was capped at ${capped[1]} tokens by the target’s library: ${detail}`;
  return w.feature ? `${w.feature}: ${detail}` : detail;
}

export interface SendOptions {
  key: string;
  baseUrl?: string;
  signal: AbortSignal;
  /** Called as the request leaves; a throw stops it from being sent. */
  onSend?: () => void;
  /** Where what became of the request on its connection is noted. */
  wire?: Wire;
}

/**
 * Sends a neutral request to the target with the provider's own package.
 * One attempt (the engine retries); errors from the provider are thrown as the
 * SDK's errors, so the caller can read their status code and headers.
 */
export async function sendConverted(
  neutral: Neutral,
  target: Target,
  opts: SendOptions,
): Promise<SdkResult> {
  try {
    return await generate(neutral, target, opts);
  } catch (err) {
    if (!ToolChoiceViolationError.isInstance(err)) throw err;
    // the error carries no usage or response body
    return {
      answer: answerOfViolation(err),
      usage: null,
      raw: null,
      warnings: ['toolChoice: the target did not follow the forced tool choice'],
    };
  }
}

async function generate(neutral: Neutral, target: Target, opts: SendOptions): Promise<SdkResult> {
  const tools = neutral.tools.length > 0 ? toolSet(neutral.tools) : undefined;
  const result = await generateText({
    model: languageModel(target, opts.key, opts.baseUrl, opts.onSend, opts.wire),
    instructions: neutral.system === '' ? undefined : neutral.system,
    messages: neutral.messages.map(toModelMessage),
    tools,
    toolChoice: tools ? neutral.toolChoice : undefined,
    temperature: neutral.temperature,
    topP: neutral.topP,
    maxOutputTokens: convertedOutputLimit(neutral, target),
    stopSequences: neutral.stop,
    output: neutral.json ? jsonKeepingText(neutral.jsonSchema) : undefined,
    // a schema recorded without strict mode is not made strict: the target could refuse it
    ...(target.provider === 'openai' && neutral.jsonSchema && { providerOptions: { openai: { strictJsonSchema: neutral.jsonSchema.strict === true } } }),
    stopWhen: isStepCount(1),
    maxRetries: 0,
    abortSignal: opts.signal,
    telemetry: { isEnabled: false },
    experimental_download: neverDownload,
    include: { requestBody: true, responseBody: true },
    // the warnings are returned below rather than printed
    onWarning: () => {},
  });

  return {
    answer: {
      text: result.text,
      toolCalls: result.toolCalls.map((call) => ({ name: call.toolName, arguments: call.input })),
      finish: FINISH[result.finishReason] ?? 'other',
    },
    usage: usageFrom(result.usage),
    raw: result.finalStep.response.body,
    warnings: [
      ...(target.provider === 'anthropic' && neutral.jsonSchema && sentJsonTool(neutral, result.finalStep.request?.body) ? [JSON_TOOL_NOTE] : []),
      ...(result.warnings ?? []).map(describeWarning).filter(isString),
    ],
  };
}
