import { expect, it } from 'vitest';
import type { CompareInfo } from '../src/shared/types.js';
import { changeColumn, changeRangeText, choiceAside, COMPARE_LABELS, firstLineSuggestion } from '../ui/src/compare.js';

// What a prompt compares (0.3): the choice in the tab row, its menu, and the one quiet suggestion.

const info = (over: Partial<CompareInfo> = {}): CompareInfo => ({
  chosen: null,
  mode: 'whole',
  choices: [
    { mode: 'whole', available: true, same: 0, total: 12 },
    { mode: 'first-line', available: true, same: 12, total: 12 },
    { mode: 'json', available: false, same: 0, total: 12 },
    { mode: 'tools', available: false, same: 12, total: 12 },
  ],
  ...over,
});

it('names each choice in the menu’s words', () => {
  expect(COMPARE_LABELS).toEqual({ whole: 'Whole answer', 'first-line': 'First line', json: 'JSON fields', tools: 'Tool calls' });
});

it('says beside each choice what it would give, or why it does not apply', () => {
  const [whole, first, json, tools] = info().choices;
  expect(choiceAside(whole)).toBe('0 of 12 same');
  expect(choiceAside(first)).toBe('12 of 12 same');
  expect(choiceAside(json)).toBe('not JSON');
  expect(choiceAside(tools)).toBe('no tool calls');
  expect(choiceAside({ mode: 'whole', available: true, same: 0, total: 0 })).toBe('not replayed yet');
});

it('suggests the first line when every first line matches and the choice in force does not say so, and never switches by itself', () => {
  expect(firstLineSuggestion(info())).toBe('First lines match in 12 of 12 answers.');
  // already compared on the first line, or every answer the same anyway: nothing to suggest
  expect(firstLineSuggestion(info({ chosen: 'first-line', mode: 'first-line' }))).toBeNull();
  const allSame = info();
  allSame.choices[0] = { ...allSame.choices[0], same: 12 };
  expect(firstLineSuggestion(allSame)).toBeNull();
  // some first lines differ, or nothing was replayed
  const some = info();
  some.choices[1] = { ...some.choices[1], same: 11 };
  expect(firstLineSuggestion(some)).toBeNull();
  const none = info({ choices: info().choices.map((c) => ({ ...c, same: 0, total: 0 })) });
  expect(firstLineSuggestion(none)).toBeNull();
  expect(firstLineSuggestion(null)).toBeNull();
});

it('heads the share changed by what is compared', () => {
  expect(changeColumn('whole')).toEqual({ label: 'Words changed', title: 'Median share of words removed or added, in the answers that differ' });
  expect(changeColumn('first-line')).toEqual({ label: 'Words changed', title: 'Median share of the first line’s words removed or added, in the answers that differ' });
  expect(changeColumn('json')).toEqual({ label: 'Fields changed', title: 'Median share of JSON fields that differ, in the answers that differ' });
  expect(changeColumn('tools')).toEqual({ label: 'Arguments changed', title: 'Median share of tool-call arguments that differ, in the answers that differ' });
});

it('gives the range of the share changed in a title', () => {
  expect(changeRangeText({ low: 0.11, high: 0.36 })).toBe('From 11% to 36% in the answers that differ');
  expect(changeRangeText({ low: 0.17, high: 0.17 })).toBe('17% in each answer that differs');
  expect(changeRangeText(null)).toBeUndefined();
});
