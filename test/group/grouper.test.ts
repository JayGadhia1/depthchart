import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { CATCH_ALL_NAME, createGrouper, type Grouper } from '../../src/group/grouper.js';
import { countWords, similarityOf, type WordCounts } from '../../src/group/match.js';
import { extractGroupParts, previewOf } from '../../src/group/parts.js';
import type { EndpointKind, Provider, Recording } from '../../src/shared/types.js';
import { newRecordingId } from '../../src/store/paths.js';
import { createStore, type Store } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

// Two clearly different system prompts, each over the 20-word mark.
const LONG =
  'You are a support assistant for Acme Corp. Read the customer ticket carefully and write a short, friendly summary that a busy agent can scan quickly.';
const LONG2 =
  'Extract every invoice field from the document below and return strict JSON with keys vendor, total, currency and due date. Never invent values that are missing.';

let clock = Date.parse('2026-11-28T20:00:00.000Z');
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
const chatRec = (system: string, user: string, extra: Record<string, unknown> = {}) =>
  make('openai', 'openai.chat', {
    model: 'm',
    messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: user }],
    ...extra,
  });
const anthropicRec = (body: Record<string, unknown>) => make('anthropic', 'anthropic.messages', body);
const responsesRec = (body: Record<string, unknown>) => make('openai', 'openai.responses', body);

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

/** Saves, then assigns: what the recorder does. */
const add = async (rec: Recording, grouper: Grouper = g) => {
  await store.saveRecording(rec);
  return grouper.assign(rec);
};
const reload = async () => {
  const fresh = createGrouper(store);
  await fresh.load((await store.loadAll()).calls);
  return fresh;
};

it('groups the same long system prompt despite an inserted date', async () => {
  const a = await g.assign(chatRec(`${LONG} Today is 2026-11-28.`, 'q1'));
  const b = await g.assign(chatRec(`${LONG} Today is 2026-11-29.`, 'totally different question'));
  expect(b.groupId).toBe(a.groupId);
});

it('keeps different long system prompts apart', async () => {
  expect((await g.assign(chatRec(LONG, 'q'))).groupId).not.toBe((await g.assign(chatRec(LONG2, 'q'))).groupId);
});

it('separates calls that differ only in tool names', async () => {
  const a = await g.assign(chatRec(LONG, 'q', { tools: [{ type: 'function', function: { name: 'a' } }] }));
  const b = await g.assign(chatRec(LONG, 'q', { tools: [{ type: 'function', function: { name: 'b' } }] }));
  expect(b.groupId).not.toBe(a.groupId);
});

it('with no system prompt, unrelated calls share one catch-all group', async () => {
  const ids = [
    await g.assign(chatRec('', 'What is the capital of France?')),
    await g.assign(chatRec('', 'Write a haiku')),
    await g.assign(chatRec('', 'hi')),
  ].map((c) => c.groupId);
  expect(new Set(ids).size).toBe(1);
  expect(g.groups()[0].name).toBe(CATCH_ALL_NAME);
});

it('promotes catch-all calls into a group once a second call shares the template', async () => {
  const a = await g.assign(chatRec('', 'Translate to French: good morning'));
  await g.assign(chatRec('', 'Write a haiku'));
  const b = await g.assign(chatRec('', 'Translate to French: see you tomorrow'));
  expect(g.call(a.id)!.groupId).toBe(b.groupId);
  expect(g.groups().find((x) => x.id === b.groupId)).toMatchObject({
    calls: 2,
    name: 'Translate to French: good morning',
  });
  expect(g.groups().find((x) => x.name === CATCH_ALL_NAME)!.calls).toBe(1);
});

it('treats a short system prompt as weak and groups by the user template', async () => {
  const a = await g.assign(chatRec('You are a helpful assistant.', 'Summarize this ticket: A'));
  const b = await g.assign(chatRec('You are a helpful assistant.', 'Summarize this ticket: B'));
  const c = await g.assign(chatRec('You are a helpful assistant.', 'Classify the intent of: C'));
  // `a` waited in the catch-all until `b` showed the template, so ask for its group now
  expect(g.call(a.id)!.groupId).toBe(b.groupId);
  expect(c.groupId).not.toBe(b.groupId);
});

