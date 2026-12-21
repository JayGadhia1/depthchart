import { beforeEach, expect, it } from 'vitest';
import { CATCH_ALL_NAME, createGrouper, type Grouper } from '../../src/group/grouper.js';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId } from '../../src/store/paths.js';
import { createStore, type Store } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

// What a person does to the groups must hold when later calls arrive, and after a restart.

const SUPPORT =
  'You are the support assistant for Acme Outdoor. Answer in a friendly, concise way, cite the policy when you can, and never invent order numbers.';

let clock = Date.parse('2026-12-17T09:00:00.000Z');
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

let store: Store;
let g: Grouper;
beforeEach(async () => {
  store = createStore(await tmpDir());
  await store.init();
  g = createGrouper(store);
  await g.load([]);
});
const add = async (rec: Recording, grouper: Grouper = g) => {
  await store.saveRecording(rec);
  return grouper.assign(rec);
};
const reload = async () => {
  const fresh = createGrouper(store);
  await fresh.load((await store.loadAll()).calls);
  return fresh;
};

it('a catch-all merged into a prompt stays merged when a later call shares a waiting call’s template', async () => {
  const support = await add(chatRec(SUPPORT, 'Where is my order?'));
  const morning = await add(chatRec('', 'Translate to French: good morning'));
  await add(chatRec('', 'Write a haiku about tents'));
  expect(g.groups().find((x) => x.id === morning.groupId)!.name).toBe(CATCH_ALL_NAME);
  await g.merge(morning.groupId, support.groupId);
  expect(g.groups()).toMatchObject([{ id: support.groupId, calls: 3 }]);

  // used to pair with "good morning" and take it out of the prompt it was merged into
  const night = await add(chatRec('', 'Translate to French: good night'));
  expect(g.call(morning.id)!.groupId).toBe(support.groupId);
  expect(night.groupId).toBe(support.groupId);
  expect(g.groups()).toMatchObject([{ id: support.groupId, calls: 4 }]);
  // the calls that waited are recorded as moved, so a restart puts them back where they were
  expect((await store.readGroupsFile()).moved[morning.id]).toBe(support.groupId);

  const after = await reload();
  expect(after.groups()).toMatchObject([{ id: support.groupId, calls: 4 }]);
  expect(after.call(morning.id)!.groupId).toBe(support.groupId);
  // and calls arriving after the restart do not pair inside it either
  const evening = await add(chatRec('', 'Translate to French: good evening'), after);
  expect(evening.groupId).toBe(support.groupId);
  expect(after.groups()).toMatchObject([{ id: support.groupId, calls: 5 }]);
});

it('a group formed in the catch-all before the merge keeps its calls after a restart', async () => {
  const support = await add(chatRec(SUPPORT, 'Where is my order?'));
  const a = await add(chatRec('', 'Summarize this ticket: tent zipper split'));
  const b = await add(chatRec('', 'Summarize this ticket: charged twice'));
  const loose = await add(chatRec('', 'Write a haiku about tents'));
  expect(g.call(a.id)!.groupId).toBe(b.groupId);
  await g.merge(loose.groupId, support.groupId);
  const after = await reload();
  expect(after.call(a.id)!.groupId).toBe(b.groupId);
  expect(after.call(loose.id)!.groupId).toBe(support.groupId);
  expect(after.groups().map((x) => x.calls).sort()).toEqual([2, 2]);
});

// ---- names chosen at start-up, after the groups left with no calls are dropped

/** A groups file from an older version: catch-alls whose keys no call has any more. */
const olderFile = (...names: string[]) => ({
  version: 1 as const,
  groups: names.map((name, i) => ({ id: `c-old${i}`, name, type: 'catch-all' as const, catchAllKey: `an older key ${i}` })),
  moved: {},
  merged: {},
});

it('a catch-all made at start-up takes the plain name when the catch-alls that had it are dropped', async () => {
  await store.writeGroupsFile(olderFile(CATCH_ALL_NAME, `${CATCH_ALL_NAME} 2`));
  await store.saveRecording(chatRec('', 'hello'));
  const after = await reload();
  expect(after.groups()).toMatchObject([{ name: CATCH_ALL_NAME, calls: 1 }]);
  expect((await store.readGroupsFile()).groups.map((x) => x.name)).toEqual([CATCH_ALL_NAME]);
});

it('a group made at start-up keeps its number while an earlier group still has the name', async () => {
  // the catch-all of calls with a tool and the one of calls without share a name
  const withTool = chatRec('', 'hello');
  (withTool.request.body as { tools?: unknown[] }).tools = [{ type: 'function', function: { name: 'lookup' } }];
  await add(withTool);
  await add(chatRec('', 'hi'));
  expect(g.groups().map((x) => x.name).sort()).toEqual([CATCH_ALL_NAME, `${CATCH_ALL_NAME} 2`]);
  const after = await reload();
  expect(after.groups().map((x) => x.name).sort()).toEqual([CATCH_ALL_NAME, `${CATCH_ALL_NAME} 2`]);
});

