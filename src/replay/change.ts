import type { Answer } from './types.js';

export type Flag = 'failed' | 'refused' | 'truncated' | 'empty' | 'invalid-json' | 'missing-keys' | 'extra-keys'
  | 'different-tool' | 'missing-tool-call' | 'unexpected-tool-call' | 'much-longer' | 'much-shorter';

export interface Change {
  score: number;
  flags: Flag[];
}

/** Length flags need a baseline long enough that "double" and "half" mean something. */
const MIN_LENGTH_CHARS = 20;

/** Flags that say the answer is no substitute at all, whatever else matches. */
const SCORES_ONE = new Set<Flag>(['failed', 'refused', 'empty', 'invalid-json', 'different-tool', 'missing-tool-call', 'unexpected-tool-call']);

const round = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * Past this many tokens on either side of what lies between the common start and end,
 * that part counts as changed whole, as the run page's word diff (ui/src/diff.ts) shows it:
 * the comparison takes time in proportion to the product of the two.
 */
const MAX_COMPARED_TOKENS = 4000;

// A fixed locale, as the run page's diff uses, so text without spaces splits into words too.
const segmenter = new Intl.Segmenter('en', { granularity: 'word' });

/**
 * The text as the reader sees it: every run of whitespace is one space, and none at either end.
 * Case and punctuation stay: they are part of what an answer says ("1.50" and "1,50"), and the
 * run page's word diff marks them, so a cell never says "same" beside a marked change.
 */
const normalised = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The words and punctuation marks of a text, in order, without the whitespace between them. */
function tokensOf(text: string): string[] {
  const tokens: string[] = [];
  for (const { segment } of segmenter.segment(text)) if (!/^\s+$/.test(segment)) tokens.push(segment);
  return tokens;
}

/** The length of the longest common subsequence, in two rows of memory. */
function commonLength(x: string[], y: string[]): number {
  if (x.length === 0 || y.length === 0) return 0;
  // numbers compare faster than strings in the loop below
  const ids = new Map<string, number>();
  const idOf = (token: string) => {
    let id = ids.get(token);
    if (id === undefined) ids.set(token, (id = ids.size));
    return id;
  };
  const xs = Int32Array.from(x, idOf);
  const ys = Int32Array.from(y, idOf);
  // never more than MAX_COMPARED_TOKENS, so 16 bits hold it
  let previous = new Uint16Array(ys.length + 1);
  let current = new Uint16Array(ys.length + 1);
  for (let i = 0; i < xs.length; i += 1) {
    const token = xs[i];
    for (let j = 1; j <= ys.length; j += 1) {
      current[j] = token === ys[j - 1] ? previous[j - 1] + 1 : Math.max(previous[j], current[j - 1]);
    }
    [previous, current] = [current, previous];
  }
  return previous[ys.length];
}

/**
 * The share of tokens a diff marks changed, removed and added together, over all tokens on
 * both sides: in order, so the same words in another order are a change. 0 when both are empty.
 */
function orderedChange(a: string[], b: string[]): number {
  if (a.length + b.length === 0) return 0;
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const middle = x.length > MAX_COMPARED_TOKENS || y.length > MAX_COMPARED_TOKENS ? 0 : commonLength(x, y);
  return 1 - (2 * (head + tail + middle)) / (a.length + b.length);
}

/** One text for any JSON value, with object keys sorted, so equal values give equal text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/** Tool calls in one fixed order, by name and then arguments: the order a model lists parallel calls in means nothing. */
function sortedCalls(calls: Answer['toolCalls']): Answer['toolCalls'] {
  const keyed = calls.map((call) => ({ call, key: `${call.name}\u0000${canonical(call.arguments)}` }));
  keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return keyed.map(({ call }) => call);
}

/** Both lists call the same tools, as many times each, in whatever order. */
function sameNames(a: Answer['toolCalls'], b: Answer['toolCalls']): boolean {
  if (a.length !== b.length) return false;
  const left = a.map((call) => call.name).sort();
  const right = b.map((call) => call.name).sort();
  return left.every((name, i) => name === right[i]);
}

