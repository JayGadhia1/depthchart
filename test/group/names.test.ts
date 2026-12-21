import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { createGrouper, type Grouper } from '../../src/group/grouper.js';
import { NAME_CHARS, promptName } from '../../src/group/names.js';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId } from '../../src/store/paths.js';
import { createStore, type GroupsFile, type Store } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

// A prompt is named after its system prompt, or its first user message: the first sentence
// of the first line when it fits, or else cut after a whole word, a phrase where it can, and
// marked "…". The same text always gives the same name, and a saved name never changes.

let clock = Date.parse('2026-12-20T09:00:00.000Z');
const chatRec = (system: string, user: string): Recording => {
  clock += 1000;
  return {
    version: 1,
    id: newRecordingId(new Date(clock)),
    recordedAt: new Date(clock).toISOString(),
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'http://fake',
    path: '/x',
    model: 'm',
    request: { headers: {}, body: { model: 'm', messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: user }] } },
    response: { status: 200, streamed: false, body: {} },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: null,
  };
};

// test A's prompts, and the demo's
const STORY = 'You narrate a long story about a lantern, one sentence at a time, for a bedtime app.';
const WEATHER = 'You look up the weather for travelers and answer briefly using the tool provided to you.';
const BOT = 'You are the Acme Outdoor help bot. Answer briefly and politely.';
const SUPPORT =
  'You are a support assistant for Acme Outdoor Gear. Read the customer ticket carefully and write a two-sentence summary that a busy agent can scan in seconds.';
const CLASSIFY =
  'Classify the customer message into exactly one intent from this list: refund, replacement, order_status, account_access, product_question, other. Reply with the intent label on the first line.';
const RELEASE =
  'Turn the engineering change description into one customer-facing release note of at most two sentences. Write in plain language.';

it('names a prompt after the first sentence of its first line, when it fits', () => {
  expect(promptName(BOT)).toBe('You are the Acme Outdoor help bot.');
  expect(promptName(SUPPORT)).toBe('You are a support assistant for Acme Outdoor Gear.');
  expect(promptName('You are a helpful assistant.')).toBe('You are a helpful assistant.');
  expect(promptName('Translate to French: good morning')).toBe('Translate to French: good morning');
  // a first sentence under 30 characters runs on into the next, the next line's included
  expect(promptName('You are a helpful assistant. Today is 2026-12-10.')).toBe('You are a helpful assistant. Today is 2026-12-10.');
  expect(promptName('Summarize the ticket below.\nTicket: the zipper broke.')).toBe('Summarize the ticket below. Ticket: the zipper broke.');
  expect(promptName('  Hello\n\n  there  ')).toBe('Hello there');
  expect(promptName('あなたはアクメ・アウトドア社のカスタマーサポート担当者です。お客様からの問い合わせを丁寧に読んでください。')).toBe(
    'あなたはアクメ・アウトドア社のカスタマーサポート担当者です。',
  );
});

it('cuts a longer one after a whole word, at the end of a phrase where it can, and marks the cut with "…"', () => {
  // 0.2.4: "You narrate a long story about", "You look up the weather for"
  expect(promptName(STORY)).toBe('You narrate a long story about a lantern…');
  expect(promptName(WEATHER)).toBe('You look up the weather for travelers…');
  // no word such as "from" or "the" left hanging before the cut
  expect(promptName(CLASSIFY)).toBe('Classify the customer message into exactly one intent…');
  // a hyphenated word is not cut in two
  expect(promptName(RELEASE)).toBe('Turn the engineering change description into one…');
  expect(promptName('Summarize this ticket: my card was charged twice for order 125 and I want the duplicate refunded')).toBe(
    'Summarize this ticket: my card was charged twice for order…',
  );
});

it('never cuts inside a word unless one word is longer than a name, and never runs past 60 characters', () => {
  expect(NAME_CHARS).toBe(60);
  const long = 'x'.repeat(100);
  expect(promptName(long)).toBe(`${'x'.repeat(59)}…`);
  expect(promptName(`${'Supercalifragilistic '.repeat(6)}and more`)).toBe('Supercalifragilistic Supercalifragilistic…');
  const texts = [STORY, WEATHER, BOT, SUPPORT, CLASSIFY, RELEASE, 'word '.repeat(40), `${'ab, '.repeat(30)}end`, '😀 '.repeat(50)];
  for (const text of texts) {
    const name = promptName(text);
    expect([...name].length, text).toBeLessThanOrEqual(NAME_CHARS);
    if (!name.endsWith('…')) continue;
    // what is kept is the start of the text, ending after a whole word
    const kept = name.slice(0, -1);
    const flat = text.replace(/\s+/g, ' ');
    expect(flat.startsWith(kept), text).toBe(true);
    expect(flat.slice(kept.length), text).toMatch(/^[\s,;:]/u);
  }
});

