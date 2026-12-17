import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs, { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRunStore } from '../../src/replay/runs.js';
import { recordingPath } from '../../src/store/paths.js';
import type { BoardRow, CallSummary, GroupSummary, ListedRun, RunFile, RunView } from '../../src/shared/types.js';
import { post, startStack, tmpDir, waitFor, type Stack } from '../helpers.js';

// Deleting a prompt's recordings promises that no copy of its text is left behind. The
// answers replayed for those calls quote it, so they go too, and a run left with nothing goes.

let s: Stack | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

const KEY = 'sk-session-delete-0123456789';
const SHOP = 'You answer questions from customers of a small shop.';
const SECRET = 'MRN 123-45-678';

async function api<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await s!.api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json()) as T };
}

async function record(questions: string[], total = questions.length): Promise<GroupSummary> {
  for (const question of questions) {
    const res = await post(
      `${s!.openaiUrl}/chat/completions`,
      { model: 'fake-small', messages: [{ role: 'system', content: SHOP }, { role: 'user', content: question }] },
      { authorization: 'Bearer app-key' },
    );
    expect(res.status).toBe(200);
  }
  return waitFor(async () => (await api<GroupSummary[]>('GET', '/api/groups')).body.find((g) => g.calls === total));
}

async function replay(groupId: string): Promise<RunFile> {
  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  const estimate = await api('POST', '/api/runs/estimate', { groupId, targets: [{ provider: 'openai', model: 'fake-small' }] });
  const { body: run } = await api<RunFile>('POST', '/api/runs', { confirm: estimate.body.confirm });
  await waitFor(() => s!.events.find((e) => e.type === 'run' && e.runId === run.id && e.status !== 'running'), 8000);
  return run;
}

/** Every file under .depthchart/runs, with its text. */
async function runFiles(): Promise<Array<{ name: string; text: string }>> {
  const root = join(s!.dir, '.depthchart/runs');
  if (!existsSync(root)) return [];
  const out = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) out.push({ name: entry.name, text: await readFile(join(entry.parentPath, entry.name), 'utf8') });
  }
  return out;
}

it("deleting a prompt's recordings removes their replayed answers and the run, and the prompt recorded again shows no old results", async () => {
  s = await startStack();
  const group = await record([`Where is my order? ${SECRET}`, 'Can I return shoes?']);
  const run = await replay(group.id);
  // the fake answers by quoting the question, as a model may
  expect((await runFiles()).some((file) => file.text.includes(SECRET))).toBe(true);

  expect((await api('DELETE', `/api/groups/${group.id}/calls`)).body).toEqual({ deleted: 2 });
  const left = await runFiles();
  expect(left.filter((file) => file.text.includes(SECRET) || file.text.includes(group.name))).toEqual([]);
  expect((await api<ListedRun[]>('GET', '/api/runs')).body).toEqual([]);
  expect((await api('GET', `/api/runs/${run.id}`)).status).toBe(404);

  // the same prompt again gets the same id: it must not inherit the old run
  const again = await record([`Where is my order? ${SECRET}`, 'Can I return shoes?']);
  expect(again.id).toBe(group.id);
  expect((await api<{ rows: BoardRow[] }>('GET', '/api/board')).body.rows).toMatchObject([{ groupId: group.id, strings: [] }]);
  expect((await api<ListedRun[]>('GET', '/api/runs')).body).toEqual([]);
});

