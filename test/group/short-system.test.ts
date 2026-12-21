import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { createGrouper, type Grouper } from '../../src/group/grouper.js';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId } from '../../src/store/paths.js';
import { createStore, type GroupsFile, type Store } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

// A system prompt under 20 words is too short to compare by its words, but one of 10 words
// or more, sent exactly the same, still says what the prompt is: its calls are one prompt
// whatever their user messages say. Only a shorter, generic one ("You are a helpful
// assistant.") leaves the first user message to tell the app's prompts apart.

let clock = Date.parse('2026-12-20T23:29:21.000Z');
const at = () => {
  clock += 1000;
  return new Date(clock);
};
const chatRec = (system: string, user: string, extra: Partial<Recording> = {}, body: Record<string, unknown> = {}): Recording => {
  const when = at();
  return {
    version: 1,
    id: newRecordingId(when),
    recordedAt: when.toISOString(),
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'http://127.0.0.1:4831/v1',
    path: '/chat/completions',
    model: 'fake-wordy',
    request: {
      headers: {},
      body: { model: 'fake-wordy', stream: true, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: user }], ...body },
    },
    response: { status: 200, streamed: true, body: {} },
    timing: { firstByteMs: 305, totalMs: 946 },
    usage: { inputTokens: 42, outputTokens: 40, estimated: true },
    ...extra,
  };
};

/** Test A's loop app (0.2.4 report, finding 1), word for word. */
const STORY = 'You narrate a long story about a lantern, one sentence at a time, for a bedtime app.';
/** Test A's sample app: a 16-word system prompt, with a template in the user message. */
const TICKETS = 'You are a helpful assistant that summarizes support tickets for the billing team in one sentence.';
const BOT = 'You are the Acme Outdoor help bot. Answer briefly and politely.';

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
const sizes = (grouper: Grouper) => grouper.groups().map((x) => x.calls).sort((a, b) => b - a);

/** The loop ran twice: stopped after 5 calls, then after 3. */
const loopRuns = () => [0, 1, 2, 3, 4, 0, 1, 2].map((i) => chatRec(STORY, `Continue the story ${i}`));

it("test A's loop app: a short system prompt and 'Continue the story N', run twice, is one prompt of 8 calls", async () => {
  const recs = loopRuns();
  for (const rec of recs) await add(rec);
  // 0.2.4 made 4: the repeated messages paired off into prompts of their own
  expect(sizes(g)).toEqual([8]);
  const after = await reload();
  for (const rec of recs) expect(after.call(rec.id)!.groupId).toBe(g.call(rec.id)!.groupId);
  // and with no groups file at all
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  expect(sizes(await reload())).toEqual([8]);
});

it("a folder 0.2.4 grouped that way is one prompt after the upgrade, and the prompts it made go without a notice", async () => {
  const recs = loopRuns();
  for (const rec of recs) await store.saveRecording(rec);
  // test A's groups.json, as 0.2.4 wrote it (marked 0.2.3: this branch still says 0.2.4, and any other version is an upgrade)
  const exemplar = (n: number) => ({ kind: 'openai.chat' as const, toolNames: [], source: 'first-user' as const, system: STORY, firstUser: `Continue the story ${n}` });
  const older: GroupsFile = {
    version: 1,
    groups: [
      { id: 'c-771672a687', name: 'You narrate a long story about', type: 'catch-all', catchAllKey: `openai.chat\n\n${STORY}` },
      { id: 'g-d49bfef48c', name: 'Continue the story 0', type: 'auto', exemplar: exemplar(0) },
      { id: 'g-3f7ba4c71d', name: 'Continue the story 1', type: 'auto', exemplar: exemplar(1) },
      { id: 'g-f8d4013657', name: 'Continue the story 2', type: 'auto', exemplar: exemplar(2) },
    ],
    moved: {},
    merged: {},
    writtenBy: '0.2.3',
  };
  await store.writeGroupsFile(older);
  const notices: string[] = [];
  const after = await reload((message) => notices.push(message));
  // the name on screen is kept: a saved name never changes
  expect(after.groups()).toMatchObject([{ id: 'c-771672a687', name: 'You narrate a long story about', calls: 8 }]);
  expect(notices).toEqual([]);
  expect((await store.readGroupsFile()).groups.map((x) => x.id)).toEqual(['c-771672a687']);
});

