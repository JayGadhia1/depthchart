import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { createGrouper, type Grouper } from '../../src/group/grouper.js';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId } from '../../src/store/paths.js';
import { createStore, type GroupsFile, type Store } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

// A system prompt under 20 words is too short to compare by its words. Under one of 10 words
// or more, sent exactly the same, its calls are one prompt unless two different first
// messages share a template (a lead such as "Summarize this ticket:", or a last line): an
// identical message, or the same earlier turns, never starts a prompt of its own there.
// Under a shorter, generic one ("You are a helpful assistant."), or none, the catch-all rules
// are as they were.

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

// ---- upgrading prompts with numbers in them: 0.2.x keyed them by the exact text

/** A groups file as 0.2.x wrote it: catch-alls keyed by the exact system prompt, numbers included. */
const olderCatchAlls = (groups: Array<[id: string, name: string, system: string]>, merged: Record<string, string> = {}): GroupsFile => ({
  version: 1,
  groups: groups.map(([id, name, system]) => ({ id, name, type: 'catch-all' as const, catchAllKey: `openai.chat\n\n${system}` })),
  moved: {},
  merged,
  // any version but this one's: an upgrade
  writtenBy: '0.2.3',
});
const NUMBERED_STORY = 'You narrate a long story about a lantern, 1 sentence at a time, for a bedtime app.';
const TENTS = 'You answer questions about Acme tents in 3 sentences, politely and briefly.';

it("upgrading: a renamed prompt with a number in it keeps its id, its name and its kept case, with no notice (the review's digitkept.ts)", async () => {
  const system = 'You answer customer questions about Acme tents in under 50 words, politely.';
  const recs = ['a', 'b', 'c', 'd'].map((x) => chatRec(system, `question ${x} about my tent`));
  for (const rec of recs) await store.saveRecording(rec);
  await store.keep(recs[0].id, 'Tent answers');
  await store.writeGroupsFile(olderCatchAlls([['c-0a0a0a0a01', 'Tent answers', system]]));
  const notices: string[] = [];
  const after = await reload((message) => notices.push(message));
  expect(after.groups()).toMatchObject([{ id: 'c-0a0a0a0a01', name: 'Tent answers', calls: 4, kept: 1 }]);
  expect(notices).toEqual([]);
  // stored under the new key, so the next start finds it at once
  const saved = await store.readGroupsFile();
  expect(saved.groups).toMatchObject([{ id: 'c-0a0a0a0a01', name: 'Tent answers', catchAllKey: 'openai.chat\n\nYou answer customer questions about Acme tents in under 0 words, politely.' }]);
  expect((await reload()).groups()).toMatchObject([{ id: 'c-0a0a0a0a01', name: 'Tent answers', calls: 4, kept: 1 }]);
});

it("upgrading: prompts with numbers keep their ids and names, and a merge between them holds (the review's digitup.ts and digitup3.ts)", async () => {
  const story = ['a', 'b', 'c', 'd', 'e'].map((x) => chatRec(NUMBERED_STORY, `Next part ${x}`));
  const tents = ['x', 'y', 'z'].map((x) => chatRec(TENTS, `free question ${x} here`));
  for (const rec of [...story, ...tents]) await store.saveRecording(rec);
  const both: Array<[string, string, string]> = [
    ['c-0b0b0b0b01', 'Bedtime story', NUMBERED_STORY],
    // 0.2.x's default name: the first six words
    ['c-0b0b0b0b02', 'You answer questions about Acme tents', TENTS],
  ];

  // renamed, not merged: both keep their ids and names
  await store.writeGroupsFile(olderCatchAlls(both));
  let notices: string[] = [];
  let after = await reload((message) => notices.push(message));
  expect(after.groups().map((x) => [x.id, x.name, x.calls]).sort()).toEqual([
    ['c-0b0b0b0b01', 'Bedtime story', 5],
    ['c-0b0b0b0b02', 'You answer questions about Acme tents', 3],
  ]);
  expect(notices).toEqual([]);
  expect((await after.assign(chatRec(NUMBERED_STORY, 'Next part f'))).groupId).toBe('c-0b0b0b0b01');

  // a person had merged the tents prompt into the story: the merge holds
  await store.writeGroupsFile(olderCatchAlls(both, { 'c-0b0b0b0b02': 'c-0b0b0b0b01' }));
  notices = [];
  after = await reload((message) => notices.push(message));
  expect(after.groups()).toMatchObject([{ id: 'c-0b0b0b0b01', name: 'Bedtime story', calls: 8 }]);
  expect(notices).toEqual([]);
  expect((await after.assign(chatRec(TENTS, 'free question w here'))).groupId).toBe('c-0b0b0b0b01');
});

