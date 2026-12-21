import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RunEvent, RunFile, RunView } from '../src/shared/types.js';
import { argumentsText } from '../ui/src/conversation.js';
import {
  cellText,
  cellTitle,
  columnsOf,
  createRefetcher,
  deletedNote,
  endNote,
  fastModeNote,
  filterCounts,
  missingAnswerText,
  moveCell,
  progressOf,
  rowMatches,
  rowsOf,
  summaryRows,
  answersText,
  verdictOf,
  withRunEvent,
  type RowResult,
} from '../ui/src/run.js';

const target = (provider: 'openai' | 'anthropic' | 'google', model: string) => ({ id: `${provider}-${model}`, provider, model });
const TERSE = target('openai', 'fake-terse');
const WORDY = target('google', 'fake-wordy');

function runFile(over: Partial<RunFile> = {}): RunFile {
  return {
    version: 1,
    id: 'r1',
    createdAt: '2026-12-16T12:00:00.000Z',
    groupId: 'g1',
    groupName: 'Support answer',
    callIds: ['c1', 'c2'],
    targets: [TERSE, WORDY],
    status: 'done',
    counts: { total: 4, ok: 3, error: 1, cannotReplay: 0, cancelled: 0 },
    ...over,
  };
}

const ok = (targetId: string, over: Partial<RowResult> = {}): RowResult => ({
  targetId,
  status: 'ok',
  answer: { text: 'Hello there.', toolCalls: [], finish: 'stop' },
  change: { score: 0, flags: [] },
  costUsd: 0.0001,
  estimated: false,
  totalMs: 800,
  notCarriedOver: [],
  libraryWarnings: [],
  ...over,
});

function view(over: Partial<RunView> = {}): RunView {
  return {
    run: runFile(),
    baseline: { model: 'fake-model', provider: 'openai', calls: 2, ok: 2, costUsd: 0.001, costPer1000: 0.5, medianMs: 1200, p95Ms: 3100, estimated: false, price: null, fastMode: 0 },
    targets: [
      { target: TERSE, ok: 2, same: 1, differs: 0, flagged: 1, notMeasured: 0, failed: 0, cannotReplay: 0, costUsd: 0.0002, costPer1000: 0.1, medianMs: 800, p95Ms: 900, estimated: false, price: { source: 'override', asOf: '2026-12-01' }, firstError: null, medianChange: null, changeRange: null },
      { target: WORDY, ok: 1, same: 0, differs: 1, flagged: 0, notMeasured: 0, failed: 1, cannotReplay: 0, costUsd: null, costPer1000: null, medianMs: 2400, p95Ms: 6000, estimated: false, price: null, firstError: null, medianChange: 0.2, changeRange: { low: 0.2, high: 0.2 } },
    ],
    compare: { chosen: null, mode: 'whole', choices: [] },
    rows: [
      {
        callId: 'c2',
        preview: 'Where is my order?',
        recordedAt: '2026-12-16T11:00:00.000Z',
        baseline: { text: 'Your order ships today.', toolCalls: [], finish: 'stop' },
        results: [
          ok(TERSE.id, { change: { score: 0.4, flags: ['much-shorter'] } }),
          {
            targetId: WORDY.id, status: 'error', reason: 'the provider answered 500', answer: null, change: { score: 1, flags: ['failed'] }, costUsd: null, estimated: false,
            totalMs: 300, notCarriedOver: [], libraryWarnings: [],
          },
        ],
      },
      {
        callId: 'c1',
        preview: '',
        recordedAt: '',
        baseline: null,
        results: [ok(TERSE.id), ok(WORDY.id, { change: { score: 0.2, flags: [] }, costUsd: null })],
      },
    ],
    ...over,
  };
}

// ---- verdicts