it('skips headings and tags to the first line that says something', () => {
  expect(promptName('# Role\n\nYou are the billing assistant for Acme. Answer in one sentence.')).toBe('You are the billing assistant for Acme.');
  expect(promptName('<instructions>\nSummarize the ticket.\n</instructions>')).toBe('Summarize the ticket.');
  expect(promptName('## Instructions')).toBe('Instructions');
  expect(promptName('- **Role:** you answer billing questions.')).toBe('Role: you answer billing questions.');
  // an abbreviation does not end the first sentence
  expect(promptName('You help e.g. shops and cafés with their menus. Be brief.')).toBe('You help e.g. shops and cafés with their menus.');
  expect(promptName('')).toBe('');
  expect(promptName('---\n***')).toBe('');
});

it('runs a first sentence under 30 characters on into the next', () => {
  expect(promptName('Hi! My order 4411 has not arrived yet. Can you help?')).toBe('Hi! My order 4411 has not arrived yet.');
  expect(promptName('Hi! My order 4411 has not arrived and the tracking page is empty.')).toBe('Hi! My order 4411 has not arrived…');
  expect(promptName('Ticket 4411. The printer is on fire.\n\nSummarize the above.')).toBe('Ticket 4411. The printer is on fire.');
  expect(promptName('Be kind.')).toBe('Be kind.');
  expect(promptName('Be kind. Be brief.')).toBe('Be kind. Be brief.');
});

// the review's prompts that 0.3.0's first names gave one name each (namesclash.ts)
const CLASHING: Array<[string, string]> = [
  [
    'You are a helpful assistant. Summarize the support ticket for the billing team in one sentence, naming the customer, the product, the problem and what they want done about it.',
    'You are a helpful assistant. Summarize the support ticket…',
  ],
  [
    'You are a helpful assistant. Translate the user message into French, keeping the tone, the names, the numbers, and the formatting exactly as they are written in the original.',
    'You are a helpful assistant. Translate the user message…',
  ],
  ['You are a helpful assistant. Classify the review as positive or negative.', 'You are a helpful assistant. Classify the review…'],
  ['You are a helpful assistant. Extract the invoice fields as JSON.', 'You are a helpful assistant. Extract the invoice fields…'],
  ['You are an AI assistant. You will be given a task. You must generate a detailed and long answer.', 'You are an AI assistant. You will be given a task.'],
  ['You are an AI assistant. User will give you a task. Your goal is to complete the task as faithfully as you can.', 'You are an AI assistant. User will give you a task.'],
  ['You are a helpful assistant.', 'You are a helpful assistant.'],
];

it('prompts that share a short first sentence get names that tell them apart', () => {
  for (const [text, name] of CLASHING) expect(promptName(text), text).toBe(name);
});

it('names a prompt that starts with a code block after the first line outside it, or the first inside when there is none', () => {
  expect(promptName('```json\n{"task": "classify", "labels": ["a","b"]}\n```\nClassify the message for the support team.')).toBe(
    'Classify the message for the support team.',
  );
  expect(promptName('```\nYou are a bot that answers questions about tents.\n```')).toBe('You are a bot that answers questions about tents.');
  expect(promptName('~~~python\nprint(1)\n~~~\nFix the code above so that the tests pass.')).toBe('Fix the code above so that the tests pass.');
});

it('names an emoji-only prompt after its emoji, as 0.2.4 did', () => {
  expect(promptName('😀😀😀')).toBe('😀😀😀');
  expect(promptName('  🏕️ 🔥\n⛺  ')).toBe('🏕️ 🔥 ⛺');
  expect([...promptName('😀'.repeat(80))].length).toBeLessThanOrEqual(NAME_CHARS);
});

it('leaves out a tag that wraps a line, or opens one and is closed later', () => {
  expect(promptName('<role>You are a support bot for Acme Outdoor Gear and you answer politely.</role>')).toBe('You are a support bot for Acme Outdoor Gear…');
  expect(promptName('<system><role>You answer questions about tents for the Acme store.</role></system>')).toBe(
    'You answer questions about tents for the Acme store.',
  );
  expect(promptName('<role>You answer questions about tents for the Acme store.\nBe brief.\n</role>')).toBe(
    'You answer questions about tents for the Acme store.',
  );
  // a tag alone on its line, closed or not
  expect(promptName('<context>\nYou answer questions about tents for the Acme store.')).toBe('You answer questions about tents for the Acme store.');
});

