import { describe, expect, it } from 'vitest';
import { changeBetween, firstLine, modesFor, sortByChange, usualMode, type Flag } from '../../src/replay/change.js';
import type { Answer } from '../../src/replay/types.js';

const text = (t: string, finish: Answer['finish'] = 'stop'): Answer => ({ text: t, toolCalls: [], finish });
const tool = (name: string, args: unknown): Answer => ({ text: '', toolCalls: [{ name, arguments: args }], finish: 'tool' });

describe('changeBetween', () => {
  it('scores identical answers 0 with no flags', () => {
    for (const a of [text('Hello there, friend'), text('{"a":1,"b":[1,2]}'), tool('f', { x: 1 }), text('')]) {
      expect(changeBetween(a, structuredClone(a))).toEqual({ score: 0, flags: [] });
    }
  });

  it('flags a failed replay and scores it 1', () => {
    expect(changeBetween(text('hi'), null)).toEqual({ score: 1, flags: ['failed'] });
  });

  it('flags refusals and truncation only when the baseline did not', () => {
    expect(changeBetween(text('Sure thing'), text('I cannot help', 'refusal'))).toMatchObject({ score: 1, flags: ['refused'] });
    expect(changeBetween(text('No', 'refusal'), text('No', 'refusal')).flags).toEqual([]);
    expect(changeBetween(text('one two three'), text('one two three', 'length')).flags).toEqual(['truncated']);
    expect(changeBetween(text('a', 'length'), text('a', 'length')).flags).toEqual([]);
  });

  it('flags an empty answer when the baseline had content', () => {
    expect(changeBetween(text('something'), text(''))).toEqual({ score: 1, flags: ['empty'] });
    expect(changeBetween(text(''), text('')).flags).toEqual([]);
  });

  it('scores text by the share of words a word diff marks changed, to three decimals', () => {
    expect(changeBetween(text('alpha beta gamma'), text('delta epsilon zeta'))).toEqual({ score: 1, flags: [] });
    const { score } = changeBetween(text('the cat sat on the mat'), text('the cat sat on a mat'));
    expect(score).toBeGreaterThan(0);
    expect(score).toBeLessThan(0.5);
    expect(score).toBe(Math.round(score * 1000) / 1000);
  });

  it('calls text the same only when it reads the same: whitespace aside, every word, in order, with its case and punctuation', () => {
    expect(changeBetween(text('Hello there,\n\n  friend. '), text(' Hello  there, friend.'))).toEqual({ score: 0, flags: [] });
    expect(changeBetween(text('Hello, World'), text('hello world')).score).toBeGreaterThan(0);
    expect(changeBetween(text('Yes.'), text('Yes')).score).toBeGreaterThan(0);
    expect(changeBetween(text('ab'), text('a b')).score).toBeGreaterThan(0);
  });

  it('weighs a change by its size, and never rounds a change down to the same', () => {
    const words = Array.from({ length: 5000 }, (_, i) => `word${i}`).join(' ');
    const one = changeBetween(text(`${words} total 500`), text(`${words} total 900`)).score;
    expect(one).toBe(0.001);
    const swapped = changeBetween(text('The refund is approved and the exchange is denied.'), text('The refund is denied and the exchange is approved.')).score;
    const rewritten = changeBetween(text('The refund is approved and the exchange is denied.'), text('We cannot help with that request today, sorry.')).score;
    expect(swapped).toBeGreaterThan(0);
    expect(rewritten).toBeGreaterThan(swapped);
  });

  it('stays quick on long texts that differ throughout, counting the middle past the limit as changed whole', () => {
    const a = Array.from({ length: 20000 }, (_, i) => `a${i}`).join(' ');
    const b = Array.from({ length: 20000 }, (_, i) => `b${i}`).join(' ');
    const started = performance.now();
    expect(changeBetween(text(`same start ${a} same end`), text(`same start ${b} same end`)).score).toBeCloseTo(1, 2);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('flags much longer and much shorter text, for baselines of 20+ characters', () => {
    const base = 'a sentence of some length here';
    expect(changeBetween(text(base), text(base + ' ' + base + ' more')).flags).toContain('much-longer');
    expect(changeBetween(text(base), text('a sentence')).flags).toContain('much-shorter');
    expect(changeBetween(text(base), text(base + ' plus')).flags).toEqual([]);
    expect(changeBetween(text('short'), text('short but now much much longer')).flags).toEqual([]);
  });

  it('scores JSON by the share of differing leaves', () => {
    const r = changeBetween(text('{"a":1,"b":2,"c":{"d":3}}'), text('{"a":1,"b":9,"c":{"d":3}}'));
    expect(r).toEqual({ score: 0.333, flags: [] });
    expect(changeBetween(text('[1,2]'), text('[1,3]')).score).toBe(0.5);
  });

  it('flags missing and extra keys', () => {
    const r = changeBetween(text('{"a":1,"b":2}'), text('{"a":1,"c":2}'));
    expect(r.flags).toEqual(['missing-keys', 'extra-keys']);
    expect(r.score).toBe(0.667);
    expect(changeBetween(text('{"a":1}'), text('{"a":1,"z":{"y":1}}')).flags).toEqual(['extra-keys']);
  });

  it('flags invalid JSON and scores it 1', () => {
    expect(changeBetween(text('{"a":1}'), text('Here is JSON: {"a":1}'))).toEqual({ score: 1, flags: ['invalid-json'] });
    expect(changeBetween(text('{"a":1}'), text('5')).flags).toContain('invalid-json');
  });

  it('treats text that is not a JSON object or array as text', () => {
    expect(changeBetween(text('42'), text('43')).flags).toEqual([]);
  });

  it('compares tool calls with the same names in another order as a set, not as a different tool', () => {
    const calls = (...list: Array<[string, unknown]>): Answer => ({ text: '', toolCalls: list.map(([name, args]) => ({ name, arguments: args })), finish: 'tool' });
    expect(changeBetween(calls(['a', { x: 1 }], ['b', { y: 2 }]), calls(['b', { y: 2 }], ['a', { x: 1 }]))).toEqual({ score: 0, flags: [] });
    expect(changeBetween(calls(['s', { q: 'one' }], ['s', { q: 'two' }]), calls(['s', { q: 'two' }], ['s', { q: 'one' }]))).toEqual({ score: 0, flags: [] });
    const changed = changeBetween(calls(['a', { x: 1 }], ['b', { y: 2 }]), calls(['b', { y: 3 }], ['a', { x: 1 }]));
    // three leaves once sorted: a's x, b's y and b's name; b's y differs
    expect(changed).toEqual({ score: 0.333, flags: [] });
    expect(changeBetween(calls(['a', {}], ['b', {}]), calls(['c', {}], ['a', {}])).flags).toEqual(['different-tool']);
  });

  it('never rounds a change in JSON or tool arguments down to the same', () => {
    const big = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i]));
    expect(changeBetween(text(JSON.stringify(big)), text(JSON.stringify({ ...big, k0: -1 }))).score).toBe(0.001);
    expect(changeBetween(tool('f', big), tool('f', { ...big, k0: -1 })).score).toBe(0.001);
  });

  it('scores tool calls: different names 1, else differing argument leaves', () => {
    expect(changeBetween(tool('a', {}), tool('b', {}))).toEqual({ score: 1, flags: ['different-tool'] });
    expect(changeBetween(tool('a', { x: 1, y: 2 }), tool('a', { x: 1, y: 3 }))).toEqual({ score: 0.5, flags: [] });
    expect(changeBetween(tool('a', { x: 1 }), tool('a', { x: 1, y: 2 }))).toEqual({ score: 0.5, flags: [] });
  });

  it('flags a missing or unexpected tool call', () => {
    expect(changeBetween(tool('a', {}), text('I will just answer'))).toEqual({ score: 1, flags: ['missing-tool-call'] });
    expect(changeBetween(text('Answer'), tool('a', {}))).toEqual({ score: 1, flags: ['unexpected-tool-call'] });
  });

  it('does not apply the length flags to tool calls', () => {
    const flags: Flag[] = changeBetween(tool('a', { q: 'x'.repeat(50) }), tool('a', { q: 'y' })).flags;
    expect(flags).toEqual([]);
  });
});

