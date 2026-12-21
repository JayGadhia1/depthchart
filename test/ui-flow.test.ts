import { rm } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { CallSummary, Estimate, GroupSummary, KeySources, RunEvent, RunFile, RunView } from '../src/shared/types.js';
import { recordingPath } from '../src/store/paths.js';
import { diffWords } from '../ui/src/diff.js';
import { callIdsFor, keysToAsk, readiness, selectionKey, type Selection } from '../ui/src/replay.js';
import { columnsOf, deletedNote, progressOf, rowsOf, summaryRows } from '../ui/src/run.js';
import { post, startStack, waitFor, type Stack } from './helpers.js';

// The page helpers fed with what the server really sends, through the fake provider only.

const KEY = 'sk-session-ui-flow-0123456789';

let s: Stack;
beforeEach(async () => {
  s = await startStack();
});
afterEach(async () => {
  await s.close();
});

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await s.api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  expect(res.status, `${method} ${path}`).toBeLessThan(300);
  return (await res.json()) as T;
}

it('takes a prompt from estimate to a run on screen, then shows its recordings as deleted', async () => {
  for (const question of ['Where is order 7?', 'Can I return shoes?', 'Do you ship abroad?']) {
    const res = await post(
      `${s.openaiUrl}/chat/completions`,
      { model: 'fake-small', messages: [{ role: 'system', content: 'You answer questions from customers of a small shop.' }, { role: 'user', content: question }] },
      { authorization: 'Bearer app-key' },
    );
    expect(res.status).toBe(200);
  }
  const group = await waitFor(async () => (await call<GroupSummary[]>('GET', '/api/groups')).find((g) => g.calls === 3));
  const calls = await call<CallSummary[]>('GET', `/api/groups/${group.id}/calls`);

  // the panel: one model, all calls, no key yet
  const selection: Selection = { targets: [{ provider: 'openai', model: 'fake-other' }], calls: 'all', cap: null };
  let keys = await call<KeySources>('GET', '/api/keys');
  expect(keysToAsk(selection.targets, keys)).toEqual(['openai']);
  const estimate = await call<Estimate>('POST', '/api/runs/estimate', {
    groupId: group.id,
    callIds: callIdsFor(calls, selection.calls),
    targets: selection.targets,
  });
  expect(estimate).toMatchObject({ requests: 3, overCap: false, missingKeys: ['openai'] });
  const key = selectionKey(selection);
  expect(readiness({ estimate, estimateKey: key, key, keys, starting: false })).toEqual({
    ready: false,
    blockers: ['Save an API key for OpenAI first.'],
  });

  // the key is saved, and Run becomes available for the same estimate
  await call('POST', '/api/keys', { provider: 'openai', key: KEY });
  keys = await call<KeySources>('GET', '/api/keys');
  expect(keys.openai).toBe('session');
  expect(readiness({ estimate, estimateKey: key, key, keys, starting: false })).toEqual({ ready: true, blockers: [] });

  const run = await call<RunFile>('POST', '/api/runs', { confirm: estimate.confirm });
  const end = await waitFor(
    () => s.events.find((e): e is RunEvent => e.type === 'run' && e.runId === run.id && e.status !== 'running'),
    8000,
  );
  expect(end).toMatchObject({ status: 'done', done: 3, total: 3 });

  const view = await call<RunView>('GET', `/api/runs/${run.id}`);
  expect(progressOf(view.run, end, 3)).toEqual({ status: 'done', done: 3, total: 3 });
  const columns = columnsOf(view);
  expect(columns.map((column) => [column.starter, column.model, column.provider])).toEqual([
    [true, 'fake-small', null],
    [false, 'fake-other', 'OpenAI'],
  ]);
  // no price for the fake models
  const [cost, , same] = summaryRows(view);
  expect(cost.cells[1]).toMatchObject({ text: '–', title: 'no price known; add one in depthchart/prices.json' });
  expect(same.cells[1].text).toBe('0 of 3');
  expect(deletedNote(view)).toBeNull();

  const rows = rowsOf(view, 'done');
  expect(rows.map((row) => row.label).sort()).toEqual(['Can I return shoes?', 'Do you ship abroad?', 'Where is order 7?']);
  for (const row of rows) expect(row.cells.map((cell) => cell.label)).toEqual(['differs']);
  const first = view.rows[0];
  const parts = diffWords(first.baseline!.text, first.results[0].answer!.text);
  // "fake-small" splits at its hyphen, so only the part that changed is marked
  expect(parts.filter((p) => p.kind !== 'same').map((p) => [p.kind, p.text.trim()])).toEqual([
    ['removed', 'small'],
    ['added', 'other'],
  ]);

  // the recording files are deleted by hand; the run and its answers stay (Delete recordings
  // in the app removes the run's answers too: test/server/delete-runs.test.ts)
  for (const { id } of calls) await rm(recordingPath(s.dir, id));
  const after = await call<RunView>('GET', `/api/runs/${run.id}`);
  expect(columnsOf(after)[0]).toMatchObject({ model: 'Recorded model' });
  expect(deletedNote(after)).toBe('The recordings were deleted after this run, so the recorded answers are not shown.');
  expect(rowsOf(after, 'done').map((row) => [row.label, row.recorded, row.cells[0].label])).toEqual([
    ['Recording deleted after the run', 'deleted', 'differs'],
    ['Recording deleted after the run', 'deleted', 'differs'],
    ['Recording deleted after the run', 'deleted', 'differs'],
  ]);
});