it('a run that keeps other calls keeps only those, and its figures count only them', async () => {
  s = await startStack();
  const group = await record(['Where is order 7?', `Where is my order? ${SECRET}`, 'Can I return shoes?']);
  const calls = (await api<CallSummary[]>('GET', `/api/groups/${group.id}/calls`)).body;
  const kept = calls.find((call) => call.preview === 'Where is order 7?')!;
  await api('POST', `/api/calls/${kept.id}/keep`);
  const run = await replay(group.id);
  // the board has worked out the run's figures before the delete: they must not linger
  expect((await api<{ rows: BoardRow[] }>('GET', '/api/board')).body.rows[0].strings[0]).toMatchObject({ runId: run.id, total: 3 });

  expect((await api('DELETE', `/api/groups/${group.id}/calls`)).body).toEqual({ deleted: 2 });
  const [listed] = (await api<ListedRun[]>('GET', '/api/runs')).body;
  // `sent` counts the requests behind the answers it keeps
  expect(listed).toMatchObject({ id: run.id, callIds: [kept.id], heldBy: group.id, counts: { total: 1, ok: 1, error: 0, cannotReplay: 0, cancelled: 0, sent: 1 } });
  const files = await runFiles();
  expect(files.map((file) => file.name).sort()).toEqual([`${kept.id}.openai-fake-small.json`, 'run.json']);
  expect(files.filter((file) => file.text.includes(SECRET))).toEqual([]);
  const view = (await api<RunView>('GET', `/api/runs/${run.id}`)).body;
  expect(view.rows.map((row) => row.callId)).toEqual([kept.id]);
  expect((await api<{ rows: BoardRow[] }>('GET', '/api/board')).body.rows[0].strings[0]).toMatchObject({ runId: run.id, total: 1 });
});

it('deleting every recording removes the runs of the calls it deletes', async () => {
  s = await startStack();
  const group = await record([`Where is my order? ${SECRET}`]);
  await replay(group.id);
  expect((await api('DELETE', '/api/calls')).body).toEqual({ deleted: 1 });
  expect(await runFiles()).toEqual([]);
});

it('never deletes through a runs folder that is a symbolic link', async () => {
  const dir = await tmpDir();
  const elsewhere = await tmpDir();
  const callId = '20261217T090000000Z-00000001';
  const outside = join(elsewhere, '20261217T090000000Z-0000000a');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, `${callId}.openai-fake-small.json`), '{}');
  await mkdir(join(dir, '.depthchart'), { recursive: true });
  await symlink(elsewhere, join(dir, '.depthchart/runs'));
  expect(await createRunStore(dir).removeCalls([callId])).toEqual({ changed: [], failed: 0 });
  expect(existsSync(join(outside, `${callId}.openai-fake-small.json`))).toBe(true);
});

// ---- a replay still going would write its answers, and its run.json, after the delete

/** A run of these calls, as the process carrying it out writes it when it starts. */
function runningRun(id: string, callIds: string[], pid: number, status: RunFile['status'] = 'running'): RunFile {
  return {
    version: 1,
    id,
    createdAt: new Date().toISOString(),
    groupId: 'g-0000000000',
    groupName: 'shop',
    callIds,
    targets: [{ id: 'openai-fake-small', provider: 'openai', model: 'fake-small' }],
    status,
    pid,
    counts: { total: callIds.length, ok: 0, error: 0, cancelled: 0, cannotReplay: 0 },
  };
}

it('will not delete recordings while a replay of them is still running, here or from the command line', async () => {
  s = await startStack();
  const group = await record(['Where is order 7?', 'Can I return shoes?']);
  const [one, two] = (await api<CallSummary[]>('GET', `/api/groups/${group.id}/calls`)).body;
  const runs = createRunStore(s.dir);
  const refused = { status: 409, body: { error: 'A replay of these calls is still running. Stop it first, then delete.' } };

  // a run of this server
  await runs.writeRun(runningRun('20261217T090000000Z-0000000a', [one.id], process.pid));
  expect(await api('DELETE', `/api/groups/${group.id}/calls`)).toEqual(refused);
  expect(await api('DELETE', '/api/calls')).toEqual(refused);
  expect((await api<CallSummary[]>('GET', `/api/groups/${group.id}/calls`)).body).toHaveLength(2);
  await runs.writeRun(runningRun('20261217T090000000Z-0000000a', [one.id], process.pid, 'done'));

  // a replay from the command line, in a process that is still alive
  const replayer = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    await runs.writeRun(runningRun('20261217T090000000Z-0000000b', [two.id], replayer.pid!));
    expect(await api('DELETE', `/api/groups/${group.id}/calls`)).toEqual(refused);
  } finally {
    replayer.kill();
  }
  await new Promise((resolve) => replayer.once('exit', resolve));
  // its process is gone, so that run will never finish: the delete goes ahead
  expect((await api('DELETE', `/api/groups/${group.id}/calls`)).body).toEqual({ deleted: 2 });
});

