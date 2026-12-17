import { expect, it } from 'vitest';
import { createGrouper, type Grouper } from '../../src/group/grouper.js';
import { countWords, systemSimilarity } from '../../src/group/match.js';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId } from '../../src/store/paths.js';
import { createStore, type Store } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

// Apps that put retrieved text or user details in the system prompt send a different
// long prompt with every call. Each is its own prompt, and finding that out must not
// mean comparing it with every prompt recorded before.

let clock = Date.parse('2026-12-17T09:00:00.000Z');
const chatRec = (system: string, user = 'question'): Recording => {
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
    request: { headers: {}, body: { model: 'm', messages: [{ role: 'system', content: system }, { role: 'user', content: user }] } },
    response: { status: 200, streamed: false, body: {} },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: null,
  };
};

const VOCAB =
  'order refund shipping tent jacket boots warranty invoice customer delivery account password login payment address return exchange size colour stock discount coupon tracking courier damaged missing late policy days receipt email phone support agent ticket priority region store season winter summer trail camp stove lamp battery zipper seam fabric'.split(' ');
// mulberry32, seeded: the same prompts on every run
let seed = 11;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const randomWords = (n: number) => Array.from({ length: n }, () => VOCAB[Math.floor(rnd() * VOCAB.length)] + Math.floor(rnd() * 1000));
/** Retrieved documents, then the instruction: no two share their first or last 20 words. */
const distinct = (n: number) => Array.from({ length: n }, () => `${randomWords(300).join(' ')} Answer using only the documents above.`);
/** The same prompt with every tenth word changed, both ends included: 90% alike, so it belongs with the original. */
const variantOf = (prompt: string) =>
  prompt
    .split(' ')
    .map((word, i) => (i % 10 === 3 ? `changed${i}` : word))
    .join(' ');

/** A grouper on a store that keeps nothing, so that a timing measures grouping and not the disk. */
async function bareGrouper(notice?: (message: string) => void): Promise<Grouper> {
  const nothing = { version: 1 as const, groups: [], moved: {}, merged: {} };
  const store = { readGroupsFile: async () => nothing, writeGroupsFile: async () => {}, setCaseGroup: async () => {} } as unknown as Store;
  const grouper = createGrouper(store, notice ? { notice } : {});
  await grouper.load([]);
  return grouper;
}

const loaded = async (recs: Recording[]) => {
  const grouper = await bareGrouper();
  await grouper.load(recs.map((recording) => ({ recording, kept: false })));
  return grouper;
};

const timed = async (work: () => unknown) => {
  const started = performance.now();
  await work();
  return performance.now() - started;
};

/**
 * How many times longer `work` takes than `least`, the least any grouper must do for the same
 * calls: reading each prompt's words once. The two are timed in turn, three times, and the
 * fastest of each kept, so a machine loaded by other work slows both alike. Comparing each
 * prompt with every earlier one takes 50 to 120 times `least` at these sizes; these take 2 or 3.
 */
async function timesTheLeast(work: (round: number) => unknown, least: () => unknown): Promise<number> {
  const works: number[] = [];
  const leasts: number[] = [];
  for (let round = 0; round < 3; round += 1) {
    works.push(await timed(() => work(round)));
    leasts.push(await timed(least));
  }
  return Math.min(...works) / Math.min(...leasts);
}

it('loading distinct long system prompts costs a few times reading them, not a comparison with every earlier one', async () => {
  const prompts = distinct(1200);
  const recs = prompts.map((system) => chatRec(system));
  const ratio = await timesTheLeast(() => loaded(recs), () => prompts.forEach((prompt) => countWords(prompt)));
  expect(ratio).toBeLessThan(15);
}, 120_000);

it('one new call costs about as much as reading its prompt, however many prompts came before it', async () => {
  const prompts = distinct(1500);
  const grouper = await loaded(prompts.slice(0, 1200).map((system) => chatRec(system)));
  // a different 100 new prompts in each round, after 1,200 prompts
  const rounds = [prompts.slice(1200, 1300), prompts.slice(1300, 1400), prompts.slice(1400)];
  const ratio = await timesTheLeast(
    async (round) => {
      for (const system of rounds[round]) await grouper.assign(chatRec(system));
    },
    () => rounds[0].forEach((prompt) => countWords(prompt)),
  );
  expect(ratio).toBeLessThan(20);
}, 120_000);

it('a prompt 90% like one recorded among thousands still joins it, at either end of the list', async () => {
  const recs = distinct(2000).map((system) => chatRec(system));
  const g = await loaded(recs);
  expect(g.groups()).toHaveLength(2000);
  for (const i of [0, 1, 2, 500, 999, 1500, 1997, 1998, 1999]) {
    const original = recs[i].request.body as { messages: Array<{ content: string }> };
    const variant = variantOf(original.messages[0].content);
    expect(systemSimilarity(variant, original.messages[0].content)).toBeCloseTo(0.9, 1);
    expect((await g.assign(chatRec(variant))).groupId, `prompt ${i}`).toBe(g.call(recs[i].id)!.groupId);
  }
  expect(g.groups()).toHaveLength(2000);
}, 120_000);

it('a restart groups distinct prompts and their variants exactly as they were grouped live', async () => {
  const store = createStore(await tmpDir());
  await store.init();
  const live = createGrouper(store);
  await live.load([]);
  const prompts = distinct(400);
  const placed: Array<{ id: string; groupId: string }> = [];
  for (const [i, system] of prompts.entries()) {
    // every fifth prompt comes back twice, a little changed each time
    const recs = [chatRec(system), ...(i % 5 === 0 ? [chatRec(variantOf(system)), chatRec(variantOf(variantOf(system)))] : [])];
    for (const rec of recs) {
      await store.saveRecording(rec);
      placed.push({ id: rec.id, groupId: (await live.assign(rec)).groupId });
    }
  }
  expect(live.groups()).toHaveLength(400);
  const again = createGrouper(store);
  await again.load((await store.loadAll()).calls);
  for (const { id, groupId } of placed) expect(again.call(id)!.groupId).toBe(groupId);
}, 120_000);

it('says once, when one endpoint passes 200 different system prompts, that naming the prompts would group them', async () => {
  const notices: string[] = [];
  const g = await bareGrouper((message) => notices.push(message));
  const prompts = distinct(450);
  for (const system of prompts.slice(0, 200)) await g.assign(chatRec(system));
  expect(notices).toEqual([]);
  await g.assign(chatRec(prompts[200]));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatch(/200 different system prompts/);
  expect(notices[0]).toContain('x-depthchart-prompt');
  for (const system of prompts.slice(201)) await g.assign(chatRec(system));
  expect(notices).toHaveLength(1);
});

it('says it once at start-up too, when the folder already holds that many', async () => {
  const store = createStore(await tmpDir());
  await store.init();
  const first = createGrouper(store);
  await first.load([]);
  for (const system of distinct(250)) {
    const rec = chatRec(system);
    await store.saveRecording(rec);
    await first.assign(rec);
  }
  const notices: string[] = [];
  const again = createGrouper(store, { notice: (message) => notices.push(message) });
  await again.load((await store.loadAll()).calls);
  expect(again.groups()).toHaveLength(250);
  expect(notices).toHaveLength(1);
});