it('says same only for an answer with no change and no flag, and flagged, not differs, for one with a flag', () => {
  expect(verdictOf(ok('t'), 'done')).toEqual({ tone: 'same', label: 'same', flags: [] });
  expect(verdictOf(ok('t', { change: { score: 0.3, flags: [] } }), 'done')).toEqual({ tone: 'differs', label: 'differs', flags: [], share: 0.3 });
  // the cell's word is the column head's bucket: a flagged answer is counted as flagged only
  expect(verdictOf(ok('t', { change: { score: 0, flags: ['extra-keys'] } }), 'done')).toEqual({
    tone: 'flagged',
    label: 'flagged',
    flags: ['extra keys'],
  });
});

it('says why an answer failed or was not replayed, and does not repeat "failed" as a flag', () => {
  expect(
    verdictOf({ ...ok('t'), status: 'error', reason: 'timed out', answer: null, change: { score: 1, flags: ['failed'] } }, 'done'),
  ).toEqual({ tone: 'failed', label: 'failed', flags: [], reason: 'timed out' });
  expect(
    verdictOf({ ...ok('t'), status: 'cannot-replay', reason: 'the response was streamed and could not be assembled', answer: null, change: null }, 'done'),
  ).toEqual({ tone: 'neutral', label: 'not replayed', flags: [], reason: 'the response was streamed and could not be assembled' });
});

it('says when a change could not be measured', () => {
  expect(verdictOf(ok('t', { change: null, reason: 'the recorded answer could not be read' }), 'done')).toEqual({
    tone: 'neutral',
    label: 'not measured',
    flags: [],
    reason: 'the recorded answer could not be read',
  });
});

it('says what became of an answer the run has not written', () => {
  expect(verdictOf(undefined, 'running').label).toBe('waiting');
  // a cancelled run's missing answer may have been sent and not kept: it is not called "not sent"
  expect(verdictOf(undefined, 'cancelled').label).toBe('cancelled');
  expect(verdictOf(undefined, 'failed').label).toBe('not saved');
  expect(verdictOf(undefined, 'done').label).toBe('no answer');
  expect(missingAnswerText('running')).toBe('Waiting for this answer.');
  expect(missingAnswerText('cancelled')).toBe('Cancelled before this answer came back.');
  expect(missingAnswerText('failed')).toBe('Not saved: the run stopped first.');
  expect(missingAnswerText('done')).toBe('No answer was saved for this call.');
});

// ---- the chart

it('puts the recorded model first as the starter, then each model replayed on, in the run’s order', () => {
  const columns = columnsOf(view());
  expect(columns.map((c) => [c.model, c.starter, c.again, c.target])).toEqual([
    ['fake-model', true, false, null],
    ['fake-terse', false, false, 0],
    ['fake-wordy', false, false, 1],
  ]);
  // a header cut short keeps its whole id in its title, and says what the column is
  expect(columns[0]).toMatchObject({ provider: null, named: false, title: 'fake-model, recorded from your app' });
  expect(columns[1]).toMatchObject({ provider: 'OpenAI', named: false, title: 'fake-terse on OpenAI' });
  expect(columns[2]).toMatchObject({ provider: 'Google', title: 'fake-wordy on Google' });
});

it('puts the starter replayed on itself second, as "again", and keeps the cells in the columns’ order', () => {
  const v = view();
  const again = { id: 'openai-fake-model', provider: 'openai' as const, model: 'fake-model' };
  v.targets = [...v.targets, { ...v.targets[0], target: again, same: 2, flagged: 0 }];
  v.rows[0].results.push(ok(again.id, { change: { score: 0.12, flags: [] } }));
  const columns = columnsOf(v);
  expect(columns.map((c) => [c.model, c.again, c.target])).toEqual([
    ['fake-model', false, null],
    ['fake-model', true, 2],
    ['fake-terse', false, 0],
    ['fake-wordy', false, 1],
  ]);
  expect(columns[1]).toMatchObject({ named: false, title: 'fake-model replayed: the starter’s own variation' });
  const [row] = rowsOf(v, 'done');
  expect(row.cells.map((cell) => cell.label)).toEqual(['differs', 'flagged', 'failed']);
  // the same id on another provider is another model, named by its provider
  v.targets.push({ ...v.targets[0], target: { id: 'google-fake-model', provider: 'google', model: 'fake-model' } });
  expect(columnsOf(v).map((c) => [c.again, c.named])).toEqual([[false, false], [true, false], [false, false], [false, false], [false, true]]);
});

