import { expect, it } from 'vitest';
import { createGrouper, type Grouper } from '../../src/group/grouper.js';
import { createBoard, starterOf } from '../../src/server/board.js';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId } from '../../src/store/paths.js';
import type { Store } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

// The UI asks for the board after every recorded call, and the board is worked out on the
// proxy's own thread: its time must grow with the calls, not with prompts times calls.

let clock = Date.parse('2026-12-17T09:00:00.000Z');
const named = (prompt: string): Recording => {
  clock += 1000;
  const body = { model: 'fake-small', messages: [{ role: 'user', content: `question about ${prompt}` }] };
  return {
    version: 1,
    id: newRecordingId(new Date(clock)),
    recordedAt: new Date(clock).toISOString(),
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'http://fake',
    path: '/chat/completions',
    model: 'fake-small',
    promptName: prompt,
    request: { headers: {}, body },
    response: { status: 200, streamed: false, body: {} },
    timing: { firstByteMs: 1, totalMs: 100 },
    usage: { inputTokens: 100, outputTokens: 10, estimated: false },
  };
};

/** `prompts` prompts of three calls each, in a grouper on a store that keeps nothing. */
async function grouperWith(prompts: number): Promise<{ grouper: Grouper; ids: string[] }> {
  const nothing = { version: 1 as const, groups: [], moved: {}, merged: {} };
  const store = { readGroupsFile: async () => nothing, writeGroupsFile: async () => {}, setCaseGroup: async () => {} } as unknown as Store;
  const grouper = createGrouper(store);
  const calls = [];
  for (let call = 0; call < 3; call += 1) for (let p = 0; p < prompts; p += 1) calls.push({ recording: named(`prompt ${p}`), kept: false });
  await grouper.load(calls);
  return { grouper, ids: calls.map((call) => call.recording.id) };
}

const timed = async (work: () => unknown) => {
  const started = performance.now();
  await work();
  return performance.now() - started;
};

it('works out the board in a few times one pass over the calls, not a pass per prompt', async () => {
  const { grouper, ids } = await grouperWith(2400);
  const board = createBoard({ dir: await tmpDir(), grouper, runs: { listRuns: async () => [], readResults: async () => [] } });
  expect(await board.rows()).toHaveLength(2400);
  // The least any board must do: list the prompts, and work out a starter over every call once.
  const calls = ids.map((id) => grouper.call(id)!);
  const least = () => {
    grouper.groups();
    starterOf(calls, {});
  };
  // timed in turn, the fastest of three each, so a machine loaded by other work slows both alike
  const boards: number[] = [];
  const leasts: number[] = [];
  for (let round = 0; round < 3; round += 1) {
    boards.push(await timed(() => board.rows()));
    leasts.push(await timed(least));
  }
  // one pass over the calls: about 3 times; a pass over every call for each prompt: about 300
  expect(Math.min(...boards) / Math.min(...leasts)).toBeLessThan(25);
}, 120_000);
