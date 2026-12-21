import { readFile, writeFile } from 'node:fs/promises';
import { afterEach, expect, it } from 'vitest';
import { promptName } from '../../src/group/names.js';
import type { CallSummary, GroupSummary, ListedRun, Recording, RunFile, ServerEvent } from '../../src/shared/types.js';
import { createRunStore } from '../../src/replay/runs.js';
import { newRecordingId, recordingPath } from '../../src/store/paths.js';
import { createStore } from '../../src/store/store.js';
import { post, readJson, startStack, tmpDir, waitFor, type Stack } from '../helpers.js';

let s: Stack | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

let clock = Date.parse('2026-12-17T09:00:00.000Z');
let n = 0;
/** A long system prompt unlike any other: retrieved text with a number no other prompt has. */
const distinctPrompt = () => {
  n += 1;
  return `Context ${n}: ${Array.from({ length: 30 }, (_, i) => `doc${n}w${i}`).join(' ')} Answer from the context only.`;
};
const chatRec = (system: string, user = 'question'): Recording => {
  clock += 1000;
  return {
    version: 1,
    id: newRecordingId(new Date(clock)),
    recordedAt: new Date(clock).toISOString(),
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'http://fake',
    path: '/chat/completions',
    model: 'fake-small',
    request: { headers: {}, body: { model: 'fake-small', messages: [{ role: 'system', content: system }, { role: 'user', content: user }] } },
    response: { status: 200, streamed: false, body: {} },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: null,
  };
};

/** A folder holding `count` calls, each with its own long system prompt. */
async function folderWith(count: number): Promise<string> {
  const dir = await tmpDir();
  const store = createStore(dir);
  await store.init();
  for (let i = 0; i < count; i += 1) await store.saveRecording(chatRec(distinctPrompt()));
  return dir;
}

const advice = (events: ServerEvent[]) =>
  events.filter((e): e is Extract<ServerEvent, { type: 'notice' }> => e.type === 'notice' && e.message.includes('x-depthchart-prompt'));

it('advises naming prompts at start-up when the folder holds over 200 different system prompts', async () => {
  s = await startStack({ dir: await folderWith(201) });
  await waitFor(() => advice(s!.events).length > 0);
  const [notice] = advice(s.events);
  expect(notice).toMatchObject({ level: 'info', message: expect.stringMatching(/200 different system prompts/) });
  const status = await readJson(await s.api('/api/status'));
  expect(status.notices.filter((x: { message: string }) => x.message.includes('x-depthchart-prompt'))).toHaveLength(1);
});

it('advises it while recording, once, when the 201st different system prompt arrives', async () => {
  s = await startStack({ dir: await folderWith(200) });
  const send = () =>
    post(`${s!.openaiUrl}/chat/completions`, { model: 'fake-small', messages: [{ role: 'system', content: distinctPrompt() }, { role: 'user', content: 'q' }] }, { authorization: 'Bearer k' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(advice(s.events)).toEqual([]);
  expect((await send()).status).toBe(200);
  await waitFor(() => advice(s!.events).length > 0);
  expect((await send()).status).toBe(200);
  await waitFor(async () => (await readJson(await s!.api('/api/state'))).calls === 202);
  expect(advice(s.events)).toHaveLength(1);
});

// ---- runs and old prompt links follow merges

const KEY = 'sk-session-grouping-0123456789';
const PARCELS =
  'You track parcels for a small online shop. Look up the order number the customer gives, say where the parcel is now, and when it should arrive at their door.';
const RETURNS =
  'Customers write to ask how to send items back. Explain the thirty day return window, how to print the free label, and when the refund reaches their card after we receive it.';

async function api<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await s!.api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json()) as T };
}

/** Records the questions under a system prompt and returns their group. */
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
  return waitFor(async () => (await api<GroupSummary[]>('GET', '/api/groups')).body.find((g) => g.name === name && g.calls === questions.length));
}

async function replay(groupId: string, model = 'fake-other'): Promise<RunFile> {
  const estimate = await api('POST', '/api/runs/estimate', { groupId, targets: [{ provider: 'openai', model }] });
  const { body: run } = await api<RunFile>('POST', '/api/runs', { confirm: estimate.body.confirm });
  await waitFor(() => s!.events.find((e) => e.type === 'run' && e.runId === run.id && e.status !== 'running'), 8000);
  return run;
}

