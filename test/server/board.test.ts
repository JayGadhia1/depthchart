import fs, { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Price } from '../../src/replay/prices.js';
import { makeTarget, type ReplayResult, type RunFile, type Target } from '../../src/replay/types.js';
import { buildRunView } from '../../src/replay/view.js';
import { byClosest, createBoard, MAX_CACHED_RUNS, RunSummaries, starterOf } from '../../src/server/board.js';
import type { BoardRow, BoardString, CallSummary, Estimate, GroupSummary, Recording, RunEvent, RunView } from '../../src/shared/types.js';
import { fakeNonStreamBody } from '../../src/demo/fake.js';
import { post, rawRequest, startStack, tmpDir, waitFor, type Stack } from '../helpers.js';

// ---- the starter: from what the server holds about a prompt's calls

let seq = 0;
function call(model: string | null, over: Partial<CallSummary> = {}): CallSummary {
  seq += 1;
  return {
    id: `20261201T1200000${String(seq).padStart(2, '0')}Z-${seq.toString(16).padStart(8, '0')}`,
    recordedAt: `2026-12-01T12:00:${String(seq).padStart(2, '0')}.000Z`,
    kind: 'anthropic.messages',
    model,
    status: 200,
    streamed: false,
    preview: 'Where is order 7?',
    usage: { inputTokens: 1000, outputTokens: 500, estimated: false },
    totalMs: 100,
    groupId: 'g1',
    kept: false,
    ...over,
  };
}

describe('the starter', () => {
  it('is the model most of the prompt’s calls used, with how many other models they used', () => {
    const starter = starterOf([call('claude-sonnet-5-5'), call('claude-haiku-4-5'), call('claude-sonnet-5-5'), call('claude-opus-5')], {});
    expect(starter).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5', otherModels: 2 });
  });

  it('breaks a tie by the model used most recently', () => {
    const calls = [
      call('claude-sonnet-5-5', { recordedAt: '2026-12-01T10:00:00.000Z' }),
      call('claude-haiku-4-5', { recordedAt: '2026-12-01T11:00:00.000Z' }),
      call('claude-sonnet-5-5', { recordedAt: '2026-12-01T12:00:00.000Z' }),
      call('claude-haiku-4-5', { recordedAt: '2026-12-01T13:00:00.000Z' }),
    ];
    expect(starterOf(calls, {})?.model).toBe('claude-haiku-4-5');
    // the list's order does not matter
    expect(starterOf([...calls].reverse(), {})?.model).toBe('claude-haiku-4-5');
  });

  it('costs 1,000 calls from the bundled price, and times its successful calls', () => {
    // $2 in and $10 out per million: 1000 in and 500 out is $0.007 a call
    const starter = starterOf(
      [
        call('claude-sonnet-5-5', { totalMs: 100 }),
        call('claude-sonnet-5-5', { totalMs: 300 }),
        call('claude-sonnet-5-5', { totalMs: 200 }),
        // a failed call counts towards the model, but is neither timed nor costed
        call('claude-sonnet-5-5', { status: 500, totalMs: 9000, usage: null }),
      ],
      {},
    );
    expect(starter?.costPer1k).toBeCloseTo(7, 9);
    expect(starter).toMatchObject({ costEstimated: false, medianMs: 200 });
  });

  it('prices the cache hits and writes Anthropic reported at the model’s own rates', () => {
    // 1,000 uncached, 8,000 read from the cache and 1,000 written for five minutes, 500 out
    const raw = { input_tokens: 1000, cache_read_input_tokens: 8000, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 1000 }, output_tokens: 500 };
    const starter = starterOf([call('claude-opus-5-5', { usage: { inputTokens: 10_000, outputTokens: 500, estimated: false, raw } })], {});
    // Opus 5.5: $4 input, $0.20 a cache hit, $5 a five-minute write, $20 output
    expect(starter?.costPer1k).toBeCloseTo(((1000 * 4 + 8000 * 0.2 + 1000 * 5 + 500 * 20) / 1e6) * 1000, 9);
  });

  it('prices calls that ran in fast mode at the fast-mode prices, and has no cost where the model has none', () => {
    const fast = { inputTokens: 1000, outputTokens: 500, estimated: false, raw: { input_tokens: 1000, output_tokens: 500, speed: 'fast' } };
    // Opus 5.5 in fast mode: $8 in and $40 out per million, $0.028 a call
    expect(starterOf([call('claude-opus-5-5', { usage: fast })], {})?.costPer1k).toBeCloseTo(28, 9);
    expect(starterOf([call('claude-sonnet-5-5', { usage: fast }), call('claude-sonnet-5-5')], {})?.costPer1k).toBeNull();
  });

  it('prices what a call’s request asked for: fast mode where the usage names no speed, and US-only inference', () => {
    // Opus 5.5: $4 and $20, in fast mode $8 and $40; 1,000 in and 500 out
    expect(starterOf([call('claude-opus-5-5', { askedFor: { speed: 'fast' } })], {})?.costPer1k).toBeCloseTo(((1000 * 8 + 500 * 40) / 1e6) * 1000, 9);
    expect(starterOf([call('claude-opus-5-5', { askedFor: { inference_geo: 'us' } })], {})?.costPer1k).toBeCloseTo(((1000 * 4 + 500 * 20) * 1.1 / 1e6) * 1000, 9);
    expect(starterOf([call('claude-sonnet-5-5', { askedFor: { speed: 'fast' } })], {})?.costPer1k).toBeNull();
  });

  it('uses an override price, and marks a cost built on estimated token counts', () => {
    const overrides: Record<string, Price> = { 'openai:gpt-recorded': { inputPerMTok: 1, outputPerMTok: 4, asOf: '2026-12-11' } };
    const starter = starterOf(
      [
        call('gpt-recorded', { kind: 'openai.chat' }),
        call('gpt-recorded', { kind: 'openai.chat', usage: { inputTokens: 1000, outputTokens: 500, estimated: true } }),
      ],
      overrides,
    );
    expect(starter).toMatchObject({ provider: 'openai', model: 'gpt-recorded', costEstimated: true });
    expect(starter?.costPer1k).toBeCloseTo(3, 9);
  });

  it('has no cost when the price, or a call’s token counts, are missing', () => {
    expect(starterOf([call('no-such-model')], {})?.costPer1k).toBeNull();
    expect(starterOf([call('claude-sonnet-5-5'), call('claude-sonnet-5-5', { usage: null })], {})?.costPer1k).toBeNull();
  });

  it('names the model the app switched to even when all its calls fail, and counts the old one as another', () => {
    const starter = starterOf(
      [
        call('claude-sonnet-5-5', { recordedAt: '2026-12-01T10:00:00.000Z' }),
        call('claude-sonnet-5-5', { recordedAt: '2026-12-01T10:01:00.000Z' }),
        // a wrong model id: every call answers 404
        ...[1, 2, 3].map((n) => call('claude-sonet-5-5', { recordedAt: `2026-12-01T11:0${n}:00.000Z`, status: 404, usage: null })),
      ],
      {},
    );
    expect(starter).toEqual({
      provider: 'anthropic',
      model: 'claude-sonet-5-5',
      otherModels: 1,
      // no successful call: nothing to cost or time
      costPer1k: null,
      costEstimated: false,
      medianMs: null,
    });
  });

  it('is null only when no call names a model', () => {
    expect(starterOf([], {})).toBeNull();
    expect(starterOf([call(null), call(null, { status: 500 })], {})).toBeNull();
    expect(starterOf([call(null), call('claude-sonnet-5-5', { status: 429 })], {})).toMatchObject({
      model: 'claude-sonnet-5-5',
      otherModels: 0,
      costPer1k: null,
      medianMs: null,
    });
  });
});

