import { segmenter } from './tokens.js';

// The name a prompt gets from its text: its system prompt, or its first user message. It is
// worked out once, when the prompt is made, and saved; the same text always gives the same
// name, so a start without a groups file names the prompts as before.

/** A name is at most this many characters, "…" included. */
export const NAME_CHARS = 60;

/** A line that only labels what follows: a Markdown heading. */
const HEADING = /^#{1,6}(?:\s|$)/u;
/** A line that opens or closes a block of code. */
const FENCE = /^(?:```|~~~)/u;
/**
 * A tag such as <role> or </instructions>, or a placeholder such as <bot_name>. Its attributes
 * cannot take the slash of "/>", so there is one way only to read a tag: a text built to make
 * the pattern try many cannot make naming slow.
 */
const TAG_SOURCE = String.raw`<(\/?)([A-Za-z][\w.:-]*)(?:\s[^<>/]*(?:\/(?!>)[^<>/]*)*)?\/?>`;
const TAGS = new RegExp(TAG_SOURCE, 'gu');
const TAG_AT_START = new RegExp(String.raw`^\s*${TAG_SOURCE}`, 'u');
const CLOSING_TAG_AT_END = /<\/[A-Za-z][\w.:-]*\s*>\s*$/u;
/** A name is at most 60 characters, so no more of a line than this is read. */
const LINE_CHARS = 400;
/** Closing brackets and quotes that belong to the word before them. */
const CLOSERS = /^[)\]}>"'”’»]+/u;

/**
 * A line without the tags that only mark the text's structure: a line of tags only, a tag that
 * opens the line and is closed somewhere in the text (<role>…</role>), and a closing tag at
 * either end. A placeholder (<bot_name>) or a generic (List<String>) is part of the text.
 */
function untagged(line: string, closed: Set<string>): string {
  // a line of tags and nothing else
  if (line.replace(TAGS, '').trim() === '') return '';
  let text = line;
  for (let tag = TAG_AT_START.exec(text); tag !== null; tag = TAG_AT_START.exec(text)) {
    if (tag[1] !== '/' && !closed.has(tag[2].toLowerCase())) break;
    text = text.slice(tag[0].length);
  }
  for (let tag = CLOSING_TAG_AT_END.exec(text); tag !== null; tag = CLOSING_TAG_AT_END.exec(text)) text = text.slice(0, tag.index);
  return text;
}
/** List and quote marks in front of a line, and Markdown's bold. */
const MARKS = /^(?:[-*+>•]\s+|\d{1,3}[.)]\s+)+/u;
const BOLD = /\*\*|__/gu;
const SAYS_SOMETHING = /[\p{L}\p{N}]/u;
/** What a text of emoji, or other symbols, is made of. */
const SYMBOL = /[\p{S}\p{Extended_Pictographic}]/u;
/** A first sentence shorter than this ("You are a helpful assistant.") runs on into the next, which tells such prompts apart. */
const SENTENCE_CHARS = 30;
/** A sentence ends at one of these followed by a space or the end, or at a full stop of a script written without spaces. */
const SENTENCE_END = /[.!?…]+(?=\s|$)|[。！？]/gu;
/** Words a sentence goes on after when they end in a full stop. */
const ABBREVIATIONS = new Set(['e.g', 'i.e', 'etc', 'vs', 'cf', 'approx', 'mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'no', 'inc', 'ltd', 'co', 'jr', 'sr']);
/** After one of these, a phrase has ended: a comma and the like, or "and", "or", "but" coming next. */
const PHRASE_ENDS = /^(?:\s*[,;:(—–、，；：]|\s+[-–—]\s|\s+(?:and|or|but)\s)/iu;
/** A word written without spaces between it and the next one, so a cut may come right after it. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]$/u;
/** Words a name should not end on: the phrase they start was cut off. */
const DANGLING = new Set(
  'a an the and or but nor of for to in on at by with from into onto about as than that which who whom whose this these those your my our their its his her is are was were be been will would can could should shall may might must do does did if then so while when where using via per'.split(
    ' ',
  ),
);

/**
 * The lines of a text that say something, without structural tags, list marks or bold, in
 * order. Code blocks and headings are passed over; when nothing else says anything, the lines
 * inside the first code block are used, or else the first heading.
 */
function* linesOf(text: string): Generator<string> {
  // the tags closed somewhere in the text mark its structure; the others are placeholders
  const closed = new Set([...text.matchAll(/<\/([A-Za-z][\w.:-]*)\s*>/gu)].map((match) => match[1].toLowerCase()));
  let fenced = false;
  let any = false;
  const inside: string[] = [];
  let heading = '';
  for (const whole of text.split(/\r\n|\r|\n/u)) {
    const raw = whole.length > LINE_CHARS ? whole.slice(0, LINE_CHARS) : whole;
    if (FENCE.test(raw.trim())) {
      fenced = !fenced;
      continue;
    }
    const line = untagged(raw, closed).replace(BOLD, '').replace(/\s+/gu, ' ').trim();
    if (!SAYS_SOMETHING.test(line)) continue;
    if (fenced) {
      if (!any) inside.push(line);
      continue;
    }
    if (HEADING.test(line)) {
      heading ||= line.replace(/^#+\s*/u, '');
      continue;
    }
    any = true;
    yield line.replace(MARKS, '');
  }
  if (any) return;
  if (inside.length > 0) yield* inside;
  else if (heading) yield heading;
}

/** The sentences of the lines, in order. The end of a line ends a sentence too. */
function* sentencesOf(lines: Iterable<string>): Generator<string> {
  for (const line of lines) {
    let start = 0;
    for (const match of line.matchAll(SENTENCE_END)) {
      const before = line.slice(0, match.index).split(/\s/u).pop()!.toLowerCase();
      // "e.g." and "U.S." go on
      if (match[0] === '.' && (ABBREVIATIONS.has(before) || /^\p{L}$/u.test(before) || /\.\p{L}$/u.test(before))) continue;
      const end = match.index + match[0].length;
      const sentence = line.slice(start, end).trim();
      // a stop before anything was said ("... go on") starts no sentence
      if (!SAYS_SOMETHING.test(sentence)) continue;
      yield sentence;
      start = end;
    }
    const rest = line.slice(start).trim();
    if (SAYS_SOMETHING.test(rest)) yield rest;
  }
}

/** A text of emoji, or other symbols, and nothing that says anything: named after them, as 0.2.x named every prompt. */
function symbolsOf(text: string): string {
  if (!SYMBOL.test(text)) return '';
  const all = [...text.replace(/\s+/gu, ' ').trim()];
  return all.length <= NAME_CHARS ? all.join('') : `${all.slice(0, NAME_CHARS - 1).join('')}…`;
}

interface Cut {
  /** Where the kept text ends. */
  end: number;
  words: number;
  /** The word kept last, lowercased. */
  last: string;
  /** Whether a phrase ends after it. */
  phrase: boolean;
}

/** Cuts a text too long for a name after a whole word, and marks the cut. */
function cutShort(text: string): string {
  const room = NAME_CHARS - 1;
  const cuts: Cut[] = [];
  let words = 0;
  for (const { segment, index, isWordLike } of segmenter.segment(text)) {
    if (index + segment.length > room) break;
    if (!isWordLike) continue;
    words += 1;
    // a bracket or quote that closes the word stays with it: "<company>", "(EU)"
    const end = index + segment.length + (CLOSERS.exec(text.slice(index + segment.length))?.[0].length ?? 0);
    if (end > room) break;
    const rest = text.slice(end);
    // A word ends where a space or the end comes next, after any punctuation: "customer-facing",
    // "10:30" and a link go on. In a script written without spaces, every word ends.
    if (/^[\p{P}\p{S}]*(?:\s|$)/u.test(rest) || UNSPACED.test(segment)) {
      cuts.push({ end, words, last: segment.toLowerCase(), phrase: PHRASE_ENDS.test(rest) });
    }
  }
  if (cuts.length === 0) return `${[...text].slice(0, room).join('')}…`;
  // after a whole phrase, when that keeps at least half of what fits; else after the last whole word
  let pick = cuts.length - 1;
  for (let i = cuts.length - 1; i >= 0; i -= 1) {
    if (cuts[i].end < room / 2) break;
    if (cuts[i].phrase && cuts[i].words >= 3) {
      pick = i;
      break;
    }
  }
  // not on a word that starts what was cut off ("for", "the")
  while (pick > 0 && cuts[pick].words > 2 && DANGLING.has(cuts[pick].last)) pick -= 1;
  return `${text.slice(0, cuts[pick].end).replace(/[\s,;:(—–\-]+$/u, '')}…`;
}

/**
 * The default name of a prompt whose text this is: its first sentence, run on into the next
 * ones while it is under 30 characters ("You are a helpful assistant." alone tells little
 * apart). When that is longer than 60 characters, it is cut after a whole word (after a whole
 * phrase where one ends far enough in) and ends with "…". Code blocks, headings and tags are
 * passed over; a text of emoji is named after them; '' when the text says nothing.
 */
export function promptName(text: string): string {
  let name = '';
  for (const sentence of sentencesOf(linesOf(text))) {
    name = name === '' ? sentence : `${name} ${sentence}`;
    if ([...name].length >= SENTENCE_CHARS) break;
  }
  if (name === '') return symbolsOf(text);
  return [...name].length <= NAME_CHARS ? name : cutShort(name);
}

/** The name 0.2.x and earlier gave: the first six words, at most 48 characters. Names saved then are still theirs. */
export const olderName = (text: string): string => text.split(/\s+/u).filter(Boolean).slice(0, 6).join(' ').slice(0, 48).trimEnd();