it('upgrading: of two 0.2.x prompts that differ only in a number, the first keeps the calls of both', async () => {
  const day = (d: number) => `You are the Acme support assistant. Answer briefly and politely. Today is 2026-12-${d}.`;
  const recs = [chatRec(day(10), 'Is the tent waterproof?'), chatRec(day(11), 'Do you ship to Canada?')];
  for (const rec of recs) await store.saveRecording(rec);
  await store.writeGroupsFile(
    olderCatchAlls([
      ['c-0c0c0c0c01', 'Support, day one', day(10)],
      ['c-0c0c0c0c02', 'You are the Acme support assistant.', day(11)],
    ]),
  );
  const notices: string[] = [];
  const after = await reload((message) => notices.push(message));
  expect(after.groups()).toMatchObject([{ id: 'c-0c0c0c0c01', name: 'Support, day one', calls: 2 }]);
  // the second, which kept its default name, goes without a word
  expect(notices).toEqual([]);
});

it('a chatbot under an 11-word system prompt stays one prompt when two people ask the same question', async () => {
  for (const question of ['How do I track my order?', 'Do you ship to Canada?', 'How do I track my order?', 'Hi', 'Hi']) await add(chatRec(BOT, question));
  expect(sizes(g)).toEqual([5]);
});

it("test A's ticket prompt: a template two different messages share is still a prompt of its own, as on 0.2.4", async () => {
  await add(chatRec(TICKETS, 'Summarize this ticket: my card was charged twice for order 123'));
  await add(chatRec(TICKETS, 'Summarize this ticket: my card was charged twice for order 124'));
  await add(chatRec(TICKETS, 'The customer says the parcel is two weeks late and wants a refund.'));
  expect(sizes(g)).toEqual([2, 1]);
  expect(sizes(await reload())).toEqual([2, 1]);
});

// ---- the shapes the review found merged: different tasks behind one common preamble

const TASKS = [
  ['tickets', (i: number) => `Summarize this ticket: order ${i} arrived late and the box was crushed`],
  ['french', (i: number) => `Translate to French: your parcel ${i} has shipped today`],
  ['sentiment', (i: number) => `Classify the sentiment of this review as positive or negative:\nTent ${i} kept me dry all night`],
  ['invoice', (i: number) => `Extract the invoice fields as JSON.\n\nInvoice ${i} from Northwind, total ${i * 7}.00 EUR`],
] as const;

/** Which tasks each prompt holds, as "task:count" lists, sorted. */
const tasksPerPrompt = (grouper: Grouper, tagged: Array<[string, Recording]>) => {
  const by = new Map<string, Map<string, number>>();
  for (const [task, rec] of tagged) {
    const groupId = grouper.call(rec.id)!.groupId;
    const counts = by.get(groupId) ?? new Map<string, number>();
    counts.set(task, (counts.get(task) ?? 0) + 1);
    by.set(groupId, counts);
  }
  return [...by.values()].map((counts) => [...counts].map(([task, n]) => `${task}:${n}`).sort().join(' ')).sort();
};

for (const preamble of ["You are a helpful assistant that follows the user's instructions carefully.", 'You are ChatGPT, a large language model trained by OpenAI.']) {
  it(`four tasks behind the agent preamble "${preamble}" are four prompts, as on 0.2.4, live and after a restart`, async () => {
    const tagged: Array<[string, Recording]> = [];
    for (let i = 0; i < 10; i += 1) for (const [task, user] of TASKS) tagged.push([task, chatRec(preamble, user(i))]);
    for (const [, rec] of tagged) await add(rec);
    const expected = ['french:10', 'invoice:10', 'sentiment:10', 'tickets:10'];
    expect(tasksPerPrompt(g, tagged)).toEqual(expected);
    expect(tasksPerPrompt(await reload(), tagged)).toEqual(expected);
  });
}