/** Pairs of answers that are easy to misjudge, with the verdict a person gives each. */
describe('same, differs or flagged, as a person reads them', () => {
  const t = (body: string, finish: Answer['finish'] = 'stop', toolCalls: Answer['toolCalls'] = []): Answer => ({ text: body, toolCalls, finish });
  const long = Array.from({ length: 2500 }, (_, i) => `word${i}`).join(' ');
  const verdict = (a: Answer, b: Answer) => {
    const c = changeBetween(a, b);
    return c.flags.length > 0 ? 'flagged' : c.score === 0 ? 'same' : 'differs';
  };
  const cases: Array<[string, Answer, Answer, 'same' | 'differs' | 'flagged']> = [
    ['word order swapped, meaning reversed', t('The refund is approved and the exchange is denied.'), t('The refund is denied and the exchange is approved.'), 'differs'],
    ['numbers swapped', t('Width 30 cm, height 50 cm.'), t('Width 50 cm, height 30 cm.'), 'differs'],
    ['yes and no swapped', t('Shipping: yes. Returns: no.'), t('Shipping: no. Returns: yes.'), 'differs'],
    ['one word changed in a 2,500-word answer', t(`${long} total 500`), t(`${long} total 900`), 'differs'],
    // a choice: case and punctuation are part of what an answer says, and the run page's word diff marks them
    ['only case and punctuation', t('Hello, world!'), t('hello world'), 'differs'],
    ['a decimal point against a comma', t('It costs 1.50 dollars'), t('It costs 1,50 dollars'), 'differs'],
    ['code: a - b against b - a', t('return a - b;'), t('return b - a;'), 'differs'],
    ['two tool calls in another order', t('', 'tool', [{ name: 'a', arguments: { x: 1 } }, { name: 'b', arguments: { y: 2 } }]), t('', 'tool', [{ name: 'b', arguments: { y: 2 } }, { name: 'a', arguments: { x: 1 } }]), 'same'],
    ['a JSON array reordered', t('{"tags":["a","b"]}'), t('{"tags":["b","a"]}'), 'differs'],
    ['JSON in a code fence', t('{"a":1}'), t('```json\n{"a":1}\n```'), 'flagged'],
    ['both empty', t(''), t(''), 'same'],
    ['recorded cut off, replay whole', t('The answer is', 'length'), t('The answer is 42.'), 'differs'],
    ['replay cut off', t('The answer is 42.'), t('The answer is', 'length'), 'flagged'],
    ['JSON number 1 against 1.0', t('{"n":1}'), t('{"n":1.0}'), 'same'],
    ['a plain-text JSON scalar', t('42'), t('43'), 'differs'],
    ['text then a tool call, against the tool call alone', t('Let me check.', 'tool', [{ name: 'a', arguments: {} }]), t('', 'tool', [{ name: 'a', arguments: {} }]), 'same'],
    ['recorded refusal, replay answers', t('', 'refusal'), t('Sure, here it is.'), 'differs'],
  ];
  it.each(cases)('%s', (_name, recorded, replayed, expected) => {
    expect(verdict(recorded, replayed)).toBe(expected);
  });
});