it('uses the prompt name when given, whatever the content', async () => {
  const a = await g.assign({ ...chatRec(LONG, 'q'), promptName: 'checkout' });
  const b = await g.assign({ ...chatRec(LONG2, 'z'), promptName: 'checkout' });
  expect(b.groupId).toBe(a.groupId);
  expect(g.groups()[0].name).toBe('checkout');
});

it('names a group after its first sentence, cut after a whole word with "…" when longer than 60 characters, uniquely', async () => {
  await g.assign(
    chatRec(
      'You are a support assistant for Acme Corp and you answer politely and briefly using short plain sentences every time okay',
      'q',
    ),
  );
  // 0.2.4: "You are a support assistant for"
  expect(g.groups()[0].name).toBe('You are a support assistant for Acme Corp…');
  await g.assign(
    chatRec(
      'You are a support assistant for an entirely different company whose rules are strict, formal, long, detailed and written elsewhere today',
      'q',
    ),
  );
  expect(g.groups().map((x) => x.name).sort()).toEqual([
    'You are a support assistant for Acme Corp…',
    'You are a support assistant for an entirely different…',
  ]);
  // two prompts that only share their first sentence, 30 characters or more
  await g.assign(chatRec('You are the support assistant for Acme. Read the customer ticket carefully and write a short, friendly summary an agent can scan.', 'q'));
  await g.assign(chatRec('You are the support assistant for Acme. Extract every invoice field from the document below and return strict JSON with the keys.', 'q'));
  expect(g.groups().map((x) => x.name).filter((name) => name.startsWith('You are the support assistant for Acme.')).sort()).toEqual([
    'You are the support assistant for Acme.',
    'You are the support assistant for Acme. 2',
  ]);
  const wide = await g.assign(
    chatRec(`${'Supercalifragilistic '.repeat(6)}and then fourteen more ordinary words follow here so this counts as a long system prompt`, 'q'),
  );
  expect(g.groups().find((x) => x.id === wide.groupId)!.name).toBe('Supercalifragilistic Supercalifragilistic…');
});

it('rename, merge and move persist and survive a reload', async () => {
  const a = await add(chatRec(LONG, 'q'));
  const b = await add(chatRec(LONG2, 'q'));
  const c = await add(chatRec(LONG2, 'r'));
  await g.rename(a.groupId, 'alpha');
  await g.move([c.id], a.groupId);
  const g2 = await reload();
  expect(g2.groups().find((x) => x.id === a.groupId)).toMatchObject({ name: 'alpha', calls: 2 });
  await g2.merge(b.groupId, a.groupId);
  expect(g2.groups()).toHaveLength(1);
  expect((await g2.assign(chatRec(LONG2, 'new'))).groupId).toBe(a.groupId);
  const g3 = await reload();
  expect(g3.groups()).toHaveLength(1);
  expect(g3.groups()[0]).toMatchObject({ name: 'alpha', calls: 3 });
});

it('keeps what a prompt compares, across a reload and a merge, and forgets it when cleared', async () => {
  const a = await add(chatRec(LONG, 'q'));
  const b = await add(chatRec(LONG2, 'q'));
  expect(g.groups().find((x) => x.id === a.groupId)?.compare).toBeUndefined();
  await g.setCompare(a.groupId, 'first-line');
  expect(g.groups().find((x) => x.id === a.groupId)?.compare).toBe('first-line');
  const g2 = await reload();
  expect(g2.groups().find((x) => x.id === a.groupId)?.compare).toBe('first-line');
  // merged away, a prompt's old id sets the choice of the prompt that holds its calls
  await g2.merge(b.groupId, a.groupId);
  await g2.setCompare(b.groupId, 'tools');
  expect(g2.groups()[0]).toMatchObject({ id: a.groupId, compare: 'tools' });
  await g2.setCompare(a.groupId, null);
  expect(g2.groups()[0].compare).toBeUndefined();
  expect((await reload()).groups()[0].compare).toBeUndefined();
  await expect(g2.setCompare('g-nope', 'whole')).rejects.toThrow();
});

it('drops a compare choice it does not know from groups.json, and keeps the prompt', async () => {
  const a = await add(chatRec(LONG, 'q'));
  const file = await store.readGroupsFile();
  file.groups = file.groups.map((group) => ({ ...group, compare: '<script>' as never }));
  await store.writeGroupsFile(file);
  const fresh = await reload();
  expect(fresh.groups().find((x) => x.id === a.groupId)).toMatchObject({ calls: 1 });
  expect(fresh.groups()[0].compare).toBeUndefined();
});

