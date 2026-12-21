import { beforeEach, expect, it } from 'vitest';
import { CATCH_ALL_NAME, createGrouper, type Grouper } from '../../src/group/grouper.js';
import { extractGroupParts } from '../../src/group/parts.js';
import type { EndpointKind, Provider, Recording } from '../../src/shared/types.js';
import { newRecordingId } from '../../src/store/paths.js';
import { createStore, type Store } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

// A chatbot resends the conversation so far with every turn, so the turns of one
// conversation share their first user message. That makes them the same conversation,
// not the same prompt.

let clock = Date.parse('2026-12-17T09:00:00.000Z');
const make = (provider: Provider, kind: EndpointKind, body: Record<string, unknown>): Recording => {
  clock += 1000;
  return {
    version: 1,
    id: newRecordingId(new Date(clock)),
    recordedAt: new Date(clock).toISOString(),
    provider,
    kind,
    upstream: 'http://fake',
    path: '/x',
    model: 'm',
    request: { headers: {}, body },
    response: { status: 200, streamed: false, body: {} },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: null,
  };
};
const chat = (messages: Array<Record<string, unknown>>) => make('openai', 'openai.chat', { model: 'm', messages });

const VOCAB = 'order refund shipping tent jacket boots warranty invoice customer delivery account password login payment address'.split(' ');
let seed = 5;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const randomWords = (n: number) => Array.from({ length: n }, () => VOCAB[Math.floor(rnd() * VOCAB.length)] + Math.floor(rnd() * 1000)).join(' ');

/** The bug report's chatbot: each conversation is three calls, each resending the turns before it. */
function chatbot(calls: number, system: string): Recording[] {
  const out: Recording[] = [];
  let opener = '';
  for (let i = 0; i < calls; i += 1) {
    if (i % 3 === 0) opener = `Hi, ${randomWords(12)}`;
    const messages: Array<Record<string, unknown>> = [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: opener }];
    for (let turn = 0; turn < i % 3; turn += 1) messages.push({ role: 'assistant', content: 'Sure.' }, { role: 'user', content: `follow-up ${turn}` });
    out.push(chat(messages));
  }
  return out;
}

let store: Store;
let g: Grouper;
beforeEach(async () => {
  store = createStore(await tmpDir());
  await store.init();
  g = createGrouper(store);
  await g.load([]);
});

it("6,000 calls of 3-turn conversations under one short system prompt are one prompt, named after it", async () => {
  await g.load(chatbot(6000, 'You are a helpful assistant.').map((recording) => ({ recording, kept: false })));
  expect(g.groups()).toMatchObject([{ name: 'You are a helpful assistant.', calls: 6000 }]);
});

it('with no system prompt, the conversations stay in the one catch-all', async () => {
  for (const rec of chatbot(300, '')) await g.assign(rec);
  expect(g.groups()).toMatchObject([{ name: CATCH_ALL_NAME, calls: 300 }]);
});

it('a restart keeps the conversations together', async () => {
  for (const rec of chatbot(60, 'You are a helpful assistant.')) {
    await store.saveRecording(rec);
    await g.assign(rec);
  }
  const again = createGrouper(store);
  await again.load((await store.loadAll()).calls);
  expect(again.groups()).toMatchObject([{ name: 'You are a helpful assistant.', calls: 60 }]);
});

it('a template in the first message still groups its calls, one turn or several', async () => {
  const ticket = (text: string, turns: number) =>
    chat([
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: `Summarize this ticket: ${text}` },
      ...(turns > 1 ? [{ role: 'assistant', content: 'Done.' }, { role: 'user', content: 'Shorter, please.' }] : []),
    ]);
  const a = await g.assign(ticket('the tent zipper split', 1));
  const b = await g.assign(ticket('charged twice for order 48213', 2));
  const c = await g.assign(ticket('cannot log in', 2));
  expect(g.call(a.id)!.groupId).toBe(b.groupId);
  expect(c.groupId).toBe(b.groupId);
  expect(g.groups()).toMatchObject([{ name: 'Summarize this ticket: the tent zipper split', calls: 3 }]);
});

it('calls of one tool-using task share their first message, but are not a prompt of their own', async () => {
  // an OpenAI tool loop: one user message, then the model's tool calls and their results
  const task = (question: string, rounds: number) =>
    chat([
      { role: 'system', content: 'Use the tools.' },
      { role: 'user', content: question },
      ...Array.from({ length: rounds }, (_, i) => [
        { role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: `c${i}`, content: 'found' },
      ]).flat(),
    ]);
  for (const question of ['Where is order 7?', 'Can I return shoes?']) {
    for (let rounds = 0; rounds < 3; rounds += 1) await g.assign(task(question, rounds));
  }
  expect(g.groups()).toMatchObject([{ name: 'Use the tools.', calls: 6 }]);
});

// ---- what grouped before the conversation rule must group the same way (the old grouper's results)

const sentence = () => randomWords(8);
const sizes = (grouper: Grouper) => grouper.groups().map((x) => [x.name, x.calls]).sort();
/** Saves and assigns each call, then loads them again: live and restarted groups must agree. */
async function liveAndRestarted(recs: Recording[]) {
  for (const rec of recs) {
    await store.saveRecording(rec);
    await g.assign(rec);
  }
  const again = createGrouper(store);
  await again.load((await store.loadAll()).calls);
  for (const rec of recs) expect(again.call(rec.id)!.groupId).toBe(g.call(rec.id)!.groupId);
  return again;
}

