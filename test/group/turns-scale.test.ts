import { expect, it } from 'vitest';
import { createGrouper, type Grouper } from '../../src/group/grouper.js';
import { extractGroupParts } from '../../src/group/parts.js';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId } from '../../src/store/paths.js';
import type { Store } from '../../src/store/store.js';

// Every turn of a conversation repeats its first message. Finding the calls a new turn could
// start a prompt with must not mean looking at every earlier turn of its own conversation.

let clock = Date.parse('2026-12-17T09:00:00.000Z');
const make = (provider: Recording['provider'], kind: Recording['kind'], body: Record<string, unknown>): Recording => {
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

let seed = 9;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const VOCAB = 'order refund tent jacket boots warranty invoice delivery account login payment return size stock coupon courier'.split(' ');
const sentence = () => Array.from({ length: 8 }, () => VOCAB[Math.floor(rnd() * VOCAB.length)] + Math.floor(rnd() * 1000)).join(' ');

function bareGrouper(): Grouper {
  const nothing = { version: 1 as const, groups: [], moved: {}, merged: {} };
  return createGrouper({ readGroupsFile: async () => nothing, writeGroupsFile: async () => {}, setCaseGroup: async () => {} } as unknown as Store);
}

const timed = async (work: () => unknown) => {
  const started = performance.now();
  await work();
  return performance.now() - started;
};

/**
 * How many times longer grouping the calls takes than the least any grouper must do with them:
 * read the parts that say which prompt each came from. Timed in turn, the fastest of three each,
 * so a machine loaded by other work slows both alike. Looking at every earlier turn of the
 * conversation for each new one takes thousands of times that at these sizes.
 */
async function timesTheLeast(recs: Recording[], group: (recs: Recording[]) => Promise<Grouper>): Promise<{ ratio: number; grouper: Grouper }> {
  let grouper = bareGrouper();
  const grouping: number[] = [];
  const least: number[] = [];
  for (let round = 0; round < 3; round += 1) {
    grouping.push(await timed(async () => (grouper = await group(recs))));
    least.push(await timed(() => recs.forEach((rec) => extractGroupParts(rec))));
  }
  return { ratio: Math.min(...grouping) / Math.min(...least), grouper };
}

it('one long agent task whose first message has two lines groups in a few times reading its calls', async () => {
  // an Anthropic tool loop: the task, then a tool call and its result for each step
  const task = 'Fix the failing test in src/foo.ts.\nRun the tests after each change.';
  const recs = Array.from({ length: 3000 }, (_, step) =>
    make('anthropic', 'anthropic.messages', {
      model: 'm',
      max_tokens: 10,
      system: 'You are a coding agent.',
      tools: [{ name: 'bash', input_schema: { type: 'object' } }],
      messages: [
        { role: 'user', content: task },
        ...(step === 0
          ? []
          : [
              { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${step}`, name: 'bash', input: { cmd: `step ${step}` } }] },
              { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${step}`, content: `out ${step}` }] },
            ]),
      ],
    }),
  );
  const { ratio, grouper } = await timesTheLeast(recs, async (list) => {
    const g = bareGrouper();
    await g.load(list.map((recording) => ({ recording, kept: false })));
    return g;
  });
  expect(grouper.groups()).toMatchObject([{ name: 'You are a coding agent.', calls: 3000 }]);
  expect(ratio).toBeLessThan(30);
}, 120_000);

it('reads the earlier turns of a call once to group it, and not at all when its system prompt names the prompt', async () => {
  const turns = [
    { role: 'user', content: 'Where is my parcel' },
    { role: 'assistant', content: 'shipping' },
    { role: 'user', content: 'I was charged twice' },
  ];
  const chatOf = (system: string) => make('openai', 'openai.chat', { model: 'm', messages: [...(system ? [{ role: 'system', content: system }] : []), ...turns] });
  const grouper = bareGrouper();
  await grouper.load([]);
  // the earlier turns are serialised for their digest: count how often
  const stringify = JSON.stringify;
  let digests = 0;
  JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
    if (Array.isArray(value) && value[0] === turns[0]) digests += 1;
    return (stringify as (...args: unknown[]) => string)(value, ...rest);
  }) as typeof JSON.stringify;
  try {
    await grouper.assign(chatOf(''));
    expect(digests).toBe(1);
    digests = 0;
    await grouper.assign(chatOf('You are the support assistant for Acme Outdoor. Answer questions about orders, returns and warranties politely and briefly, and escalate safety issues.'));
    expect(digests).toBe(0);
  } finally {
    JSON.stringify = stringify;
  }
});

it('calls with one first message and different earlier turns group in a few times reading them', async () => {
  const recs = Array.from({ length: 2000 }, () =>
    make('openai', 'openai.chat', {
      model: 'm',
      messages: [
        { role: 'user', content: 'Review: I love this tent, it kept me dry all night' },
        { role: 'assistant', content: 'positive' },
        { role: 'user', content: `Review: ${sentence()}` },
        { role: 'assistant', content: 'negative' },
        { role: 'user', content: `Review: ${sentence()}` },
      ],
    }),
  );
  const { ratio, grouper } = await timesTheLeast(recs, async (list) => {
    const g = bareGrouper();
    await g.load([]);
    for (const rec of list) await g.assign(rec);
    return g;
  });
  expect(grouper.groups().reduce((n, x) => n + x.calls, 0)).toBe(2000);
  expect(grouper.groups()).toHaveLength(1);
  expect(ratio).toBeLessThan(30);
}, 120_000);