it('names a model’s provider where its id is another model’s too', () => {
  const v = view();
  expect(columnsOf(v).map((c) => c.named)).toEqual([false, false, false]);
  const twin = { id: 'google-fake-terse', provider: 'google' as const, model: 'fake-terse' };
  v.targets = [v.targets[0], { ...v.targets[1], target: twin }];
  expect(columnsOf(v).map((c) => c.named)).toEqual([false, true, true]);
});

it('sums the grid up in labelled rows, one figure per cell with its change from the starter, and p95 in the time’s title', () => {
  const rows = summaryRows(view());
  expect(rows.map((row) => row.label)).toEqual(['Cost per 1,000 calls', 'Median time', 'Same', 'Words changed']);
  const [cost, time, same, words] = rows;
  expect(cost.cells).toEqual([
    { text: '$0.50', delta: null, title: 'no price known; add one in depthchart/prices.json' },
    { text: '$0.10', delta: { text: '−80%', tone: 'good' }, title: 'your price from depthchart/prices.json, 2026-12-01' },
    // no price: a dash, once per cell, and why in its title
    { text: '–', delta: null, title: 'no price known; add one in depthchart/prices.json', quiet: true },
  ]);
  expect(time.cells).toEqual([
    { text: '1.20 s', delta: null, title: 'p95 3.10 s' },
    { text: '0.80 s', delta: { text: '−33%', tone: 'good' }, title: 'p95 0.90 s' },
    { text: '2.40 s', delta: { text: '+100%', tone: 'bad' }, title: 'p95 6.00 s' },
  ]);
  expect(same.cells).toEqual([
    { text: 'recorded, 2 calls', delta: null, quiet: true },
    { text: '1 of 2', delta: null },
    { text: '0 of 2', delta: null },
  ]);
  expect(words).toEqual({
    label: 'Words changed',
    title: 'Median share of words removed or added, in the answers that differ',
    cells: [
      { text: '', delta: null },
      { text: '', delta: null },
      { text: '20%', delta: null, title: '20% in each answer that differs' },
    ],
  });
  // nothing differs: no such row
  const v = view();
  v.targets = v.targets.map((t) => ({ ...t, medianChange: null, changeRange: null }));
  expect(summaryRows(v).map((row) => row.label)).toEqual(['Cost per 1,000 calls', 'Median time', 'Same']);
});

it('says in the summary why answers failed on each model, as the command line does under its chart, and when nothing more was sent to it (0.3.0)', () => {
  const v = view();
  v.targets[1].firstError = { reason: 'Incorrect API key provided: Bearer [key].', httpStatus: 401, stopped: true };
  const rows = summaryRows(v);
  expect(rows.map((row) => row.label)).toEqual(['Cost per 1,000 calls', 'Median time', 'Same', 'Words changed', 'First error', 'After it']);
  const [first, after] = rows.slice(-2);
  expect(first.cells).toEqual([
    { text: '', delta: null },
    { text: '', delta: null },
    {
      text: '401 Incorrect API key provided: Bearer [key]',
      delta: null,
      title: 'First error: 401 Incorrect API key provided: Bearer [key]. Nothing more was sent to this model after it.',
    },
  ]);
  expect(after.cells).toEqual([
    { text: '', delta: null },
    { text: '', delta: null },
    { text: 'nothing more was sent', delta: null, title: 'Nothing more was sent to this model after it.', quiet: true },
  ]);
  // a failure with no status from the provider, after which the run went on sending: no second row
  v.targets[1].firstError = { reason: 'network error: other side closed', httpStatus: null, stopped: false };
  const again = summaryRows(v);
  expect(again.map((row) => row.label)).not.toContain('After it');
  expect(again.at(-1)!.cells[2]).toEqual({ text: 'network error: other side closed', delta: null, title: 'First error: network error: other side closed.' });
});

