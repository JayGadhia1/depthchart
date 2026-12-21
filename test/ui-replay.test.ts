import { expect, it } from 'vitest';
import {
  createEngine,
  DEFAULT_CAP as SERVER_DEFAULT_CAP,
  MAX_CAP as SERVER_MAX_CAP,
  MAX_MODEL_LENGTH as SERVER_MAX_MODEL_LENGTH,
  MAX_TARGETS as SERVER_MAX_TARGETS,
  RunRefusedError,
} from '../src/replay/engine.js';
import { createKeys } from '../src/replay/keys.js';
import { makeTarget } from '../src/replay/types.js';
import { createEventHub } from '../src/server/events.js';
import type { CallSummary, Estimate, KeySources, Recording } from '../src/shared/types.js';
import {
  callChoices,
  callIdsFor,
  capAdvice,
  DEFAULT_CAP,
  ESTIMATE_MINUTES,
  estimateRequest,
  repositoryChoiceShown,
  flowReducer,
  flowView,
  initialFlow,
  keysToAsk,
  MAX_CAP,
  MAX_MODEL_LENGTH,
  MAX_TARGETS,
  readiness,
  reasonsOf,
  selectionKey,
  targetErrors,
  targetKey,
  againShown,
  cheaperModel,
  perMillion,
  promptTokens,
  suggestModels,
  targetsOf,
  type Estimated,
  type Flow,
  type FlowAction,
  type Selection,
} from '../ui/src/replay.js';
import type { PricedModel } from '../src/shared/types.js';
import { fakeNonStreamBody } from './fakes/provider.js';
import { tmpDir } from './helpers.js';

const NO_KEYS: KeySources = { openai: null, anthropic: null, google: null };

function estimate(over: Partial<Estimate> = {}): Estimate {
  return {
    requests: 4,
    maxRequests: 12,
    cannotReplay: [],
    fromCases: 0,
    fromRepository: 0,
    undercounted: 0,
    rebuilt: 0,
    fromCaseTurns: 0,
    perTarget: [],
    overCap: false,
    missingKeys: [],
    confirm: 'c0de',
    ...over,
  };
}

it('takes two models for one exactly when the server does, no more and no fewer', () => {
  // the server adds a short hash where making a name file-safe changed it, so these are all different models
  const names = [
    ['openai', 'gpt-x'],
    ['openai', 'GPT-x'],
    ['google', 'gpt-x'],
    ['anthropic', 'Claude Sonnet/5'],
    ['anthropic', 'claude-sonnet-5'],
    ['anthropic', 'claude sonnet 5'],
    ['google', 'gemini 3.0 Pro!'],
    ['openai', 'a/b'],
    ['openai', 'a-b'],
    ['openai', 'a_b'],
    ['openai', 'a:b'],
    ['google', 'a/b'],
  ] as const;
  for (const a of names) {
    for (const b of names) {
      const server = makeTarget(a[0], a[1]).id === makeTarget(b[0], b[1]).id;
      expect(targetKey(a[0], a[1]) === targetKey(b[0], b[1]), `${a.join(':')} and ${b.join(':')}`).toBe(server);
    }
  }
  // the dialog sends a model id without the spaces around it, so they make no other model
  expect(targetKey('openai', ' gpt-x ')).toBe(targetKey('openai', 'gpt-x'));
});