/** The value as a JSON object or array, or undefined when it is anything else (including plain text). */
function parseStructured(text: string): object | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Path → primitive for every leaf; an empty object or array is a leaf so it is not mistaken for absent. */
function flatten(value: unknown, path: unknown[] = [], out = new Map<string, unknown>()): Map<string, unknown> {
  if (Array.isArray(value) && value.length > 0) {
    value.forEach((item, i) => flatten(item, [...path, i], out));
  } else if (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0) {
    for (const [key, item] of Object.entries(value)) flatten(item, [...path, key], out);
  } else {
    const leaf = Array.isArray(value) ? '[]' : typeof value === 'object' && value !== null ? '{}' : value;
    out.set(JSON.stringify(path), leaf);
  }
  return out;
}

/** Paths that differ or exist on one side only, over all paths on either side. 0 when both are empty. */
function leafChange(a: Map<string, unknown>, b: Map<string, unknown>): number {
  const all = new Set([...a.keys(), ...b.keys()]);
  if (all.size === 0) return 0;
  let differing = 0;
  for (const path of all) if (!a.has(path) || !b.has(path) || a.get(path) !== b.get(path)) differing++;
  return differing / all.size;
}

function keyFlags(a: Map<string, unknown>, b: Map<string, unknown>): Flag[] {
  const flags: Flag[] = [];
  if ([...a.keys()].some((k) => !b.has(k))) flags.push('missing-keys');
  if ([...b.keys()].some((k) => !a.has(k))) flags.push('extra-keys');
  return flags;
}

/** Each call's arguments under its position; later calls also count their name, the first is decided by the caller. */
function flattenCalls(calls: Answer['toolCalls']): Map<string, unknown> {
  const out = new Map<string, unknown>();
  calls.forEach((call, i) => {
    flatten(call.arguments, [i], out);
    if (i > 0) out.set(JSON.stringify([i, '#name']), call.name);
  });
  return out;
}

/**
 * What a prompt's answers are compared on, as the person chose for it: the whole answer
 * (its text word by word, and any tool calls), its first non-empty line, the values of its
 * JSON fields, or its tool calls alone. With no choice, each answer is compared by the usual
 * rule: tool calls when either side has any, the fields when the recorded text is JSON, the
 * text word by word otherwise.
 */
export type CompareMode = 'whole' | 'first-line' | 'json' | 'tools';
export const COMPARE_MODES: readonly CompareMode[] = ['whole', 'first-line', 'json', 'tools'];
export const isCompareMode = (x: unknown): x is CompareMode => typeof x === 'string' && (COMPARE_MODES as readonly string[]).includes(x);

/** The first line of a text that is not blank, with its whitespace made single; empty when there is none. */
export function firstLine(text: string): string {
  for (const line of text.split(/\r?\n|\r/)) {
    const shown = normalised(line);
    if (shown !== '') return shown;
  }
  return '';
}

/** The share of words a word diff marks changed between two texts: 0 only when they read the same. */
function textChange(a: string, b: string): number {
  return normalised(a) === normalised(b) ? 0 : Math.max(0.001, orderedChange(tokensOf(a), tokensOf(b)));
}

/** The tool calls compared, and the flags that say a different tool was called or none. */
function toolChange(baseline: Answer, replayed: Answer, flag: (f: Flag) => void): number {
  if (baseline.toolCalls.length === 0 && replayed.toolCalls.length === 0) return 0;
  // the same tools, each as many times, compare as a set: the order of parallel calls means nothing
  const asSet = sameNames(baseline.toolCalls, replayed.toolCalls);
  if (baseline.toolCalls.length === 0) flag('unexpected-tool-call');
  else if (replayed.toolCalls.length === 0) flag('missing-tool-call');
  else if (!asSet && baseline.toolCalls[0]!.name !== replayed.toolCalls[0]!.name) flag('different-tool');
  const [a, b] = asSet ? [sortedCalls(baseline.toolCalls), sortedCalls(replayed.toolCalls)] : [baseline.toolCalls, replayed.toolCalls];
  return leafChange(flattenCalls(a), flattenCalls(b));
}

