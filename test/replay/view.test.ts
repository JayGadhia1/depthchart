import { describe, expect, it } from 'vitest';
import type { Flag } from '../../src/replay/change.js';
import type { Price } from '../../src/replay/prices.js';
import { makeTarget, type ReplayResult, type RunFile, type Target } from '../../src/replay/types.js';
import { buildRunView } from '../../src/replay/view.js';
import type { Recording, Usage } from '../../src/shared/types.js';
import { fakeNonStreamBody } from '../fakes/provider.js';

const SYSTEM = 'You answer questions from customers of a small online shop. Keep answers short and polite.';
const RUN_ID = '20261216T120000000Z-0000abcd';
const A = makeTarget('openai', 'fake-a');
const B = makeTarget('anthropic', 'claude-sonnet-5');
const usage = (inputTokens = 1000, outputTokens = 500, estimated = false): Usage => ({ inputTokens, outputTokens, estimated });

const idOf = (n: number) => `20261201T1200000${String(n).padStart(2, '0')}Z-${n.toString(16).padStart(8, '0')}`;

function recording(n: number, over: Partial<Recording> = {}): Recording {
  const body = { model: 'gpt-recorded', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: `Question ${n}` }] };
  return {
    version: 1,
    id: idOf(n),
    recordedAt: `2026-12-01T12:00:00.0${String(n).padStart(2, '0')}Z`,
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'https://api.openai.com/v1',
    path: '/chat/completions',
    model: 'gpt-recorded',
    request: { headers: {}, body },
    response: { status: 200, streamed: false, body: fakeNonStreamBody(body, 'openai.chat') },
    timing: { firstByteMs: 5, totalMs: 100 },
    usage: usage(),
    ...over,
  };
}

function result(n: number, target: Target, over: Partial<ReplayResult> = {}): ReplayResult {
  return {
    version: 1,
    runId: RUN_ID,
    callId: idOf(n),
    target,
    path: target.provider === 'openai' ? 'same-format' : 'converted',
    status: 'ok',
    answer: { text: `answer ${n}`, toolCalls: [], finish: 'stop' },
    notCarriedOver: [],
    timing: { totalMs: 50 },
    usage: usage(),
    costUsd: null,
    change: { score: 0, flags: [] },
    ...over,
  };
}

const changed = (score: number, flags: Flag[] = []) => ({ change: { score, flags } });
const failed = (reason = 'the provider answered 500'): Partial<ReplayResult> => ({
  status: 'error', reason, answer: null, usage: null, ...changed(1, ['failed']),
});
const notReplayed: Partial<ReplayResult> = { status: 'cannot-replay', reason: 'it uses MCP servers', answer: null, usage: null, change: null };

function run(n: number, targets: Target[] = [A]): RunFile {
  const callIds = Array.from({ length: n }, (_, i) => idOf(i + 1));
  return {
    version: 1, id: RUN_ID, createdAt: '2026-12-16T12:00:00.000Z', groupId: 'g-1', groupName: 'support', callIds, targets, status: 'done',
    counts: { total: n * targets.length, ok: 0, error: 0, cannotReplay: 0, cancelled: 0 },
  };
}

const PRICES: Record<string, Price> = {
  'openai:fake-a': { inputPerMTok: 2, outputPerMTok: 8, asOf: '2026-12-10' },
  'openai:gpt-recorded': { inputPerMTok: 1, outputPerMTok: 4, asOf: '2026-12-11' },
};

