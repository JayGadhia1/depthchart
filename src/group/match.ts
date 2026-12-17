import type { GroupParts } from '../store/store.js';
import { words } from './tokens.js';

/** Two system prompts this similar are the same prompt with small runtime insertions. */
export const SYSTEM_THRESHOLD = 0.8;
/** Two system prompts sharing their first or last this many words are one prompt with text added at the other end. */
export const FRAME_WORDS = 20;
/** Text before a colon or line break longer than this is content, not instructions. */
const LEAD_MAX_WORDS = 40;

/** A text's words with how often each occurs: worked out once, compared many times. */
export interface WordCounts {
  total: number;
  counts: Map<string, number>;
}

export function countWords(text: string): WordCounts {
  return countWordList(words(text));
}

/** For a caller that already split the text into words. */
export function countWordList(list: string[]): WordCounts {
  const counts = new Map<string, number>();
  for (const word of list) counts.set(word, (counts.get(word) ?? 0) + 1);
  return { total: list.length, counts };
}

/** Dice coefficient over two word counts, counting repeats. 1 when both are empty. */
export function similarityOf(a: WordCounts, b: WordCounts): number {
  if (a.total === 0 && b.total === 0) return 1;
  const [small, large] = a.counts.size <= b.counts.size ? [a, b] : [b, a];
  let shared = 0;
  for (const [word, count] of small.counts) {
    const other = large.counts.get(word);
    if (other !== undefined) shared += Math.min(count, other);
  }
  return (2 * shared) / (a.total + b.total);
}

/** Texts whose lengths differ this much cannot reach the threshold, whatever their words. */
export function lengthsCanMatch(a: number, b: number): boolean {
  if (a === 0 && b === 0) return true;
  return (2 * Math.min(a, b)) / (a + b) >= SYSTEM_THRESHOLD;
}

/** Dice coefficient over the two texts' words, counting repeats. 1 when both are empty. */
export function systemSimilarity(a: string, b: string): number {
  return similarityOf(countWords(a), countWords(b));
}

/**
 * The keys under which a system prompt can match another by its opening or
 * closing words: retrieved text or a date added at one end leaves the other intact.
 */
export function frameKeys(system: string): string[] {
  return frameKeysOf(words(system));
}

/** For a caller that already split the prompt into words. */
export function frameKeysOf(list: string[]): string[] {
  if (list.length < FRAME_WORDS) return [];
  return [`^${list.slice(0, FRAME_WORDS).join(' ')}`, `$${list.slice(-FRAME_WORDS).join(' ')}`];
}

/**
 * The instructions in front of a message, such as `Summarize this ticket:`: the
 * text before its first line break or its first colon that ends a phrase,
 * lowercased. '' when there is none. A colon inside a link or a time does not count.
 */
export function leadOf(firstUser: string): string {
  const text = firstUser.trimStart();
  const end = text.search(/:(?=\s|$)|[\r\n]/);
  if (end === -1) return '';
  const lead = text.slice(0, end).trim().toLowerCase();
  const count = words(lead, LEAD_MAX_WORDS + 1).length;
  return count === 0 || count > LEAD_MAX_WORDS ? '' : lead;
}

/** The last line of a message of two or more lines, where instructions such as `Summarize the above.` go. */
export function tailOf(firstUser: string): string {
  const text = firstUser.trim();
  const end = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'));
  if (end === -1) return '';
  const tail = text.slice(end + 1).trim();
  // a closing code fence or a rule says nothing about the instructions
  return words(tail, 1).length === 0 ? '' : tail;
}

/**
 * The keys under which a first user message can match another: its exact text,
 * its lead, its last line. Two messages match exactly when they share a key,
 * so an index on these finds every candidate.
 */
export function edgeKeys(firstUser: string): string[] {
  const keys: string[] = [];
  if (firstUser !== '') keys.push(`=${firstUser}`);
  const lead = leadOf(firstUser);
  if (lead !== '') keys.push(`^${lead}`);
  const tail = tailOf(firstUser);
  if (tail !== '') keys.push(`$${tail}`);
  return keys;
}

/** Every key a request can join a group by: its first message's, and the digest of its earlier turns. */
export function joinKeys(parts: GroupParts): string[] {
  const keys = edgeKeys(parts.firstUser);
  if (parts.history !== undefined) keys.push(`#${parts.history}`);
  return keys;
}

/**
 * The keys two waiting requests can start a group by. Every turn of a chat repeats its first
 * message, so in a request that carries an earlier turn that message's exact text is no such
 * key: each conversation would otherwise make a prompt of its own. See partsPair.
 */
export function pairKeys(parts: GroupParts): string[] {
  return parts.multiTurn ? joinKeys(parts).filter((key) => !key.startsWith('=')) : edgeKeys(parts.firstUser);
}

function systemsMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const mine = new Set(frameKeys(a));
  if (frameKeys(b).some((key) => mine.has(key))) return true;
  return systemSimilarity(a, b) >= SYSTEM_THRESHOLD;
}

const sharesKey = (a: string[], b: string[]) => {
  const mine = new Set(a);
  return b.some((key) => mine.has(key));
};

/** Could two requests come from one prompt at all? Then the system prompt decides, or the first-user keys do. */
function comparable(a: GroupParts, b: GroupParts): boolean {
  if (a.kind !== b.kind || a.source !== b.source) return false;
  if (a.toolNames.length !== b.toolNames.length || a.toolNames.some((name, i) => name !== b.toolNames[i])) return false;
  // With no real system prompt, the instructions live in the first user message,
  // where the inserted part can be most of the text. The calls in one catch-all share their
  // system prompt exactly, so the usual case needs no counting of words.
  return a.source === 'system' || a.system === b.system || systemSimilarity(a.system, b.system) >= SYSTEM_THRESHOLD;
}

/**
 * Does a request belong with a group's exemplar, or with another request? Any shared key will do,
 * so a later turn of a chat joins the prompt its first message already started.
 */
export function partsMatch(a: GroupParts, b: GroupParts): boolean {
  if (!comparable(a, b)) return false;
  if (a.source === 'system') return systemsMatch(a.system, b.system);
  return sharesKey(joinKeys(a), joinKeys(b));
}

/**
 * May two requests waiting in a catch-all start a group together? Two single calls pair on any
 * shared key, as partsMatch. With a later turn among them, it takes the same earlier turns (a
 * few-shot prompt's examples), or two different first messages that share a lead or last line
 * (a template): the turns of one conversation never pair with each other.
 */
export function partsPair(a: GroupParts, b: GroupParts): boolean {
  if (!a.multiTurn && !b.multiTurn) return partsMatch(a, b);
  if (!comparable(a, b)) return false;
  if (a.source === 'system') return systemsMatch(a.system, b.system);
  if (a.history !== undefined && a.history === b.history) return true;
  return a.firstUser !== b.firstUser && sharesKey(pairKeys(a), pairKeys(b));
}