it('says how many answers failed and, while the run goes, how many requests were sent (0.3.0)', () => {
  const going = runFile({ status: 'running', counts: { total: 10, ok: 2, error: 1, cannotReplay: 0, cancelled: 0, sent: 5 } });
  expect(answersText(going, progressOf(going, undefined))).toBe('3 of 10 answers, 1 failed · 5 sent');
  // the event is newer than the file: its progress counts, the file's failures and requests stand
  expect(answersText(going, progressOf(going, { type: 'run', runId: 'r1', done: 4, total: 10, status: 'running' }))).toBe('4 of 10 answers, 1 failed · 5 sent');
  const none = runFile({ status: 'running', counts: { total: 10, ok: 0, error: 0, cannotReplay: 0, cancelled: 0, sent: 3 } });
  expect(answersText(none, progressOf(none, undefined))).toBe('0 of 10 answers · 3 sent');
  // finished: what was answered and what failed; a run from before 0.3.0 has no count of requests
  const done = runFile({ counts: { total: 4, ok: 3, error: 1, cannotReplay: 0, cancelled: 0, sent: 6 } });
  expect(answersText(done, progressOf(done, undefined))).toBe('4 of 4 answers, 1 failed');
  const older = runFile({ status: 'running', counts: { total: 4, ok: 1, error: 0, cannotReplay: 0, cancelled: 0 } });
  expect(answersText(older, progressOf(older, undefined))).toBe('1 of 4 answers');
});

it('says in the summary when the starter’s figures leave out recorded calls that failed, and where its price came from', () => {
  const v = view();
  v.baseline.price = { source: 'bundled', asOf: '2026-11-03' };
  v.baseline = { ...v.baseline, calls: 4, ok: 3 };
  const [cost, , same] = summaryRows(v);
  expect(cost.cells[0].title).toBe('bundled price, checked 2026-11-03');
  expect(same.cells[0]).toEqual({ text: '3 of 4 calls succeeded', delta: null, quiet: true });
});

it('marks a cost built on estimated token counts with ~, the starter’s and each model’s, and says which carry one', () => {
  const v = view();
  v.baseline.estimated = true;
  v.targets[0].estimated = true;
  const [cost] = summaryRows(v);
  expect(cost.cells.map((cell) => cell.text)).toEqual(['~$0.50', '~$0.10', '–']);
  // the difference rests on estimated counts: it says so in its title, not with a ~ before its sign
  expect(cost.cells[1].delta).toEqual({ text: '−80%', tone: 'good', estimated: true });
  expect(columnsOf(v).map((c) => c.estimated)).toEqual([true, true, false]);
  // an unknown cost is unknown, estimated or not, and carries no ~
  v.targets[1].estimated = true;
  expect(columnsOf(v)[2].estimated).toBe(false);
});

it('writes how much an answer that differs changed in its cell, and what it is a share of in its title', () => {
  const differs = verdictOf(ok('t', { change: { score: 0.123, flags: [] } }), 'done');
  expect(differs).toEqual({ tone: 'differs', label: 'differs', flags: [], share: 0.123 });
  expect(cellText(differs)).toBe('differs 12%');
  expect(cellTitle(differs)).toBe('differs: 12% of the words removed or added');
  expect(cellTitle(differs, 'first-line')).toBe('differs: 12% of the first line’s words removed or added');
  expect(cellTitle(differs, 'json')).toBe('differs: 12% of the JSON fields differ');
  const same = verdictOf(ok('t'), 'done');
  expect(cellTitle(same, 'first-line')).toBe('same on the first line');
  expect(cellTitle(same)).toBe('same');
});

it('titles a cell with its reason, unless its words already give it', () => {
  expect(cellTitle({ tone: 'failed', label: 'failed', flags: [], reason: 'rate limited' })).toBe('failed, rate limited');
  expect(cellTitle({ tone: 'neutral', label: 'not measured', flags: [], reason: 'the recorded answer could not be read' })).toBe(
    'not measured: the recorded answer could not be read',
  );
  expect(cellTitle({ tone: 'same', label: 'same', flags: [] })).toBe('same');
});