it('rename rejects empty and duplicate names', async () => {
  const a = await g.assign(chatRec(LONG, 'q'));
  const b = await g.assign(chatRec(LONG2, 'q'));
  await g.rename(a.groupId, 'alpha');
  await expect(g.rename(b.groupId, 'alpha')).rejects.toThrow();
  await expect(g.rename(b.groupId, '  ')).rejects.toThrow();
  await expect(g.rename('g-nope', 'x')).rejects.toThrow();
});

it('merge and move reject groups that do not exist', async () => {
  const a = await g.assign(chatRec(LONG, 'q'));
  await expect(g.merge(a.groupId, 'g-nope')).rejects.toThrow();
  await expect(g.merge(a.groupId, a.groupId)).rejects.toThrow();
  await expect(g.move([a.id], 'g-nope')).rejects.toThrow();
});

it('a kept case lands in its named group on a machine with no groups file', async () => {
  const r = chatRec(LONG, 'q');
  await store.saveRecording(r);
  await store.keep(r.id, 'summarize-ticket');
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  const g2 = await reload();
  expect(g2.groups()[0]).toMatchObject({ name: 'summarize-ticket', calls: 1, kept: 1 });
});

it('a kept case rejoins its own group after a restart, not a twin with the same name', async () => {
  const a = await add(chatRec(LONG, 'q'));
  const b = await add(chatRec(LONG, 'r'));
  await store.keep(a.id, g.groups()[0].name);
  g.markKept(a.id);
  const g2 = await reload();
  expect(g2.groups()).toHaveLength(1);
  expect(g2.groups()[0]).toMatchObject({ id: b.groupId, calls: 2, kept: 1 });
});

it('rename rewrites the group name inside kept cases', async () => {
  const r = chatRec(LONG, 'q');
  await store.saveRecording(r);
  const s = await g.assign(r);
  await store.keep(r.id, g.groups()[0].name);
  g.markKept(r.id);
  await g.rename(s.groupId, 'renamed');
  expect((await store.readCall(r.id))!.recording.group).toBe('renamed');
});

it('moving or merging a kept case rewrites its group name too', async () => {
  const a = await add(chatRec(LONG, 'q'));
  const b = await add(chatRec(LONG2, 'q'));
  const c = await add(chatRec(LONG2, 'r'));
  await g.rename(a.groupId, 'alpha');
  for (const call of [b, c]) {
    await store.keep(call.id, g.groups().find((x) => x.id === b.groupId)!.name);
    g.markKept(call.id);
  }
  await g.move([b.id], a.groupId);
  expect((await store.readCall(b.id))!.recording.group).toBe('alpha');
  await g.merge(c.groupId, a.groupId);
  expect((await store.readCall(c.id))!.recording.group).toBe('alpha');
});

it('a move wins over a prompt name, also after a reload', async () => {
  const named = await add({ ...chatRec(LONG, 'q'), promptName: 'checkout' });
  const other = await add(chatRec(LONG2, 'q'));
  await g.move([named.id], other.groupId);
  expect(g.call(named.id)!.groupId).toBe(other.groupId);
  expect((await reload()).call(named.id)!.groupId).toBe(other.groupId);
});

it('reload reproduces live grouping', async () => {
  const recs = [
    chatRec('', 'Translate to French: a b'),
    chatRec('', 'hello'),
    chatRec('', 'Translate to French: c d'),
    chatRec(LONG, 'x'),
    chatRec(LONG, 'y'),
  ];
  const live: string[] = [];
  for (const r of recs) live.push((await add(r)).id);
  const before = Object.fromEntries(live.map((id) => [id, g.call(id)!.groupId]));
  const g2 = await reload();
  expect(Object.fromEntries(live.map((id) => [id, g2.call(id)!.groupId]))).toEqual(before);
  // and with the groups file gone, the same calls still land together
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  const g3 = await reload();
  expect(g3.call(live[0])!.groupId).toBe(g3.call(live[2])!.groupId);
  expect(g3.call(live[3])!.groupId).toBe(g3.call(live[4])!.groupId);
  expect(g3.groups()).toHaveLength(3);
});

