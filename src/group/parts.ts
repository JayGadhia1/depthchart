import { createHash } from 'node:crypto';
import type { Recording } from '../shared/types.js';
import type { GroupParts } from '../store/store.js';
import { words } from './tokens.js';

/** A system prompt shorter than this is too short to compare with another by its words. */
export const WEAK_SYSTEM_WORDS = 20;
/**
 * A shorter system prompt of at least this many words, numbers left out, still says what the
 * prompt is when it is sent exactly the same ("You narrate a long story about a lantern, one
 * sentence at a time, for a bedtime app."). One with fewer is generic ("You are a helpful
 * assistant.", "Be kind.", "You are a helpful assistant. Today is 2026-12-10."): an app sends
 * it with every task, so the first user message tells its prompts apart.
 */
export const SPECIFIC_SYSTEM_WORDS = 10;
/** A word, not a number, a date, a time ("20t10") or an id. */
const WORD = /^[^\p{N}]*\p{L}[^\p{N}]*$/u;

/** Does this system prompt say what the prompt is, short as it may be? Dates, times and ids are not counted. */
export function isSpecificSystem(system: string): boolean {
  let count = 0;
  for (const word of words(system)) if (WORD.test(word) && ++count >= SPECIFIC_SYSTEM_WORDS) return true;
  return false;
}

const isObject = (x: unknown): x is Record<string, any> => typeof x === 'object' && x !== null && !Array.isArray(x);
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);

/** The text of a message's content: a plain string, or its text parts joined. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  return list(content)
    .filter((part): part is Record<string, any> => isObject(part) && typeof part.text === 'string')
    .filter((part) => typeof part.type !== 'string' || part.type.includes('text'))
    .map((part) => part.text as string)
    .join('\n');
}

const withRole = (items: unknown, ...roles: string[]): Record<string, any>[] =>
  list(items).filter((item): item is Record<string, any> => isObject(item) && roles.includes(item.role));

function toolNames(tools: unknown): string[] {
  return list(tools)
    .map((tool) => (isObject(tool) ? (tool.function?.name ?? tool.name ?? tool.type) : undefined))
    .filter((name): name is string => typeof name === 'string')
    .sort();
}

/**
 * Does a conversation carry an earlier turn: a second user message (a tool result is sent
 * as one, too), or an answer before its last item? An answer as the last item is one the
 * model is asked to finish, not a turn.
 */
function carriesEarlierTurn(items: unknown): boolean {
  const all = list(items).filter(isObject);
  let users = 0;
  for (const [i, item] of all.entries()) {
    if (item.role === 'user' && ++users > 1) return true;
    if ((item.role === 'assistant' || item.type === 'function_call') && i < all.length - 1) return true;
  }
  return false;
}

/**
 * A digest of every message before the last user message, system messages aside: few-shot
 * calls send the same examples there, while each turn of a chat has a history of its own.
 * Undefined when no user message comes before it: in a tool loop on one question, or after
 * nothing but the app's own greeting, which every conversation of a chatbot starts with.
 */
function historyOf(items: unknown): string | undefined {
  const turns = list(items).filter((item) => isObject(item) && item.role !== 'system' && item.role !== 'developer');
  const last = turns.findLastIndex((item) => (item as Record<string, any>).role === 'user');
  const earlier = turns.slice(0, Math.max(last, 0));
  if (!earlier.some((item) => (item as Record<string, any>).role === 'user')) return undefined;
  return createHash('sha256').update(JSON.stringify(earlier)).digest('hex').slice(0, 16);
}

/** The parts of a request that say which prompt it came from. Never throws, whatever the body is. */
export function extractGroupParts(rec: Recording): GroupParts {
  const body = isObject(rec.request.body) ? rec.request.body : {};
  let system = '';
  let firstUser = '';
  let turns: unknown = [];

  if (rec.kind === 'openai.responses') {
    const instructions = typeof body.instructions === 'string' ? [body.instructions] : [];
    const fromInput = withRole(body.input, 'system', 'developer').map((item) => contentText(item.content));
    system = [...instructions, ...fromInput].filter(Boolean).join('\n');
    firstUser = typeof body.input === 'string' ? body.input : contentText(withRole(body.input, 'user')[0]?.content);
    turns = body.input;
  } else if (rec.kind === 'anthropic.messages') {
    system = contentText(body.system);
    firstUser = contentText(withRole(body.messages, 'user')[0]?.content);
    turns = body.messages;
  } else {
    system = withRole(body.messages, 'system', 'developer')
      .map((message) => contentText(message.content))
      .filter(Boolean)
      .join('\n');
    firstUser = contentText(withRole(body.messages, 'user')[0]?.content);
    turns = body.messages;
  }
  const source = words(system, WEAK_SYSTEM_WORDS).length >= WEAK_SYSTEM_WORDS ? 'system' : 'first-user';
  const multiTurn = carriesEarlierTurn(turns);
  // the digest reads every earlier turn; a system prompt that names the prompt never needs it
  const history = multiTurn && source === 'first-user' ? historyOf(turns) : undefined;

  return {
    kind: rec.kind,
    toolNames: toolNames(body.tools),
    source,
    system,
    firstUser,
    // left out when there is none, so a single call's parts, and the group ids made from them, are as before
    ...(multiTurn && { multiTurn: true as const }),
    ...(history !== undefined && { history }),
  };
}

/** A first user message on one line, for lists. */
export const previewText = (firstUser: string): string => firstUser.replace(/\s+/g, ' ').trim().slice(0, 120);

/** The first user message on one line, for lists. */
export function previewOf(rec: Recording): string {
  return previewText(extractGroupParts(rec).firstUser);
}