it('says when recordings were deleted after the run, or when none is left', () => {
  const v = view();
  expect(deletedNote(v)).toBeNull();
  v.baseline.calls = 1;
  expect(deletedNote(v)).toBe('1 of 2 recordings was deleted after this run, so its recorded answer is not shown.');
  v.run.callIds = ['c1', 'c2', 'c3'];
  expect(deletedNote(v)).toBe('2 of 3 recordings were deleted after this run, so their recorded answers are not shown.');
  v.baseline = { model: null, provider: null, calls: 0, ok: 0, costUsd: null, costPer1000: null, medianMs: null, p95Ms: null, estimated: false, price: null, fastMode: 0 };
  expect(deletedNote(v)).toBe('The recordings were deleted after this run, so the recorded answers are not shown.');
  expect(columnsOf(v)[0]).toMatchObject({ model: 'Recorded model' });
  expect(summaryRows(v)[1].cells[0]).toEqual({ text: '–', delta: null });
});

it('says when the recorded times are from calls in fast mode, which a replay never asks for', () => {
  const v = view();
  expect(fastModeNote(v)).toBeNull();
  v.baseline.fastMode = 2;
  expect(fastModeNote(v)).toBe('The recorded calls ran in fast mode, at fast-mode prices, and a replay runs at standard speed, so their times and costs do not compare like for like.');
  v.baseline.fastMode = 1;
  expect(fastModeNote(v)).toBe('1 of 2 recorded calls ran in fast mode, at fast-mode prices, and a replay runs at standard speed, so the recorded times and costs do not compare like for like.');
  v.baseline = { ...v.baseline, ok: 2000, fastMode: 1500 };
  expect(fastModeNote(v)).toMatch(/^1,500 of 2,000 recorded calls ran in fast mode/);
  v.baseline = { ...v.baseline, ok: 1, fastMode: 1 };
  expect(fastModeNote(v)).toBe('The recorded call ran in fast mode, at fast-mode prices, and a replay runs at standard speed, so its time and cost do not compare like for like.');
  // a cost not known (no fast-mode price for the model, say): only the times are said not to compare
  v.baseline = { ...v.baseline, costUsd: null, costPer1000: null };
  expect(fastModeNote(v)).toBe('The recorded call ran in fast mode and a replay runs at standard speed, so its time does not compare like for like.');
  v.baseline = { ...v.baseline, ok: 4, fastMode: 2 };
  expect(fastModeNote(v)).toBe('2 of 4 recorded calls ran in fast mode and a replay runs at standard speed, so the recorded times do not compare like for like.');
});

// ---- the grid: filters and moving between cells

it('counts and filters the rows the tabs offer', () => {
  const rows = rowsOf(view(), 'done');
  expect(filterCounts(rows)).toEqual({ all: 2, differs: 1, flagged: 1, failed: 1, notMeasured: 0 });
  expect(rows.filter((row) => rowMatches(row, 'all')).map((r) => r.callId)).toEqual(['c2', 'c1']);
  expect(rows.filter((row) => rowMatches(row, 'differs')).map((r) => r.callId)).toEqual(['c1']);
  expect(rows.filter((row) => rowMatches(row, 'flagged')).map((r) => r.callId)).toEqual(['c2']);
  expect(rows.filter((row) => rowMatches(row, 'failed')).map((r) => r.callId)).toEqual(['c2']);

  const v = view();
  v.rows[1].results[1] = ok(WORDY.id, { change: null, reason: 'the recorded answer could not be read' });
  const unmeasured = rowsOf(v, 'done');
  expect(filterCounts(unmeasured).notMeasured).toBe(1);
  expect(unmeasured.filter((row) => rowMatches(row, 'notMeasured')).map((r) => r.callId)).toEqual(['c1']);
});