it('a restart keeps a call in the group it joined, even when a later group shares its opening', async () => {
  const block = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
  const first = block('a', 50);
  // 96% like the first, but a word changed in each frame
  const near = first.map((word, i) => (i === 9 || i === 44 ? `x${i}` : word));
  // shares only the near one's opening 20 words
  const later = [...near.slice(0, 20), ...block('y', 60)];
  const a = await add(chatRec(first.join(' '), 'q'));
  const b = await add(chatRec(near.join(' '), 'q'));
  const c = await add(chatRec(later.join(' '), 'q'));
  expect(b.groupId).toBe(a.groupId);
  expect(c.groupId).not.toBe(a.groupId);
  expect((await reload()).call(b.id)!.groupId).toBe(a.groupId);
});

it('calls that arrive at the same moment do not create duplicate groups', async () => {
  const summaries = await Promise.all(
    Array.from({ length: 8 }, (_, i) => g.assign(chatRec(LONG, `question ${i}`))),
  );
  expect(new Set(summaries.map((s) => s.groupId)).size).toBe(1);
  expect(g.groups()).toHaveLength(1);
  expect((await store.readGroupsFile()).groups).toHaveLength(1);
});

it('lists groups newest first and calls newest first, with models and counts', async () => {
  const a = await g.assign(chatRec(LONG, 'first'));
  const b = await g.assign(chatRec(LONG2, 'second'));
  const c = await g.assign({ ...chatRec(LONG, 'third'), model: 'other' });
  expect(g.groups().map((x) => x.id)).toEqual([a.groupId, b.groupId]);
  expect(g.groups()[0]).toMatchObject({ calls: 2, kept: 0, kind: 'openai.chat', models: ['m', 'other'], lastSeen: c.recordedAt });
  expect(g.callsIn(a.groupId).map((x) => x.id)).toEqual([c.id, a.id]);
  expect(g.callsIn('g-nope')).toEqual([]);
});

it('remove drops calls, and an emptied group disappears from the list', async () => {
  const a = await g.assign(chatRec(LONG, 'q'));
  await g.remove([a.id]);
  expect(g.call(a.id)).toBeUndefined();
  expect(g.groups()).toEqual([]);
});

it('reads prompt parts from all three request shapes', () => {
  expect(
    extractGroupParts(
      anthropicRec({
        system: [{ type: 'text', text: 'S' }],
        tools: [{ name: 'b' }, { name: 'a' }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'U' }] }],
      }),
    ),
  ).toMatchObject({ kind: 'anthropic.messages', system: 'S', toolNames: ['a', 'b'], firstUser: 'U', source: 'first-user' });
  expect(extractGroupParts(responsesRec({ instructions: 'I', input: 'U' }))).toMatchObject({ system: 'I', firstUser: 'U' });
  expect(
    extractGroupParts(
      responsesRec({
        input: [
          { role: 'developer', content: [{ type: 'input_text', text: 'D' }] },
          { role: 'user', content: [{ type: 'input_text', text: 'U2' }] },
        ],
        tools: [{ type: 'web_search' }, { type: 'function', name: 'f' }],
      }),
    ),
  ).toMatchObject({ system: 'D', firstUser: 'U2', toolNames: ['f', 'web_search'] });
  expect(extractGroupParts(chatRec(LONG, 'q'))).toMatchObject({ source: 'system', system: LONG, firstUser: 'q' });
});

it('survives request bodies that are not what the API expects', () => {
  for (const body of [null, 'text', 42, [], { messages: 'nope', tools: 7 }, { messages: [null, 3, { role: 'user' }] }]) {
    const rec = { ...chatRec('', ''), request: { headers: {}, body } } as Recording;
    expect(extractGroupParts(rec)).toMatchObject({ system: '', firstUser: '', toolNames: [] });
    expect(previewOf(rec)).toBe('');
  }
});

it('previews the first user message on one line, at most 120 characters', () => {
  expect(previewOf(chatRec(LONG, '  Hello\n\n  there  '))).toBe('Hello there');
  expect(previewOf(chatRec('', 'x'.repeat(500))).length).toBe(120);
});

it('a renamed prompt-name group still receives calls sent with that name', async () => {
  const a = await add({ ...chatRec(LONG, 'q'), promptName: 'checkout' });
  await g.rename(a.groupId, 'Checkout flow');
  const b = await add({ ...chatRec(LONG2, 'z'), promptName: 'checkout' });
  expect(b.groupId).toBe(a.groupId);
  expect(g.groups()).toMatchObject([{ name: 'Checkout flow', calls: 2 }]);
  expect((await reload()).groups()).toMatchObject([{ name: 'Checkout flow', calls: 2 }]);
});