// ---- the strings: the models tried on the prompt

const str = (model: string, same: number, flagged: number, failed: number): BoardString => ({
  target: { provider: 'openai', model },
  runId: 'r',
  finishedAt: '2026-12-16T12:00:00.000Z',
  total: same + flagged + failed,
  same,
  differs: 0,
  flagged,
  failed,
  notMeasured: 0,
  costPer1k: null,
  costEstimated: false,
  medianMs: null,
  again: false,
  medianChange: null,
  changeRange: null,
});

it('orders the strings closest first: most same, then fewest flagged and failed, then model id', () => {
  const strings = [str('m-c', 3, 2, 0), str('m-a', 5, 0, 0), str('m-d', 3, 0, 1), str('m-b', 3, 1, 0)];
  expect([...strings].sort(byClosest).map((s) => s.target.model)).toEqual(['m-a', 'm-b', 'm-d', 'm-c']);
});

it('breaks a tie on the share of words changed, the smaller first, before the model id', () => {
  const differing = (model: string, medianChange: number | null) => ({ ...str(model, 1, 0, 0), differs: 3, total: 4, medianChange });
  const strings = [differing('m-a', 0.36), differing('m-b', 0.17), differing('m-c', null), differing('m-d', 0.35)];
  expect([...strings].sort(byClosest).map((s) => s.target.model)).toEqual(['m-c', 'm-b', 'm-d', 'm-a']);
});