it('writes a cell as its word, then its flags or why it failed', () => {
  expect(cellText({ tone: 'flagged', label: 'flagged', flags: ['much shorter', 'invalid JSON'] })).toBe('flagged, much shorter, invalid JSON');
  expect(cellText({ tone: 'failed', label: 'failed', flags: [], reason: 'rate limited' })).toBe('failed, rate limited');
  expect(cellText({ tone: 'same', label: 'same', flags: [] })).toBe('same');
  expect(cellText({ tone: 'neutral', label: 'not measured', flags: [], reason: 'the recorded answer could not be read' })).toBe('not measured');
});

it('moves the selected cell with the arrow keys, and stays inside the grid', () => {
  const size = { rows: 3, cols: 2 };
  expect(moveCell({ row: 0, col: 0 }, 'ArrowDown', size)).toEqual({ row: 1, col: 0 });
  expect(moveCell({ row: 1, col: 0 }, 'ArrowRight', size)).toEqual({ row: 1, col: 1 });
  expect(moveCell({ row: 1, col: 1 }, 'ArrowRight', size)).toEqual({ row: 1, col: 1 });
  expect(moveCell({ row: 0, col: 1 }, 'ArrowUp', size)).toEqual({ row: 0, col: 1 });
  expect(moveCell({ row: 2, col: 0 }, 'ArrowDown', size)).toEqual({ row: 2, col: 0 });
  expect(moveCell({ row: 1, col: 1 }, 'Home', size)).toEqual({ row: 1, col: 0 });
  expect(moveCell({ row: 1, col: 0 }, 'End', size)).toEqual({ row: 1, col: 1 });
  expect(moveCell({ row: 1, col: 0 }, 'a', size)).toBeNull();
});

it('gives each row a cell per model in chart order, with the recorded answer described', () => {
  const rows = rowsOf(view(), 'done');
  expect(rows.map((r) => r.callId)).toEqual(['c2', 'c1']);
  expect(rows[0]).toMatchObject({ label: 'Where is my order?', deleted: false, recorded: '4 words' });
  expect(rows[0].cells.map((c) => [c.label, c.flags])).toEqual([
    ['flagged', ['much shorter']],
    ['failed', []],
  ]);
  expect(rows[1]).toMatchObject({ label: 'Recording deleted after the run', deleted: true, recorded: 'deleted' });
  expect(rows[1].cells.map((c) => c.label)).toEqual(['same', 'differs']);
});

it('describes a recorded tool call by its name, and a missing answer by why', () => {
  const v = view();
  v.rows[0].baseline = { text: '', toolCalls: [{ name: 'lookup_order', arguments: {} }], finish: 'tool' };
  v.rows[1].recordedAt = '2026-12-16T10:00:00.000Z';
  v.rows[1].preview = 'Hi';
  v.rows[0].results = [v.rows[0].results[0]];
  const rows = rowsOf(v, 'cancelled');
  expect(rows[0].recorded).toBe('calls lookup_order');
  expect(rows[0].cells[1].label).toBe('cancelled');
  expect(rows[1]).toMatchObject({ deleted: false, recorded: 'not readable' });
});

// ---- progress

const event = (over: Partial<RunEvent> = {}): RunEvent => ({ type: 'run', runId: 'r1', done: 3, total: 10, status: 'running', ...over });

it('takes a running run’s progress from its events and its answers so far', () => {
  const running = runFile({ status: 'running', counts: { total: 10, ok: 0, error: 0, cannotReplay: 0, cancelled: 0 } });
  expect(progressOf(running, undefined)).toEqual({ status: 'running', done: 0, total: 10 });
  expect(progressOf(running, event())).toEqual({ status: 'running', done: 3, total: 10 });
  // answers already on screen count too: a replay from the command line sends no events here
  expect(progressOf(running, undefined, 5)).toEqual({ status: 'running', done: 5, total: 10 });
  // the end arrived as an event before the run was fetched again
  expect(progressOf(running, event({ status: 'cancelled', done: 4 }))).toEqual({ status: 'cancelled', done: 4, total: 10 });
});