it('a merged prompt-name group keeps sending its calls to the group it was merged into', async () => {
  const named = await add({ ...chatRec(LONG, 'q'), promptName: 'checkout' });
  const other = await add(chatRec(LONG2, 'q'));
  await g.merge(named.groupId, other.groupId);
  const later = await add({ ...chatRec(LONG, 'again'), promptName: 'checkout' });
  expect(later.groupId).toBe(other.groupId);
  expect(g.groups()).toHaveLength(1);
});

it("on a clone with no groups file, new calls join a kept case's group instead of a twin", async () => {
  const r = chatRec(LONG, 'q');
  const first = await add(r);
  await g.rename(first.groupId, 'summarize');
  await store.keep(r.id, 'summarize');
  g.markKept(r.id);
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  await rm(join(dir, '.depthchart/recordings'), { recursive: true, force: true });
  const clone = await reload();
  expect(clone.groups()).toMatchObject([{ name: 'summarize', calls: 1, kept: 1 }]);
  const fresh = await clone.assign(chatRec(`${LONG} Today is 2026-12-01.`, 'another question'));
  expect(clone.groups()).toMatchObject([{ id: fresh.groupId, name: 'summarize', calls: 2, kept: 1 }]);
});

it('on a clone, a kept case that carried a prompt name is rejoined by calls with that name', async () => {
  const r = { ...chatRec(LONG, 'q'), promptName: 'checkout' };
  const first = await add(r);
  await g.rename(first.groupId, 'Checkout flow');
  await store.keep(r.id, 'Checkout flow');
  g.markKept(r.id);
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  const clone = await reload();
  const fresh = await clone.assign({ ...chatRec(LONG2, 'z'), promptName: 'checkout' });
  expect(clone.groups()).toMatchObject([{ id: fresh.groupId, name: 'Checkout flow', calls: 2, kept: 1 }]);
});

it('a kept case from the catch-all follows its template after a restart', async () => {
  const a = await add(chatRec('', 'Translate to French: good morning'));
  await store.keep(a.id, g.groups()[0].name);
  g.markKept(a.id);
  const b = await add(chatRec('', 'Translate to French: see you tomorrow'));
  expect(g.call(a.id)!.groupId).toBe(b.groupId);
  const after = await reload();
  expect(after.call(a.id)!.groupId).toBe(b.groupId);
  expect(after.groups()).toHaveLength(1);
});

const BOT = 'You are the Acme Outdoor help bot. Answer briefly and politely.';
const BOT_NAME = 'You are the Acme Outdoor help bot.';
const botRec = (question: string) => anthropicRec({ system: BOT, messages: [{ role: 'user', content: question }] });

it('names a catch-all after its short system prompt, and "Other calls" only when there is none', async () => {
  await g.assign(chatRec(BOT, 'How do I track my order?'));
  await g.assign(chatRec('', 'hi'));
  expect(g.groups().map((x) => x.name).sort()).toEqual([CATCH_ALL_NAME, BOT_NAME].sort());
});

it("on a clone, a kept case from a chatbot's catch-all waits there with the bot's new calls", async () => {
  const a = await add(chatRec(BOT, 'How do I track my order?'));
  await add(chatRec(BOT, 'Do you ship to Canada?'));
  expect(g.groups()).toMatchObject([{ name: BOT_NAME, calls: 2 }]);
  await store.keep(a.id, BOT_NAME);
  g.markKept(a.id);
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  await rm(join(dir, '.depthchart/recordings'), { recursive: true, force: true });
  const clone = await reload();
  const fresh = await clone.assign(chatRec(BOT, 'Is the StormShell jacket waterproof?'));
  expect(clone.groups()).toMatchObject([{ id: fresh.groupId, name: BOT_NAME, calls: 2, kept: 1 }]);
  expect(clone.call(a.id)!.groupId).toBe(fresh.groupId);
});

it('the same holds for a catch-all whose name got a number because another bucket had it first', async () => {
  await add(chatRec(BOT, 'How do I track my order?'));
  const b = await add(botRec('Do you ship to Canada?'));
  expect(g.groups().find((x) => x.id === b.groupId)!.name).toBe(`${BOT_NAME} 2`);
  await store.keep(b.id, `${BOT_NAME} 2`);
  g.markKept(b.id);
  await rm(join(dir, '.depthchart/groups.json'), { force: true });
  await rm(join(dir, '.depthchart/recordings'), { recursive: true, force: true });
  const clone = await reload();
  const fresh = await clone.assign(botRec('Is the StormShell jacket waterproof?'));
  expect(clone.call(b.id)!.groupId).toBe(fresh.groupId);
  expect(clone.groups()).toMatchObject([{ calls: 2, kept: 1 }]);
});

