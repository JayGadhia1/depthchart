export interface DiffPart {
  text: string;
  kind: 'same' | 'added' | 'removed';
  /**
   * A same part only, where `a` writes it otherwise: `a`'s own spelling, which differs from
   * `text` only in whitespace. `a`'s side shows this, so that it reads as `a` was written
   * (with "Your site", not "Yoursite", where `b` ends at "Your").
   */
  from?: string;
}

/**
 * Past this many words on either side of what lies between the common start and end,
 * that part is shown as replaced whole: the table below grows with the product of the two.
 */
export const MAX_DIFF_WORDS = 4000;

// A fixed locale, as the server's grouping uses, so text without spaces splits into words too.
const segmenter = new Intl.Segmenter('en', { granularity: 'word' });

/**
 * The text as words. Each word keeps the punctuation written against it and the
 * whitespace after it, so the words joined give the text back exactly; an opening
 * bracket or quote goes with the word it opens, and whitespace before the first word
 * goes with that word.
 */
function wordsOf(text: string): string[] {
  const words: string[] = [];
  let current = '';
  let hasWord = false;
  let hasSpace = false;
  const start = (segment: string, word: boolean, space: boolean) => {
    if (current) words.push(current);
    current = segment;
    hasWord = word;
    hasSpace = space;
  };
  for (const { segment, isWordLike } of segmenter.segment(text)) {
    if (/^\s+$/.test(segment)) {
      if (current) {
        current += segment;
        hasSpace = true;
      } else start(segment, false, true);
    } else if (isWordLike) {
      if (current && !hasWord && !hasSpace) {
        current += segment;
        hasWord = true;
      } else start(segment, true, false);
    } else if (current && !hasSpace) {
      current += segment;
    } else start(segment, false, false);
  }
  if (current) words.push(current);
  if (words.length > 1 && words[0].trim() === '') words.splice(0, 2, words[0] + words[1]);
  return words;
}

/** Two words are the same when they differ only in the whitespace around them. */
const keyOf = (word: string) => word.trim();

/** A part as it is built: a same part always carries `a`'s spelling. */
type Building = DiffPart & { from: string };

/**
 * Adds a part, joining it to the last one of its kind. `from` is `a`'s spelling of a same
 * part. Whitespace alone is never marked, as there would be nothing to see: it stays,
 * unmarked, on the side that has it.
 */
function push(parts: Building[], text: string, kind: DiffPart['kind'], from = text) {
  if (kind !== 'same' && text.trim() === '') {
    [text, from] = kind === 'removed' ? ['', text] : [text, ''];
    kind = 'same';
  }
  const last = parts[parts.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
    last.from += from;
  } else parts.push({ text, kind, from: kind === 'same' ? from : '' });
}

/**
 * The words of `b` against those of `a`: `same` words (written as `b` has them, and with
 * `from` where `a` spaces them otherwise), words only `b` has (`added`) and words only `a`
 * has (`removed`), by the longest common subsequence of words. Joining the same and added
 * parts gives `b` exactly; joining the same parts' `from` (or `text`) and the removed parts
 * gives `a` exactly.
 */
export function diffWords(a: string, b: string): DiffPart[] {
  if (a === b) return b ? [{ text: b, kind: 'same' }] : [];
  const left = wordsOf(a);
  const right = wordsOf(b);

  // The common start and end are the same whatever lies between; only the middle needs the table.
  let head = 0;
  while (head < left.length && head < right.length && keyOf(left[head]) === keyOf(right[head])) head += 1;
  let tail = 0;
  while (
    tail < left.length - head &&
    tail < right.length - head &&
    keyOf(left[left.length - 1 - tail]) === keyOf(right[right.length - 1 - tail])
  ) {
    tail += 1;
  }

  const parts: Building[] = [];
  for (let k = 0; k < head; k += 1) push(parts, right[k], 'same', left[k]);
  const middleLeft = left.slice(head, left.length - tail);
  const middleRight = right.slice(head, right.length - tail);
  if (middleLeft.length > MAX_DIFF_WORDS || middleRight.length > MAX_DIFF_WORDS) {
    push(parts, middleLeft.join(''), 'removed');
    push(parts, middleRight.join(''), 'added');
  } else {
    middle(parts, middleLeft, middleRight);
  }
  for (let k = tail; k > 0; k -= 1) push(parts, right[right.length - k], 'same', left[left.length - k]);
  return parts
    .filter((part) => part.text !== '' || part.from !== '')
    .map(({ text, kind, from }) => (kind === 'same' && from !== text ? { text, kind, from } : { text, kind }));
}

/** The parts for the words between the common start and end, by the longest common subsequence. */
function middle(parts: Building[], left: string[], right: string[]) {
  const x = left.map(keyOf);
  const y = right.map(keyOf);
  // lcs[i * width + j]: the longest common subsequence of x[i..] and y[j..]. Never more than 4,000, so 16 bits hold it.
  const width = y.length + 1;
  const lcs = new Uint16Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i -= 1) {
    for (let j = y.length - 1; j >= 0; j -= 1) {
      lcs[i * width + j] = x[i] === y[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }

  let i = 0;
  let j = 0;
  // Within a change, every removed word comes before the added ones, so each change reads as "this, then that".
  let removed = '';
  let added = '';
  const flush = () => {
    if (removed) push(parts, removed, 'removed');
    if (added) push(parts, added, 'added');
    removed = '';
    added = '';
  };
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      flush();
      push(parts, right[j], 'same', left[i]);
      i += 1;
      j += 1;
    } else if (j < y.length && (i === x.length || lcs[i * width + j + 1] >= lcs[(i + 1) * width + j])) {
      added += right[j];
      j += 1;
    } else {
      removed += left[i];
      i += 1;
    }
  }
  flush();
}