it('holds up to 5,000 runs, giving up first those the current request has not used', () => {
  expect(MAX_CACHED_RUNS).toBe(5000);
  const cache = new RunSummaries(2);
  const entry = (...groups: string[]) => ({ key: 'k', groups, targets: [] });
  cache.begin();
  cache.set('r1', entry('g1'));
  cache.set('r2', entry('g1'));
  // the next request uses r2 and needs room for r3: r1, which it has not used, goes
  cache.begin();
  expect(cache.get('r2', 'k')).toBeDefined();
  cache.set('r3', entry('g2', 'g3'));
  expect(cache.get('r1', 'k')).toBeUndefined();
  expect(cache.size).toBe(2);
  // every entry is in use by this request: a new one is not held, rather than push out one it needs
  cache.set('r4', entry('g1'));
  expect(cache.get('r4', 'k')).toBeUndefined();
  expect(cache.get('r2', 'k')).toBeDefined();
  expect(cache.get('r3', 'k')).toBeDefined();
  // an entry made for another key (other prices, or an edited run.json) is not used
  expect(cache.get('r2', 'other')).toBeUndefined();
  // a run is forgotten under any group it is filed under
  cache.forgetGroup('g3');
  expect(cache.get('r3', 'k')).toBeUndefined();
});

// ---- the board, with a stand-in run store

const A = makeTarget('openai', 'fake-a');
const B = makeTarget('openai', 'fake-b');
const C = makeTarget('openai', 'fake-c');
const ID = (n: number) => `20261201T1200000${String(n).padStart(2, '0')}Z-${n.toString(16).padStart(8, '0')}`;

function runFile(id: string, targets = [A], over: Partial<RunFile> = {}): RunFile {
  return {
    version: 1,
    id,
    createdAt: '2026-12-16T12:00:00.000Z',
    finishedAt: '2026-12-16T12:01:00.000Z',
    groupId: 'g1',
    groupName: 'support',
    callIds: [ID(1), ID(2)],
    targets,
    status: 'done',
    counts: { total: 2 * targets.length, ok: 2 * targets.length, error: 0, cannotReplay: 0, cancelled: 0 },
    ...over,
  };
}

function results(run: RunFile, score = 0): ReplayResult[] {
  return run.targets.flatMap((target) =>
    run.callIds.map((callId) => ({
      version: 1 as const,
      runId: run.id,
      callId,
      target,
      path: 'same-format' as const,
      status: 'ok' as const,
      answer: { text: 'answer', toolCalls: [], finish: 'stop' as const },
      notCarriedOver: [],
      timing: { totalMs: 40 },
      usage: { inputTokens: 100, outputTokens: 50, estimated: false },
      costUsd: null,
      change: { score, flags: [] },
    })),
  );
}

/** One group, g1. `merged` maps groups merged away to the group they were merged into, as the grouper follows them. */
function standIn(runs: RunFile[], scores: Record<string, number> = {}, merged: Record<string, string> = {}, over: Partial<GroupSummary> = {}) {
  const group: GroupSummary = { id: 'g1', name: 'support', kind: 'anthropic.messages', calls: 2, kept: 0, lastSeen: '2026-12-01T12:00:02.000Z', models: ['claude-sonnet-5-5'], ...over };
  return {
    grouper: {
      groups: () => [group],
      callsIn: (id: string) => ((merged[id] ?? id) === 'g1' ? [call('claude-sonnet-5-5'), call('claude-sonnet-5-5')] : []),
    },
    runs: {
      listRuns: vi.fn(async () => runs),
      readResults: vi.fn(async (id: string) => results(runs.find((r) => r.id === id)!, scores[id] ?? 0)),
    },
  };
}

/** One answer, `ok` and the same as recorded unless `over` says otherwise. */
function answer(run: RunFile, callId: string, target: Target, over: Partial<ReplayResult> = {}): ReplayResult {
  return { ...results({ ...run, callIds: [callId], targets: [target] })[0], ...over };
}
const failedAnswer: Partial<ReplayResult> = { status: 'error', reason: 'the provider answered 500', answer: null, usage: null, change: { score: 1, flags: ['failed'] } };
const notSent: Partial<ReplayResult> = { status: 'cannot-replay', reason: 'it uses MCP servers', answer: null, usage: null, change: null, timing: { totalMs: 0 } };

/** A recorded call of the run, as the run page loads it. */
function recording(callId: string, n: number): Recording {
  const body = { model: 'gpt-recorded', messages: [{ role: 'user', content: `Question ${n}` }] };
  return {
    version: 1,
    id: callId,
    recordedAt: `2026-12-01T12:00:0${n}.000Z`,
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'https://api.openai.com/v1',
    path: '/chat/completions',
    model: 'gpt-recorded',
    request: { headers: {}, body },
    response: { status: 200, streamed: false, body: fakeNonStreamBody(body, 'openai.chat') },
    timing: { firstByteMs: 5, totalMs: 100 + n },
    usage: { inputTokens: 1000, outputTokens: 500, estimated: false },
  };
}