it("deleting a group's calls removes the group and every trace of their text from groups.json", async () => {
  const a = await add(chatRec('', 'Translate to French: Mrs Okonkwo-Hartley has a heart condition'));
  const b = await add(chatRec('', 'Translate to French: Mrs Okonkwo-Hartley called again'));
  const keepMe = await add(chatRec(LONG2, 'unrelated'));
  await g.rename(b.groupId, 'translations');
  expect(JSON.stringify(await store.readGroupsFile())).toContain('Okonkwo');
  await g.remove([a.id, b.id]);
  const file = await store.readGroupsFile();
  expect(JSON.stringify(file)).not.toContain('Okonkwo');
  expect(file.groups.map((x) => x.id)).toEqual([keepMe.groupId]);
  expect(g.groups()).toHaveLength(1);
});

it('removing a merged group\'s last calls also clears the merge', async () => {
  const a = await add(chatRec(LONG, 'q'));
  const b = await add(chatRec(LONG2, 'q'));
  await g.merge(a.groupId, b.groupId);
  await g.move([a.id], b.groupId);
  await g.remove([a.id, b.id]);
  expect(await store.readGroupsFile()).toEqual({ version: 1, groups: [], moved: {}, merged: {} });
});

it('a system-prompt group stores no user message', async () => {
  await add(chatRec(LONG, 'my account number is 99887766'));
  expect(JSON.stringify(await store.readGroupsFile())).not.toContain('99887766');
});

it('groups whose recordings were deleted by hand are dropped on the next start', async () => {
  await add(chatRec('', 'Translate to French: private note one'));
  await add(chatRec('', 'Translate to French: private note two'));
  await rm(join(dir, '.depthchart/recordings'), { recursive: true, force: true });
  await reload();
  expect(await store.readGroupsFile()).toEqual({ version: 1, groups: [], moved: {}, merged: {} });
});

// ---- scale: the two app shapes that made start-up crawl --------------------

const VOCAB =
  'order refund shipping tent jacket boots warranty invoice customer delivery account password login payment address return exchange size colour stock discount coupon tracking courier damaged missing late policy days receipt email phone support agent ticket priority region store season winter summer trail camp stove lamp battery zipper seam fabric'.split(' ');
// mulberry32: a small seeded generator, so the test data is the same on every run
let seed = 7;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const randomWords = (n: number) => Array.from({ length: n }, () => VOCAB[Math.floor(rnd() * VOCAB.length)] + Math.floor(rnd() * 1000)).join(' ');

/** A grouper on a store that keeps nothing, so that a timing measures grouping and not the disk. */
async function bareGrouper(): Promise<Grouper> {
  const nothing = { version: 1 as const, groups: [], moved: {}, merged: {} };
  const grouper = createGrouper({ readGroupsFile: async () => nothing, writeGroupsFile: async () => {}, setCaseGroup: async () => {} } as unknown as Store);
  await grouper.load([]);
  return grouper;
}

/** Milliseconds to assign `recs` to a fresh grouper; the grouper is returned too. */
async function timeAssigning(recs: Recording[]): Promise<{ ms: number; grouper: Grouper }> {
  const grouper = await bareGrouper();
  const started = performance.now();
  for (const rec of recs) await grouper.assign(rec);
  return { ms: performance.now() - started, grouper };
}

/** The fastest of three: a busy machine's pauses make a run slower, never faster. */
const fastest = async (measure: () => Promise<number> | number) => Math.min(await measure(), await measure(), await measure());

// These two compare times measured a moment apart in the same process, never against a
// wall-clock limit, so a loaded or throttled machine slows both sides alike.