it('few-shot calls, the examples sent as earlier turns, are one prompt per set of examples', async () => {
  const recs: Recording[] = [];
  for (let i = 0; i < 40; i += 1) {
    recs.push(
      chat([
        { role: 'user', content: 'I love this tent, it kept me dry all night' },
        { role: 'assistant', content: 'positive' },
        { role: 'user', content: 'The zipper broke on day one' },
        { role: 'assistant', content: 'negative' },
        { role: 'user', content: sentence() },
      ]),
      chat([
        { role: 'user', content: 'Where is my parcel' },
        { role: 'assistant', content: 'shipping' },
        { role: 'user', content: 'I was charged twice' },
        { role: 'assistant', content: 'billing' },
        { role: 'user', content: sentence() },
      ]),
    );
  }
  await liveAndRestarted(recs);
  expect(sizes(g)).toEqual([
    ['I love this tent, it kept me dry all night', 40],
    ['Where is my parcel', 40],
  ]);
});

it('chats whose instructions are their one-line first message are one prompt, later turns included', async () => {
  const recs: Recording[] = [];
  for (let c = 0; c < 30; c += 1) {
    const messages: Array<Record<string, unknown>> = [
      { role: 'system', content: 'Be kind.' },
      { role: 'user', content: 'You are Ava, the travel helper for Acme Tours. Help the customer plan a trip and keep answers short.' },
    ];
    recs.push(chat([...messages]));
    for (let turn = 0; turn < 2; turn += 1) {
      messages.push({ role: 'assistant', content: 'Sure.' }, { role: 'user', content: sentence() });
      recs.push(chat([...messages]));
    }
  }
  // the first chat's later turns arrive before any prompt exists: they wait for it
  await liveAndRestarted(recs);
  expect(sizes(g)).toEqual([['You are Ava, the travel helper for Acme Tours.', 90]]);
});

it('conversations that open with the same greeting are its prompt; the others stay in the catch-all', async () => {
  const recs: Recording[] = [];
  for (let c = 0; c < 30; c += 1) {
    const opener = c % 3 === 0 ? 'Hi' : `Hi, ${sentence()}`;
    const messages: Array<Record<string, unknown>> = [{ role: 'system', content: 'You are a helpful assistant.' }, { role: 'user', content: opener }];
    recs.push(chat([...messages]));
    for (let turn = 0; turn < 2; turn += 1) {
      messages.push({ role: 'assistant', content: 'Sure.' }, { role: 'user', content: sentence() });
      recs.push(chat([...messages]));
    }
  }
  await liveAndRestarted(recs);
  expect(sizes(g)).toEqual([
    ['Hi', 30],
    ['You are a helpful assistant.', 60],
  ]);
});

it('a chatbot that opens every conversation with the same greeting is one prompt, as without it', async () => {
  // Streamlit's chat template: the app's own greeting comes first, then the person's turns
  const conversations = Array.from({ length: 200 }, () => ({ messages: [] as Array<Record<string, unknown>>, left: 1 + Math.floor(rnd() * 5) }));
  const recs: Recording[] = [];
  for (let going = conversations; going.length > 0; going = conversations.filter((c) => c.left > 0)) {
    const c = going[Math.floor(rnd() * Math.min(going.length, 10))];
    if (c.messages.length === 0) c.messages.push({ role: 'assistant', content: 'How can I help you?' }, { role: 'user', content: sentence() });
    else c.messages.push({ role: 'assistant', content: randomWords(6) }, { role: 'user', content: sentence() });
    recs.push(chat([...c.messages]));
    c.left -= 1;
  }
  await liveAndRestarted(recs);
  expect(sizes(g)).toEqual([[CATCH_ALL_NAME, recs.length]]);
});

it('two single calls with the same message are still one prompt', async () => {
  const a = await g.assign(chat([{ role: 'user', content: 'ping' }]));
  const b = await g.assign(chat([{ role: 'user', content: 'ping' }]));
  expect(g.call(a.id)!.groupId).toBe(b.groupId);
  expect(g.groups()).toMatchObject([{ name: 'ping', calls: 2 }]);
});

it('says which requests carry an earlier turn, in all three request shapes', () => {
  const later = (rec: Recording) => extractGroupParts(rec).multiTurn === true;
  expect(later(chat([{ role: 'user', content: 'a' }]))).toBe(false);
  expect(later(chat([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }]))).toBe(true);
  // an answer started for the model to finish is not an earlier turn
  const prefill = make('anthropic', 'anthropic.messages', { messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: '{' }] });
  expect(later(prefill)).toBe(false);
  // a tool result is sent back as a user message
  const toolResult = make('anthropic', 'anthropic.messages', {
    messages: [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'f', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'r' }] },
    ],
  });
  expect(later(toolResult)).toBe(true);
  expect(later(make('openai', 'openai.responses', { input: 'a' }))).toBe(false);
  const responses = make('openai', 'openai.responses', {
    input: [
      { role: 'user', content: 'a' },
      { type: 'function_call', call_id: 'c', name: 'f', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c', output: 'r' },
    ],
  });
  expect(later(responses)).toBe(true);
});