it('when a recording cannot be deleted, the ones deleted before it still lose their replayed answers', async () => {
  s = await startStack();
  const OTHER = 'MRN 999-99-999';
  const group = await record([`Where is my order? ${SECRET}`, `Can I return shoes? ${OTHER}`]);
  await replay(group.id);
  // The calls go in the order they are listed, newest id first; two recorded within one
  // millisecond can be listed either way. The first goes; the next file refuses to go.
  const [first, second] = (await api<CallSummary[]>('GET', `/api/groups/${group.id}/calls`)).body;
  const textOf = (call: CallSummary) => (call.preview.includes(OTHER) ? OTHER : SECRET);
  const unlink = fs.unlink.bind(fs);
  let unlinks = 0;
  const refuse = vi.spyOn(fs, 'unlink').mockImplementation(async (path) => {
    unlinks += 1;
    if (unlinks === 2) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return unlink(path);
  });
  let res;
  try {
    res = await api('DELETE', `/api/groups/${group.id}/calls`);
  } finally {
    refuse.mockRestore();
  }
  expect(res).toEqual({ status: 500, body: { error: 'Only 1 of the 2 recordings could be deleted. Its replayed answers were removed too; the other is still there.' } });
  const files = await runFiles();
  expect(files.filter((file) => file.text.includes(textOf(first)))).toEqual([]);
  expect(files.some((file) => file.text.includes(textOf(second)))).toBe(true);
  expect((await api<CallSummary[]>('GET', `/api/groups/${group.id}/calls`)).body.map((call) => call.preview)).toEqual([second.preview]);
});

it('a run left with calls no prompt holds does not keep the deleted prompt’s name', async () => {
  s = await startStack();
  const dir = s.dir;
  const group = await record(['Where is order 7?', 'Can I return shoes?']);
  const run = await replay(group.id);
  const calls = (await api<CallSummary[]>('GET', `/api/groups/${group.id}/calls`)).body;
  const byHand = calls.find((call) => call.preview === 'Where is order 7?')!;
  const viaApp = calls.find((call) => call.preview === 'Can I return shoes?')!;
  // one recording deleted by hand, then a restart: no prompt holds that call any more
  await rm(recordingPath(dir, byHand.id));
  await s.close();
  s = await startStack({ dir });
  expect((await api('DELETE', `/api/groups/${group.id}/calls`)).body).toEqual({ deleted: 1 });
  const [listed] = (await api<ListedRun[]>('GET', '/api/runs')).body;
  expect(listed).toMatchObject({ id: run.id, callIds: [byHand.id], groupName: 'Deleted prompt', heldBy: null });
  expect((await runFiles()).filter((file) => file.text.includes(group.name) || file.name.startsWith(viaApp.id))).toEqual([]);

  // the prompt recorded again gets its old id back: the run, filed under no prompt, stays apart
  const again = await record(['Can I return shoes?']);
  expect(again.id).toBe(group.id);
  expect((await api<ListedRun[]>('GET', '/api/runs')).body).toMatchObject([{ id: run.id, groupId: '', heldBy: null }]);
  expect((await api<{ rows: BoardRow[] }>('GET', '/api/board')).body.rows).toMatchObject([{ groupId: group.id, strings: [] }]);
});

it('deletes recordings that a running replay does not name', async () => {
  s = await startStack();
  const group = await record(['Where is order 7?']);
  await createRunStore(s.dir).writeRun(runningRun('20261217T090000000Z-0000000c', ['20261217T080000000Z-00000001'], process.pid));
  expect((await api('DELETE', `/api/groups/${group.id}/calls`)).body).toEqual({ deleted: 1 });
});
