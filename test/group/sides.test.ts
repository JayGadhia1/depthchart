// Calls the folder came with (a recording without this machine's seal) and this machine's own are
// never grouped together (part 1); the grouping rules of 0.3.0 (part 4) must keep that line too:
// the catch-all of a short system prompt, the take-over of a catch-all 0.2.x keyed by its exact
// text, and the names that tell a person's from Depth Chart's own.
import { beforeEach, expect, it } from 'vitest';
import { createGrouper, NOT_RECORDED_HERE } from '../../src/group/grouper.js';
import { promptName } from '../../src/group/names.js';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId } from '../../src/store/paths.js';
import { createStore, type GroupsFile, type StoredCall, type Store } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

let clock = Date.parse('2026-12-20T10:00:00.000Z');
const chatRec = (system: string, user: string): Recording => {
  clock += 1000;
  const when = new Date(clock);
  return {
    version: 1,
    id: newRecordingId(when),
    recordedAt: when.toISOString(),
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'http://127.0.0.1:4964/v1',
    path: '/chat/completions',
    model: 'fake-small',
    request: { headers: {}, body: { model: 'fake-small', messages: [{ role: 'system', content: system }, { role: 'user', content: user }] } },
    response: { status: 200, streamed: false, body: {} },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: null,
  };
};
const ours = (rec: Recording): StoredCall => ({ recording: rec, kept: false });
const theirs = (rec: Recording): StoredCall => ({ recording: rec, kept: false, fromRepository: true });

/** A short system prompt of 10 words or more: its calls are one prompt (part 4). */
const STORY = 'You narrate a long story about a lantern, one sentence at a time, for a bedtime app.';
/** The same, with a number in it, which 0.2.x keyed by its exact text. */
const TENTS = 'You answer customer questions about Acme tents in under 50 words, politely.';
const AGAIN = 'Please continue the bedtime story about the lantern from where you stopped';
/** A groups file an older version wrote, so that this start is an upgrade. */
const older = (groups: GroupsFile['groups']): GroupsFile => ({ version: 1, groups, moved: {}, merged: {}, writtenBy: '0.2.3' });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await tmpDir();
  store = createStore(dir);
  await store.init();
});

it('under a short system prompt that says which prompt it is, calls the folder came with never join this machine’s, whatever their messages', async () => {
  const g = createGrouper(store);
  // the folder's calls first in id order, so they make their prompt before this machine's calls arrive
  const calls = [
    theirs(chatRec(STORY, 'Continue the story 0')),
    theirs(chatRec(STORY, 'Continue the story 0')),
    ours(chatRec(STORY, 'Continue the story 0')),
    ours(chatRec(STORY, 'Continue the story 1')),
    theirs(chatRec(STORY, 'Summarize this ticket: the zipper broke')),
    ours(chatRec(STORY, 'Summarize this ticket: the zipper broke')),
    ours(chatRec(STORY, 'Summarize this ticket: the strap tore')),
    theirs(chatRec(STORY, 'Summarize this ticket: the pole bent')),
  ];
  await g.load(calls);
  for (const group of g.groups()) {
    const members = g.callsIn(group.id);
    const sides = new Set(members.map((call) => call.fromRepository === true));
    expect(sides.size, group.name).toBe(1);
    expect(group.id.startsWith('r'), group.name).toBe(group.fromRepository === true);
    expect(group.name.includes(NOT_RECORDED_HERE), group.name).toBe(group.fromRepository === true);
  }
  // this machine's prompt is named for its own calls, never for the folder's
  const own = g.groups().filter((group) => !group.fromRepository);
  expect(own.map((group) => group.name)).toContain(promptName(STORY));
  expect(own.reduce((n, group) => n + group.calls, 0)).toBe(4);
});

it('a catch-all 0.2.x keyed by its exact text, renamed by the user, is taken over by this machine’s calls only', async () => {
  const exact = `openai.chat\n\n${TENTS}`;
  await store.writeGroupsFile(older([{ id: 'c-0a0a0a0a01', name: 'Tent answers', type: 'catch-all', catchAllKey: exact }]));
  const notices: string[] = [];
  const g = createGrouper(store, { notice: (message) => notices.push(message) });
  // a call the folder came with is read first: it must not take the user's prompt over
  await g.load([theirs(chatRec(TENTS, 'Do you sell tent pegs?')), ours(chatRec(TENTS, 'Is the Ridge 2 waterproof?')), ours(chatRec(TENTS, 'How heavy is it?'))]);
  const groups = g.groups();
  expect(groups.find((group) => group.id === 'c-0a0a0a0a01')).toMatchObject({ name: 'Tent answers', calls: 2 });
  const planted = groups.find((group) => group.fromRepository);
  expect(planted).toMatchObject({ calls: 1 });
  expect(planted!.id).toMatch(/^rc-/);
  expect(planted!.name).toBe(`${promptName(TENTS)}${NOT_RECORDED_HERE}`);
  expect(notices).toEqual([]);
  // the user's prompt is stored under the new key, on this machine's side of the line
  const saved = await store.readGroupsFile();
  expect(saved.groups.find((group) => group.id === 'c-0a0a0a0a01')!.catchAllKey!.startsWith('repository:')).toBe(false);
});