it('lists each run with the prompt that holds its calls now, following merges', async () => {
  s = await startStack();
  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  const from = await record(PARCELS, ['Where is order 7?', 'Where is order 8?']);
  const into = await record(RETURNS, ['Can I return shoes?']);
  const run = await replay(from.id);
  expect((await api<ListedRun[]>('GET', '/api/runs')).body).toMatchObject([{ id: run.id, groupId: from.id, heldBy: from.id }]);

  expect((await api('POST', `/api/groups/${from.id}/merge`, { into: into.id })).status).toBe(200);
  expect((await api<ListedRun[]>('GET', '/api/runs')).body).toMatchObject([{ id: run.id, groupId: from.id, heldBy: into.id }]);
});

it('answers for a prompt merged into another with the prompt that holds its calls now', async () => {
  s = await startStack();
  const from = await record(PARCELS, ['Where is order 7?']);
  const into = await record(RETURNS, ['Can I return shoes?', 'Can I return a coat?']);
  expect((await api<GroupSummary>('GET', `/api/groups/${into.id}`)).body).toEqual(into);
  expect((await api('POST', `/api/groups/${from.id}/merge`, { into: into.id })).status).toBe(200);

  const merged = await api<GroupSummary>('GET', `/api/groups/${from.id}`);
  expect(merged.status).toBe(200);
  expect(merged.body).toMatchObject({ id: into.id, name: into.name, calls: 3, mergedInto: into.id });
  const calls = await api<CallSummary[]>('GET', `/api/groups/${from.id}/calls`);
  expect(calls.status).toBe(200);
  expect(calls.body).toHaveLength(3);
  expect(calls.body.every((call) => call.groupId === into.id)).toBe(true);
  // a prompt that holds calls is never said to be merged
  expect((await api<GroupSummary>('GET', `/api/groups/${into.id}`)).body).not.toHaveProperty('mergedInto');
  expect((await api('GET', '/api/groups/g-0000000000')).status).toBe(404);
  expect((await api('GET', '/api/groups/g-0000000000/calls')).status).toBe(404);
});

it('does not rename the prompt an old link was merged into, and says it was not found', async () => {
  s = await startStack();
  const from = await record(PARCELS, ['Where is order 7?']);
  const into = await record(RETURNS, ['Can I return shoes?']);
  await api('POST', `/api/groups/${from.id}/merge`, { into: into.id });
  expect((await api('PATCH', `/api/groups/${from.id}`, { name: 'parcels' })).status).toBe(404);
  expect((await api<GroupSummary>('GET', `/api/groups/${into.id}`)).body.name).toBe(into.name);
});

// ---- runs of prompts a start dropped, after an upgrade grouped their calls differently

const STORY = 'You narrate a long story about a lantern, one sentence at a time, for a bedtime app.';
/** The prompt 0.2.x made of two identical messages under STORY, which 0.3.0 no longer makes. */
const OLD_ID = 'g-0d0d0d0d0d';

/** Files the run under a prompt only an older version had, as that version left the folder. */
async function asAnOlderVersionLeftIt(dir: string, runId: string, run: Partial<RunFile>, groups: Array<Record<string, unknown>> = []) {
  const runs = createRunStore(dir);
  const file = (await runs.readRun(runId))!;
  await runs.writeRun({ ...file, ...run });
  const store = createStore(dir);
  const saved = await store.readGroupsFile();
  await store.writeGroupsFile({ ...saved, groups: [...saved.groups, ...(groups as any)], writtenBy: '0.2.3' });
}

it('a run whose prompt a start dropped is filed under the prompt that holds its calls now, on disk, in the list and on the board', async () => {
  s = await startStack();
  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  const story = await record(STORY, ['Continue the story 1', 'Continue the story 1']);
  const run = await replay(story.id);
  const dir = s.dir;
  await s.close();
  s = undefined;
  const exemplar = { kind: 'openai.chat', toolNames: [], source: 'first-user', system: STORY, firstUser: 'Continue the story 1' };
  await asAnOlderVersionLeftIt(dir, run.id, { groupId: OLD_ID, groupName: 'Continue the story 1' }, [{ id: OLD_ID, name: 'Continue the story 1', type: 'auto', exemplar }]);

  s = await startStack({ dir });
  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  expect((await api<ListedRun[]>('GET', '/api/runs')).body).toMatchObject([{ id: run.id, groupId: story.id, groupName: story.name, heldBy: story.id }]);
  expect(await createRunStore(dir).readRun(run.id)).toMatchObject({ groupId: story.id, groupName: story.name });
  const { body: board } = await api<{ rows: Array<{ groupId: string; strings: unknown[] }> }>('GET', '/api/board');
  expect(board.rows.find((row) => row.groupId === story.id)!.strings).toHaveLength(1);
  expect(s.events.filter((e) => e.type === 'notice' && e.message.includes(run.id))).toEqual([]);
});