describe('the board', () => {
  it('takes each model’s latest finished run, and ignores runs that did not finish', async () => {
    const older = runFile('20261216T110000000Z-00000001', [A, B], { finishedAt: '2026-12-16T11:01:00.000Z' });
    const newer = runFile('20261216T120000000Z-00000002', [A], { finishedAt: '2026-12-16T12:01:00.000Z' });
    const notFinished = (['running', 'cancelled', 'failed'] as const).map((status, i) =>
      runFile(`20261216T13000000${i}Z-0000000${i + 3}`, [A, B], { status, finishedAt: '2026-12-16T13:00:00.000Z' }),
    );
    const deps = standIn([...notFinished, newer, older], { [older.id]: 0, [newer.id]: 0.5 });
    const [row] = await createBoard({ dir: await tmpDir(), ...deps }).rows();
    expect(row.strings.map((s) => [s.target.model, s.runId])).toEqual([
      // fake-b's only finished run has every answer the same, so it comes first
      ['fake-b', older.id],
      ['fake-a', newer.id],
    ]);
    expect(row.strings[1]).toMatchObject({ total: 2, same: 0, differs: 2 });
  });

  it('uses a finished run only when its finishedAt is a date', async () => {
    const good = runFile('20261216T110000000Z-00000001', [A], { finishedAt: '2026-12-16T11:01:00.000Z' });
    const unreadable = runFile('20261216T120000000Z-00000002', [A], { finishedAt: 'yesterday, around noon' });
    const missing = runFile('20261216T130000000Z-00000003', [A], { finishedAt: undefined });
    const [row] = await createBoard({ dir: await tmpDir(), ...standIn([missing, unreadable, good]) }).rows();
    expect(row.strings.map((s) => [s.runId, s.finishedAt])).toEqual([[good.id, '2026-12-16T11:01:00.000Z']]);
    // on its own, a run whose end cannot be read is not shown at all
    const [alone] = await createBoard({ dir: await tmpDir(), ...standIn([unreadable, missing]) }).rows();
    expect(alone.strings).toEqual([]);
  });

  it('leaves out a model for which nothing was sent, using its latest run that sent something', async () => {
    const older = runFile('20261216T110000000Z-00000001', [A, B], { finishedAt: '2026-12-16T11:01:00.000Z' });
    const newer = runFile('20261216T120000000Z-00000002', [A, B], { finishedAt: '2026-12-16T12:01:00.000Z' });
    const deps = standIn([newer, older]);
    // in the newer run, no call could be sent to fake-a
    deps.runs.readResults.mockImplementation(async (id: string) => {
      const run = id === newer.id ? newer : older;
      return run.targets.flatMap((t) => run.callIds.map((c) => answer(run, c, t, run === newer && t.id === A.id ? notSent : {})));
    });
    const [row] = await createBoard({ dir: await tmpDir(), ...deps }).rows();
    expect(row.strings.map((s) => [s.target.model, s.runId, s.total])).toEqual([
      ['fake-a', older.id, 2],
      ['fake-b', newer.id, 2],
    ]);

    // and with no run that sent it anything, the model is not on the row at all
    const onlyNewer = standIn([newer]);
    onlyNewer.runs.readResults.mockImplementation(deps.runs.readResults.getMockImplementation()!);
    const [alone] = await createBoard({ dir: await tmpDir(), ...onlyNewer }).rows();
    expect(alone.strings.map((s) => s.target.model)).toEqual(['fake-b']);
  });

  it('puts the runs of a prompt merged into another on the surviving row', async () => {
    // the run was made on g0, which was later merged into g1
    const run = runFile('20261216T120000000Z-00000002', [A], { groupId: 'g0' });
    const deps = standIn([run], {}, { g0: 'g1' });
    const board = createBoard({ dir: await tmpDir(), ...deps });
    const [row] = await board.rows();
    expect(row.groupId).toBe('g1');
    expect(row.strings.map((s) => s.runId)).toEqual([run.id]);
    // forgetting the surviving group forgets the run too
    board.forgetGroup('g1');
    await board.rows();
    expect(deps.runs.readResults).toHaveBeenCalledTimes(2);
  });

  it('serves a second request from the cache for the runs that fit, when it needs more than the cache holds', async () => {
    const runs = [A, B, C].map((t, i) => runFile(`20261216T12000000${i}Z-0000000${i + 1}`, [t]));
    const deps = standIn(runs);
    const board = createBoard({ dir: await tmpDir(), ...deps, maxRuns: 2 });
    const first = await board.rows();
    expect(deps.runs.readResults).toHaveBeenCalledTimes(3);
    expect(await board.rows()).toEqual(first);
    // two came from the cache; only the one that did not fit was read again
    expect(deps.runs.readResults).toHaveBeenCalledTimes(4);
    expect(await board.rows()).toEqual(first);
    expect(deps.runs.readResults).toHaveBeenCalledTimes(5);
  });

  it('notices a hand edit to a finished run’s run.json', async () => {
    const run = runFile('20261216T120000000Z-00000002', [A]);
    const runs = [run];
    const deps = standIn(runs);
    const board = createBoard({ dir: await tmpDir(), ...deps });
    expect((await board.rows())[0].strings[0].total).toBe(2);
    // someone removes a call from the run by hand; the run page now counts one answer
    runs[0] = { ...run, callIds: [ID(1)] };
    expect((await board.rows())[0].strings[0].total).toBe(1);
    expect(deps.runs.readResults).toHaveBeenCalledTimes(2);
  });

  it('builds each run’s figures once, and again only when the prices change', async () => {
    const dir = await tmpDir();
    const run = runFile('20261216T120000000Z-00000002');
    const deps = standIn([run]);
    const board = createBoard({ dir, ...deps });
    const first = await board.rows();
    expect(await board.rows()).toEqual(first);
    expect(deps.runs.readResults).toHaveBeenCalledTimes(1);

    await mkdir(join(dir, 'depthchart'), { recursive: true });
    await writeFile(join(dir, 'depthchart/prices.json'), JSON.stringify({ 'openai:fake-a': { inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01' } }));
    const priced = await board.rows();
    expect(deps.runs.readResults).toHaveBeenCalledTimes(2);
    expect(priced[0].strings[0].costPer1k).toBeCloseTo(((100 * 1 + 50 * 2) / 1e6) * 1000, 12);

    // the group's recordings deleted: what was held about its runs is dropped
    board.forgetGroup('g1');
    await board.rows();
    expect(deps.runs.readResults).toHaveBeenCalledTimes(3);
  });

  it('shows the same five counts, cost and time as the run page, built with the recordings, for every kind of answer', async () => {
    const callIds = [1, 2, 3, 4].map(ID);
    const run = runFile('20261216T120000000Z-00000002', [A, B], { callIds });
    const [c1, c2, c3, c4] = callIds;
    const mixed: ReplayResult[] = [
      answer(run, c1, A),
      answer(run, c2, A, { change: { score: 0.4, flags: [] }, timing: { totalMs: 90 } }),
      answer(run, c3, A, failedAnswer),
      answer(run, c4, A, notSent),
      answer(run, c1, B, { change: { score: 0.1, flags: ['much-longer'] } }),
      answer(run, c2, B, { change: null, reason: 'the recorded answer could not be read', usage: { inputTokens: 100, outputTokens: 50, estimated: true } }),
      answer(run, c3, B),
      answer(run, c4, B, failedAnswer),
    ];
    const overrides: Record<string, Price> = { 'openai:fake-a': { inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01' } };
    const dir = await tmpDir();
    await mkdir(join(dir, 'depthchart'), { recursive: true });
    await writeFile(join(dir, 'depthchart/prices.json'), JSON.stringify(overrides));
    const deps = standIn([run]);
    deps.runs.readResults.mockImplementation(async () => mixed);
    const [row] = await createBoard({ dir, ...deps }).rows();

    // the reference is the view as GET /api/runs/<id> builds it: with the run's recordings
    const view = buildRunView(run, mixed, callIds.map((id, i) => recording(id, i + 1)), overrides);
    expect(view.baseline.calls).toBe(4);
    // every bucket, and a call not replayed, is in the comparison
    expect(view.targets.map((t) => [t.same, t.differs, t.flagged, t.notMeasured, t.failed, t.cannotReplay])).toEqual([
      [1, 1, 0, 0, 1, 1],
      [1, 0, 1, 1, 1, 0],
    ]);
    expect(row.strings).toHaveLength(2);
    expectSameFigures(row, view);
  });

  // ---- 0.3: the starter again, the share of words changed, and what the prompt compares

  const SELF = makeTarget('anthropic', 'claude-sonnet-5-5');

  it('marks the starter replayed on itself as again, and puts it first, outside the ranking', async () => {
    const run = runFile('20261216T120000000Z-00000002', [A, SELF]);
    const deps = standIn([run]);
    // the starter's own replay differs on both calls, fake-a on neither: closer, yet ranked after it
    deps.runs.readResults.mockImplementation(async () =>
      run.callIds.flatMap((c) => [answer(run, c, A), answer(run, c, SELF, { change: { score: 0.17, flags: [] } })]),
    );
    const [row] = await createBoard({ dir: await tmpDir(), ...deps }).rows();
    expect(row.strings.map((s) => [s.target.model, s.again, s.same, s.medianChange])).toEqual([
      ['claude-sonnet-5-5', true, 0, 0.17],
      ['fake-a', false, 2, null],
    ]);
    expect(row.strings[0].changeRange).toEqual({ low: 0.17, high: 0.17 });
  });

  it('is not again for the starter’s model id on another provider', async () => {
    const twin = makeTarget('openai', 'claude-sonnet-5-5');
    const [row] = await createBoard({ dir: await tmpDir(), ...standIn([runFile('20261216T120000000Z-00000002', [twin])]) }).rows();
    expect(row.strings[0].again).toBe(false);
  });

  /** A recorded call whose answer reads `text`. */
  const answering = (callId: string, text: string): Recording => ({
    ...recording(callId, 1),
    response: { status: 200, streamed: false, body: { choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] } },
  });
  const labelled = (run: RunFile, callId: string, target: Target, text: string, score: number) =>
    answer(run, callId, target, { answer: { text, toolCalls: [], finish: 'stop' }, change: { score, flags: [] } });

  it('counts again from the stored answers when the prompt compares on its first line, and reads recordings only then', async () => {
    const run = runFile('20261216T120000000Z-00000002', [A]);
    const deps = standIn([run], {}, {}, { compare: 'first-line' });
    deps.runs.readResults.mockImplementation(async () => [
      labelled(run, ID(1), A, 'refund\nThe customer would like a refund.', 0.5),
      labelled(run, ID(2), A, 'shipping\nWhere is it?', 0.6),
    ]);
    const readCall = vi.fn(async (id: string) => answering(id, `refund\nThe customer wants money back (${id}).`));
    const [row] = await createBoard({ dir: await tmpDir(), ...deps, readCall }).rows();
    expect(row.strings[0]).toMatchObject({ same: 1, differs: 1, medianChange: 1 });
    expect(readCall).toHaveBeenCalledTimes(2);

    // the usual rule keeps the stored changes, and reads nothing
    const usual = standIn([run]);
    usual.runs.readResults.mockImplementation(deps.runs.readResults.getMockImplementation()!);
    const unread = vi.fn(async (id: string) => answering(id, 'refund'));
    const [plain] = await createBoard({ dir: await tmpDir(), ...usual, readCall: unread }).rows();
    expect(plain.strings[0]).toMatchObject({ same: 0, differs: 2, medianChange: 0.55 });
    expect(unread).not.toHaveBeenCalled();
  });

  it('says what each comparison would give, over each model’s latest run, from stored answers alone', async () => {
    const older = runFile('20261216T110000000Z-00000001', [A, B], { finishedAt: '2026-12-16T11:01:00.000Z' });
    const newer = runFile('20261216T120000000Z-00000002', [A], { finishedAt: '2026-12-16T12:01:00.000Z' });
    const deps = standIn([newer, older]);
    deps.runs.readResults.mockImplementation(async (id: string) =>
      id === newer.id
        ? [labelled(newer, ID(1), A, 'refund\nReworded.', 0.5), labelled(newer, ID(2), A, 'refund\nAlso reworded.', 0.5)]
        : [...older.callIds.flatMap((c) => [labelled(older, c, A, 'x', 1), labelled(older, c, B, 'shipping\nNo.', 1)])],
    );
    const readCall = vi.fn(async (id: string) => answering(id, 'refund\nThe customer wants money back.'));
    const info = await createBoard({ dir: await tmpDir(), ...deps, readCall }).compare('g1');
    expect(info).toEqual({
      chosen: null,
      mode: 'whole',
      choices: [
        { mode: 'whole', available: true, same: 0, total: 4 },
        // fake-a's latest run on its first line: the same twice; fake-b's (the older run): never
        { mode: 'first-line', available: true, same: 2, total: 4 },
        { mode: 'json', available: false, same: 0, total: 4 },
        { mode: 'tools', available: false, same: 4, total: 4 },
      ],
    });
  });

  it('works out what each comparison gives once, and again only when a run, a call or the choice changes', async () => {
    const run = runFile('20261216T120000000Z-00000002', [A]);
    const deps = standIn([run]);
    // the same two calls each time it is asked, as the grouper holds them
    const held = [call('claude-sonnet-5-5'), call('claude-sonnet-5-5')];
    deps.grouper.callsIn = (id: string) => (id === 'g1' ? held : []);
    const readCall = vi.fn(async (id: string) => answering(id, 'refund\nThe customer wants money back.'));
    const board = createBoard({ dir: await tmpDir(), ...deps, readCall });
    const first = await board.compare('g1');
    const reads = readCall.mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    // the Models tab asks after every recorded call: with nothing changed, nothing is read
    expect(await board.compare('g1')).toEqual(first);
    expect(readCall).toHaveBeenCalledTimes(reads);
    // the run's answers were taken out of it: worked out again
    board.forgetRun(run.id);
    await board.compare('g1');
    expect(readCall.mock.calls.length).toBeGreaterThan(reads);
  });

  it('says what a prompt with no replay yet compares', async () => {
    const readCall = vi.fn(async (id: string) => answering(id, '{"intent":"refund"}'));
    const info = await createBoard({ dir: await tmpDir(), ...standIn([]), readCall }).compare('g1');
    expect(info).toEqual({
      chosen: null,
      mode: 'json',
      choices: [
        { mode: 'whole', available: true, same: 0, total: 0 },
        { mode: 'first-line', available: true, same: 0, total: 0 },
        { mode: 'json', available: true, same: 0, total: 0 },
        { mode: 'tools', available: false, same: 0, total: 0 },
      ],
    });
  });
});

/** Each string of the row against its model in the run view: the counts, cost and time the run page shows. */
function expectSameFigures(row: BoardRow, view: RunView) {
  const compared = row.strings.filter((x) => x.runId === view.run.id);
  expect(compared.length, 'strings from this run').toBeGreaterThan(0);
  for (const s of compared) {
    const t = view.targets.find((x) => x.target.provider === s.target.provider && x.target.model === s.target.model)!;
    expect(s).toMatchObject({
      same: t.same,
      differs: t.differs,
      flagged: t.flagged,
      failed: t.failed,
      notMeasured: t.notMeasured,
      total: t.same + t.differs + t.flagged + t.failed + t.notMeasured,
      costPer1k: t.costPer1000,
      costEstimated: t.estimated,
      medianMs: t.medianMs,
      finishedAt: view.run.finishedAt,
    });
  }
}

// ---- GET /api/board, against the server and the fake provider

// recordings land a little later on a slow runner (Windows CI): each test may wait for them
describe('GET /api/board', { timeout: 30_000 }, () => {
  const KEY = 'sk-session-board-0123456789';
  let s: Stack;
  afterEach(async () => {
    vi.restoreAllMocks();
    await s?.close();
  });

  async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await s.api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    expect(res.status, `${method} ${path}`).toBeLessThan(300);
    return (await res.json()) as T;
  }

  const SHOP = 'You answer questions from customers of a small shop.';

  /** Records the calls through the proxy and returns their group once it holds `calls` calls. */
  async function record(
    questions: string[],
    opts: { system?: string; model?: string; status?: number; calls?: number; except?: string } = {},
  ): Promise<GroupSummary> {
    for (const question of questions) {
      const res = await post(
        `${s.openaiUrl}/chat/completions`,
        { model: opts.model ?? 'fake-small', messages: [{ role: 'system', content: opts.system ?? SHOP }, { role: 'user', content: question }] },
        { authorization: 'Bearer app-key' },
      );
      expect(res.status).toBe(opts.status ?? 200);
    }
    const calls = opts.calls ?? questions.length;
    return waitFor(async () => (await api<GroupSummary[]>('GET', '/api/groups')).find((g) => g.calls === calls && g.id !== opts.except), 10_000);
  }

  async function replay(groupId: string, models: string[]) {
    const estimate = await api<Estimate>('POST', '/api/runs/estimate', { groupId, targets: models.map((model) => ({ provider: 'openai', model })) });
    const run = await api<RunFile>('POST', '/api/runs', { confirm: estimate.confirm });
    await waitFor(() => s.events.find((e): e is RunEvent => e.type === 'run' && e.runId === run.id && e.status !== 'running'), 8000);
    return { estimate, run };
  }

  it('lists each prompt with its starter and the models tried on it, as the run page counts them', async () => {
    s = await startStack();
    const group = await record(['Where is order 7?', 'Can I return shoes?', 'Do you ship abroad?']);
    const board0 = await api<{ rows: BoardRow[] }>('GET', '/api/board');
    expect(board0.rows).toEqual([
      expect.objectContaining({ groupId: group.id, name: group.name, calls: 3, kept: 0, lastSeen: group.lastSeen, strings: [] }),
    ]);
    expect(board0.rows[0].starter).toMatchObject({ provider: 'openai', model: 'fake-small', otherModels: 0, costPer1k: null, costEstimated: false });
    expect(board0.rows[0].starter?.medianMs).toEqual(expect.any(Number));

    await api('POST', '/api/keys', { provider: 'openai', key: KEY });
    const first = await replay(group.id, ['fake-small', 'fake-other']);
    const second = await replay(group.id, ['fake-other']);
    const { rows } = await api<{ rows: BoardRow[] }>('GET', '/api/board');
    expect(rows).toHaveLength(1);
    // fake-small answers as recorded: all the same, so it is the closest
    expect(rows[0].strings.map((x) => [x.target.model, x.runId])).toEqual([
      ['fake-small', first.run.id],
      ['fake-other', second.run.id],
    ]);
    expect(rows[0].strings[0]).toMatchObject({ total: 3, same: 3 });
    expect(rows[0].strings[1]).toMatchObject({ total: 3, same: 0 });
    for (const run of [first.run, second.run]) expectSameFigures(rows[0], await api<RunView>('GET', `/api/runs/${run.id}`));

    // nothing in it is a key, a confirmation code or an address
    const text = JSON.stringify(rows);
    for (const secret of [KEY, first.estimate.confirm, second.estimate.confirm, s.fake.openaiBase, 'http://', '127.0.0.1']) expect(text).not.toContain(secret);
  });

  it('reads no recording, and no answer again, on a second request', async () => {
    s = await startStack();
    const group = await record(['Where is order 7?', 'Can I return shoes?']);
    await api('POST', '/api/keys', { provider: 'openai', key: KEY });
    await replay(group.id, ['fake-other']);
    const first = await api<{ rows: BoardRow[] }>('GET', '/api/board');

    // every read of a project file opens it through safeRead
    const read = vi.spyOn(fs, 'open');
    const second = await api<{ rows: BoardRow[] }>('GET', '/api/board');
    expect(second).toEqual(first);
    const paths = read.mock.calls.map(([file]) => String(file));
    // the spy does see the server's reads: the run files are listed on every request
    expect(paths.some((p) => p.endsWith('run.json'))).toBe(true);
    expect(paths.filter((p) => p.includes(join('.depthchart', 'recordings')) || p.includes(join('depthchart', 'cases')))).toEqual([]);
    // only the run files are listed again: no answer file is read
    expect(paths.filter((p) => p.includes(join('.depthchart', 'runs')) && !p.endsWith('run.json'))).toEqual([]);
  });

  it('after a prompt’s recordings are deleted, still shows what the run page shows for the calls kept, failures included', async () => {
    s = await startStack();
    await record(['Where is order 7?', 'Can I return shoes?', 'Do you ship abroad?']);
    // a call the app made that failed: it cannot be replayed
    const group = await record(['Is the shop open on Sunday?'], { model: 'fake-fail-500', status: 500, calls: 4 });
    await api('POST', '/api/keys', { provider: 'openai', key: KEY });
    // fake-leak-key answers every request 401: failed answers
    const { run } = await replay(group.id, ['fake-small', 'fake-leak-key']);

    // one call is kept, so the prompt stays on the board; the other recordings are deleted
    const calls = await api<CallSummary[]>('GET', `/api/groups/${group.id}/calls`);
    await api('POST', `/api/calls/${calls.find((c) => c.status === 200)!.id}/keep`);
    await api('DELETE', `/api/groups/${group.id}/calls`);

    // the deleted calls' answers went with them: the run keeps the kept call only
    const view = await api<RunView>('GET', `/api/runs/${run.id}`);
    expect(view.baseline.calls).toBe(1);
    expect(view.rows.filter((r) => r.recordedAt === '')).toHaveLength(0);
    expect(view.targets.map((t) => [t.target.model, t.same, t.failed, t.cannotReplay])).toEqual([
      ['fake-small', 1, 0, 0],
      ['fake-leak-key', 0, 1, 0],
    ]);
    const { rows } = await api<{ rows: BoardRow[] }>('GET', '/api/board');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ groupId: group.id, calls: 1, kept: 1 });
    expectSameFigures(rows[0], view);
    expect(rows[0].strings.map((x) => [x.target.model, x.total])).toEqual([
      ['fake-small', 1],
      ['fake-leak-key', 1],
    ]);
  });

  it('shows the runs of a prompt merged into another on the surviving row', async () => {
    s = await startStack();
    // two prompts with nothing in common, so they are recorded as two groups
    const parcels =
      'You track parcels for a small online shop. Look up the order number the customer gives, say where the parcel is now, and when it should arrive at their door.';
    const returns =
      'Customers write to ask how to send items back. Explain the thirty day return window, how to print the free label, and when the refund reaches their card after we receive it.';
    const from = await record(['Where is order 7?', 'Where is order 8?'], { system: parcels });
    const into = await record(['Can I return shoes?', 'Can I return a coat?'], { system: returns, except: from.id });
    expect(from.id).not.toBe(into.id);
    await api('POST', '/api/keys', { provider: 'openai', key: KEY });
    const { run } = await replay(from.id, ['fake-other']);

    await api('POST', `/api/groups/${from.id}/merge`, { into: into.id });
    const { rows } = await api<{ rows: BoardRow[] }>('GET', '/api/board');
    expect(rows.map((r) => [r.groupId, r.calls])).toEqual([[into.id, 4]]);
    expect(rows[0].strings.map((x) => [x.target.model, x.runId])).toEqual([['fake-other', run.id]]);
    expectSameFigures(rows[0], await api<RunView>('GET', `/api/runs/${run.id}`));
  });

  it('drops a prompt whose recordings are deleted', async () => {
    s = await startStack();
    const group = await record(['Where is order 7?']);
    expect((await api<{ rows: BoardRow[] }>('GET', '/api/board')).rows.map((r) => r.groupId)).toEqual([group.id]);
    await api('DELETE', `/api/groups/${group.id}/calls`);
    expect((await api<{ rows: BoardRow[] }>('GET', '/api/board')).rows).toEqual([]);
  });

  it('is behind the session token, the host check and the origin check', async () => {
    s = await startStack();
    expect((await fetch(`${s.app.url}/api/board`)).status).toBe(401);
    expect((await fetch(`${s.app.url}/api/board`, { headers: { 'x-depthchart-token': 'wrong' } })).status).toBe(401);
    expect((await s.api('/api/board', { headers: { origin: 'http://evil.example' } })).status).toBe(403);
    expect((await s.api('/api/board', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await rawRequest('GET', s.app.url, { path: '/api/board', headers: { host: 'evil.example', 'x-depthchart-token': s.app.token } })).status).toBe(403);
    expect((await s.api('/api/board')).status).toBe(200);
  });
});
