import { expect, it } from 'vitest';
import { edgeKeys, FRAME_WORDS, frameKeys, leadOf, partsMatch, systemSimilarity, tailOf } from '../../src/group/match.js';
import { words } from '../../src/group/tokens.js';
import type { GroupParts } from '../../src/store/store.js';

it('splits into lowercased words, leaving out punctuation', () => {
  expect(words('  You ARE\n a\tBot! ')).toEqual(['you', 'are', 'a', 'bot']);
  expect(words('Summarize: — the e-mail, 3.14 times')).toEqual(['summarize', 'the', 'e', 'mail', '3.14', 'times']);
  expect(words('')).toEqual([]);
  expect(words('One, two. Three four', 3)).toEqual(['one', 'two', 'three']);
});

it('splits languages written without spaces into words', () => {
  expect(words('あなたはサポート担当者です。')).toEqual(['あなた', 'は', 'サポート', '担当', '者', 'です']);
  expect(words('你好世界').length).toBeGreaterThan(1);
});

it('scores identical text 1 and unrelated text low', () => {
  expect(systemSimilarity('You are a support assistant', 'You are a support assistant')).toBe(1);
  expect(systemSimilarity('alpha beta gamma', 'delta epsilon zeta')).toBe(0);
  expect(systemSimilarity('', '')).toBe(1);
  expect(systemSimilarity('something', '')).toBe(0);
});

const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `w${from + i}`).join(' ');

it('frames a system prompt of 20+ words by its first and last 20 words', () => {
  expect(FRAME_WORDS).toBe(20);
  expect(frameKeys(numbered(1, 19))).toEqual([]);
  expect(frameKeys(numbered(1, 20))).toEqual([`^${numbered(1, 20)}`, `$${numbered(1, 20)}`]);
  expect(frameKeys(`${numbered(1, 25)}.`)).toEqual([`^${numbered(1, 20)}`, `$${numbered(6, 25)}`]);
});

it('takes the lead from before the first colon or line break', () => {
  expect(leadOf('Summarize this ticket: printer is on fire')).toBe('summarize this ticket');
  expect(leadOf('  Summarize:\nprinter')).toBe('summarize');
  expect(leadOf('Classify the intent\nof: this')).toBe('classify the intent');
  expect(leadOf('Fix this\r\ncode')).toBe('fix this');
  // no colon and no line break: a whole message is not a lead
  expect(leadOf('How do I track my order?')).toBe('');
  expect(leadOf('')).toBe('');
  // nothing worded before the break, or too long to be instructions
  expect(leadOf('---\nreport')).toBe('');
  expect(leadOf(`${numbered(1, 40)}: x`)).toBe(numbered(1, 40));
  expect(leadOf(`${numbered(1, 41)}: x`)).toBe('');
});

it('ends a lead only at a colon followed by whitespace or the end, so links and times stay whole', () => {
  expect(leadOf('Translate to French: good morning')).toBe('translate to french');
  expect(leadOf('Summarize:\nthe ticket')).toBe('summarize');
  expect(leadOf('Summarize:')).toBe('summarize');
  expect(leadOf('https://example.com/a what is this?')).toBe('');
  expect(leadOf('At 10:30 the build failed')).toBe('');
  expect(leadOf('At 10:30 the build failed:\nlog')).toBe('at 10:30 the build failed');
  expect(leadOf('Mix 1:2 with water: then stir')).toBe('mix 1:2 with water');
  const url = (firstUser: string) => parts({ firstUser });
  expect(partsMatch(url('https://example.com/a what is this?'), url('https://example.org/b summarize it'))).toBe(false);
  expect(partsMatch(url('At 10:30 the build failed'), url('At 11:45 the deploy hung'))).toBe(false);
});

it('takes the tail from the last line of a message with two or more lines', () => {
  expect(tailOf('printer broke\n\nSummarize the above.\n')).toBe('Summarize the above.');
  expect(tailOf('a\r\n  b  ')).toBe('b');
  expect(tailOf('one line only')).toBe('');
  expect(tailOf('one line\n   \n')).toBe('');
  expect(tailOf('Fix this:\n```\nx()\n```')).toBe(''); // a closing fence says nothing about the instructions
});