it('trusts a finished run’s own counts over any event', () => {
  const ended = runFile({ status: 'cancelled', counts: { total: 10, ok: 3, error: 1, cannotReplay: 1, cancelled: 5 } });
  expect(progressOf(ended, event({ done: 2 }))).toEqual({ status: 'cancelled', done: 5, total: 10 });
});

it('explains a run that was cancelled or stopped, and says nothing about one that is fine', () => {
  expect(endNote({ status: 'running', done: 3, total: 10 })).toBeNull();
  expect(endNote({ status: 'done', done: 10, total: 10 })).toBeNull();
  expect(endNote({ status: 'cancelled', done: 3, total: 10, inFlight: 0 })).toEqual({
    level: 'info',
    text: 'This run was cancelled. 3 of 10 answers were finished; the other 7 were never sent.',
  });
  expect(endNote({ status: 'failed', done: 3, total: 10 })).toEqual({
    level: 'error',
    text: 'This run stopped before it finished: Depth Chart was stopped, or could not save its answers. The 3 of 10 answers it saved are shown below.',
  });
});

it('says how many requests were on their way when a run stopped: sent, perhaps billed, and their answers not kept', () => {
  expect(endNote({ status: 'cancelled', done: 8, total: 30, inFlight: 4 })?.text).toBe(
    'This run was cancelled. 8 of 30 answers were finished; 4 requests had been sent and may be billed, but their answers were not kept; the other 18 were never sent.',
  );
  expect(endNote({ status: 'cancelled', done: 8, total: 30, inFlight: 1 })?.text).toBe(
    'This run was cancelled. 8 of 30 answers were finished; 1 request had been sent and may be billed, but its answer was not kept; the other 21 were never sent.',
  );
  expect(endNote({ status: 'cancelled', done: 8, total: 10, inFlight: 2 })?.text).toBe(
    'This run was cancelled. 8 of 10 answers were finished; 2 requests had been sent and may be billed, but their answers were not kept.',
  );
  expect(endNote({ status: 'failed', done: 3, total: 10, inFlight: 2 })?.text).toBe(
    'This run stopped before it finished: Depth Chart was stopped, or could not save its answers. The 3 of 10 answers it saved are shown below. 2 requests had been sent and may be billed, but their answers were not kept.',
  );
  // a run written before this was counted: whether the rest were sent is not known
  expect(endNote({ status: 'cancelled', done: 3, total: 10 })?.text).toBe('This run was cancelled. 3 of 10 answers were finished; the other 7 were not.');
  // cancelled as the last answer came in: nothing more to say
  expect(endNote({ status: 'cancelled', done: 10, total: 10, inFlight: 0 })?.text).toBe('This run was cancelled. 10 of 10 answers were finished.');
  expect(endNote({ status: 'cancelled', done: 10, total: 10 })?.text).toBe('This run was cancelled. 10 of 10 answers were finished.');
});

it('takes the requests on their way from a stopped run’s own counts', () => {
  const ended = runFile({ status: 'cancelled', counts: { total: 10, ok: 3, error: 0, cannotReplay: 0, cancelled: 7, sent: 6, inFlight: 3 } });
  expect(progressOf(ended, undefined)).toEqual({ status: 'cancelled', done: 3, total: 10, inFlight: 3 });
});

it('keeps the latest event of each run, and forgets the oldest runs past 50', () => {
  let events = new Map<string, RunEvent>();
  events = withRunEvent(events, event({ done: 1 }));
  events = withRunEvent(events, event({ done: 2 }));
  expect(events.get('r1')?.done).toBe(2);
  for (let i = 0; i < 60; i += 1) events = withRunEvent(events, event({ runId: `run-${i}` }));
  expect(events.size).toBe(50);
  expect(events.has('r1')).toBe(false);
  expect(events.has('run-59')).toBe(true);
});

// ---- refetching the run while it goes

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('fetches the run view at most once a second however many events arrive', async () => {
  const load = vi.fn(async () => {});
  const refetch = createRefetcher(load);
  for (let i = 0; i < 20; i += 1) refetch.poke();
  await vi.advanceTimersByTimeAsync(0);
  expect(load).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(999);
  expect(load).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(load).toHaveBeenCalledTimes(2);
  // nothing new: nothing more
  await vi.advanceTimersByTimeAsync(5000);
  expect(load).toHaveBeenCalledTimes(2);
  refetch.stop();
});