it('a name already on screen is not changed at start-up, even when a lower one is free', async () => {
  await add(chatRec('', 'hello'));
  const second = chatRec('', 'hi');
  (second.request.body as { tools?: unknown[] }).tools = [{ type: 'function', function: { name: 'lookup' } }];
  const two = await add(second);
  expect(g.groups().find((x) => x.id === two.groupId)!.name).toBe(`${CATCH_ALL_NAME} 2`);
  const first = g.groups().find((x) => x.id !== two.groupId)!;
  const gone = g.callsIn(first.id).map((call) => call.id);
  await store.deleteRecordings(gone);
  await g.remove(gone);
  const after = await reload();
  expect(after.groups()).toMatchObject([{ id: two.groupId, name: `${CATCH_ALL_NAME} 2` }]);
});

// ---- a prompt someone named, emptied at start-up because its calls now group elsewhere

/**
 * A groups file from an older version, where calls under SUPPORT waited in a catch-all the
 * person had renamed: SUPPORT is long enough now to make a prompt of its own.
 */
const renamedCatchAll = (name: string) => ({
  version: 1 as const,
  groups: [{ id: 'c-old0', name, type: 'catch-all' as const, catchAllKey: `openai.chat\n\n${SUPPORT}` }],
  moved: {},
  merged: {},
});
const startWithNotices = async () => {
  const notices: string[] = [];
  const grouper = createGrouper(store, { notice: (message) => notices.push(message) });
  await grouper.load((await store.loadAll()).calls);
  return { grouper, notices };
};

it('says once which named prompts a start emptied, and how to bring each back', async () => {
  await store.writeGroupsFile(renamedCatchAll('Support tickets'));
  await store.saveRecording(chatRec(SUPPORT, 'Where is my order?'));
  await store.saveRecording(chatRec(SUPPORT, 'Can I return my tent?'));
  const first = await startWithNotices();
  expect(first.grouper.groups()).toMatchObject([{ name: 'You are the support assistant for Acme Outdoor.', calls: 2 }]);
  expect(first.notices).toHaveLength(1);
  expect(first.notices[0]).toContain('"Support tickets"');
  expect(first.notices[0]).toMatch(/move its calls into one prompt and rename it/);
  expect(first.notices[0]).toContain('x-depthchart-prompt');
  // the prompt is gone from the groups file, so the next start has nothing to say
  expect((await startWithNotices()).notices).toEqual([]);
});

it('says nothing for a dropped prompt whose recordings were deleted, or one that kept its own name', async () => {
  await store.writeGroupsFile({
    ...renamedCatchAll('Support tickets'),
    groups: [...renamedCatchAll('Support tickets').groups, ...olderFile(CATCH_ALL_NAME).groups],
  });
  // nothing recorded came from "Support tickets"; the old catch-all kept its own name
  await store.saveRecording(chatRec('', 'hello'));
  expect((await startWithNotices()).notices).toEqual([]);
});

const INVOICES =
  'Extract every invoice field from the document below and return strict JSON with keys vendor, total, currency and due date. Never invent values that are missing.';

it('says nothing on a restart of the same version: a named prompt emptied by hand, or a renamed catch-all whose calls paired off', async () => {
  // all calls moved by hand out of a prompt someone named
  const a = await add(chatRec(SUPPORT, 'Where is my order?'));
  await add(chatRec(SUPPORT, 'Can I return my tent?'));
  const b = await add(chatRec(INVOICES, 'INVOICE 2026-0417'));
  await g.rename(a.groupId, 'Acme support');
  await g.move(g.callsIn(a.groupId).map((call) => call.id), b.groupId);
  // a catch-all someone named, whose calls then formed a prompt of their own
  const kind = await add(chatRec('Be kind.', 'Translate to French: the tent'));
  await g.rename(kind.groupId, 'Kind chats');
  await add(chatRec('Be kind.', 'Translate to French: the boots'));
  expect(g.groups().map((x) => x.name)).not.toContain('Kind chats');
  expect((await startWithNotices()).notices).toEqual([]);
});

it('after an upgrade, says nothing for a named prompt whose calls were moved out by hand', async () => {
  const a = await add(chatRec(SUPPORT, 'Where is my order?'));
  const b = await add(chatRec(INVOICES, 'INVOICE 2026-0417'));
  await g.rename(a.groupId, 'Acme support');
  await g.move([a.id], b.groupId);
  // the same groups file, as an older version wrote it
  const { writtenBy: _, ...older } = await store.readGroupsFile();
  await store.writeGroupsFile(older);
  expect((await startWithNotices()).notices).toEqual([]);
});