it('a chatbot under an 11-word system prompt stays one prompt when two people ask the same question', async () => {
  for (const question of ['How do I track my order?', 'Do you ship to Canada?', 'How do I track my order?', 'Hi', 'Hi']) await add(chatRec(BOT, question));
  expect(sizes(g)).toEqual([5]);
});

it("test A's ticket prompt: calls that share a template, and one that does not, are one prompt under its system prompt", async () => {
  await add(chatRec(TICKETS, 'Summarize this ticket: my card was charged twice for order 123'));
  await add(chatRec(TICKETS, 'Summarize this ticket: my card was charged twice for order 124'));
  await add(chatRec(TICKETS, 'The customer says the parcel is two weeks late and wants a refund.'));
  expect(sizes(g)).toEqual([3]);
  expect(sizes(await reload())).toEqual([3]);
});

it('few-shot calls and conversations under such a prompt are one prompt too', async () => {
  const classify = 'Classify the sentiment of each product review as positive or negative, one word only.';
  const examples = (first: string) => [
    { role: 'system', content: classify },
    { role: 'user', content: first },
    { role: 'assistant', content: 'positive' },
  ];
  await add(chatRec('', '', {}, { messages: [...examples('I love this tent'), { role: 'user', content: 'The zipper broke' }] }));
  await add(chatRec('', '', {}, { messages: [...examples('I love this tent'), { role: 'user', content: 'Kept me dry' }] }));
  await add(chatRec('', '', {}, { messages: [...examples('Great boots'), { role: 'user', content: 'Too small' }] }));
  await add(chatRec(classify, 'Arrived broken'));
  expect(sizes(g)).toEqual([4]);
});

it('different short system prompts stay apart, and so do one prompt’s calls on another endpoint or with other tools', async () => {
  const french = "Translate the customer's message into French and keep the original tone of voice.";
  const german = "Translate the customer's message into German and keep the original tone of voice.";
  await add(chatRec(french, 'Hello'));
  await add(chatRec(german, 'Hello'));
  await add(chatRec(french, 'Hello', {}, { tools: [{ type: 'function', function: { name: 'glossary' } }] }));
  await add({ ...chatRec('', ''), provider: 'anthropic', kind: 'anthropic.messages', request: { headers: {}, body: { model: 'm', system: french, messages: [{ role: 'user', content: 'Hello' }] } } });
  await add(chatRec(french, 'Hello'));
  expect(sizes(g)).toEqual([2, 1, 1, 1]);
});

it('calls of one such prompt on two models are still one prompt', async () => {
  await add(chatRec(STORY, 'Continue the story 0'));
  await add({ ...chatRec(STORY, 'Continue the story 0'), model: 'fake-small' });
  expect(g.groups()).toMatchObject([{ calls: 2, models: ['fake-small', 'fake-wordy'] }]);
});

it('a system prompt under 10 words keeps the catch-all rules; numbers and dates do not count as words', async () => {
  // 9 words: generic, so a repeated message is a prompt of its own, as before
  const nine = 'You are a helpful assistant. Always answer in English.';
  // 7 words and a date
  const dated = 'You are a helpful assistant. Today is 2026-12-10.';
  // 9 words and a time ("20T10" and "00Z" are not words)
  const timed = 'You are a helpful assistant. Current time: 2026-12-20T10:31:00Z. Be brief.';
  for (const system of [nine, dated, timed]) {
    for (const user of ['Hi', 'Hi', 'What is the weather like?']) await add(chatRec(system, user));
  }
  expect(sizes(g)).toEqual([2, 2, 2, 1, 1, 1]);
  g = createGrouper(store);
  await g.load([]);
  // 10 words: one prompt
  const ten = 'You are a helpful assistant. Always answer in plain English.';
  for (const user of ['Hi', 'Hi', 'What is the weather like?']) await add(chatRec(ten, user));
  expect(sizes(g)).toEqual([3]);
});

