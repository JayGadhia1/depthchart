import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { diffWords, MAX_DIFF_WORDS, type DiffPart } from '../ui/src/diff.js';

const join = (parts: DiffPart[], ...kinds: DiffPart['kind'][]) =>
  parts.filter((p) => kinds.includes(p.kind)).map((p) => p.text).join('');
/** The old text as its side shows it: the same parts as it spells them, and the removed ones. */
const oldSide = (parts: DiffPart[]) =>
  parts.filter((p) => p.kind !== 'added').map((p) => (p.kind === 'same' ? (p.from ?? p.text) : p.text)).join('');

it('marks the words one answer added and the other left out', () => {
  expect(diffWords('The export is stuck at 90%.', 'The export is stuck at 95% today.')).toEqual([
    { text: 'The export is stuck at ', kind: 'same' },
    { text: '90%.', kind: 'removed' },
    { text: '95% today.', kind: 'added' },
  ]);
});

it('gives one same part for identical texts and nothing for two empty ones', () => {
  expect(diffWords('Hello there.', 'Hello there.')).toEqual([{ text: 'Hello there.', kind: 'same' }]);
  expect(diffWords('', '')).toEqual([]);
  expect(diffWords('', 'New text')).toEqual([{ text: 'New text', kind: 'added' }]);
  expect(diffWords('Old text', '')).toEqual([{ text: 'Old text', kind: 'removed' }]);
});

it('keeps the longest run of words in common', () => {
  const parts = diffWords('a b c d e f', 'a x c d y f');
  expect(parts.filter((p) => p.kind === 'same').map((p) => p.text.trim())).toEqual(['a', 'c d', 'f']);
  expect(join(parts, 'removed').split(/\s+/).filter(Boolean)).toEqual(['b', 'e']);
  expect(join(parts, 'added').split(/\s+/).filter(Boolean)).toEqual(['x', 'y']);
});

it('rebuilds the new text exactly from its same and added parts, whitespace and all', () => {
  const before = 'First line.\n\nSecond   line, with   spaces.';
  const after = 'First line.\nSecond line, with tabs\tand spaces.\n';
  const parts = diffWords(before, after);
  expect(join(parts, 'same', 'added')).toBe(after);
  // and the old text from its own spelling of the same parts and its removed ones
  expect(oldSide(parts)).toBe(before);
});

it('does not count a change in spacing alone as a changed word', () => {
  expect(diffWords('one two  three', 'one\ntwo three').every((p) => p.kind === 'same')).toBe(true);
});

it('does not mark a change in leading whitespace, and never marks whitespace alone', () => {
  expect(diffWords('  Hello world', 'Hello world')).toEqual([{ text: 'Hello world', kind: 'same', from: '  Hello world' }]);
  expect(diffWords('Hello world', '\n\nHello world')).toEqual([{ text: '\n\nHello world', kind: 'same', from: 'Hello world' }]);
  for (const [a, b] of [['  ', ''], ['', '  '], ['a  b', 'a b'], [' x', 'x '], ['x', '  y'], ['\n', 'x']]) {
    const parts = diffWords(a, b);
    // an <ins> or <del> with nothing visible in it would mark nothing the reader can see
    for (const part of parts) if (part.kind !== 'same') expect(part.text.trim(), JSON.stringify([a, b, parts])).not.toBe('');
    expect(join(parts, 'same', 'added'), JSON.stringify([a, b])).toBe(b);
    expect(oldSide(parts), JSON.stringify([a, b])).toBe(a);
  }
});

it('treats punctuation after a word as part of it, and a bracket before a word as part of that word', () => {
  const parts = diffWords('See (the note), please.', 'See (the notes), please.');
  expect(parts).toEqual([
    { text: 'See (the ', kind: 'same' },
    { text: 'note), ', kind: 'removed' },
    { text: 'notes), ', kind: 'added' },
    { text: 'please.', kind: 'same' },
  ]);
});

// The demo's own pair: fake-terse keeps the first six words of the recorded answer.
const RECORDED = 'Fake answer from fake-small to: Your site charged my card twice for order 48213 (one pair of';
const TERSE = 'Fake answer from fake-terse to: Your';

it('keeps the space between a kept word and the words the other answer left out, unmarked', () => {
  const parts = diffWords(RECORDED, TERSE);
  // each side reads as its own answer: no "Yoursite"
  expect(oldSide(parts)).toBe(RECORDED);
  expect(join(parts, 'same', 'added')).toBe(TERSE);
  // the space goes with the kept word, not with the struck-out words after it
  expect(parts.slice(-2)).toEqual([
    { text: 'to: Your', kind: 'same', from: 'to: Your ' },
    { text: 'site charged my card twice for order 48213 (one pair of', kind: 'removed' },
  ]);
});