it('checks each model id the way the server will', () => {
  expect(
    targetErrors([
      { provider: 'openai', model: 'fake-terse' },
      { provider: 'openai', model: '  ' },
      { provider: 'openai', model: 'x'.repeat(201) },
      { provider: 'openai', model: 'bad\u0007id' },
      { provider: 'openai', model: ' fake-terse ' },
      { provider: 'anthropic', model: 'fake-terse' },
      // the server keeps these apart: a model id's case and its slashes count
      { provider: 'openai', model: 'FAKE-terse' },
      { provider: 'openai', model: 'a/b' },
      { provider: 'openai', model: 'a-b' },
    ]),
  ).toEqual([
    undefined,
    'Type a model id.',
    'A model id has at most 200 characters.',
    'A model id cannot contain control characters.',
    'This model is already in the list.',
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

it('changes its key whenever anything that decides what is sent changes', () => {
  const base = { targets: [{ provider: 'openai' as const, model: 'fake-terse' }], calls: 'all' as const, cap: null };
  const key = selectionKey(base);
  expect(selectionKey({ ...base })).toBe(key);
  // spaces around a model id are not sent, so they do not change the run
  expect(selectionKey({ ...base, targets: [{ provider: 'openai', model: ' fake-terse ' }] })).toBe(key);
  expect(selectionKey({ ...base, targets: [{ provider: 'openai', model: 'fake-wordy' }] })).not.toBe(key);
  expect(selectionKey({ ...base, targets: [{ provider: 'google', model: 'fake-terse' }] })).not.toBe(key);
  expect(selectionKey({ ...base, calls: 10 })).not.toBe(key);
  expect(selectionKey({ ...base, cap: 400 })).not.toBe(key);
});

it('offers all calls or the newest few, and picks those ids newest first', () => {
  expect(callChoices(1)).toEqual([{ value: 'all', label: 'The only call' }]);
  expect(callChoices(30)).toEqual([
    { value: 'all', label: 'All 30 calls' },
    { value: '10', label: 'The newest 10' },
    { value: '25', label: 'The newest 25' },
  ]);
  const calls = [{ id: 'new' }, { id: 'mid' }, { id: 'old' }];
  expect(callIdsFor(calls, 'all')).toEqual(['new', 'mid', 'old']);
  expect(callIdsFor(calls, 2)).toEqual(['new', 'mid']);
});

it('is ready to run only for a fresh estimate the user has on screen', () => {
  const fresh = { estimate: estimate(), estimateKey: 'k', key: 'k', keys: NO_KEYS, starting: false };
  expect(readiness(fresh)).toEqual({ ready: true, blockers: [] });
  expect(readiness({ ...fresh, estimate: null, estimateKey: null })).toEqual({
    ready: false,
    blockers: ['Estimate first: nothing is sent until you have seen what the run would send and cost.'],
  });
  expect(readiness({ ...fresh, key: 'changed' })).toEqual({
    ready: false,
    blockers: ['The choices changed since the estimate. Estimate again.'],
  });
  expect(readiness({ ...fresh, starting: true })).toEqual({ ready: false, blockers: [] });
});

it('says nothing is sent when every call was left out because the folder came with it, not that none can be replayed (0.3.0)', () => {
  const fresh = { estimateKey: 'k', key: 'k', keys: NO_KEYS, starting: false };
  const reason = 'it was not recorded on this machine';
  const all = estimate({ requests: 0, cannotReplay: [{ callId: 'c1', reason, fromRepository: true }, { callId: 'c2', reason, fromRepository: true }] });
  expect(readiness({ ...fresh, estimate: all }).blockers).toEqual(['Every call was left out, so there is nothing to send.']);
  // with one that cannot be sent at all, as before
  const mixed = estimate({ requests: 0, cannotReplay: [{ callId: 'c1', reason, fromRepository: true }, { callId: 'c2', reason: 'it streams audio' }] });
  expect(readiness({ ...fresh, estimate: mixed }).blockers).toEqual(['None of these calls can be replayed, so there is nothing to send.']);
});

it('is not ready while the run is over the cap, sends nothing, or lacks a key', () => {
  const fresh = { estimateKey: 'k', key: 'k', keys: NO_KEYS, starting: false };
  expect(readiness({ ...fresh, estimate: estimate({ requests: 0 }) }).blockers).toEqual([
    'None of these calls can be replayed, so there is nothing to send.',
  ]);
  expect(readiness({ ...fresh, estimate: estimate({ requests: 450, overCap: true }) }).blockers).toEqual([
    'The run is over the cap. Raise the cap for this run, or replay fewer calls.',
  ]);
  expect(readiness({ ...fresh, estimate: estimate({ missingKeys: ['openai', 'google'] }) }).blockers).toEqual([
    'Save an API key for OpenAI and Google first.',
  ]);
  // a key saved after the estimate counts at once: the server checks keys again when the run starts
  expect(readiness({ ...fresh, keys: { ...NO_KEYS, openai: 'session' }, estimate: estimate({ missingKeys: ['openai'] }) })).toEqual({
    ready: true,
    blockers: [],
  });
});

it('asks for a key only for providers that are chosen and have none', () => {
  const targets = [
    { provider: 'openai' as const, model: 'a' },
    { provider: 'google' as const, model: 'b' },
    { provider: 'google' as const, model: 'c' },
  ];
  expect(keysToAsk(targets, { openai: 'env', anthropic: null, google: null })).toEqual(['google']);
  expect(keysToAsk(targets, { openai: 'session', anthropic: null, google: 'env' })).toEqual([]);
  expect(keysToAsk(targets, null)).toEqual([]);
});

it('offers to raise the cap to what the run needs, up to the most one run may send', () => {
  expect(capAdvice(estimate(), null)).toBeNull();
  expect(capAdvice(estimate({ requests: 450, overCap: true }), null)).toEqual({ cap: 200, raiseTo: 450 });
  expect(capAdvice(estimate({ requests: 900, overCap: true }), 450)).toEqual({ cap: 450, raiseTo: 900 });
  expect(capAdvice(estimate({ requests: 5000, overCap: true }), null)).toEqual({ cap: 200, raiseTo: 5000 });
  expect(capAdvice(estimate({ requests: 5001, overCap: true }), null)).toEqual({ cap: 200, raiseTo: null });
});

it('groups the calls that cannot be replayed by why, most common first', () => {
  expect(
    reasonsOf([
      { callId: 'a', reason: 'streamed response could not be assembled' },
      { callId: 'b', reason: 'the request uses a feature the target lacks' },
      { callId: 'c', reason: 'streamed response could not be assembled' },
    ]),
  ).toEqual([
    { reason: 'streamed response could not be assembled', count: 2 },
    { reason: 'the request uses a feature the target lacks', count: 1 },
  ]);
});

it('is not ready while a newer estimate is on its way', () => {
  const fresh = { estimate: estimate(), estimateKey: 'k', key: 'k', keys: NO_KEYS, starting: false };
  expect(readiness({ ...fresh, estimating: true })).toEqual({ ready: false, blockers: ['Wait for the new estimate.'] });
});

// ---- the estimate-and-run flow: what guards spending

const ALL: Selection = { targets: [{ provider: 'openai', model: ' fake-terse ' }], calls: 'all', cap: null };
const CALLS = [{ id: 'c3' }, { id: 'c2' }, { id: 'c1' }];

it('builds the estimate request and its key from one selection, so the key names exactly what was sent', () => {
  expect(estimateRequest('g1', CALLS, ALL)).toEqual({
    body: { groupId: 'g1', callIds: ['c3', 'c2', 'c1'], targets: [{ provider: 'openai', model: 'fake-terse' }] },
    key: selectionKey(ALL),
  });
  const narrower: Selection = { ...ALL, calls: 2, cap: 450 };
  expect(estimateRequest('g1', CALLS, narrower)).toEqual({
    body: { groupId: 'g1', callIds: ['c3', 'c2'], targets: [{ provider: 'openai', model: 'fake-terse' }], cap: 450 },
    key: selectionKey(narrower),
  });
  expect(selectionKey(narrower)).not.toBe(selectionKey(ALL));
});

it('asks for the calls the folder came with only when they are ticked, and files the estimate under that choice (0.3.0)', () => {
  const ticked: Selection = { ...ALL, includeRepository: true };
  expect(estimateRequest('g1', CALLS, ticked)).toEqual({
    body: { groupId: 'g1', callIds: ['c3', 'c2', 'c1'], targets: [{ provider: 'openai', model: 'fake-terse' }], includeRepository: true },
    key: selectionKey(ticked),
  });
  // an estimate without them cannot start a run with them, nor the other way round
  expect(selectionKey(ticked)).not.toBe(selectionKey(ALL));
  // unticked is the default: the same choice as saying nothing
  expect(selectionKey({ ...ALL, includeRepository: false })).toBe(selectionKey(ALL));
  expect(estimateRequest('g1', CALLS, { ...ALL, includeRepository: false }).body).not.toHaveProperty('includeRepository');
});

it('offers to include the calls the folder came with only where there are some, or the estimate left some out', () => {
  const ours = [{ id: 'c1' }];
  const theirs = [{ id: 'c1', fromRepository: true as const }];
  expect(repositoryChoiceShown(ours, null, false)).toBe(false);
  expect(repositoryChoiceShown(theirs, null, false)).toBe(true);
  const leftOut = estimate({ cannotReplay: [{ callId: 'c9', reason: 'it was not recorded on this machine', fromRepository: true }] });
  expect(repositoryChoiceShown(ours, leftOut, false)).toBe(true);
  // a call that cannot be replayed for another reason is not this choice
  expect(repositoryChoiceShown(ours, estimate({ cannotReplay: [{ callId: 'c9', reason: 'it streams audio' }] }), false)).toBe(false);
  // once ticked it stays, so it can be unticked
  expect(repositoryChoiceShown(ours, null, true)).toBe(true);
});

const est = (key: string, confirm: string, over: Partial<Estimate> = {}): Estimated => ({
  key,
  estimate: estimate({ confirm, ...over }),
  cap: null,
});
const play = (...actions: FlowAction[]): Flow => actions.reduce(flowReducer, initialFlow);
const received = (ticket: number, estimated: Estimated): FlowAction => ({ type: 'estimate-received', ticket, estimated });
const sent = (ticket: number): FlowAction => ({ type: 'estimate-sent', ticket });

it('offers Run only for an estimate on screen for the current choices', () => {
  expect(flowView(initialFlow, 'k1', NO_KEYS)).toMatchObject({ current: null, stale: false, estimating: false, ready: false, confirm: null, canEstimate: true });
  const flow = play(sent(1), received(1, est('k1', 'code-1')));
  expect(flowView(flow, 'k1', NO_KEYS)).toMatchObject({ stale: false, ready: true, confirm: 'code-1', blockers: [] });
  expect(flowView(flow, 'k1', NO_KEYS).current?.estimate.confirm).toBe('code-1');
});

it('does not offer Run for an estimate that arrives after the choices changed', () => {
  // sent for k1; the user changes a model (now k2) before the answer comes back
  const flow = play(sent(1), received(1, est('k1', 'code-1')));
  expect(flowView(flow, 'k2', NO_KEYS)).toMatchObject({
    current: null,
    stale: true,
    ready: false,
    confirm: null,
    blockers: ['The choices changed since the estimate. Estimate again.'],
  });
});

it('keeps the newest estimate when two finish out of order', () => {
  const newerFirst = play(sent(1), sent(2), received(2, est('k2', 'code-2')), received(1, est('k1', 'code-1')));
  expect(newerFirst.estimated?.estimate.confirm).toBe('code-2');
  expect(flowView(newerFirst, 'k2', NO_KEYS)).toMatchObject({ confirm: 'code-2', estimating: false });

  // the older one landing first is not shown, and the newer is still awaited
  const olderFirst = play(sent(1), sent(2), received(1, est('k1', 'code-1')));
  expect(olderFirst.estimated).toBeNull();
  expect(flowView(olderFirst, 'k1', NO_KEYS)).toMatchObject({ estimating: true, ready: false, confirm: null });
  // nor does an older failure clear what the newer one brought
  expect(flowReducer(newerFirst, { type: 'estimate-failed', ticket: 1, error: 'old' })).toEqual(newerFirst);
});

it('drops the estimate when the server refuses to start the run', () => {
  const starting = flowReducer(play(sent(1), received(1, est('k1', 'code-1'))), { type: 'start-sent' });
  // pressed once: not again, and nothing else, while the start is on its way
  expect(flowView(starting, 'k1', NO_KEYS)).toMatchObject({ ready: false, confirm: null, canEstimate: false, canRaiseCap: false });
  const error = 'this confirmation code is more than 10 minutes old; estimate the run again';
  const refused = flowReducer(starting, { type: 'start-refused', error });
  expect(refused).toMatchObject({ estimated: null, starting: false, error });
  expect(flowView(refused, 'k1', NO_KEYS)).toMatchObject({ current: null, ready: false, confirm: null, canEstimate: true });
});

it('withholds Run while a newer estimate for the same choices is on its way', () => {
  // "Estimate again", same choices
  const again = play(sent(1), received(1, est('k1', 'code-1')), sent(2));
  expect(flowView(again, 'k1', NO_KEYS)).toMatchObject({ estimating: true, ready: false, confirm: null, canEstimate: false });
  expect(flowView(again, 'k1', NO_KEYS).current?.estimate.confirm).toBe('code-1');
  const arrived = flowReducer(again, received(2, est('k1', 'code-2')));
  expect(flowView(arrived, 'k1', NO_KEYS)).toMatchObject({ ready: true, confirm: 'code-2' });
});

it('withholds raising the cap while an estimate is on its way', () => {
  const over = play(sent(1), received(1, est('k1', 'code-1', { requests: 450, overCap: true })));
  expect(flowView(over, 'k1', NO_KEYS)).toMatchObject({ canRaiseCap: true, ready: false });
  expect(flowView(flowReducer(over, sent(2)), 'k1', NO_KEYS).canRaiseCap).toBe(false);
});

it('shows why an estimate failed, and drops the one it was replacing', () => {
  const failed = play(sent(1), received(1, est('k1', 'code-1')), sent(2), { type: 'estimate-failed', ticket: 2, error: 'a chosen call is not in this group' });
  expect(failed).toMatchObject({ estimated: null, pending: null, error: 'a chosen call is not in this group' });
  expect(flowView(failed, 'k1', NO_KEYS)).toMatchObject({ current: null, confirm: null });
});

// ---- the server's limits, which the page repeats

it('uses the server’s own limits', () => {
  expect({ MAX_TARGETS, DEFAULT_CAP, MAX_CAP, MAX_MODEL_LENGTH }).toEqual({
    MAX_TARGETS: SERVER_MAX_TARGETS,
    DEFAULT_CAP: SERVER_DEFAULT_CAP,
    MAX_CAP: SERVER_MAX_CAP,
    MAX_MODEL_LENGTH: SERVER_MAX_MODEL_LENGTH,
  });
});

it('says an estimate lasts as long as the server keeps its code', async () => {
  const body = { model: 'gpt-recorded', messages: [{ role: 'user', content: 'Where is order 7?' }] };
  const rec: Recording = {
    version: 1,
    id: '20261201T120000001Z-00000001',
    recordedAt: '2026-12-01T12:00:00.001Z',
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'http://127.0.0.1:9/v1',
    path: '/chat/completions',
    model: 'gpt-recorded',
    request: { headers: {}, body },
    response: { status: 200, streamed: false, body: fakeNonStreamBody(body, 'openai.chat') },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: { inputTokens: 10, outputTokens: 5, estimated: false },
  };
  const summary: CallSummary = {
    id: rec.id,
    recordedAt: rec.recordedAt,
    kind: rec.kind,
    model: rec.model,
    status: 200,
    streamed: false,
    preview: 'Where is order 7?',
    usage: rec.usage,
    totalMs: 2,
    groupId: 'g1',
    kept: false,
  };
  const clock = { ms: Date.UTC(2026, 11, 16, 12) };
  const engine = createEngine({
    dir: await tmpDir(),
    readCall: async () => ({ recording: rec, kept: false }),
    grouper: {
      groups: () => [{ id: 'g1', name: 'g1', kind: 'openai.chat', calls: 1, kept: 0, lastSeen: rec.recordedAt, models: ['gpt-recorded'] }],
      callsIn: () => [summary],
    },
    // no key: a start that has not expired is refused for the missing key instead, and nothing is sent
    keys: createKeys({}),
    upstreams: { openai: new URL('http://127.0.0.1:9/v1'), anthropic: new URL('http://127.0.0.1:9') },
    events: createEventHub(),
    now: () => new Date(clock.ms),
  });
  const refusal = (confirm: string) =>
    engine.start(confirm).then(
      () => 'started',
      (err) => (err instanceof RunRefusedError ? err.code : 'other'),
    );
  const { confirm } = await engine.estimate('g1', [rec.id], [makeTarget('openai', 'fake-terse')]);
  clock.ms += ESTIMATE_MINUTES * 60_000 - 1;
  expect(await refusal(confirm)).toBe('missing-keys');
  clock.ms += 2;
  expect(await refusal(confirm)).toBe('expired');
});

// ---- 0.3: the starter again, and the models to choose from

const OPUS = { provider: 'anthropic' as const, model: 'claude-opus-5-5' };

it('replays on the starter again, as one more target, unless a row already names it', () => {
  const rows = [{ provider: 'anthropic' as const, model: 'claude-haiku-5-5' }];
  expect(againShown(rows, OPUS)).toBe(true);
  expect(targetsOf(rows, OPUS, true)).toEqual([...rows, OPUS]);
  expect(targetsOf(rows, OPUS, false)).toEqual(rows);
  // a row that names the starter is the baseline already: no second one
  const named = [...rows, { provider: 'anthropic' as const, model: ' claude-opus-5-5 ' }];
  expect(againShown(named, OPUS)).toBe(false);
  expect(targetsOf(named, OPUS, true)).toEqual(named);
  // the same id on another provider is another model
  expect(againShown([{ provider: 'openai', model: 'claude-opus-5-5' }], OPUS)).toBe(true);
  // no starter, nothing to replay again
  expect(againShown(rows, null)).toBe(false);
  expect(targetsOf(rows, null, true)).toEqual(rows);
  // it changes the selection's key, so an estimate made without it cannot run with it
  const key = (again: boolean) => selectionKey({ targets: targetsOf(rows, OPUS, again), calls: 'all', cap: null });
  expect(key(true)).not.toBe(key(false));
});

const priced = (provider: PricedModel['provider'], model: string, inputPerMTok: number, outputPerMTok: number, over: Partial<PricedModel> = {}): PricedModel => ({
  provider, model, inputPerMTok, outputPerMTok, source: 'bundled', asOf: '2026-12-17', priceCheck: null, ...over,
});
const MODELS = [
  priced('anthropic', 'claude-opus-5-5', 4, 20),
  priced('anthropic', 'claude-sonnet-5-5', 2, 10),
  priced('anthropic', 'claude-haiku-5-5', 0.1, 0.5),
  priced('anthropic', 'claude-haiku-4-5', 1, 5),
  priced('openai', 'gpt-own', 1, 4, { source: 'override', priceCheck: 'unchecked' }),
];
// the classify calls of the real run: 419 in and 179 out each
const TOKENS = { input: 419, output: 179 };

it('writes a price per million tokens as people read it', () => {
  expect(perMillion(priced('anthropic', 'a', 0.1, 0.5))).toBe('$0.10 in, $0.50 out');
  expect(perMillion(priced('anthropic', 'a', 2, 10))).toBe('$2 in, $10 out');
  expect(perMillion(priced('anthropic', 'a', 0.075, 1.25))).toBe('$0.075 in, $1.25 out');
});

it('averages the tokens of the starter’s calls that succeeded with counts, for costing the prompt on another model', () => {
  const call = (model: string, inputTokens: number, outputTokens: number, status = 200): CallSummary => ({
    id: `c-${model}-${inputTokens}`, recordedAt: '2026-12-01T12:00:00.000Z', kind: 'anthropic.messages', model, status, streamed: false, preview: '',
    usage: { inputTokens, outputTokens, estimated: false }, totalMs: 1, groupId: 'g1', kept: false,
  });
  expect(promptTokens([call('claude-opus-5-5', 400, 200), call('claude-opus-5-5', 438, 158), call('claude-opus-5-5', 9999, 9999, 500), call('other', 1, 1)], OPUS)).toEqual({
    input: 419,
    output: 179,
  });
  expect(promptTokens([], OPUS)).toBeNull();
  expect(promptTokens([{ ...call('claude-opus-5-5', 1, 1), usage: null }], OPUS)).toBeNull();
});

it('suggests priced models as you type, grouped by provider, cheapest first, each with its cost against the starter', () => {
  const found = suggestModels('hai', MODELS, TOKENS, OPUS);
  expect(found.groups.map((g) => [g.provider, g.items.map((i) => i.model)])).toEqual([['anthropic', ['claude-haiku-5-5', 'claude-haiku-4-5']]]);
  const [haiku] = found.groups[0].items;
  // $0.10 and $0.50 against $4 and $20 on the same tokens
  expect(haiku.delta).toEqual({ text: '−97%', tone: 'good' });
  expect(haiku.costPer1k).toBeCloseTo(((419 * 0.1 + 179 * 0.5) / 1e6) * 1000, 12);
  // what was typed stays a choice, with no price on file
  expect(found.asTyped).toBe('hai');
  // a whole id needs no "as typed" row
  expect(suggestModels('claude-haiku-5-5', MODELS, TOKENS, OPUS).asTyped).toBeNull();
});

it('lists every priced model when nothing is typed, the starter’s provider first, the starter marked, and says which providers have none', () => {
  const all = suggestModels('', MODELS, TOKENS, OPUS);
  expect(all.groups.map((g) => g.provider)).toEqual(['anthropic', 'openai']);
  expect(all.groups[0].items.map((i) => [i.model, i.starter])).toEqual([
    ['claude-haiku-5-5', false],
    ['claude-haiku-4-5', false],
    ['claude-sonnet-5-5', false],
    ['claude-opus-5-5', true],
  ]);
  expect(all.groups[0].items[3].delta).toBeNull();
  expect(all.unpriced).toEqual(['google']);
  expect(all.asTyped).toBeNull();
  // without token counts the list is still cheapest first, by price, with no costs
  const bare = suggestModels('', MODELS, null, OPUS);
  expect(bare.groups[0].items.map((i) => i.model)[0]).toBe('claude-haiku-5-5');
  expect(bare.groups[0].items[0]).toMatchObject({ costPer1k: null, delta: null });
});

it('proposes the cheapest priced model of the starter’s provider as the next step, and nothing when none is cheaper', () => {
  const next = cheaperModel(OPUS, MODELS, TOKENS);
  expect(next).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-5-5', delta: { text: '−97%', tone: 'good' } });
  expect(next?.costPer1k).toBeCloseTo(((419 * 0.1 + 179 * 0.5) / 1e6) * 1000, 12);
  // the cheapest already: nothing to propose
  expect(cheaperModel({ provider: 'anthropic', model: 'claude-haiku-5-5' }, MODELS, TOKENS)).toBeNull();
  // a starter with no price, or calls with no counts, cannot be compared
  expect(cheaperModel({ provider: 'anthropic', model: 'claude-unknown' }, MODELS, TOKENS)).toBeNull();
  expect(cheaperModel(OPUS, MODELS, null)).toBeNull();
  // only the starter's own provider: a key the person already has
  expect(cheaperModel({ provider: 'openai', model: 'gpt-own' }, [...MODELS, priced('anthropic', 'tiny', 0.01, 0.01)], TOKENS)).toBeNull();
});