describe('per-target counts', () => {
  it('puts each answer sent in exactly one of five buckets: failed, not measured, flagged, same, differs', () => {
    const view = buildRunView(
      run(6),
      [
        result(1, A),
        result(2, A, changed(0.4)),
        result(3, A, changed(1, ['invalid-json'])),
        // a score of 0 with a flag is not the same
        result(4, A, changed(0, ['much-longer'])),
        // an answer that could not be measured is not the same either
        result(5, A, { change: null }),
        result(6, A, failed()),
      ],
      [1, 2, 3, 4, 5, 6].map((n) => recording(n)),
      {},
    );
    expect(view.targets).toHaveLength(1);
    // flagged answers are not also counted as differing, and an unmeasured one is not counted as either
    expect(view.targets[0]).toMatchObject({ target: A, ok: 5, same: 1, differs: 1, flagged: 2, notMeasured: 1, failed: 1, cannotReplay: 0 });
    const t = view.targets[0];
    expect(t.same + t.differs + t.flagged + t.notMeasured + t.failed).toBe(6);
  });

  it('says when a model’s cost rests on token counts that were estimated', () => {
    const view = buildRunView(
      run(2, [A, B]),
      [result(1, A), result(2, A, { usage: usage(1000, 500, true) }), result(1, B), result(2, B), result(2, B, failed())],
      [recording(1), recording(2)],
      {},
    );
    expect(view.targets.map((t) => [t.target.id, t.estimated])).toEqual([
      [A.id, true],
      [B.id, false],
    ]);
  });

  it('keeps calls that could not be replayed out of the five buckets', () => {
    const view = buildRunView(run(3), [result(1, A), result(2, A, notReplayed), result(3, A, failed())], [1, 2, 3].map((n) => recording(n)), {});
    const t = view.targets[0];
    expect(t).toMatchObject({ same: 1, differs: 0, flagged: 0, notMeasured: 0, failed: 1, cannotReplay: 1 });
    expect(t.same + t.differs + t.flagged + t.notMeasured + t.failed).toBe(2);
  });

  it('counts calls that could not be replayed, and leaves out results for targets the run did not have', () => {
    const view = buildRunView(run(2, [A, B]), [result(1, A, notReplayed), result(2, B), result(2, makeTarget('google', 'g'))], [recording(1), recording(2)], {});
    expect(view.targets.map((t) => [t.target.id, t.ok, t.cannotReplay])).toEqual([
      [A.id, 0, 1],
      [B.id, 1, 0],
    ]);
    expect(view.rows.flatMap((row) => row.results.map((r) => r.targetId))).not.toContain('google-g');
  });
});

describe('why answers failed (0.3)', () => {
  it('gives each model the first failure in the run’s order of calls, with the provider’s status, and none when nothing failed', () => {
    const C = makeTarget('google', 'gemini-x');
    const recs = [1, 2, 3].map((n) => recording(n));
    const view = buildRunView(
      run(3, [A, B, C]),
      [
        result(1, A),
        result(2, A, { ...failed('fake failure'), httpStatus: 500, attempts: 3 }),
        result(3, A, { ...failed('network error: other side closed'), attempts: 1 }),
        // a model the run stopped sending to after a 401: its own words are in run.json
        result(1, B, { ...failed('Incorrect API key provided: Bearer [key]'), httpStatus: 401, attempts: 1 }),
        result(2, B, { ...failed('not sent: this model answered 401 to an earlier request in this run, so nothing more was sent to it'), attempts: 0 }),
        result(3, B, { ...failed('not sent: this model answered 401 to an earlier request in this run, so nothing more was sent to it'), attempts: 0 }),
        result(1, C),
        result(2, C),
        result(3, C),
      ],
      recs,
      {},
    );
    const first = (t: Target) => view.targets.find((x) => x.target.id === t.id)!.firstError;
    expect(first(A)).toEqual({ reason: 'fake failure', httpStatus: 500, stopped: false });
    expect(first(C)).toBeNull();
    // without a stop in run.json, the first answer that was sent
    expect(first(B)).toEqual({ reason: 'Incorrect API key provided: Bearer [key]', httpStatus: 401, stopped: false });

    const stopped = buildRunView({ ...run(3, [A, B, C]), stopped: [{ targetId: B.id, httpStatus: 401, reason: 'Incorrect API key provided: Bearer [key]' }] }, [
      result(1, B, { ...failed('not sent: this model answered 401 to an earlier request in this run, so nothing more was sent to it'), attempts: 0 }),
    ], recs, {});
    expect(stopped.targets.find((x) => x.target.id === B.id)!.firstError).toEqual({ reason: 'Incorrect API key provided: Bearer [key]', httpStatus: 401, stopped: true });
  });
});