it('a line of 50,000 characters built to make the tag patterns backtrack is named in under 50 ms', () => {
  // The first tag rule took 226 ms for "<a /> " 22 times, and four times as long for each two more.
  const lines = [`${'<a /> '.repeat(8_334)}x`, '<a / '.repeat(10_000), '<a/ '.repeat(12_500), `${'<a '.repeat(16_667)}x`, `<a${' /'.repeat(25_000)}`];
  for (const line of lines) {
    expect(line.length).toBeGreaterThanOrEqual(50_000);
    // as it is, and with a closing tag later, which makes an opening tag at the start of a line structural
    for (const text of [line, `${line}\n</a>`, `You answer questions.\n${line}`]) {
      const started = performance.now();
      promptName(text);
      expect(performance.now() - started, text.slice(0, 24)).toBeLessThan(50);
    }
  }
});

it('keeps placeholders and generics that are part of the text (the review\'s names2.ts)', () => {
  expect(promptName('You are <bot_name>, the assistant for <company>. Answer briefly.')).toBe('You are <bot_name>, the assistant for <company>.');
  expect(promptName('Reply to the customer in <language>, kindly and briefly, always.')).toBe('Reply to the customer in <language>, kindly and briefly…');
  expect(promptName('Use List<String> for the output. Be brief.')).toBe('Use List<String> for the output.');
  expect(promptName('<bot_name> answers questions for <company>, briefly.')).toBe('<bot_name> answers questions for <company>, briefly.');
  // a cut keeps the bracket that closes the word it ends on
  expect(promptName('You are the assistant for <company_name> and its many partners in Europe, always kind.')).toBe(
    'You are the assistant for <company_name>…',
  );
});

// ---- in the grouper

let dir: string;
let store: Store;
let g: Grouper;
beforeEach(async () => {
  dir = await tmpDir();
  store = createStore(dir);
  await store.init();
  g = createGrouper(store);
  await g.load([]);
});
const add = async (rec: Recording, grouper: Grouper = g) => {
  await store.saveRecording(rec);
  return grouper.assign(rec);
};
const reload = async (notice?: (message: string) => void) => {
  const fresh = createGrouper(store, notice ? { notice } : {});
  await fresh.load((await store.loadAll()).calls);
  return fresh;
};

it("names test A's prompts after their system prompts, the same after a restart and without a groups file", async () => {
  await add(chatRec(STORY, 'Continue the story 0'));
  await add(chatRec(WEATHER, 'Weather in Oslo?'));
  await add(chatRec('', 'Summarize this ticket: my card was charged twice for order 123 and the bank wants a letter'));
  await add(chatRec('', 'Summarize this ticket: my parcel is late'));
  const names = ['Summarize this ticket: my card was charged twice for order…', 'You look up the weather for travelers…', 'You narrate a long story about a lantern…'];
  expect(g.groups().map((x) => x.name).sort()).toEqual(names);
  expect((await reload()).groups().map((x) => x.name).sort()).toEqual(names);
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  expect((await reload()).groups().map((x) => x.name).sort()).toEqual(names);
});

it('numbers a name another prompt already has', async () => {
  await add(chatRec(STORY, 'Continue the story 0'));
  await add(chatRec(`${STORY} Today is 2026-12-20.`, 'Continue the story 0'));
  expect(g.groups().map((x) => x.name).sort()).toEqual(['You narrate a long story about a lantern…', 'You narrate a long story about a lantern… 2']);
});

it('the review\'s seven prompts that share their opening get seven names, none of them numbered', async () => {
  for (const [system] of CLASHING) for (let i = 0; i < 2; i += 1) await add(chatRec(system, `question ${i} about tents and boots`));
  expect(g.groups().map((x) => x.name).sort()).toEqual(CLASHING.map(([, name]) => name).sort());
});

/** 0.2.x named a prompt after the first six words of its text, at most 48 characters. (This branch still says 0.2.4, so the file says 0.2.3: any other version is an upgrade.) */
const olderGroups = (groups: GroupsFile['groups']): GroupsFile => ({ version: 1, groups, moved: {}, merged: {}, writtenBy: '0.2.3' });

/** Under this 17-word system prompt, 0.2.x paired two identical messages into a prompt of their own; 0.3.0 does not. */
const STORY_PROMPT = 'You narrate a long story about a lantern, one sentence at a time, for a bedtime app.';
const AGAIN = 'Please continue the bedtime story about the lantern from where you stopped';
const pairedBy02x = (name: string) => ({
  id: 'g-old1',
  name,
  type: 'auto' as const,
  exemplar: { kind: 'openai.chat' as const, toolNames: [], source: 'first-user' as const, system: STORY_PROMPT, firstUser: AGAIN },
});