it('stays fast with thousands of calls that share only a short system prompt: the time grows with the calls, not their square', async () => {
  // a chatbot: the same short system prompt, a different question every time
  const calls = (n: number) => Array.from({ length: n }, () => chatRec('You are the Acme Outdoor help bot. Answer briefly and politely.', randomWords(9)));
  const recs = calls(3000);
  const { grouper } = await timeAssigning(recs);
  expect(grouper.groups().reduce((n, x) => n + x.calls, 0)).toBe(3000);
  // The least any grouper must do with a call: read the parts that say which prompt it came
  // from. Timed in turn with the grouping, the fastest of three each. Grouping takes about 3
  // times that; a grouper whose cost per call grows with the calls before it, hundreds of times.
  const grouping: number[] = [];
  const least: number[] = [];
  for (let round = 0; round < 3; round += 1) {
    grouping.push((await timeAssigning(recs)).ms);
    const started = performance.now();
    for (const rec of recs) extractGroupParts(rec);
    least.push(performance.now() - started);
  }
  expect(Math.min(...grouping) / Math.min(...least)).toBeLessThan(30);
}, 120_000);

it('stays fast when every call brings a different long system prompt: no more work than one comparison with each earlier prompt', async () => {
  // retrieved documents in the system prompt: no two calls match
  const prompts = (n: number) => Array.from({ length: n }, () => `Answer the customer using only the context below. ${randomWords(300)}`);
  const recs = prompts(300).map((system, i) => chatRec(system, `question ${i}`));
  const { grouper } = await timeAssigning(recs);
  expect(grouper.groups()).toHaveLength(300);

  // The least any grouper can do here: count each prompt's words once and compare it with
  // every earlier one. That work grows with the square of the calls (a known limit, see the
  // README); the grouper must add little to it, so it must not count words again per comparison.
  const texts = prompts(300);
  const least = () => {
    const started = performance.now();
    const earlier: WordCounts[] = [];
    let total = 0;
    for (const text of texts) {
      const counts = countWords(text);
      for (const other of earlier) total += similarityOf(counts, other);
      earlier.push(counts);
    }
    expect(total).toBeGreaterThan(0);
    return performance.now() - started;
  };
  const reference = await fastest(least);
  const grouping = await fastest(async () => (await timeAssigning(recs)).ms);
  expect(grouping / reference).toBeLessThan(3);
}, 120_000);

it('groups the same way at scale as it does one call at a time', async () => {
  // the lookups are indexed; this pins that the answers did not change
  const templates = ['Translate to French:', 'Summarize this ticket for me:', 'Classify the intent of:'];
  const made: Array<{ id: string; template: number | null }> = [];
  for (let i = 0; i < 300; i += 1) {
    const template = i % 4 === 3 ? null : i % 3;
    const user = template === null ? randomWords(6) : `${templates[template]} ${randomWords(5)}`;
    made.push({ id: (await add(chatRec('', user))).id, template });
  }
  const groupOf = (id: string) => g.call(id)!.groupId;
  for (const t of [0, 1, 2]) {
    const ids = new Set(made.filter((m) => m.template === t).map((m) => groupOf(m.id)));
    expect(ids.size, templates[t]).toBe(1);
  }
  const loose = new Set(made.filter((m) => m.template === null).map((m) => groupOf(m.id)));
  expect(loose.size).toBe(1);
  expect(g.groups()).toHaveLength(4);
  // and a restart reproduces it exactly
  const after = await reload();
  for (const m of made) expect(after.call(m.id)!.groupId).toBe(groupOf(m.id));
});

it('loads from a stream of calls, not only from a list', async () => {
  const a = await add(chatRec(LONG, 'q1'));
  const b = await add(chatRec(LONG, 'q2'));
  const fresh = createGrouper(store);
  await fresh.load(store.stream([]));
  expect(fresh.groups()).toMatchObject([{ id: a.groupId, calls: 2 }]);
  expect(fresh.call(b.id)!.groupId).toBe(a.groupId);
});

it('keeps in a call’s summary what its request asked for that changes its price, and nothing when it asked for none', async () => {
  const fast = await add(anthropicRec({ model: 'm', speed: 'fast', inference_geo: 'us', messages: [{ role: 'user', content: 'Hi' }] }));
  expect(fast.askedFor).toEqual({ speed: 'fast', inference_geo: 'us' });
  const plain = await add(anthropicRec({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] }));
  expect(plain).not.toHaveProperty('askedFor');
  // only words: anything else a recording holds there is left out
  const odd = await add(anthropicRec({ model: 'm', speed: { fast: true }, inference_geo: 7, messages: [{ role: 'user', content: 'Hi' }] }));
  expect(odd).not.toHaveProperty('askedFor');
});