// 0.2.x sealed nothing, so on the first start of 0.3.0 every call an upgraded folder holds counts as
// come with the folder, until the user trusts them. The prompts it saved, and the names the user gave
// them, must still be there when they do.
it('upgrading: a prompt 0.2.x saved keeps its id and the name the user gave it until its calls are trusted, and new calls join it meanwhile', async () => {
  const classify =
    'Classify the customer message into exactly one intent from this list: refund, replacement, order_status, account_access, product_question, other. Reply with the intent label on the first line and a one-sentence reason on the second line. Do not write anything else.';
  const exemplar = { kind: 'openai.chat' as const, toolNames: [], source: 'system' as const, system: classify, firstUser: '' };
  await store.writeGroupsFile(
    older([
      { id: 'g-66c50f48fb', name: 'Classify intent', type: 'auto', exemplar },
      // a catch-all the user renamed, under a short system prompt
      { id: 'c-0a0a0a0a01', name: 'Bedtime story', type: 'catch-all', catchAllKey: `openai.chat\n\n${STORY}` },
    ]),
  );
  const recs = [chatRec(classify, 'Where is my refund?'), chatRec(classify, 'My order never came'), chatRec(STORY, 'Continue the story 0'), chatRec(STORY, 'Continue the story 1')];
  const notices: string[] = [];
  const first = createGrouper(store, { notice: (message) => notices.push(message) });
  await first.load(recs.map(theirs));
  // listed as the folder's own prompts, and nothing said about the user's names
  expect(first.groups().every((group) => group.fromRepository)).toBe(true);
  expect(notices).toEqual([]);
  // the user's prompts are kept, with no calls, for when the calls are trusted
  const saved = await store.readGroupsFile();
  expect(saved.groups.filter((group) => !group.id.startsWith('r')).map((group) => [group.id, group.name])).toEqual([
    ['g-66c50f48fb', 'Classify intent'],
    ['c-0a0a0a0a01', 'Bedtime story'],
  ]);
  // a call recorded now, on this machine, joins the user's prompt under its name
  const freshRec = chatRec(classify, 'Can I swap the size?');
  const fresh = await first.assign(freshRec);
  expect(fresh.groupId).toBe('g-66c50f48fb');
  expect(first.groups().find((group) => group.id === 'g-66c50f48fb')).toMatchObject({ name: 'Classify intent', calls: 1 });

  // trusted: the calls are this machine's again, in the prompts the user named
  const trusted = createGrouper(store, { notice: (message) => notices.push(message) });
  await trusted.load([...recs, freshRec].map(ours));
  const byId = new Map(trusted.groups().map((group) => [group.id, group]));
  expect(byId.get('g-66c50f48fb')).toMatchObject({ name: 'Classify intent', calls: 3 });
  expect(byId.get('c-0a0a0a0a01')).toMatchObject({ name: 'Bedtime story', calls: 2 });
  expect(trusted.groups().some((group) => group.fromRepository)).toBe(false);
  expect(notices).toEqual([]);
});

it('upgrading: a prompt the app named with the header, renamed by the user, waits for its calls too', async () => {
  const rec: Recording = { ...chatRec(STORY, 'Continue the story 0'), promptName: 'tickets' };
  const made = createGrouper(store);
  await made.load([ours(rec)]);
  const [group] = made.groups();
  await made.rename(group.id, 'Ticket summaries');
  await store.writeGroupsFile({ ...(await store.readGroupsFile()), writtenBy: '0.2.3' });

  const first = createGrouper(store);
  await first.load([theirs(rec)]);
  expect(first.groups().map((x) => x.fromRepository)).toEqual([true]);
  expect((await store.readGroupsFile()).groups.find((x) => x.id === group.id)?.name).toBe('Ticket summaries');
  const trusted = createGrouper(store);
  await trusted.load([ours(rec)]);
  expect(trusted.groups()).toMatchObject([{ id: group.id, name: 'Ticket summaries', calls: 1 }]);
});

it('a prompt of the folder’s calls that an upgrade empties is reported only when a person named it, its mark taken out', async () => {
  // what an older version made of two identical messages under STORY, on the folder's side of the line
  const exemplar = { kind: 'openai.chat' as const, toolNames: [], source: 'first-user' as const, system: STORY, firstUser: AGAIN, fromRepository: true as const };
  const defaultName = `${promptName(AGAIN)}${NOT_RECORDED_HERE}`;
  for (const [name, reported] of [
    [defaultName, false],
    [`${defaultName} 2`, false],
    ['Bedtime, theirs', true],
  ] as const) {
    const folder = await tmpDir();
    const s = createStore(folder);
    await s.init();
    await s.writeGroupsFile(older([{ id: 'rg-0a0a0a0a01', name, type: 'auto', exemplar }]));
    const notices: string[] = [];
    const g = createGrouper(s, { notice: (message) => notices.push(message) });
    // under 0.3.0's rules, identical messages under STORY no longer pair: the prompt empties
    await g.load([theirs(chatRec(STORY, AGAIN)), theirs(chatRec(STORY, AGAIN))]);
    expect(g.groups().some((group) => group.id === 'rg-0a0a0a0a01'), name).toBe(false);
    expect(notices.length, name).toBe(reported ? 1 : 0);
    if (reported) expect(notices[0], name).toContain(`"${name}"`);
  }
});