it('fetches once more straight away when the run ends', async () => {
  const load = vi.fn(async () => {});
  const refetch = createRefetcher(load);
  refetch.poke();
  await vi.advanceTimersByTimeAsync(100);
  refetch.poke();
  refetch.final();
  await vi.advanceTimersByTimeAsync(0);
  expect(load).toHaveBeenCalledTimes(2);
  // the trailing poke was folded into the final fetch
  await vi.advanceTimersByTimeAsync(2000);
  expect(load).toHaveBeenCalledTimes(2);
  refetch.stop();
});

it('never runs two fetches at once: one asked for meanwhile waits for the first', async () => {
  let finish: () => void = () => {};
  const load = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  const refetch = createRefetcher(load);
  refetch.poke();
  await vi.advanceTimersByTimeAsync(0);
  refetch.final();
  await vi.advanceTimersByTimeAsync(3000);
  expect(load).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(load).toHaveBeenCalledTimes(2);
  refetch.stop();
});

it('refetches a running run every 5 seconds while no event arrives for it', async () => {
  // a replay from the command line runs in another process and sends no events here
  const load = vi.fn(async () => {});
  const refetch = createRefetcher(load);
  refetch.watch(true);
  await vi.advanceTimersByTimeAsync(4999);
  expect(load).toHaveBeenCalledTimes(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(load).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5000);
  expect(load).toHaveBeenCalledTimes(2);
  // once it has ended, no more
  refetch.watch(false);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(load).toHaveBeenCalledTimes(2);
  refetch.stop();
});

it('does not poll while events keep coming', async () => {
  const load = vi.fn(async () => {});
  const refetch = createRefetcher(load);
  refetch.watch(true);
  for (let second = 0; second < 12; second += 1) {
    refetch.poke();
    await vi.advanceTimersByTimeAsync(1000);
  }
  // one fetch per second from the events, none extra from polling
  expect(load).toHaveBeenCalledTimes(12);
  // the events stop: polling takes over 5 seconds after the last one
  await vi.advanceTimersByTimeAsync(3999);
  expect(load).toHaveBeenCalledTimes(12);
  await vi.advanceTimersByTimeAsync(1001);
  expect(load).toHaveBeenCalledTimes(13);
  refetch.stop();
});

it('makes the page’s first fetch as well, so an event on mount cannot start a second one beside it', async () => {
  let finish: () => void = () => {};
  const load = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  const refetch = createRefetcher(load);
  refetch.load();
  expect(load).toHaveBeenCalledTimes(1);
  // the run's events arrive while the first fetch is out
  refetch.poke();
  refetch.final();
  refetch.load();
  await vi.advanceTimersByTimeAsync(3000);
  expect(load).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  // the requests made meanwhile are one fetch, after the first
  expect(load).toHaveBeenCalledTimes(2);
  finish();
  await vi.advanceTimersByTimeAsync(5000);
  expect(load).toHaveBeenCalledTimes(2);
  refetch.stop();
});

it('does nothing after it is stopped, and survives a fetch that fails', async () => {
  const load = vi.fn(async () => {
    throw new Error('offline');
  });
  const refetch = createRefetcher(load);
  refetch.poke();
  await vi.advanceTimersByTimeAsync(0);
  refetch.poke();
  refetch.stop();
  await vi.advanceTimersByTimeAsync(5000);
  expect(load).toHaveBeenCalledTimes(1);
});

// ---- tool calls

it('shows tool arguments as readable JSON, and anything else as it is', () => {
  expect(argumentsText({ a: 1 })).toBe('{\n  "a": 1\n}');
  expect(argumentsText('{"a":1}')).toBe('{\n  "a": 1\n}');
  expect(argumentsText('not json')).toBe('not json');
  expect(argumentsText(undefined)).toBe('');
});