/** The JSON fields compared, when the recorded text is JSON; undefined when it is not. */
function jsonChange(baseline: Answer, replayed: Answer, flag: (f: Flag) => void): number | undefined {
  const base = parseStructured(baseline.text);
  if (base === undefined) return undefined;
  const next = parseStructured(replayed.text);
  if (next === undefined) {
    flag('invalid-json');
    return 1;
  }
  const a = flatten(base);
  const b = flatten(next);
  keyFlags(a, b).forEach(flag);
  return leafChange(a, b);
}

/** The text compared word by word, flagged when it is much longer or shorter than a recorded text long enough to say. */
function wholeTextChange(baseline: Answer, replayed: Answer, replayedEmpty: boolean, flag: (f: Flag) => void): number {
  // only text that reads the same is the same; a change in where whitespace falls still counts
  const measure = textChange(baseline.text, replayed.text);
  if (!replayedEmpty && baseline.text.length >= MIN_LENGTH_CHARS) {
    if (replayed.text.length > baseline.text.length * 2) flag('much-longer');
    else if (replayed.text.length < baseline.text.length / 2) flag('much-shorter');
  }
  return measure;
}

/**
 * How much `replayed` differs from the recorded `baseline`: a score from 0 (same) to 1, and
 * what went wrong. `mode` is what the prompt compares (CompareMode); without one, the usual
 * rule. Whatever is compared, a failed, refused, cut-off or empty answer is flagged.
 */
export function changeBetween(baseline: Answer, replayed: Answer | null, mode?: CompareMode): Change {
  if (replayed === null) return { score: 1, flags: ['failed'] };

  const flags: Flag[] = [];
  const flag = (f: Flag): void => void flags.push(f);

  if (replayed.finish === 'refusal' && baseline.finish !== 'refusal') flag('refused');
  if (replayed.finish === 'length' && baseline.finish !== 'length') flag('truncated');
  const replayedEmpty = replayed.text === '' && replayed.toolCalls.length === 0;
  const baselineEmpty = baseline.text === '' && baseline.toolCalls.length === 0;
  if (replayedEmpty && !baselineEmpty) flag('empty');

  let measure: number;
  if (mode === 'first-line') {
    measure = textChange(firstLine(baseline.text), firstLine(replayed.text));
  } else if (mode === 'tools') {
    measure = toolChange(baseline, replayed, flag);
  } else if (mode === 'json') {
    measure = jsonChange(baseline, replayed, flag) ?? wholeTextChange(baseline, replayed, replayedEmpty, flag);
  } else if (mode === 'whole') {
    const text = wholeTextChange(baseline, replayed, replayedEmpty, flag);
    measure = Math.max(text, toolChange(baseline, replayed, flag));
  } else if (baseline.toolCalls.length > 0 || replayed.toolCalls.length > 0) {
    measure = toolChange(baseline, replayed, flag);
  } else {
    measure = jsonChange(baseline, replayed, flag) ?? wholeTextChange(baseline, replayed, replayedEmpty, flag);
  }
  // a change too small to show in three decimals is still not "the same"
  const score = flags.some((f) => SCORES_ONE.has(f)) ? 1 : measure > 0 ? Math.max(0.001, round(measure)) : 0;
  return { score, flags };
}

const hasTools = (answer: Answer) => answer.toolCalls.length > 0;
const isJson = (answer: Answer) => answer.text !== '' && parseStructured(answer.text) !== undefined;

/** What the usual rule compares for a prompt, named after its recorded answers: tool calls, JSON fields, or the whole answer. */
export function usualMode(answers: readonly Answer[]): CompareMode {
  if (answers.some(hasTools)) return 'tools';
  if (answers.some(isJson)) return 'json';
  return 'whole';
}

/** Which modes can say something about these answers: JSON fields only for JSON, tool calls only where some were made. */
export function modesFor(answers: readonly Answer[]): Record<CompareMode, boolean> {
  return { whole: true, 'first-line': true, json: answers.some(isJson), tools: answers.some(hasTools) };
}

/** Flagged answers first, then the largest change first; ties keep their order. Does not change `rows`. */
export function sortByChange<T extends { change: Change }>(rows: T[]): T[] {
  return [...rows].sort((a, b) =>
    Number(b.change.flags.length > 0) - Number(a.change.flags.length > 0) || b.change.score - a.change.score);
}