it('an Anthropic agent loop with tools: two tasks behind one 13-word preamble stay two prompts, every turn with its task', async () => {
  const system = "You are a helpful agent. Use the tools to complete the user's task.";
  const tools = [{ name: 'search', input_schema: { type: 'object' } }, { name: 'fetch', input_schema: { type: 'object' } }];
  const tagged: Array<[string, Recording]> = [];
  for (let i = 0; i < 6; i += 1) {
    for (const [task, opener] of [['research', `Research this topic and write a brief: tents ${i}`], ['price', `Find the cheapest price for: boots ${i}`]] as const) {
      const messages: Array<Record<string, unknown>> = [{ role: 'user', content: opener }];
      for (let turn = 0; turn < 3; turn += 1) {
        const rec = chatRec('', '');
        tagged.push([task, { ...rec, provider: 'anthropic', kind: 'anthropic.messages', request: { headers: {}, body: { model: 'm', system, tools, max_tokens: 10, messages: [...messages] } } }]);
        messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}${task}${turn}`, name: 'search', input: {} }] });
        messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}${task}${turn}`, content: `result ${turn}` }] });
      }
    }
  }
  for (const [, rec] of tagged) await add(rec);
  expect(tasksPerPrompt(g, tagged)).toEqual(['price:18', 'research:18']);
});