it('on a clone, a kept case from such a prompt rebuilds it under its name, and new calls join it', async () => {
  const first = await add(chatRec(STORY, 'Continue the story 0'));
  await g.rename(first.groupId, 'Bedtime story');
  await store.keep(first.id, 'Bedtime story');
  g.markKept(first.id);
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  await rm(join(dir, '.depthchart/recordings'), { recursive: true, force: true });
  const clone = await reload();
  const fresh = await clone.assign(chatRec(STORY, 'Continue the story 5'));
  expect(clone.groups()).toMatchObject([{ id: fresh.groupId, name: 'Bedtime story', calls: 2, kept: 1 }]);
});

it('a kept case named after its own prompt waits there on a clone, with the calls that come after it', async () => {
  const first = await add(chatRec(STORY, 'Continue the story 0'));
  const name = g.groups()[0].name;
  await store.keep(first.id, name);
  g.markKept(first.id);
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  await rm(join(dir, '.depthchart/recordings'), { recursive: true, force: true });
  const clone = await reload();
  const fresh = await clone.assign(chatRec(STORY, 'Continue the story 0'));
  expect(clone.groups()).toMatchObject([{ id: fresh.groupId, name, calls: 2, kept: 1 }]);
});

// ---- scale: a short system prompt's calls are found in one lookup, generic or not

/** A grouper on a store that keeps nothing, so that a timing measures grouping and not the disk. */
async function bareGrouper(): Promise<Grouper> {
  const nothing = { version: 1 as const, groups: [], moved: {}, merged: {} };
  const grouper = createGrouper({ readGroupsFile: async () => nothing, writeGroupsFile: async () => {}, setCaseGroup: async () => {} } as unknown as Store);
  await grouper.load([]);
  return grouper;
}
let seed = 3;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const VOCAB = 'order refund tent jacket boots warranty invoice delivery account login payment return size stock coupon courier'.split(' ');
const sentence = () => Array.from({ length: 9 }, () => VOCAB[Math.floor(rnd() * VOCAB.length)] + Math.floor(rnd() * 1000)).join(' ');

it('grouping thousands of calls under short system prompts, specific or generic, costs a few times reading them', async () => {
  const { extractGroupParts } = await import('../../src/group/parts.js');
  // every other call is the story's, with every kind of message; the rest are under a generic prompt
  const recs = Array.from({ length: 4000 }, (_, i) => {
    const kind = Math.floor(i / 2) % 4;
    if (i % 2 === 0) return chatRec(STORY, kind === 0 ? 'Hi' : kind === 1 ? `Continue the story ${i % 25}` : kind === 2 ? `Summarize this ticket: ${sentence()}` : sentence());
    return chatRec('You are a helpful assistant.', kind === 0 ? 'Hi' : kind === 1 ? `Summarize this ticket: ${sentence()}` : sentence());
  });
  const grouping: number[] = [];
  const least: number[] = [];
  let grouper = await bareGrouper();
  for (let round = 0; round < 3; round += 1) {
    grouper = await bareGrouper();
    let started = performance.now();
    for (const rec of recs) await grouper.assign(rec);
    grouping.push(performance.now() - started);
    started = performance.now();
    for (const rec of recs) extractGroupParts(rec);
    least.push(performance.now() - started);
  }
  // the story's 2,000 calls are one prompt; under the generic prompt, "Hi", the template, and the rest
  expect(sizes(grouper)).toEqual([2000, 1000, 500, 500]);
  // The least any grouper must do with a call: read the parts that say which prompt it came
  // from. Timed in turn with the grouping, the fastest of three each. A grouper whose cost per
  // call grows with the calls before it takes hundreds of times that.
  expect(Math.min(...grouping) / Math.min(...least)).toBeLessThan(30);
}, 120_000);

it('merged into another prompt, such a prompt’s later calls follow it there, also after a restart', async () => {
  const story = await add(chatRec(STORY, 'Continue the story 0'));
  const other = await add(chatRec(BOT, 'Hi'));
  await g.merge(story.groupId, other.groupId);
  expect((await add(chatRec(STORY, 'Continue the story 0'))).groupId).toBe(other.groupId);
  const after = await reload();
  expect(after.groups()).toMatchObject([{ id: other.groupId, calls: 3 }]);
  expect((await add(chatRec(STORY, 'Continue the story 1'), after)).groupId).toBe(other.groupId);
});