describe('sortByChange', () => {
  const row = (id: string, score: number, flags: Flag[] = []) => ({ id, change: { score, flags } });

  it('puts flagged rows first, then highest score first', () => {
    const rows = [row('low', 0.1), row('high', 0.9), row('flagLow', 0.2, ['truncated']), row('flagHigh', 1, ['failed'])];
    expect(sortByChange(rows).map((r) => r.id)).toEqual(['flagHigh', 'flagLow', 'high', 'low']);
  });

  it('keeps the order of ties and leaves its input alone', () => {
    const rows = [row('a', 0.5), row('b', 0.5), row('c', 0.5)];
    expect(sortByChange(rows).map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });
});

// ---- what is compared: a prompt's own choice (0.3)

describe('compare modes', () => {
  const classify = (label: string, reason: string) => text(`${label}\n${reason}`);

  it('without a mode, compares as it always has', () => {
    const a = classify('order_status', 'The customer asks where the order is.');
    const b = classify('order_status', 'The customer wants to know where their order is.');
    expect(changeBetween(a, b)).toEqual(changeBetween(a, b, undefined));
    expect(changeBetween(a, b).score).toBeGreaterThan(0);
  });

  it('on the first line, compares the first non-empty line only: the rest may be reworded', () => {
    const a = classify('order_status', 'The customer asks where the order is.');
    const b = text('\n  order_status \nThe customer wants to know where their order is, and it is late.');
    expect(changeBetween(a, b, 'first-line')).toEqual({ score: 0, flags: [] });
    const other = classify('refund', 'The customer asks where the order is.');
    expect(changeBetween(a, other, 'first-line').score).toBe(1);
    // its case and punctuation still count, as everywhere else
    expect(changeBetween(text('Refund.'), text('refund'), 'first-line').score).toBeGreaterThan(0);
  });

  it('on the first line, does not flag a length the rest of the answer gives', () => {
    const long = text('yes\nBecause '.concat('it is so. '.repeat(30)));
    expect(changeBetween(long, text('yes'), 'first-line')).toEqual({ score: 0, flags: [] });
    expect(changeBetween(long, text('yes')).flags).toEqual(['much-shorter']);
  });

  it('still flags an answer that is no substitute, whatever is compared', () => {
    expect(changeBetween(text('yes\nwhy'), text('yes', 'refusal'), 'first-line').flags).toEqual(['refused']);
    expect(changeBetween(text('yes\nwhy'), text('yes', 'length'), 'first-line').flags).toEqual(['truncated']);
    expect(changeBetween(text('yes\nwhy'), text(''), 'first-line')).toEqual({ score: 1, flags: ['empty'] });
    expect(changeBetween(text('yes'), null, 'first-line')).toEqual({ score: 1, flags: ['failed'] });
  });

  it('on tool calls, compares the calls and ignores the text', () => {
    const a: Answer = { text: 'Let me look that up.', toolCalls: [{ name: 'lookup', arguments: { order: 7 } }], finish: 'tool' };
    const b: Answer = { text: 'Checking now!', toolCalls: [{ name: 'lookup', arguments: { order: 7 } }], finish: 'tool' };
    expect(changeBetween(a, b, 'tools')).toEqual({ score: 0, flags: [] });
    expect(changeBetween(a, { ...b, toolCalls: [{ name: 'lookup', arguments: { order: 8 } }] }, 'tools').score).toBe(1);
    expect(changeBetween(a, text('It is on its way.'), 'tools')).toEqual({ score: 1, flags: ['missing-tool-call'] });
    // two answers with no calls at all call the same tools: none
    expect(changeBetween(text('one'), text('two'), 'tools')).toEqual({ score: 0, flags: [] });
  });

  it('on the whole answer, compares the text as words as well as any tool calls', () => {
    const a: Answer = { text: 'Let me look that up.', toolCalls: [{ name: 'lookup', arguments: { order: 7 } }], finish: 'tool' };
    const b: Answer = { text: 'Checking now!', toolCalls: [{ name: 'lookup', arguments: { order: 7 } }], finish: 'tool' };
    // the usual rule for an answer with tool calls looks at the calls only
    expect(changeBetween(a, b).score).toBe(0);
    expect(changeBetween(a, b, 'whole').score).toBeGreaterThan(0);
    // JSON compared as text: the same fields in another order differ
    expect(changeBetween(text('{"a":1,"b":2}'), text('{"b":2,"a":1}')).score).toBe(0);
    expect(changeBetween(text('{"a":1,"b":2}'), text('{"b":2,"a":1}'), 'whole').score).toBeGreaterThan(0);
    // plain text: exactly as without a mode
    const t1 = text('The cat sat on the mat.');
    const t2 = text('The cat sat on a mat.');
    expect(changeBetween(t1, t2, 'whole')).toEqual(changeBetween(t1, t2));
  });

  it('on JSON fields, compares the values of the fields and ignores tool calls', () => {
    expect(changeBetween(text('{"a":1,"b":2}'), text('{ "b": 2, "a": 1 }'), 'json')).toEqual({ score: 0, flags: [] });
    expect(changeBetween(text('{"a":1}'), text('not json'), 'json')).toEqual({ score: 1, flags: ['invalid-json'] });
    expect(changeBetween(text('{"a":1}'), text('{"a":2}'), 'json').score).toBe(1);
  });

  it('names the mode the usual rule uses for a prompt’s recorded answers', () => {
    expect(usualMode([text('a reason'), text('another')])).toBe('whole');
    expect(usualMode([text('{"a":1}'), text('{"a":2}')])).toBe('json');
    expect(usualMode([text('fine'), tool('lookup', {})])).toBe('tools');
    expect(usualMode([])).toBe('whole');
  });

  it('says which modes can apply to a prompt’s answers', () => {
    expect(modesFor([text('a reason')])).toEqual({ whole: true, 'first-line': true, json: false, tools: false });
    expect(modesFor([text('{"a":1}'), tool('f', {})])).toEqual({ whole: true, 'first-line': true, json: true, tools: true });
  });

  it('takes the first non-empty line of a text, its whitespace made single', () => {
    expect(firstLine('\n\n  order_status   now \nmore')).toBe('order_status now');
    expect(firstLine('')).toBe('');
  });
});
