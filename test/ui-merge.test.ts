import { afterEach, expect, it } from 'vitest';
import { promptName } from '../src/group/names.js';
import type { GroupSummary, ListedRun, RunFile } from '../src/shared/types.js';
import { followMerge, listCatchUp, missingPrompt, runsOfPrompt } from '../ui/src/prompt.js';
import { post, startStack, waitFor, type Stack } from './helpers.js';

// A prompt merged into another: its runs are listed where its calls are now, and an old
// address of it opens the prompt that holds them, instead of saying they were deleted.

let s: Stack | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

it('opens the same place on the prompt a merged one went into', () => {
  expect(followMerge('g2', { tab: 'models', replay: false })).toBe('#/group/g2');
  expect(followMerge('g2', { tab: 'calls', replay: false })).toBe('#/group/g2/calls');
  expect(followMerge('g2', { tab: 'calls', replay: false, callId: 'c 1' })).toBe('#/group/g2/calls/c%201');
  expect(followMerge('g2', { tab: 'runs', replay: false })).toBe('#/group/g2/runs');
  expect(followMerge('g2', { tab: 'models', replay: true })).toBe('#/group/g2/replay');
});

const listed = (id: string, groupId: string, heldBy: string | null): ListedRun => ({
  version: 1,
  id,
  createdAt: '2026-12-17T10:00:00Z',
  groupId,
  groupName: 'Parcels',
  callIds: ['c1'],
  targets: [{ id: 'openai-fake-terse', provider: 'openai', model: 'fake-terse' }],
  status: 'done',
  counts: { total: 1, ok: 1, error: 0, cannotReplay: 0, cancelled: 0 },
  heldBy,
});

it('lists a prompt’s runs by the prompt that holds their calls now, not the one they were made on', () => {
  const runs = [listed('r1', 'old', 'g2'), listed('r2', 'g2', 'g2'), listed('r3', 'g3', 'g3'), listed('r4', 'gone', null)];
  expect(runsOfPrompt(runs, 'g2')?.map((run) => run.id)).toEqual(['r1', 'r2']);
  expect(runsOfPrompt(runs, 'old')).toEqual([]);
  expect(runsOfPrompt(null, 'g2')).toBeNull();
});

const KEY = 'sk-session-ui-merge-0123456789';
const PARCELS =
  'You track parcels for a small online shop. Look up the order number the customer gives, say where the parcel is now, and when it should arrive at their door.';
const RETURNS =
  'Customers write to ask how to send items back. Explain the thirty day return window, how to print the free label, and when the refund reaches their card after we receive it.';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await s!.api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  expect(res.status, `${method} ${path}`).toBeLessThan(300);
  return (await res.json()) as T;
}

async function record(system: string, questions: string[]): Promise<GroupSummary> {
  for (const question of questions) {
    const res = await post(
      `${s!.openaiUrl}/chat/completions`,
      { model: 'fake-small', messages: [{ role: 'system', content: system }, { role: 'user', content: question }] },
      { authorization: 'Bearer app-key' },
    );
    expect(res.status).toBe(200);
  }
  const name = promptName(system);
  return waitFor(async () => (await call<GroupSummary[]>('GET', '/api/groups')).find((g) => g.name === name && g.calls === questions.length));
}

/** GET /api/groups/<id> as the page reads it: null for a prompt that is not there. */
const readGroup = async (id: string): Promise<GroupSummary | null> => {
  const res = await s!.api(`/api/groups/${encodeURIComponent(id)}`);
  if (res.status === 404) return null;
  expect(res.status).toBe(200);
  return (await res.json()) as GroupSummary;
};
/** A list that never refreshes: an answer that does not wait for it comes back all the same. */
const never = new Promise<void>(() => undefined);

it('follows a merge with what the server really sends: the runs move, and the old address leads on', async () => {
  s = await startStack();
  await call('POST', '/api/keys', { provider: 'openai', key: KEY });
  const from = await record(PARCELS, ['Where is order 7?', 'Where is order 8?']);
  const into = await record(RETURNS, ['Can I return shoes?']);
  const estimate = await call<{ confirm: string }>('POST', '/api/runs/estimate', { groupId: from.id, targets: [{ provider: 'openai', model: 'fake-terse' }] });
  const run = await call<RunFile>('POST', '/api/runs', { confirm: estimate.confirm });
  await waitFor(() => s!.events.find((e) => e.type === 'run' && e.runId === run.id && e.status !== 'running'), 8000);
  await call('POST', `/api/groups/${from.id}/merge`, { into: into.id });

  const runs = await call<ListedRun[]>('GET', '/api/runs');
  expect(runsOfPrompt(runs, into.id)?.map((r) => r.id)).toEqual([run.id]);
  expect(runsOfPrompt(runs, from.id)).toEqual([]);

  expect(await missingPrompt(from.id, { tab: 'runs', replay: false }, readGroup, never)).toEqual({ href: `#/group/${into.id}/runs` });
  expect(await missingPrompt('g-0000000000', { tab: 'models', replay: false }, readGroup, never)).toEqual({ gone: true });
  // a prompt the server has, which the page's list has not caught up with: given until the list's next refresh
  expect(await missingPrompt(into.id, { tab: 'models', replay: false }, readGroup, Promise.resolve())).toEqual({ gone: true });
});

it('waits for the list to catch up with a prompt the server has, then gives up on it, never loading for ever', async () => {
  const found: GroupSummary = { id: 'g1', name: 'Parcels', kind: 'openai.chat', calls: 1, kept: 0, lastSeen: '2026-12-17T10:00:00Z', models: [] };
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => (settle = resolve));
  let answer: unknown = 'pending';
  void missingPrompt('g1', { tab: 'models', replay: false }, async () => found, settled).then((where) => (answer = where));
  await new Promise((resolve) => setTimeout(resolve, 20));
  // the list may still bring it: nothing is said yet
  expect(answer).toBe('pending');
  settle();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(answer).toEqual({ gone: true });
});

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const isSettled = async (promise: Promise<void>) => {
  let done = false;
  void promise.then(() => (done = true));
  await tick();
  return done;
};

it('gives the list a refresh asked for after the prompt was seen missing, not one already on its way', async () => {
  const wait = listCatchUp(10_000);
  // the first refresh may answer a request made before the address was seen missing
  wait.refreshed();
  expect(await isSettled(wait.settled)).toBe(false);
  // the next one was asked for after it
  wait.refreshed();
  expect(await isSettled(wait.settled)).toBe(true);
  wait.stop();
});

it('gives up on the list after its time, whichever comes first, and does nothing once stopped', async () => {
  const wait = listCatchUp(30);
  expect(await isSettled(wait.settled)).toBe(false);
  await tick(60);
  expect(await isSettled(wait.settled)).toBe(true);
  // stopped (the page left, or the prompt appeared): its time no longer runs
  const left = listCatchUp(30);
  left.stop();
  await tick(60);
  expect(await isSettled(left.settled)).toBe(false);
});
