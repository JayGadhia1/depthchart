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
  summaryParts,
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
      { target: TERSE, ok: 2, same: 1, differs: 0, flagged: 1, notMeasured: 0, failed: 0, cannotReplay: 0, costUsd: 0.0002, costPer1000: 0.1, medianMs: 800, p95Ms: 900, estimated: false, price: { source: 'override', asOf: '2026-12-01' }, medianChange: null, changeRange: null },
      { target: WORDY, ok: 1, same: 0, differs: 1, flagged: 0, notMeasured: 0, failed: 1, cannotReplay: 0, costUsd: null, costPer1000: null, medianMs: 2400, p95Ms: 6000, estimated: false, price: null, medianChange: 0.2, changeRange: { low: 0.2, high: 0.2 } },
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
  expect(verdictOf(ok('t', { change: { score: 0.3, flags: [] } }), 'done')).toEqual({ tone: 'differs', label: 'differs', flags: [] });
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

it('puts the recorded model first as the starter, then each model replayed on, each with its summary', () => {
  const columns = columnsOf(view());
  expect(columns.map((c) => [c.model, c.starter])).toEqual([
    ['fake-model', true],
    ['fake-terse', false],
    ['fake-wordy', false],
  ]);
  // the summary row: cost per 1,000 calls and median time, then the p95 time (drawn quieter), then how many the same
  expect(columns[0]).toEqual({
    starter: true,
    model: 'fake-model',
    provider: null,
    named: false,
    lead: ['$0.50 per 1k', '1.20 s'],
    p95: '3.10 s',
    same: null,
    price: 'no price known; add one in depthchart/prices.json',
    estimated: false,
  });
  expect(columns[1]).toEqual({
    starter: false,
    model: 'fake-terse',
    provider: 'OpenAI',
    named: false,
    lead: ['$0.10', '0.80 s'],
    p95: '0.90 s',
    same: '1 same',
    price: 'your price from depthchart/prices.json, 2026-12-01',
    estimated: false,
  });
  expect(columns[2]).toMatchObject({ provider: 'Google', lead: ['no price', '2.40 s'], p95: '6.00 s', same: '0 same', price: 'no price known; add one in depthchart/prices.json' });
});

it('labels the recorded model’s price like the others’, and says when its figures leave out recorded calls that failed', () => {
  const v = view();
  v.baseline.price = { source: 'bundled', asOf: '2026-11-03' };
  expect(columnsOf(v)[0]).toMatchObject({ price: 'bundled price, checked 2026-11-03', same: null });
  v.baseline = { ...v.baseline, calls: 4, ok: 3 };
  expect(columnsOf(v)[0]).toMatchObject({ same: '3 of 4 calls succeeded' });
});

it('names a model’s provider where its id is the recorded model’s or another model’s too', () => {
  const v = view();
  expect(columnsOf(v).map((c) => c.named)).toEqual([false, false, false]);
  // fake-terse on two providers, and a third model with the recorded model's id
  const twin = { id: 'google-fake-terse', provider: 'google' as const, model: 'fake-terse' };
  const same = { id: 'openai-fake-model', provider: 'openai' as const, model: 'fake-model' };
  v.targets = [v.targets[0], { ...v.targets[1], target: twin }, { ...v.targets[1], target: same }];
  expect(columnsOf(v).map((c) => c.named)).toEqual([false, true, true, true]);
});

it('breaks a summary into parts that wrap between them, never inside one: cost, median, p95 (quieter), how many the same', () => {
  const [starter, terse] = columnsOf(view());
  expect(summaryParts(starter)).toEqual([
    { text: '$0.50 per 1k,', quiet: false },
    { text: '1.20 s,', quiet: false },
    { text: 'p95 3.10 s', quiet: true },
  ]);
  expect(summaryParts(terse)).toEqual([
    { text: '$0.10,', quiet: false },
    { text: '0.80 s,', quiet: false },
    { text: 'p95 0.90 s,', quiet: true },
    { text: '1 same', quiet: false },
  ]);
});

it('marks a cost built on estimated token counts with ~, the starter’s and each model’s, and says which carry one', () => {
  const v = view();
  v.baseline.estimated = true;
  v.targets[0].estimated = true;
  const columns = columnsOf(v);
  expect(columns[0]).toMatchObject({ lead: ['~$0.50 per 1k', '1.20 s'], estimated: true });
  expect(columns[1]).toMatchObject({ lead: ['~$0.10', '0.80 s'], estimated: true });
  // an unknown cost is unknown, estimated or not, and carries no ~
  v.targets[1].estimated = true;
  expect(columnsOf(v)[2]).toMatchObject({ lead: ['no price', '2.40 s'], estimated: false });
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
  expect(columnsOf(v)[0]).toMatchObject({ model: 'Recorded model', lead: ['no price'], p95: null });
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