describe('costs', () => {
  it('costs each target from its answers, with the price and where it came from', () => {
    const view = buildRunView(run(3, [A, B]), [1, 2, 3].flatMap((n) => [result(n, A), result(n, B)]), [1, 2, 3].map((n) => recording(n)), PRICES);
    const [a, b] = view.targets;
    // 1000 in at $2 and 500 out at $8 per million, three times
    expect(a.costUsd).toBeCloseTo(0.018, 12);
    expect(a.costPer1000).toBeCloseTo(6, 9);
    expect(a.price).toEqual({ source: 'override', asOf: '2026-12-10' });
    // the bundled price: $2 in, $10 out
    expect(b.costUsd).toBeCloseTo(0.021, 12);
    expect(b.price).toEqual({ source: 'bundled', asOf: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(view.rows[0].results.map((r) => r.costUsd)).toEqual([expect.closeTo(0.006, 12), expect.closeTo(0.007, 12)]);
  });

  it('counts only answers: a failure adds nothing and does not count toward the cost per 1,000', () => {
    const view = buildRunView(run(2), [result(1, A), result(2, A, failed())], [recording(1), recording(2)], PRICES);
    expect(view.targets[0].costUsd).toBeCloseTo(0.006, 12);
    expect(view.targets[0].costPer1000).toBeCloseTo(6, 9);
    expect(view.rows.find((row) => row.callId === idOf(2))!.results[0].costUsd).toBeNull();
  });

  it('is unknown as soon as one answer has no usage or the model has no price', () => {
    const noUsage = buildRunView(run(2), [result(1, A), result(2, A, { usage: null })], [recording(1), recording(2)], PRICES);
    expect(noUsage.targets[0]).toMatchObject({ costUsd: null, costPer1000: null, price: { source: 'override' } });
    const noPrice = buildRunView(run(1), [result(1, A)], [recording(1)], {});
    expect(noPrice.targets[0]).toMatchObject({ costUsd: null, costPer1000: null, price: null });
    expect(noPrice.rows[0].results[0].costUsd).toBeNull();
    // and with no answers at all there is nothing to cost
    const none = buildRunView(run(1), [result(1, A, failed())], [recording(1)], PRICES);
    expect(none.targets[0]).toMatchObject({ costUsd: null, costPer1000: null });
  });

  it('costs the baseline from the recorded usage, each call at its recorded model’s price', () => {
    const recs = [recording(1), recording(2), recording(3, { model: 'fake-a' })];
    const view = buildRunView(run(3), [], recs, PRICES);
    // two at $1/$4 (0.003 each) and one at $2/$8 (0.006)
    expect(view.baseline).toMatchObject({ model: 'gpt-recorded', calls: 3, estimated: false });
    expect(view.baseline.costUsd).toBeCloseTo(0.012, 12);
    expect(view.baseline.costPer1000).toBeCloseTo(4, 9);
    expect(buildRunView(run(3), [], [...recs.slice(0, 2), recording(3, { usage: null })], PRICES).baseline.costUsd).toBeNull();
    expect(buildRunView(run(3), [], [...recs.slice(0, 2), recording(3, { model: 'unpriced' })], PRICES).baseline.costUsd).toBeNull();
    expect(buildRunView(run(3), [], [...recs.slice(0, 2), recording(3, { model: null })], PRICES).baseline.costUsd).toBeNull();
  });

  it('says when the baseline cost rests on estimated token counts', () => {
    const view = buildRunView(run(2), [], [recording(1), recording(2, { usage: usage(10, 10, true) })], PRICES);
    expect(view.baseline.estimated).toBe(true);
  });

  it('never lets a hand-edited negative token count lower a cost', () => {
    const view = buildRunView(run(2), [], [recording(1), recording(2, { usage: usage(-1_000_000, 0) })], PRICES);
    expect(view.baseline.costUsd).toBeCloseTo(0.003, 12);
  });
});

describe('the baseline', () => {
  it('names the most common recorded model and counts the calls still stored', () => {
    const view = buildRunView(run(4), [], [recording(1, { model: 'x' }), recording(2), recording(3)], {});
    expect(view.baseline).toMatchObject({ model: 'gpt-recorded', calls: 3 });
  });

  it('leaves out recorded calls that failed, as the board’s starter does: the cost stays known and the times are the answers’ (FR I1, BUG M1)', () => {
    const limited = { status: 429, streamed: false, body: { error: { message: 'rate limited' } } };
    const recs = [
      recording(1, { timing: { firstByteMs: 1, totalMs: 1000 } }),
      recording(2, { timing: { firstByteMs: 1, totalMs: 1200 } }),
      recording(3, { model: 'gpt-other', usage: null, response: limited, timing: { firstByteMs: 1, totalMs: 20 } }),
    ];
    const view = buildRunView(run(3), [result(1, A), result(2, A), result(3, A, notReplayed)], recs, PRICES);
    // all three are still stored; two succeeded
    expect(view.baseline).toMatchObject({ model: 'gpt-recorded', calls: 3, ok: 2, medianMs: 1100, estimated: false });
    expect(view.baseline.costUsd).toBeCloseTo(0.006, 12);
    expect(view.baseline.costPer1000).toBeCloseTo(3, 9);

    // one call each: the model shown is the one that answered, not the one that failed
    const tie = buildRunView(run(2), [], [recording(1, { model: 'gpt-other', response: limited, usage: null }), recording(2)], PRICES);
    expect(tie.baseline).toMatchObject({ model: 'gpt-recorded', calls: 2, ok: 1 });
  });

  it('says where the recorded model’s price came from, as each target does', () => {
    const recs = [recording(1), recording(2)];
    expect(buildRunView(run(2), [], recs, PRICES).baseline.price).toEqual({ source: 'override', asOf: '2026-12-11' });
    expect(buildRunView(run(2), [], recs, {}).baseline.price).toBeNull();
    const claude = [1, 2].map((n) => recording(n, { provider: 'anthropic', kind: 'anthropic.messages', model: 'claude-sonnet-5' }));
    expect(buildRunView(run(2), [], claude, {}).baseline.price).toEqual({ source: 'bundled', asOf: '2026-12-17' });
  });

  it('prices the cache hits Anthropic reported at the model’s cache-hit rate, for the recorded calls and the answers alike', () => {
    // 1,000 uncached and 9,000 read from the cache, 500 out
    const cached: Usage = {
      inputTokens: 10_000,
      outputTokens: 500,
      estimated: false,
      raw: { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 500 },
    };
    const claude = [1, 2].map((n) => recording(n, { provider: 'anthropic', kind: 'anthropic.messages', model: 'claude-sonnet-5-5', usage: cached }));
    const view = buildRunView(run(2, [B]), [result(1, B, { usage: cached }), result(2, B, { usage: cached })], claude, {});
    // Sonnet 5.5: $2 input, $0.10 a cache hit, $10 output
    expect(view.baseline.costUsd).toBeCloseTo((2 * (1000 * 2 + 9000 * 0.1 + 500 * 10)) / 1e6, 12);
    // Sonnet 5: $2 input, $0.20 a cache hit, $10 output
    expect(view.targets[0].costUsd).toBeCloseTo((2 * (1000 * 2 + 9000 * 0.2 + 500 * 10)) / 1e6, 12);
    expect(view.rows[0].results[0].costUsd).toBeCloseTo((1000 * 2 + 9000 * 0.2 + 500 * 10) / 1e6, 12);
  });

  it('counts the recorded calls whose times are in fast mode: as their usage reports, or where it does not say, as their request asked', () => {
    const anthropic = (n: number, body: Record<string, unknown>, usage: Usage | null, over: Partial<Recording> = {}) =>
      recording(n, { provider: 'anthropic', kind: 'anthropic.messages', model: 'claude-opus-5-5', request: { headers: {}, body: { model: 'claude-opus-5-5', ...body } }, usage, ...over });
    const reported = (speed: string): Usage => ({ inputTokens: 10, outputTokens: 5, estimated: false, raw: { input_tokens: 10, output_tokens: 5, speed } });
    const recs = [
      anthropic(1, { speed: 'fast' }, reported('fast')),
      // the usage does not say: the request asked for fast mode
      anthropic(2, { speed: 'fast' }, usage()),
      // the provider says it ran at standard speed, whatever was asked
      anthropic(3, { speed: 'fast' }, reported('standard')),
      anthropic(4, {}, usage()),
      // a call that failed gives no time, so it is not counted
      anthropic(5, { speed: 'fast' }, null, { response: { status: 429, streamed: false, body: { error: { message: 'slow down' } } } }),
    ];
    expect(buildRunView(run(5), [], recs, {}).baseline).toMatchObject({ ok: 4, fastMode: 2 });
    expect(buildRunView(run(2), [], [recording(1), recording(2)], {}).baseline.fastMode).toBe(0);
  });

  it('prices recorded calls whose request asked for fast mode at the fast-mode prices when their usage names no speed, as the page calls them fast', () => {
    const asked = [1, 2].map((n) =>
      recording(n, {
        provider: 'anthropic',
        kind: 'anthropic.messages',
        model: 'claude-opus-5-5',
        request: { headers: {}, body: { model: 'claude-opus-5-5', speed: 'fast' } },
        usage: { inputTokens: 10_000, outputTokens: 2000, estimated: false, raw: { input_tokens: 10_000, output_tokens: 2000 } },
      }),
    );
    const view = buildRunView(run(2), [], asked, {});
    expect(view.baseline.fastMode).toBe(2);
    // Opus 5.5 in fast mode: $8 input, $40 output
    expect(view.baseline.costUsd).toBeCloseTo((2 * (10_000 * 8 + 2000 * 40)) / 1e6, 12);
  });

  it('adds US-only inference’s 1.1x to the recorded calls and to the answers sent with it, but not to a converted answer', () => {
    const geo = (n: number) =>
      recording(n, {
        provider: 'anthropic',
        kind: 'anthropic.messages',
        model: 'claude-sonnet-5-5',
        request: { headers: {}, body: { model: 'claude-sonnet-5-5', inference_geo: 'us' } },
        usage: usage(),
      });
    // 1,000 in and 500 out: Sonnet 5.5 at $2 and $10, Sonnet 5 likewise
    const view = buildRunView(run(1, [B]), [result(1, B, { path: 'same-format' })], [geo(1)], {});
    expect(view.baseline.costUsd).toBeCloseTo(((1000 * 2 + 500 * 10) * 1.1) / 1e6, 12);
    expect(view.targets[0].costUsd).toBeCloseTo(((1000 * 2 + 500 * 10) * 1.1) / 1e6, 12);
    // a call recorded on OpenAI is converted: no inference_geo is sent
    const openai = recording(1, { request: { headers: {}, body: { model: 'gpt-recorded', inference_geo: 'us' } } });
    expect(buildRunView(run(1, [B]), [result(1, B)], [openai], {}).targets[0].costUsd).toBeCloseTo((1000 * 2 + 500 * 10) / 1e6, 12);
  });

  it('prices recorded calls that ran in fast mode at the fast-mode prices, and as unknown on a model that has none', () => {
    const fast: Usage = { inputTokens: 1000, outputTokens: 500, estimated: false, raw: { input_tokens: 1000, output_tokens: 500, speed: 'fast' } };
    const opus = [1, 2].map((n) => recording(n, { provider: 'anthropic', kind: 'anthropic.messages', model: 'claude-opus-5-5', usage: fast }));
    // Opus 5.5 in fast mode: $8 input, $40 output
    expect(buildRunView(run(2), [], opus, {}).baseline.costUsd).toBeCloseTo((2 * (1000 * 8 + 500 * 40)) / 1e6, 12);
    const sonnet = [1, 2].map((n) => recording(n, { provider: 'anthropic', kind: 'anthropic.messages', model: 'claude-sonnet-5-5', usage: fast }));
    const view = buildRunView(run(2), [], sonnet, {});
    expect(view.baseline.costUsd).toBeNull();
    // the price is still said to be the bundled one: the cost is unknown, not unpriced
    expect(view.baseline.price).toEqual({ source: 'bundled', asOf: '2026-12-17' });
  });
});

describe('times', () => {
  it('gives the median and the 95th percentile of the answers and of the recorded calls', () => {
    const times = [40, 10, 30, 20, 50];
    const view = buildRunView(
      run(5),
      times.map((ms, i) => result(i + 1, A, { timing: { totalMs: ms } })),
      times.map((ms, i) => recording(i + 1, { timing: { firstByteMs: 1, totalMs: ms * 2 } })),
      {},
    );
    expect(view.targets[0]).toMatchObject({ medianMs: 30, p95Ms: 50 });
    expect(view.baseline).toMatchObject({ medianMs: 60, p95Ms: 100 });
  });

  it('takes the middle two for an even count and the nearest rank for p95', () => {
    const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
    const view = buildRunView(
      run(20),
      twenty.map((ms) => result(ms, A, { timing: { totalMs: ms } })),
      twenty.map((n) => recording(n)),
      {},
    );
    expect(view.targets[0]).toMatchObject({ medianMs: 10.5, p95Ms: 19 });
  });

  it('times only answers, and has no times without any', () => {
    const view = buildRunView(run(2), [result(1, A, { timing: { totalMs: 10 } }), result(2, A, { ...failed(), timing: { totalMs: 900 } })], [], {});
    expect(view.targets[0]).toMatchObject({ medianMs: 10, p95Ms: 10 });
    const none = buildRunView(run(1), [result(1, A, failed())], [], {});
    expect(none.targets[0]).toMatchObject({ medianMs: null, p95Ms: null });
  });
});

describe('rows', () => {
  it('puts rows with a flagged result first, then the biggest change first', () => {
    const view = buildRunView(
      run(5, [A, B]),
      [
        result(1, A, changed(0)),
        result(2, A, changed(0.4)),
        result(3, A, changed(0.2, ['much-longer'])),
        result(4, A, changed(0.1)),
        result(4, B, changed(0.9)),
      ],
      [1, 2, 3, 4, 5].map((n) => recording(n)),
      {},
    );
    expect(view.rows.map((row) => row.callId)).toEqual([idOf(3), idOf(4), idOf(2), idOf(1), idOf(5)]);
  });

  it('holds the preview, the recorded answer and each target’s result, in the order of the run’s targets', () => {
    const view = buildRunView(
      run(1, [A, B]),
      [result(1, B, { notCarriedOver: ['n: sent as 1'], reason: 'the change could not be measured for this answer', change: null }), result(1, A, failed('boom'))],
      [recording(1)],
      {},
    );
    const [row] = view.rows;
    expect(row).toMatchObject({ callId: idOf(1), preview: 'Question 1', recordedAt: recording(1).recordedAt });
    expect(row.baseline).toEqual({ text: 'Fake answer from gpt-recorded to: Question 1', toolCalls: [], finish: 'stop' });
    expect(row.results).toEqual([
      {
        targetId: A.id, status: 'error', reason: 'boom', answer: null, change: { score: 1, flags: ['failed'] }, costUsd: null, estimated: false, totalMs: 50,
        notCarriedOver: [], libraryWarnings: [],
      },
      {
        targetId: B.id, status: 'ok', reason: 'the change could not be measured for this answer', answer: { text: 'answer 1', toolCalls: [], finish: 'stop' },
        change: null, costUsd: expect.any(Number), estimated: false, totalMs: 50, notCarriedOver: ['n: sent as 1'], libraryWarnings: [],
      },
    ]);
    expect(row.results[0]).not.toHaveProperty('raw');
  });

  it('says of each answer whether its cost rests on token counts that were estimated', () => {
    const view = buildRunView(
      run(2, [A]),
      [result(1, A, { usage: usage(1000, 500, true) }), result(2, A)],
      [recording(1), recording(2)],
      PRICES,
    );
    const byCall = new Map(view.rows.map((row) => [row.callId, row.results[0]]));
    expect(byCall.get(idOf(1))).toMatchObject({ costUsd: expect.any(Number), estimated: true });
    expect(byCall.get(idOf(2))).toMatchObject({ costUsd: expect.any(Number), estimated: false });
  });

  it('keeps a row for a call whose recording is gone, with no preview and no baseline', () => {
    const view = buildRunView(run(2), [result(1, A), result(2, A)], [recording(2)], {});
    expect(view.rows.find((row) => row.callId === idOf(1))).toMatchObject({ preview: '', recordedAt: '', baseline: null });
    expect(view.baseline.calls).toBe(1);
  });

  it('has no baseline answer for a recorded body it cannot read', () => {
    const view = buildRunView(run(1), [], [recording(1, { response: { status: 200, streamed: false, body: 'not json' } })], {});
    expect(view.rows[0].baseline).toBeNull();
  });
});

// ---- what the prompt compares (0.3): worked out again from the stored answers, nothing sent

describe('compare', () => {
  const chat = (text: string) => ({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
  /** A call recorded with `text` as its answer. */
  const said = (n: number, text: string) => recording(n, { response: { status: 200, streamed: false, body: chat(text) } });
  const answered = (n: number, target: Target, text: string, score: number) =>
    result(n, target, { answer: { text, toolCalls: [], finish: 'stop' }, change: { score, flags: [] } });
  // two calls: the label stays, the reason is reworded
  const calls = [said(1, 'order_status\nThe customer asks where the order is.'), said(2, 'refund\nThe customer wants money back.')];
  const results = [
    answered(1, A, 'order_status\nThe customer wants to know where their order is.', 0.4),
    answered(2, A, 'refund\nThe customer would like a refund for the boots.', 0.6),
    answered(1, B, 'order_status\nThe customer asks where the order is.', 0),
    answered(2, B, 'shipping\nThe customer wants money back.', 0.2),
  ];

  it('without a choice, keeps each answer’s stored change, and names what the usual rule compares', () => {
    const view = buildRunView(run(2, [A, B]), results, calls, {});
    expect(view.targets.map((t) => [t.same, t.differs])).toEqual([[0, 2], [1, 1]]);
    expect(view.compare).toMatchObject({ chosen: null, mode: 'whole' });
  });

  it('on the first line, counts again from the stored answers: a reworded reason is the same', () => {
    const view = buildRunView(run(2, [A, B]), results, calls, {}, 'first-line');
    expect(view.targets.map((t) => [t.same, t.differs])).toEqual([[2, 0], [1, 1]]);
    expect(view.compare).toMatchObject({ chosen: 'first-line', mode: 'first-line' });
    const row = view.rows.find((r) => r.callId === idOf(1))!;
    expect(row.results.map((r) => r.change)).toEqual([{ score: 0, flags: [] }, { score: 0, flags: [] }]);
  });

  it('says what each choice gives, for the menu', () => {
    const { choices } = buildRunView(run(2, [A, B]), results, calls, {}).compare;
    expect(choices).toEqual([
      { mode: 'whole', available: true, same: 1, total: 4 },
      { mode: 'first-line', available: true, same: 3, total: 4 },
      { mode: 'json', available: false, same: 1, total: 4 },
      { mode: 'tools', available: false, same: 4, total: 4 },
    ]);
  });

  it('gives each model the median share changed of its answers that differ, and their range', () => {
    const view = buildRunView(run(3, [A, B]), [...results, answered(3, A, 'x', 0.1)], [...calls, said(3, 'y')], {});
    expect(view.targets[0]).toMatchObject({ medianChange: 0.4, changeRange: { low: 0.1, high: 0.6 } });
    expect(view.targets[1]).toMatchObject({ medianChange: 0.2, changeRange: { low: 0.2, high: 0.2 } });
    // nothing differs: nothing to give
    const same = buildRunView(run(2, [A, B]), results, calls, {}, 'first-line');
    expect(same.targets[0]).toMatchObject({ medianChange: null, changeRange: null });
  });

  it('keeps the stored change of an answer whose recording is gone', () => {
    const view = buildRunView(run(2, [A]), results.slice(0, 2), [calls[1]], {}, 'first-line');
    expect(view.rows.find((r) => r.callId === idOf(1))!.results[0].change).toEqual({ score: 0.4, flags: [] });
    expect(view.targets[0]).toMatchObject({ same: 1, differs: 1 });
  });

  it('names the recorded model’s provider, so a replay on it can be told from another model', () => {
    expect(buildRunView(run(1), [], [recording(1)], {}).baseline.provider).toBe('openai');
    expect(buildRunView(run(1), [], [], {}).baseline.provider).toBeNull();
  });
});