it('puts no space between a kept word and the next where the answer had none, and keeps each side’s own spacing', () => {
  // "fake-" and "small" are written together in the recorded answer
  expect(oldSide(diffWords(RECORDED, TERSE))).toContain('fake-small ');
  expect(oldSide(diffWords('Total: 4 items', 'Total:'))).toBe('Total: 4 items');
  expect(oldSide(diffWords('see re-run', 'see re-'))).toBe('see re-run');
  // a kept word then words the other side added: the old side keeps its own space
  expect(oldSide(diffWords('fake- answer', 'fake-small answer'))).toBe('fake- answer');
  expect(oldSide(diffWords('Total: 4', 'Total:4'))).toBe('Total: 4');
});

it('gives back both texts exactly, whatever their words and spacing', () => {
  const words = ['a', 'b', 'fake-', 'small', 'x,', '(y', 'z.', 'Your', 'site', '我', '猫'];
  const spaces = [' ', '', '  ', '\n'];
  // a fixed sequence, so a failure is the same on every run
  let seed = 7;
  const next = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  const text = () => Array.from({ length: next(9) }, () => words[next(words.length)] + spaces[next(spaces.length)]).join('');
  for (let k = 0; k < 3000; k += 1) {
    const [a, b] = [text(), text()];
    const parts = diffWords(a, b);
    expect(join(parts, 'same', 'added'), JSON.stringify([a, b])).toBe(b);
    expect(oldSide(parts), JSON.stringify([a, b])).toBe(a);
  }
});

// DiffText is loaded by path at run time: the type-check of test/ does not compile JSX.
const drawDiff = async (props: { from: string; to: string; side: 'from' | 'to' }) => {
  const { DiffText } = await import('../ui/src/components/DiffText.tsx' as string);
  return renderToStaticMarkup(createElement(DiffText as never, props as never));
};
const textOf = (html: string) =>
  html.replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

it('shows each answer whole on its own side, with the space before a marked run left unmarked', async () => {
  const from = await drawDiff({ from: RECORDED, to: TERSE, side: 'from' });
  expect(textOf(from)).toBe(RECORDED);
  expect(from).toMatch(/to: Your <\/span><del>site charged/);
  expect(textOf(await drawDiff({ from: RECORDED, to: TERSE, side: 'to' }))).toBe(TERSE);
  // the same pair the other way round: the added run on the longer side
  const to = await drawDiff({ from: TERSE, to: RECORDED, side: 'to' });
  expect(textOf(to)).toBe(RECORDED);
  expect(to).not.toMatch(/<(ins|del)>\s/);
});

it('splits text written without spaces into words', () => {
  const parts = diffWords('我喜欢猫。', '我喜欢狗。');
  expect(join(parts, 'same')).toContain('我');
  expect(join(parts, 'removed')).toContain('猫');
  expect(join(parts, 'added')).toContain('狗');
  expect(join(parts, 'same', 'added')).toBe('我喜欢狗。');
});

const words = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');

it('shows two long identical texts as the same, not as replaced', () => {
  const long = words('w', 5000);
  expect(diffWords(long, long)).toEqual([{ text: long, kind: 'same' }]);
  expect(diffWords(long, `${long} more`)).toEqual([
    // the old text ends at its last word, with no space after it
    { text: `${long} `, kind: 'same', from: long },
    { text: 'more', kind: 'added' },
  ]);
});

it('marks only the word that changed in two long texts', () => {
  const head = words('h', 3000);
  const tail = words('t', 2000);
  expect(diffWords(`${head} middle ${tail}`, `${head} centre ${tail}`)).toEqual([
    { text: `${head} `, kind: 'same' },
    { text: 'middle ', kind: 'removed' },
    { text: 'centre ', kind: 'added' },
    { text: tail, kind: 'same' },
  ]);
});

it('falls back to whole removed and added past 4,000 words between the common start and end', () => {
  expect(MAX_DIFF_WORDS).toBe(4000);
  const before = words('a', 4001);
  const after = words('b', 4001);
  expect(diffWords(`Start. ${before} End.`, `Start. ${after} End.`)).toEqual([
    { text: 'Start. ', kind: 'same' },
    { text: `${before} `, kind: 'removed' },
    { text: `${after} `, kind: 'added' },
    { text: 'End.', kind: 'same' },
  ]);
  // at the limit it still compares word by word
  const shared = Array.from({ length: 3999 }, (_, i) => `w${i}`).join(' ');
  expect(diffWords(`${shared} last`, `${shared} other`)).toEqual([
    { text: `${shared} `, kind: 'same' },
    { text: 'last', kind: 'removed' },
    { text: 'other', kind: 'added' },
  ]);
});

it('compares two different 4,000-word texts in reasonable time', () => {
  const a = Array.from({ length: 4000 }, (_, i) => `a${i % 97}`).join(' ');
  const b = Array.from({ length: 4000 }, (_, i) => `a${(i * 7) % 89}`).join(' ');
  const started = Date.now();
  const parts = diffWords(a, b);
  expect(Date.now() - started).toBeLessThan(3000);
  expect(join(parts, 'same', 'added')).toBe(b);
});