it('a run whose calls a start put in several prompts is left as it was, and a notice names it once', async () => {
  s = await startStack();
  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  const parcels = await record(PARCELS, ['Where is order 7?']);
  const returns = await record(RETURNS, ['Can I return shoes?']);
  const run = await replay(parcels.id);
  const [returned] = (await api<CallSummary[]>('GET', `/api/groups/${returns.id}/calls`)).body;
  const dir = s.dir;
  await s.close();
  s = undefined;
  await asAnOlderVersionLeftIt(dir, run.id, { groupId: OLD_ID, groupName: 'Customer questions', callIds: [...run.callIds, returned.id] });

  s = await startStack({ dir });
  const notices = () => s!.events.filter((e): e is Extract<ServerEvent, { type: 'notice' }> => e.type === 'notice' && e.message.includes(run.id));
  await waitFor(() => notices().length > 0);
  expect(notices()).toHaveLength(1);
  expect(notices()[0].message).toContain('"Customer questions"');
  expect(notices()[0].message).toContain('2 prompts');
  expect(await createRunStore(dir).readRun(run.id)).toMatchObject({ groupId: OLD_ID, groupName: 'Customer questions' });

  // the next start says nothing more about it
  await s.close();
  s = await startStack({ dir });
  await readJson(await s.api('/api/state'));
  expect((await readJson(await s.api('/api/status'))).notices.filter((x: { message: string }) => x.message.includes(run.id))).toEqual([]);
  expect(notices()).toEqual([]);
  expect(await createRunStore(dir).readRun(run.id)).toMatchObject({ groupId: OLD_ID, groupName: 'Customer questions' });
});

// parts 1 and 4 joined: 0.2.x sealed nothing, so an upgraded folder's calls count as come with it until trusted
it('upgrading: a prompt the user renamed keeps its name, and its run stays filed under it, until trusting brings its calls back', async () => {
  s = await startStack();
  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  const parcels = await record(PARCELS, ['Where is order 7?', 'Where is order 8?']);
  await api('PATCH', `/api/groups/${parcels.id}`, { name: 'Parcel lookup' });
  const run = await replay(parcels.id);
  const dir = s.dir;
  await s.close();
  s = undefined;
  // as 0.2.x left the folder: no seals, and a groups file it wrote
  const store = createStore(dir);
  for (const { recording } of (await store.loadAll()).calls) {
    const file = recordingPath(dir, recording.id);
    const { seal: _seal, ...unsealed } = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify(unsealed));
  }
  await store.writeGroupsFile({ ...(await store.readGroupsFile()), writtenBy: '0.2.3' });

  s = await startStack({ dir });
  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  const { body: before } = await api<GroupSummary[]>('GET', '/api/groups');
  expect(before.every((group) => group.fromRepository)).toBe(true);
  // the run is not moved to the prompt of the calls that wait to be trusted
  expect(await createRunStore(dir).readRun(run.id)).toMatchObject({ groupId: parcels.id, groupName: 'Parcel lookup' });
  expect(s.events.filter((e) => e.type === 'notice' && /named|holds no calls/.test(e.message))).toEqual([]);
  // the prompt of the calls waiting to be trusted says it was replayed, not "not replayed yet"
  const { body: waiting } = await api<{ rows: Array<{ groupId: string; strings: unknown[]; replayedBeforeTrust?: true }> }>('GET', '/api/board');
  expect(waiting.rows).toMatchObject([{ groupId: before[0].id, strings: [], replayedBeforeTrust: true }]);

  const { body: trust } = await api<{ recordings: number; refused: string | null }>('GET', '/api/trust');
  expect(trust).toEqual({ recordings: 2, refused: null });
  expect((await api('POST', '/api/trust', { recordings: 2 })).status).toBe(200);
  const { body: after } = await api<GroupSummary[]>('GET', '/api/groups');
  expect(after).toMatchObject([{ id: parcels.id, name: 'Parcel lookup', calls: 2 }]);
  expect((await api<ListedRun[]>('GET', '/api/runs')).body).toMatchObject([{ id: run.id, groupId: parcels.id, heldBy: parcels.id }]);
});
