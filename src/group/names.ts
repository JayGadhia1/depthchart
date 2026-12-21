import { segmenter, words } from './tokens.js';

// The name a prompt gets from its text: its system prompt, or its first user message. It is
// worked out once, when the prompt is made, and saved; the same text always gives the same
// name, so a start without a groups file names the prompts as before.

/** A name is at most this many characters, "…" included. */
export const NAME_CHARS = 60;

/** A line that only labels what follows: a Markdown heading, or a tag on its own. */
const LABEL = /^(?:#{1,6}(?:\s|$)|<\/?[^<>]+>$)/u;
/** List and quote marks in front of a line, and Markdown's bold. */
const MARKS = /^(?:[-*+>•]\s+|\d{1,3}[.)]\s+)+/u;
const BOLD = /\*\*|__/gu;
const SAYS_SOMETHING = /[\p{L}\p{N}]/u;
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

/** The first line of a text that says something, without list marks or bold; a heading only when there is nothing else. */
function firstLine(text: string): string {
  let label = '';
  for (const raw of text.split(/\r\n|\r|\n/u)) {
    const line = raw.replace(BOLD, '').replace(/\s+/gu, ' ').trim();
    if (!SAYS_SOMETHING.test(line)) continue;
    if (LABEL.test(line)) {
      label ||= line.replace(/^#+\s*/u, '').replace(/^<\/?|>$/gu, '').trim();
      continue;
    }
    return line.replace(MARKS, '');
  }
  return label;
}

/** A first sentence shorter than this ("Hi!", "Ticket 4411.") runs on into the next. */
const SENTENCE_WORDS = 3;

/** A line's first sentence, or the whole line when it has no sentence end. */
function firstSentence(line: string): string {
  for (const match of line.matchAll(SENTENCE_END)) {
    const before = line.slice(0, match.index).split(/\s/u).pop()!.toLowerCase();
    // "e.g." and "U.S." go on
    if (match[0] === '.' && (ABBREVIATIONS.has(before) || /^\p{L}$/u.test(before) || /\.\p{L}$/u.test(before))) continue;
    const sentence = line.slice(0, match.index + match[0].length);
    if (words(sentence, SENTENCE_WORDS).length < SENTENCE_WORDS) continue;
    return sentence;
  }
  return line;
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
    const end = index + segment.length;
    if (end > room) break;
    if (!isWordLike) continue;
    words += 1;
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
 * The default name of a prompt whose text this is: the first sentence of its first line when it
 * fits, or else the start of that sentence, cut after a whole word (after a whole phrase where
 * one ends far enough in) and ended with "…". '' when the text says nothing.
 */
export function promptName(text: string): string {
  const sentence = firstSentence(firstLine(text));
  return [...sentence].length <= NAME_CHARS ? sentence : cutShort(sentence);
}

/** The name 0.2.x and earlier gave: the first six words, at most 48 characters. Names saved then are still theirs. */
export const olderName = (text: string): string => text.split(/\s+/u).filter(Boolean).slice(0, 6).join(' ').slice(0, 48).trimEnd();