it('keys a first user message by its text, lead and tail, when they exist', () => {
  expect(edgeKeys('')).toEqual([]);
  expect(edgeKeys('hello there')).toEqual(['=hello there']);
  expect(edgeKeys('Translate: hi')).toEqual(['=Translate: hi', '^translate']);
  expect(edgeKeys('Note: a\nb\nSummarize.')).toEqual(['=Note: a\nb\nSummarize.', '^note', '$Summarize.']);
});

const parts = (over: Partial<GroupParts>): GroupParts => ({
  kind: 'openai.chat',
  toolNames: [],
  source: 'first-user',
  system: '',
  firstUser: '',
  ...over,
});

it('first-user parts match on a shared lead, last line or identical message, not otherwise', () => {
  const a = parts({ firstUser: 'Translate to French: good morning' });
  expect(partsMatch(a, parts({ firstUser: 'Translate to French: see you tomorrow' }))).toBe(true);
  expect(partsMatch(parts({ firstUser: 'ping' }), parts({ firstUser: 'ping' }))).toBe(true);
  expect(partsMatch(parts({ firstUser: 'printer broke\nSummarize.' }), parts({ firstUser: 'login loop\nSummarize.' }))).toBe(true);
  expect(partsMatch(a, parts({ firstUser: 'Write a haiku' }))).toBe(false);
  expect(partsMatch(parts({}), parts({}))).toBe(false); // no user text at all
});

it('no longer pairs messages that only share a few words at either end', () => {
  // three shared leading or trailing words used to be enough: chat questions paired up by accident
  expect(partsMatch(parts({ firstUser: 'How do I track my order?' }), parts({ firstUser: 'How do I reset my password?' }))).toBe(false);
  expect(partsMatch(parts({ firstUser: 'printer broke. Summarize the above.' }), parts({ firstUser: 'login loop. Summarize the above.' }))).toBe(false);
});

it('first-user parts still need nearly the same short system prompt', () => {
  const a = parts({ system: 'You are a bot.', firstUser: 'Translate: a' });
  expect(partsMatch(a, { ...a, firstUser: 'Translate: b' })).toBe(true);
  expect(partsMatch(a, { ...a, system: 'Reply in French only.', firstUser: 'Translate: b' })).toBe(false);
});

it('system prompts match when identical, framed alike or 80% the same', () => {
  const sys = (system: string) => parts({ source: 'system', system });
  const base = numbered(1, 30);
  expect(partsMatch(sys(base), sys(base))).toBe(true);
  // same first 20 words, then retrieved text
  expect(partsMatch(sys(`${numbered(1, 20)} ${numbered(100, 160)}`), sys(`${numbered(1, 20)} ${numbered(200, 260)}`))).toBe(true);
  // same last 20 words, after a different date or preamble
  expect(partsMatch(sys(`${numbered(100, 160)} ${numbered(1, 20)}`), sys(`${numbered(200, 260)} ${numbered(1, 20)}`))).toBe(true);
  // a word changed in the middle: neither frame survives, but 80% does
  expect(partsMatch(sys(numbered(1, 30)), sys(numbered(1, 30).replace('w15', 'changed')))).toBe(true);
  // 19 shared opening words and nothing else is not enough
  expect(partsMatch(sys(`${numbered(1, 19)} ${numbered(100, 160)}`), sys(`${numbered(1, 19)} ${numbered(200, 260)}`))).toBe(false);
});

it('never matches across kinds, tool sets or sources', () => {
  const a = parts({ firstUser: 'Translate to French: a b' });
  expect(partsMatch(a, { ...a, kind: 'anthropic.messages' })).toBe(false);
  expect(partsMatch(a, { ...a, toolNames: ['x'] })).toBe(false);
  expect(partsMatch(a, { ...a, source: 'system' })).toBe(false);
  const s = parts({ source: 'system', system: numbered(1, 30) });
  expect(partsMatch(s, { ...s, toolNames: ['x'] })).toBe(false);
});