it('a name an older version gave is kept, and is not taken for one a person gave when its prompt empties', async () => {
  const support = 'You are the support assistant for Acme Outdoor. Answer in a friendly, concise way, cite the policy when you can, and never invent order numbers.';
  await store.saveRecording(chatRec(STORY_PROMPT, AGAIN));
  await store.saveRecording(chatRec(STORY_PROMPT, AGAIN));
  await store.saveRecording(chatRec(support, 'Where is my order?'));
  // the default name 0.2.x gave it, the first six words, is not the one it gets now
  expect(promptName(AGAIN)).not.toBe('Please continue the bedtime story about');
  await store.writeGroupsFile(
    olderGroups([
      // a prompt whose calls now wait under their system prompt: it empties
      pairedBy02x('Please continue the bedtime story about'),
      { id: 'g-old2', name: 'You are the support assistant for', type: 'auto', exemplar: { kind: 'openai.chat', toolNames: [], source: 'system', system: support, firstUser: '' } },
    ]),
  );
  const notices: string[] = [];
  const after = await reload((message) => notices.push(message));
  expect(notices).toEqual([]);
  // a saved name is kept; the prompt made now has a name of the new kind
  expect(after.groups().map((x) => x.name).sort()).toEqual(['You are the support assistant for', 'You narrate a long story about a lantern…']);
});

it('a prompt a person named is still reported when an upgrade empties it', async () => {
  await store.saveRecording(chatRec(STORY_PROMPT, AGAIN));
  await store.saveRecording(chatRec(STORY_PROMPT, AGAIN));
  await store.writeGroupsFile(olderGroups([pairedBy02x('Story, again')]));
  const notices: string[] = [];
  await reload((message) => notices.push(message));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain('"Story, again"');
});

it('on a clone, a kept case carrying the name an older version gave its catch-all waits there again', async () => {
  // a generic short system prompt: its calls wait in the catch-all for a template
  const dated = 'You are a helpful assistant. Today is 2026-12-10.';
  const kept = chatRec(dated, 'What is the weather like?');
  await store.saveRecording(kept);
  // the name 0.2.4 gave the catch-all: the first six words
  await store.keep(kept.id, 'You are a helpful assistant. Today');
  await rm(join(dir, '.depthchart/recordings'), { recursive: true, force: true });
  const clone = await reload();
  const fresh = await clone.assign(chatRec(dated, 'Tell me a joke'));
  expect(clone.groups()).toMatchObject([{ id: fresh.groupId, calls: 2, kept: 1 }]);
});

// ---- scale: numbering the names of thousands of prompts that share one

const letters = (i: number) => Array.from({ length: 4 }, (_, k) => String.fromCharCode(97 + (Math.floor(i / 26 ** k) % 26))).join('');
/** A different customer in each call's system prompt, after a first sentence they all share: one prompt per customer, one name. */
const perCustomer = (n: number) =>
  Array.from({ length: n }, (_, i) => chatRec(`You are the support assistant for Acme Outdoor Gear. Customer ${letters(i)} asked about an order.`, 'Where is it?'));
/** The same prompts with the customer in the first sentence: as many names as prompts. */
const perCustomerNamed = (n: number) =>
  Array.from({ length: n }, (_, i) => chatRec(`You are the support assistant for customer ${letters(i)} of Acme Outdoor Gear. They asked about an order.`, 'Where is it?'));

it('a start that numbers 6,000 prompts sharing one name costs about what it costs when their names differ', async () => {
  const nothing = { version: 1 as const, groups: [], moved: {}, merged: {} };
  const bare = () => createGrouper({ readGroupsFile: async () => nothing, writeGroupsFile: async () => {}, setCaseGroup: async () => {} } as unknown as Store);
  const clashing = perCustomer(6000).map((recording) => ({ recording, kept: false }));
  const distinct = perCustomerNamed(6000).map((recording) => ({ recording, kept: false }));
  const timed = async (calls: typeof clashing) => {
    const grouper = bare();
    const started = performance.now();
    await grouper.load(calls);
    return { ms: performance.now() - started, grouper };
  };
  // timed in turn, the fastest of three each, so a machine loaded by other work slows both alike
  const withClashes: number[] = [];
  const without: number[] = [];
  let last = bare();
  for (let round = 0; round < 3; round += 1) {
    const run = await timed(clashing);
    withClashes.push(run.ms);
    last = run.grouper;
    without.push((await timed(distinct)).ms);
  }
  const names = last.groups().map((x) => x.name);
  expect(new Set(names).size).toBe(6000);
  expect(names).toContain('You are the support assistant for Acme Outdoor Gear. 6000');
  // about 1; numbering each name by counting up from 2 again took about 14 times as long here
  expect(Math.min(...withClashes) / Math.min(...without)).toBeLessThan(3);
}, 120_000);