it('a chatbot and the titles it asks for under the same 12-word system prompt are two prompts; "Hi" makes none', async () => {
  const system = 'You are the Acme Outdoor help bot. Answer briefly and politely, always.';
  const tagged: Array<[string, Recording]> = [];
  for (let c = 0; c < 12; c += 1) {
    const opener = c % 3 === 0 ? 'Hi' : c % 3 === 1 ? 'How do I track my order?' : `Is tent ${c} waterproof?`;
    const messages: Array<Record<string, unknown>> = [{ role: 'system', content: system }, { role: 'user', content: opener }];
    for (let turn = 0; turn < 3; turn += 1) {
      tagged.push(['chat', chatRec('', '', {}, { messages: [...messages] })]);
      messages.push({ role: 'assistant', content: `Answer ${turn}` }, { role: 'user', content: `Follow-up ${c} ${turn}` });
    }
    tagged.push(['title', chatRec(system, `Give this conversation a short title:\nCustomer ${c} asked about a tent`)]);
  }
  for (const [, rec] of tagged) await add(rec);
  expect(tasksPerPrompt(g, tagged)).toEqual(['chat:36', 'title:12']);
  expect(tasksPerPrompt(await reload(), tagged)).toEqual(['chat:36', 'title:12']);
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

it('a date or a number in such a prompt does not split it: one prompt over five days, its template another', async () => {
  // the review's G2 shape
  for (let day = 0; day < 5; day += 1) {
    const system = `You are the Acme support assistant. Answer briefly and politely. Today is 2026-12-${10 + day}.`;
    for (let i = 0; i < 4; i += 1) await add(chatRec(system, i % 2 ? `Summarize this ticket: parcel ${day}${i} is late` : `Is tent ${day}${i} waterproof?`));
  }
  // and the agent number in G1
  for (let i = 0; i < 8; i += 1) await add(chatRec(`You are agent ${i % 4} of the Acme support team; answer the customer briefly and politely.`, `Question ${i}?`));
  expect(sizes(g)).toEqual([10, 10, 8]);
  expect(sizes(await reload())).toEqual([10, 10, 8]);
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  expect(sizes(await reload())).toEqual([10, 10, 8]);
});

it('on a clone, a case kept on another day than the one its prompt is named after waits in that prompt', async () => {
  const dated = (day: number) => `Today is 2026-12-${day}. You are the Acme support assistant; answer briefly and politely.`;
  await add(chatRec(dated(10), 'Is the tent waterproof?'));
  const later = await add(chatRec(dated(11), 'Do you ship to Canada?'));
  const name = g.groups()[0].name;
  // named after the first day's text
  expect(name).toContain('2026-12-10');
  await store.keep(later.id, name);
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  await rm(join(dir, '.depthchart/recordings'), { recursive: true, force: true });
  const clone = await reload();
  const fresh = await clone.assign(chatRec(dated(12), 'Where is my order?'));
  expect(clone.groups()).toMatchObject([{ id: fresh.groupId, calls: 2, kept: 1 }]);
});

it('only numbers are left out: a word with a digit in it (B2B, v2) still tells prompts apart', async () => {
  // the review's numblind.ts
  const pairs: Array<[string, string, number]> = [
    ['You write short cold outreach emails for our B2B customers, friendly and clear.', 'You write short cold outreach emails for our B2C customers, friendly and clear.', 2],
    ['You answer questions about the policy at https://acme.com/policies/returns-v2.html only.', 'You answer questions about the policy at https://acme.com/policies/shipping-v3.html only.', 2],
    // two numbers: one prompt, which is acceptable (ruling)
    ['You rate each product review on a scale of 1 to 5, and explain briefly.', 'You rate each product review on a scale of 1 to 100, and explain briefly.', 1],
    // a date and a time, a decimal, a thousands separator
    [
      'Current time: 2026-12-20T10:31:00Z. You answer questions about Acme tents, briefly and politely.',
      'Current time: 2026-12-21T08:02:59Z. You answer questions about Acme tents, briefly and politely.',
      1,
    ],
    ['You answer in under 1,500 characters about Acme tents rated 4.5 stars, politely.', 'You answer in under 2,000 characters about Acme tents rated 3.9 stars, politely.', 1],
  ];
  for (const [a, b, prompts] of pairs) {
    const grouper = createGrouper(store);
    await grouper.load([]);
    for (let i = 0; i < 2; i += 1) {
      await grouper.assign(chatRec(a, `message ${i} about an item`));
      await grouper.assign(chatRec(b, `message ${i} about a thing`));
    }
    expect(grouper.groups(), a).toHaveLength(prompts);
  }
});

it('under a generic prompt, a date still makes a prompt for each day, as before', async () => {
  // the review's G3 shape: 6 words and a date
  for (let day = 0; day < 3; day += 1) {
    for (let i = 0; i < 2; i += 1) await add(chatRec(`You are the Acme support assistant. Today is 2026-12-${10 + day}.`, `Is tent ${day}${i} waterproof?`));
  }
  expect(sizes(g)).toEqual([2, 2, 2]);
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

it('on a fresh clone, kept cases under one such prompt each land in the group their saved name says, as on 0.2.4', async () => {
  // the review's up/ folder: cases kept on 0.2.4 from three groups, two of them under one system prompt
  const AGENT = "You are a helpful assistant that follows the user's instructions carefully.";
  const cases: Array<[string, Recording]> = [
    ['Continue the story 0', chatRec(STORY, 'Continue the story 0')],
    ['French translator', chatRec(AGENT, 'Translate to French: jacket39 order0 jacket39')],
    ['Classify the sentiment of this review', chatRec(AGENT, 'Classify the sentiment of this review as positive or negative:\nThe tent leaked')],
  ];
  for (const [name, rec] of cases) {
    await store.saveRecording(rec);
    await store.keep(rec.id, name);
  }
  // no groups.json and no recordings: what a clone of the repository holds
  const clone = await reload();
  const holder = (rec: Recording) => clone.groups().find((x) => x.id === clone.call(rec.id)!.groupId)!;
  for (const [name, rec] of cases) expect(holder(rec), name).toMatchObject({ name, calls: 1, kept: 1 });
  // new calls of a template join the kept case's prompt; the story's go to the story's prompt
  const french = await clone.assign(chatRec(AGENT, 'Translate to French: boots12 tent4'));
  expect(french.groupId).toBe(clone.call(cases[1][1].id)!.groupId);
  const story = await clone.assign(chatRec(STORY, 'Continue the story 5'));
  expect(clone.groups().find((x) => x.id === story.groupId)!.name).toBe('You narrate a long story about a lantern…');
});

it('on a fresh clone, a case kept from a renamed prompt is in a group of that name', async () => {
  const first = await add(chatRec(STORY, 'Continue the story 0'));
  await g.rename(first.groupId, 'Bedtime story');
  await store.keep(first.id, 'Bedtime story');
  g.markKept(first.id);
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  await rm(join(dir, '.depthchart/recordings'), { recursive: true, force: true });
  const clone = await reload();
  expect(clone.groups()).toMatchObject([{ name: 'Bedtime story', calls: 1, kept: 1 }]);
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
  // The story's calls are one prompt but for its template, which is a prompt of its own: 1,500
  // and 500. Under the generic prompt: the rest, "Hi" and the template.
  expect(sizes(grouper)).toEqual([1500, 1000, 500, 500, 500]);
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
