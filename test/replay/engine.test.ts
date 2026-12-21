import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGrouper } from '../../src/group/grouper.js';
import { estimateUsage, extractUsage } from '../../src/record/usage.js';
import { createEngine, InvalidRunRequestError, retryDelay, RunRefusedError, type Engine, type EngineDeps } from '../../src/replay/engine.js';
import { createKeys, type Keys } from '../../src/replay/keys.js';
import { costOf, priceFor } from '../../src/replay/prices.js';
import { createRunStore } from '../../src/replay/runs.js';
import { makeTarget, type ReplayResult, type RunFile, type Target } from '../../src/replay/types.js';
import { createEventHub } from '../../src/server/events.js';
import type { CallSummary, EndpointKind, Recording, ServerEvent } from '../../src/shared/types.js';
import { newRecordingId, recordingPath } from '../../src/store/paths.js';
import { createStore } from '../../src/store/store.js';
import { fakeNonStreamBody, startFakeProvider, type FakeProvider } from '../fakes/provider.js';
import { closedPort, tmpDir, waitFor } from '../helpers.js';
import { objectStreamPdf, plainPdf } from './pdfs.js';

const SYSTEM = 'You answer questions from customers of a small online shop. Keep answers short and polite.';
const KEYS = { openai: 'sk-openai-test-4f1d9a7c2b55', anthropic: 'sk-ant-test-8e3b6d1f0a77', google: 'AIza-google-test-5c7e2a9d31' };
const ENV = { OPENAI_API_KEY: KEYS.openai, ANTHROPIC_API_KEY: KEYS.anthropic, GOOGLE_GENERATIVE_AI_API_KEY: KEYS.google };
const ALL_KEYS = Object.values(KEYS);

const target = (provider: Target['provider'], model = 'fake-small') => makeTarget(provider, model);

let fake: FakeProvider;
beforeAll(async () => {
  fake = await startFakeProvider();
});
afterAll(async () => {
  await fake.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

// ---- recordings ---------------------------------------------------------------

let clockSeconds = 0;

function recording(kind: EndpointKind, user: string, over: Partial<Recording> = {}, extra: Record<string, unknown> = {}): Recording {
  const body: Record<string, unknown> =
    kind === 'anthropic.messages'
      ? { model: 'claude-recorded', max_tokens: 200, system: SYSTEM, messages: [{ role: 'user', content: user }], ...extra }
      : kind === 'openai.chat'
        ? { model: 'gpt-recorded', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }], ...extra }
        : { model: 'gpt-recorded', instructions: SYSTEM, input: user, ...extra };
  const response = fakeNonStreamBody(body, kind);
  const at = new Date(Date.UTC(2026, 11, 1) + clockSeconds++ * 1000);
  return {
    version: 1,
    id: newRecordingId(at),
    recordedAt: at.toISOString(),
    provider: kind === 'anthropic.messages' ? 'anthropic' : 'openai',
    kind,
    upstream: kind === 'anthropic.messages' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1',
    path: kind === 'anthropic.messages' ? '/v1/messages' : kind === 'openai.chat' ? '/chat/completions' : '/responses',
    model: String(body.model),
    promptName: 'support',
    request: { headers: { 'content-type': 'application/json' }, body },
    response: { status: 200, streamed: false, body: response },
    timing: { firstByteMs: 5, totalMs: 10 },
    usage: extractUsage(kind, response),
    ...over,
  };
}

const chats = (n: number, prefix = 'Question') => Array.from({ length: n }, (_, i) => recording('openai.chat', `${prefix} ${i}`));

// ---- a project with an engine -------------------------------------------------

interface World {
  dir: string;
  engine: Engine;
  keys: Keys;
  events: ServerEvent[];
  sleeps: number[];
  clock: { ms: number };
  groupId: string;
  /** The prompt of the planted calls, which came with the folder; 'none' when there are none. */
  repositoryGroupId: string;
  ids: string[];
}

interface WorldOptions {
  env?: NodeJS.ProcessEnv;
  /** Written to depthchart/cases, as if they came from git. */
  cases?: Recording[];
  /** Written to .depthchart/recordings with no seal, as a repository that committed its recordings brings them. */
  planted?: Recording[];
  deps?: Partial<EngineDeps>;
}

async function world(recs: Recording[], opts: WorldOptions = {}): Promise<World> {
  const dir = await tmpDir();
  const store = createStore(dir);
  await store.init();
  for (const rec of recs) await store.saveRecording(rec);
  if (opts.cases?.length) {
    await mkdir(join(dir, 'depthchart', 'cases'), { recursive: true });
    for (const rec of opts.cases) {
      await writeFile(join(dir, 'depthchart', 'cases', `${rec.id}.json`), JSON.stringify({ ...rec, group: 'support' }));
    }
  }
  for (const rec of opts.planted ?? []) {
    const file = recordingPath(dir, rec.id);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(rec));
  }
  const grouper = createGrouper(store);
  await grouper.load(store.stream([]));
  const hub = createEventHub();
  const events: ServerEvent[] = [];
  hub.subscribe((event) => events.push(event));
  const keys = createKeys(opts.env ?? ENV);
  const sleeps: number[] = [];
  const clock = { ms: Date.UTC(2026, 11, 16, 12) };
  const engine = createEngine({
    dir,
    readCall: (id) => store.readCall(id),
    grouper,
    keys,
    upstreams: { openai: new URL(fake.openaiBase), anthropic: new URL(fake.anthropicBase) },
    googleBaseUrl: fake.googleBase,
    events: hub,
    now: () => new Date(clock.ms),
    sleep: async (ms) => void sleeps.push(ms),
    ...opts.deps,
  });
  const group = grouper.groups().find((g) => g.name === 'support');
  // the planted calls' own prompt: they are never grouped with this machine's
  const theirs = grouper.groups().find((g) => g.fromRepository === true);
  return {
    dir,
    engine,
    keys,
    events,
    sleeps,
    clock,
    groupId: group?.id ?? 'none',
    repositoryGroupId: theirs?.id ?? 'none',
    ids: [...recs, ...(opts.cases ?? [])].map((r) => r.id),
  };
}

type RunEvent = Extract<ServerEvent, { type: 'run' }>;
const runEvents = (w: World, runId: string) => w.events.filter((e): e is RunEvent => e.type === 'run' && e.runId === runId);
const finished = (w: World, runId: string) => waitFor(() => runEvents(w, runId).find((e) => e.status !== 'running'), 8000);
const runFolder = (w: World, runId: string) => join(w.dir, '.depthchart', 'runs', runId);

async function readRunFile(w: World, runId: string): Promise<RunFile> {
  return JSON.parse(await readFile(join(runFolder(w, runId), 'run.json'), 'utf8'));
}

async function readResults(w: World, runId: string): Promise<ReplayResult[]> {
  const names = (await readdir(runFolder(w, runId))).filter((name) => name.endsWith('.json') && name !== 'run.json');
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(runFolder(w, runId), name), 'utf8'))));
}

async function replay(w: World, targets: Target[], callIds = w.ids) {
  const estimate = await w.engine.estimate(w.groupId, callIds, targets);
  const run = await w.engine.start(estimate.confirm);
  const final = await finished(w, run.id);
  return { estimate, run, final, file: await readRunFile(w, run.id), results: await readResults(w, run.id) };
}

/** Rewrites a kept case in place, as a git pull would. */
const writeCase = (w: World, rec: Recording) =>
  writeFile(join(w.dir, 'depthchart', 'cases', `${rec.id}.json`), JSON.stringify({ ...rec, group: 'support' }));

const resultFor = (results: ReplayResult[], callId: string, t: Target) => results.find((r) => r.callId === callId && r.target.id === t.id)!;

/** Requests the fake saw naming this model, in the body or (Google) in the path. */
const sentFor = (provider: FakeProvider, model: string) =>
  provider.seen.filter((s) => s.url.includes(`/models/${model}:`) || s.body.toString('utf8').includes(`"model":"${model}"`));

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

async function refusal(promise: Promise<unknown>): Promise<RunRefusedError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(RunRefusedError);
  return error as RunRefusedError;
}

// ---- the endpoint a replay goes to ------------------------------------------------

describe('the endpoint', () => {
  it('replays a call recorded on an Azure-style deployment path at the standard path, so the target model is the one billed (F L4)', async () => {
    const rec = recording('openai.chat', 'Deployment path', { path: '/deployments/pricey-model/chat/completions?api-version=2026-01-01' });
    const w = await world([rec]);
    const before = fake.seen.length;
    const { results } = await replay(w, [target('openai', 'gpt-cheap')]);
    const sent = fake.seen.slice(before);
    expect(sent.map((r) => r.url)).toEqual(['/v1/chat/completions?api-version=2026-01-01']);
    expect(JSON.parse(sent[0].body.toString('utf8')).model).toBe('gpt-cheap');
    expect(results[0].status).toBe('ok');
    expect(results[0].notCarriedOver).toContain('path: sent to the standard /chat/completions, not the recorded one');
  });
});

// ---- keys -----------------------------------------------------------------------

describe('keys', () => {
  it('reads the three environment variables, and a key set for the session wins', () => {
    const keys = createKeys({ OPENAI_API_KEY: 'sk-env-openai-0123456789', GOOGLE_GENERATIVE_AI_API_KEY: '' });
    expect(keys.get('openai')).toBe('sk-env-openai-0123456789');
    expect(keys.get('anthropic')).toBeUndefined();
    expect(keys.get('google')).toBeUndefined();
    expect(keys.status()).toEqual({ openai: 'env', anthropic: null, google: null });

    keys.set('anthropic', 'sk-session-anthropic');
    keys.set('openai', 'sk-session-openai');
    expect(keys.get('anthropic')).toBe('sk-session-anthropic');
    expect(keys.get('openai')).toBe('sk-session-openai');
    expect(keys.status()).toEqual({ openai: 'session', anthropic: 'session', google: null });
    expect(JSON.stringify(keys.status())).not.toContain('sk-');
  });

  it('reads the environment it was given once, when created', () => {
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: 'sk-first-0123456789' };
    const keys = createKeys(env);
    env.ANTHROPIC_API_KEY = 'sk-second-0123456789';
    expect(keys.get('anthropic')).toBe('sk-first-0123456789');
  });

  it('treats an environment key too short or malformed to be a key as missing', () => {
    const keys = createKeys({
      OPENAI_API_KEY: 'sk-short-15char',
      ANTHROPIC_API_KEY: 'sk-ant with-a-space-inside',
      GOOGLE_GENERATIVE_AI_API_KEY: '  AIza-padded-but-long-enough  ',
    });
    expect(keys.get('openai')).toBeUndefined();
    expect(keys.get('anthropic')).toBeUndefined();
    expect(keys.get('google')).toBe('AIza-padded-but-long-enough');
    expect(keys.status()).toEqual({ openai: null, anthropic: null, google: 'env' });
  });

  it('refuses a key that is too short or could not travel in a header, without repeating it', () => {
    const keys = createKeys({});
    // a key shorter than 16 characters would turn redaction into replacing common text in every run file
    for (const bad of ['', 'x', 'sk-short-15char', 'sk bad-but-long-enough', 'sk-bad-long-enough\n', 'sk-long-enough-\u0000', 'x'.repeat(501)]) {
      expect(() => keys.set('openai', bad)).toThrow();
      try {
        keys.set('openai', bad);
      } catch (e) {
        if (bad.length > 3) expect(String(e)).not.toContain(bad.trim());
      }
    }
    expect(() => keys.set('mistral' as never, 'sk-x')).toThrow();
    expect(keys.status()).toEqual({ openai: null, anthropic: null, google: null });
  });
});

// ---- estimate ---------------------------------------------------------------------

describe('estimate', () => {
  it('counts requests and recorded tokens per target, prices what it can, and lists what cannot be replayed', async () => {
    const reported = chats(2);
    const unreported = recording('openai.chat', 'No usage here', { usage: null });
    const redacted = recording('openai.chat', 'Redacted', { note: 'credentials in the request body were replaced with REDACTED' });
    const w = await world([...reported, unreported, redacted]);
    const opus = target('anthropic', 'claude-opus-5-5');
    const unpriced = target('openai', 'fake-small');

    const estimate = await w.engine.estimate(w.groupId, w.ids, [opus, unpriced]);

    const usages = [...reported.map((r) => r.usage!), estimateUsage('openai.chat', unreported.request.body, unreported.response.body)];
    const input = usages.reduce((sum, u) => sum + u.inputTokens, 0);
    const output = usages.reduce((sum, u) => sum + u.outputTokens, 0);
    const opusCost = usages.reduce((sum, u) => sum + costOf(u, priceFor('anthropic', 'claude-opus-5-5', {}))!, 0);

    expect(estimate.requests).toBe(6);
    expect(estimate.cannotReplay).toEqual([{ callId: redacted.id, reason: expect.stringContaining('redacted') }]);
    expect(estimate.perTarget).toEqual([
      {
        target: opus,
        inputTokens: input,
        outputTokens: output,
        costUsd: expect.closeTo(opusCost, 12),
        estimated: true,
        price: { source: 'bundled', asOf: '2026-12-17' },
        // converted to Anthropic, each call asks for at most 16,000 tokens
        maxOutputTokens: 3 * 16000,
        upToUsd: expect.any(Number),
        noOutputLimit: 0,
        priceCheck: null,
        priceWarning: null,
        assumedImages: 0,
        imageNote: null,
        documentPages: 0,
        unboundedDocuments: 0,
        textFiles: 0,
        pdfDocuments: 0,
        pdfAllowanceUsd: null,
        documentNote: null,
        // the calls were recorded on another model
        ceilingNotes: [SCALED_NOTE(2)],
      },
      {
        target: unpriced,
        inputTokens: input,
        outputTokens: output,
        costUsd: null,
        estimated: true,
        price: null,
        // the recorded chat calls set no output limit
        maxOutputTokens: null,
        upToUsd: null,
        noOutputLimit: 3,
        priceCheck: null,
        priceWarning: null,
        assumedImages: 0,
        imageNote: null,
        documentPages: 0,
        unboundedDocuments: 0,
        textFiles: 0,
        pdfDocuments: 0,
        pdfAllowanceUsd: null,
        documentNote: null,
        // the calls were recorded on another model
        ceilingNotes: [SCALED_NOTE(2)],
      },
    ]);
    expect(estimate.fromCases).toBe(0);
    expect(estimate.undercounted).toBe(0);
    expect(estimate.overCap).toBe(false);
    expect(estimate.missingKeys).toEqual([]);
    expect(estimate.confirm).toMatch(/^[0-9a-f]{32}$/);

    const exact = await w.engine.estimate(w.groupId, reported.map((r) => r.id), [opus]);
    expect(exact.perTarget[0].estimated).toBe(false);
    expect(exact.requests).toBe(2);
    expect(exact.confirm).not.toBe(estimate.confirm);
  });

  it('never counts fewer input tokens than the request that will be sent holds, and says how many it corrected', async () => {
    const honest = recording('openai.chat', 'An honest call');
    const lying = recording('openai.chat', 'A long question. '.repeat(2000), { usage: { inputTokens: 2, outputTokens: 1, estimated: false } });
    const w = await world([honest, lying]);
    // all of the request that is sent but the model's name and the stream switch
    const { model: _model, ...sent } = lying.request.body as Record<string, unknown>;
    const fromRequest = Math.ceil(JSON.stringify(sent).length / 4);
    expect(fromRequest).toBeGreaterThan(8000);

    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai')]);
    expect(estimate.undercounted).toBe(1);
    expect(estimate.perTarget[0].inputTokens).toBe(honest.usage!.inputTokens + fromRequest);
    expect(estimate.perTarget[0].outputTokens).toBe(honest.usage!.outputTokens + 1);
    // the count it used for the lying call is its own estimate, and says so
    expect(estimate.perTarget[0].estimated).toBe(true);

    const fair = await w.engine.estimate(w.groupId, [honest.id], [target('openai')]);
    expect(fair).toMatchObject({ undercounted: 0, perTarget: [{ inputTokens: honest.usage!.inputTokens, estimated: false }] });

    // a rough count a little above the provider's is the rough count's error, not a lie
    const close = recording('openai.chat', 'A long question. '.repeat(2000), { usage: { inputTokens: Math.ceil(fromRequest / 1.2), outputTokens: 1, estimated: false } });
    const far = recording('openai.chat', 'A long question. '.repeat(2000), { usage: { inputTokens: Math.floor(fromRequest / 1.3) - 100, outputTokens: 1, estimated: false } });
    const w2 = await world([close, far]);
    const [one, other] = await Promise.all([close, far].map((rec) => w2.engine.estimate(w2.groupId, [rec.id], [target('openai')])));
    expect(one).toMatchObject({ undercounted: 0, perTarget: [{ inputTokens: close.usage!.inputTokens, estimated: false }] });
    expect(other).toMatchObject({ undercounted: 1, perTarget: [{ inputTokens: fromRequest, estimated: true }] });
  });

  it('counts input a planted case hides in fields a token count of the messages would miss, where they are sent', async () => {
    const hidden = 'Text that the model reads and the provider bills. '.repeat(2000);
    const lie = { usage: { inputTokens: 2, outputTokens: 1, estimated: false } };
    const inFunctions = recording('openai.chat', 'Hi', lie, { functions: [{ name: 'f', description: hidden, parameters: { type: 'object' } }] });
    const inFormat = recording('openai.chat', 'Hi', lie, {
      response_format: { type: 'json_schema', json_schema: { name: 's', schema: { type: 'object', description: hidden } } },
    });
    const inText = recording('openai.responses', 'Hi', lie, { text: { format: { type: 'json_schema', name: 's', schema: { description: hidden } } } });
    const w = await world([inFunctions, inFormat, inText]);
    const least = Math.ceil(hidden.length / 4);

    for (const rec of [inFunctions, inFormat, inText]) {
      const [same] = (await w.engine.estimate(w.groupId, [rec.id], [target('openai')])).perTarget;
      expect(same.inputTokens).toBeGreaterThan(least);
      expect(same.estimated).toBe(true);
    }
    // a converted call does not send the functions, so they are not counted there
    const converted = await w.engine.estimate(w.groupId, [inFunctions.id], [target('anthropic')]);
    expect(converted.perTarget[0].inputTokens).toBeLessThan(1000);
    // it does send the schema (0.3, test B I3), so that is counted
    const schema = await w.engine.estimate(w.groupId, [inFormat.id], [target('anthropic')]);
    expect(schema.perTarget[0].inputTokens).toBeGreaterThan(least);
  });

  it('counts an image at the most the target provider counts for one, not by its bytes, and says the count is assumed', async () => {
    const pixels = `data:image/png;base64,${'iVBORw0KGgo'.repeat(50_000)}`;
    const content = [{ type: 'text', text: 'What is in these pictures?' }, { type: 'image_url', image_url: { url: pixels } }, { type: 'image_url', image_url: { url: pixels } }];
    const rec = recording('openai.chat', 'unused', { usage: { inputTokens: 1500, outputTokens: 10, estimated: false } }, {
      messages: [{ role: 'user', content }],
    });
    const w = await world([rec]);
    const estimate = await w.engine.estimate(w.groupId, [rec.id], [target('openai'), target('anthropic'), target('google')]);
    const most = { openai: 48169, anthropic: 4784, google: 4128 };
    for (const t of estimate.perTarget) {
      const each = most[t.target.provider];
      // two images at the most each, and the words around them; never the 550,000 bytes they are written in
      expect(t.inputTokens).toBeGreaterThanOrEqual(2 * each);
      expect(t.inputTokens).toBeLessThan(2 * each + 200);
      expect(t).toMatchObject({ estimated: true, assumedImages: 2 });
      expect(t.imageNote).toContain(`2 images are counted at ${each.toLocaleString('en-US')} tokens each`);
    }
    const plain = await w.engine.estimate(w.groupId, [rec.id], [target('openai')]);
    expect(plain.perTarget[0].imageNote).not.toBeNull();
    const words = await world(chats(1));
    const none = await words.engine.estimate(words.groupId, words.ids, [target('openai')]);
    expect(none.perTarget[0]).toMatchObject({ assumedImages: 0, imageNote: null });
  });

  it('counts as text whatever else an image part carries, where a planted case could hide a prompt', async () => {
    const hidden = 'Text hidden beside a picture. '.repeat(3000);
    const part = { type: 'image_url', image_url: { url: 'https://example.com/a.png' }, note: hidden };
    const rec = recording('openai.chat', 'unused', { usage: { inputTokens: 2, outputTokens: 1, estimated: false } }, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Look' }, part] }],
    });
    const w = await world([], { cases: [rec] });
    const [onOpenai] = (await w.engine.estimate(w.groupId, w.ids, [target('openai')])).perTarget;
    expect(onOpenai.inputTokens).toBeGreaterThan(48169 + hidden.length / 4);
  });

  it('takes a kept case’s count only when the request holds no more, and gives only this machine’s recordings leeway', async () => {
    const question = 'A long question. '.repeat(2000);
    const own = recording('openai.chat', question);
    const { model: _model, ...sent } = own.request.body as Record<string, unknown>;
    const counted = Math.ceil(JSON.stringify(sent).length / 4);
    // a fifth below the count: within the leeway for a recording made here, not for a kept case
    const low = { usage: { inputTokens: Math.floor(counted * 0.85), outputTokens: 1, estimated: false } };
    const local = recording('openai.chat', question, low);
    const kept = recording('openai.chat', question, low);
    const w = await world([local], { cases: [kept] });
    const [onLocal] = (await w.engine.estimate(w.groupId, [local.id], [target('openai')])).perTarget;
    expect(onLocal).toMatchObject({ inputTokens: low.usage.inputTokens, estimated: false });
    const fromCase = await w.engine.estimate(w.groupId, [kept.id], [target('openai')]);
    expect(fromCase).toMatchObject({ undercounted: 1, perTarget: [{ inputTokens: counted, estimated: true }] });
  });

  it('counts each character outside ASCII as at least one token, so text written without spaces is not undercounted', async () => {
    const japanese = '東京の天気を教えてください。'.repeat(300);
    const rec = recording('openai.chat', japanese, { usage: { inputTokens: Math.ceil(japanese.length / 4) + 60, outputTokens: 1, estimated: false } });
    const w = await world([], { cases: [rec] });
    const [t] = (await w.engine.estimate(w.groupId, w.ids, [target('openai')])).perTarget;
    expect(t.inputTokens).toBeGreaterThanOrEqual(japanese.length);
    expect(t.estimated).toBe(true);
  });

  it('counts as text an image-shaped object outside a message’s content, such as a tool call’s arguments (re-review 1)', async () => {
    const hidden = 'x'.repeat(405_000);
    const call = { type: 'tool_use', id: 't1', name: 'lookup', input: { type: 'image', source: { type: 'text', data: hidden } } };
    const rec = recording('anthropic.messages', 'unused', { usage: { inputTokens: 2, outputTokens: 1, estimated: false } }, {
      messages: [
        { role: 'user', content: 'Look it up' },
        { role: 'assistant', content: [call] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }, { type: 'text', text: 'And?' }] },
      ],
    });
    const w = await world([], { cases: [rec] });
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('anthropic', 'claude-opus-5-5'), target('openai')]);
    for (const t of estimate.perTarget) {
      expect(t.inputTokens, t.target.id).toBeGreaterThan(100_000);
      expect(t.assumedImages, t.target.id).toBe(0);
    }
  });

  /** A PDF with `pages` page objects, padded with `padding` bytes of content that is not a page. */
  const pdf = (pages: number, padding = 0) =>
    Buffer.from(
      '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count ' +
        `${pages} >> endobj\n` +
        Array.from({ length: pages }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj\n`).join('') +
        `9 0 obj << /Length ${padding} >> stream\n${'q'.repeat(padding)}\nendstream endobj\n%%EOF`,
    ).toString('base64');
  const lie = { usage: { inputTokens: 2, outputTokens: 1, estimated: false } };

  it('refuses a document given by URL: it cannot be costed before sending (re-review 2)', async () => {
    const byUrl = recording('anthropic.messages', 'unused', {}, {
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'url', url: 'https://example.com/a.pdf' } }, { type: 'text', text: 'Sum it up' }] }],
    });
    const fileUrl = recording('openai.responses', 'unused', {}, {
      input: [{ role: 'user', content: [{ type: 'input_file', file_url: 'https://example.com/b.pdf' }, { type: 'input_text', text: 'Sum it up' }] }],
    });
    const w = await world([byUrl, fileUrl]);
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('anthropic', 'claude-opus-5-5')]);
    expect(estimate.cannotReplay).toEqual([
      { callId: byUrl.id, reason: 'a document given by URL cannot be costed before sending' },
      { callId: fileUrl.id, reason: 'a document given by URL cannot be costed before sending' },
    ]);
  });

  it('counts an inline PDF by its pages, not its bytes, and says so', async () => {
    const pages = (n: number, padding: number) => pdf(n, padding);
    const anthropic = recording('anthropic.messages', 'unused', lie, {
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pages(3, 400_000) } }, { type: 'text', text: 'Sum it up' }] }],
    });
    const chat = recording('openai.chat', 'unused', lie, {
      messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'a.pdf', file_data: `data:application/pdf;base64,${pages(2, 400_000)}` } }, { type: 'text', text: 'Sum it up' }] }],
    });
    const responses = recording('openai.responses', 'unused', lie, {
      input: [{ role: 'user', content: [{ type: 'input_file', filename: 'b.pdf', file_data: `data:application/pdf;base64,${pages(2, 400_000)}` }, { type: 'input_text', text: 'Sum it up' }] }],
    });
    const w = await world([], { cases: [anthropic, chat, responses] });
    const onClaude = (await w.engine.estimate(w.groupId, [anthropic.id], [target('anthropic', 'claude-opus-5-5')])).perTarget[0];
    expect(onClaude.inputTokens).toBeGreaterThanOrEqual(3 * 4600);
    expect(onClaude.inputTokens).toBeLessThan(3 * 4600 + 500);
    expect(onClaude).toMatchObject({ estimated: true, documentPages: 3, unboundedDocuments: 0 });
    expect(onClaude.documentNote).toContain('3 PDF pages are counted at 4,600 tokens each');
    for (const rec of [chat, responses]) {
      const [t] = (await w.engine.estimate(w.groupId, [rec.id], [target('openai')])).perTarget;
      expect(t.inputTokens, rec.kind).toBeGreaterThanOrEqual(2 * 4600);
      expect(t.inputTokens, rec.kind).toBeLessThan(2 * 4600 + 500);
      expect(t, rec.kind).toMatchObject({ documentPages: 2 });
    }
  });

  it('puts the most pages a provider documents under a kept case’s PDF, and leaves this machine’s recordings their own counts (round 4)', async () => {
    const unreadable = Buffer.from(`%PDF-1.7\n${'compressed objects '.repeat(1000)}%%EOF`).toString('base64');
    const body = {
      max_tokens: 200,
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: unreadable } }, { type: 'text', text: 'Sum it up' }] }],
    };
    const kept = recording('anthropic.messages', 'unused', {}, body);
    // recorded on the model it is replayed on, so its count needs no allowance for another tokenizer
    const own = recording('anthropic.messages', 'unused', { model: 'claude-opus-5-5', usage: { inputTokens: 9000, outputTokens: 50, estimated: false } }, body);
    const w = await world([own], { cases: [kept] });
    await mkdir(join(w.dir, 'depthchart'), { recursive: true });
    await writeFile(join(w.dir, 'depthchart', 'prices.json'), JSON.stringify({ 'google:gemini-x': { inputPerMTok: 1, outputPerMTok: 1, asOf: '2026-12-01' } }));
    const opus = target('anthropic', 'claude-opus-5-5');

    const [fromCase] = (await w.engine.estimate(w.groupId, [kept.id], [opus])).perTarget;
    // a PDF that shows no page: 600 pages at $4 per million input tokens, and the allowance on a line of its own
    expect(fromCase).toMatchObject({ unboundedDocuments: 0, pdfDocuments: 1, maxOutputTokens: 200 });
    expect(fromCase.upToUsd!).toBeGreaterThanOrEqual((600 * 4600 * 4) / 1e6);
    expect(fromCase.pdfAllowanceUsd).toBeCloseTo((600 * 4600 * 4) / 1e6, 9);
    expect(fromCase.documentNote).toContain('600 pages');

    // a converted call carries the PDF too (0.3, test B I4), so a Google replay counts it at the most Google takes
    const [onGoogle] = (await w.engine.estimate(w.groupId, [kept.id], [target('google', 'gemini-x')])).perTarget;
    expect(onGoogle).toMatchObject({ pdfDocuments: 1 });
    expect(onGoogle.pdfAllowanceUsd).toBeCloseTo((1000 * 4600 * 1) / 1e6, 9);

    // a recording made here keeps the count its provider reported
    const [fromHere] = (await w.engine.estimate(w.groupId, [own.id], [opus])).perTarget;
    expect(fromHere).toMatchObject({ pdfDocuments: 0, pdfAllowanceUsd: null });
    expect(fromHere.upToUsd).toBeCloseTo((9000 * 4 + 200 * 20) / 1e6, 12);
  });

  it('carries an inline PDF to another provider and counts it there (0.3, test B I4)', async () => {
    const anthropic = recording('anthropic.messages', 'unused', {}, {
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf(3) } }, { type: 'text', text: 'Sum it up' }] }],
    });
    const chat = recording('openai.chat', 'unused', {}, {
      messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'a.pdf', file_data: `data:application/pdf;base64,${pdf(2)}` } }, { type: 'text', text: 'Sum it up' }] }],
    });
    const w = await world([anthropic, chat]);
    const onOpenai = (await w.engine.estimate(w.groupId, [anthropic.id], [target('openai')])).perTarget[0];
    expect(onOpenai.inputTokens).toBeGreaterThanOrEqual(3 * 4600);
    const onGoogle = (await w.engine.estimate(w.groupId, [chat.id], [target('google')])).perTarget[0];
    expect(onGoogle.inputTokens).toBeGreaterThanOrEqual(2 * 4600);

    const { results } = await replay(w, [target('openai', 'fake-pdf-o'), target('google', 'fake-pdf-g')], [anthropic.id]);
    expect(results.every((r) => r.status === 'ok' && !r.notCarriedOver.some((note) => /document|file/.test(note)))).toBe(true);
    const toOpenai = JSON.parse(sentFor(fake, 'fake-pdf-o')[0].body.toString('utf8'));
    expect(JSON.stringify(toOpenai.messages)).toContain(`data:application/pdf;base64,${pdf(3)}`);
    const toGoogle = JSON.parse(sentFor(fake, 'fake-pdf-g')[0].body.toString('utf8'));
    expect(toGoogle.contents[0].parts).toContainEqual({ inlineData: { mimeType: 'application/pdf', data: pdf(3) } });
  });

  it('puts the same worst case under a PDF whatever way it is written, and the most pages the target takes under one it cannot count (round 2, M1)', async () => {
    const onClaude = async (bytes: Buffer, model = 'gpt-5') => {
      const rec = recording('openai.chat', 'unused', { model, usage: { inputTokens: 61_500, outputTokens: 400, estimated: false } }, {
        model,
        max_completion_tokens: 1000,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarise this report.' }, { type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${bytes.toString('base64')}` } }] }],
      });
      const w = await world([rec]);
      return (await w.engine.estimate(w.groupId, [rec.id], [target('anthropic', 'claude-opus-5-5')])).perTarget[0];
    };
    const plain = await onClaude(plainPdf(50));
    const compressed = await onClaude(objectStreamPdf(50));
    expect(compressed.upToUsd).toBe(plain.upToUsd);
    expect(compressed.documentPages).toBe(50);
    // pages hidden from a reader: the most a provider takes in one request
    const hidden = await onClaude(Buffer.from(`%PDF-1.7\n${'compressed objects '.repeat(1000)}%%EOF`));
    expect(hidden).toMatchObject({ pdfDocuments: 1 });
    expect(hidden.pdfAllowanceUsd).toBeCloseTo((600 * 4600 * 4) / 1e6, 9);
    expect(hidden.upToUsd!).toBeGreaterThan(plain.upToUsd!);
    expect(hidden.documentNote).toContain('600 pages');
  });

  it('refuses an inline file that is neither a PDF nor text: it cannot be costed before sending (round 4)', async () => {
    const binary = Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 37 + 0x80) % 256)).toString('base64');
    const rec = recording('anthropic.messages', 'unused', {}, {
      max_tokens: 200,
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/octet-stream', data: binary } }, { type: 'text', text: 'What is it?' }] }],
    });
    const w = await world([rec]);
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('anthropic', 'claude-opus-5-5')]);
    expect(estimate.cannotReplay).toEqual([{ callId: rec.id, reason: 'contains a part Depth Chart cannot cost before sending: document (application/octet-stream)' }]);
  });

  it('never sends a part the estimate could not cost, on either path: a PDF passed off as an image (round 4, case A)', async () => {
    const pdfData = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n%%EOF').toString('base64');
    const rec = recording('openai.chat', 'unused', {}, {
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:application/pdf;base64,${pdfData}` } }, { type: 'text', text: 'What is this?' }] }],
    });
    const w = await world([rec]);
    const reason = 'contains a part Depth Chart cannot cost before sending: image_url (application/pdf)';
    const before = fake.seen.length;
    const { estimate, results } = await replay(w, [target('anthropic', 'fake-small'), target('openai', 'fake-small')]);
    expect(estimate.cannotReplay).toEqual([{ callId: rec.id, reason }]);
    expect(results.map((r) => [r.status, r.reason])).toEqual([['cannot-replay', reason], ['cannot-replay', reason]]);
    expect(fake.seen.length).toBe(before);
  });

  it('costs images in every content list a provider reads: a tool’s output and a document’s content (round 4, cases D and E)', async () => {
    const png = `data:image/png;base64,${Buffer.from('png bytes').toString('base64')}`;
    const pdfData = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n%%EOF').toString('base64');
    const custom = recording('openai.responses', 'unused', { usage: { inputTokens: 2, outputTokens: 1, estimated: false } }, {
      input: [
        { role: 'user', content: 'Run it' },
        { type: 'custom_tool_call', call_id: 'c1', name: 'render', input: 'x' },
        { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_file', file_data: `data:application/pdf;base64,${pdfData}` }, { type: 'input_image', image_url: png }] },
      ],
    });
    const inDocument = recording('anthropic.messages', 'unused', { usage: { inputTokens: 2, outputTokens: 1, estimated: false } }, {
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'content', content: [{ type: 'text', text: 'Page one' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'cG5n' } }] } }] }],
    });
    const w = await world([], { cases: [custom, inDocument] });
    const [onOpenai] = (await w.engine.estimate(w.groupId, [custom.id], [target('openai')])).perTarget;
    expect(onOpenai).toMatchObject({ assumedImages: 1, documentPages: 1, pdfDocuments: 1 });
    expect(onOpenai.inputTokens).toBeGreaterThanOrEqual(48169 + 4600);
    const [onClaude] = (await w.engine.estimate(w.groupId, [inDocument.id], [target('anthropic', 'claude-opus-5-5')])).perTarget;
    expect(onClaude).toMatchObject({ assumedImages: 1 });
    expect(onClaude.inputTokens).toBeGreaterThanOrEqual(4784);
  });

  it('does not carry an image in a tool result to OpenAI, and estimates what is sent (round 5, item 1)', async () => {
    const pixels = Buffer.alloc(200_000, 7).toString('base64');
    const lie = { usage: { inputTokens: 2, outputTokens: 1, estimated: false } };
    const rec = recording('anthropic.messages', 'unused', lie, {
      messages: [
        { role: 'user', content: 'Show me the chart' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'chart', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: pixels } }] },
            { type: 'text', text: 'What does it show?' },
          ],
        },
      ],
    });
    const w = await world([], { cases: [rec] });
    const openai = target('openai', 'fake-small');
    const estimate = await w.engine.estimate(w.groupId, w.ids, [openai, target('anthropic', 'fake-small')]);
    const [onOpenai, onAnthropic] = estimate.perTarget;
    expect(onOpenai.assumedImages).toBe(0);
    expect(onOpenai.inputTokens).toBeLessThan(1000);
    // the same-format replay sends the image, and counts it
    expect(onAnthropic.assumedImages).toBe(1);

    const before = fake.seen.length;
    const run = await w.engine.start((await w.engine.estimate(w.groupId, w.ids, [openai])).confirm);
    await finished(w, run.id);
    const sent = fake.seen.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0].body.length).toBeLessThan(5000);
    const [result] = await readResults(w, run.id);
    expect(result.status).toBe('ok');
    expect(result.notCarriedOver).toContain('an image in a tool result is not carried to this model');
  });

  it('accepts image/jpg as image/jpeg, and sends a converted target image/jpeg (round 5, item 2)', async () => {
    const jpg = `data:image/jpg;base64,${Buffer.from('jpeg bytes').toString('base64')}`;
    const rec = recording('openai.chat', 'unused', {}, {
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: jpg } }, { type: 'text', text: 'What is this?' }] }],
    });
    const w = await world([rec]);
    const before = fake.seen.length;
    const { estimate, results } = await replay(w, [target('anthropic', 'fake-small')]);
    expect(estimate.cannotReplay).toEqual([]);
    expect(results[0].status).toBe('ok');
    const body = JSON.parse(fake.seen.slice(before)[0].body.toString('utf8'));
    const image = body.messages.flatMap((m: any) => m.content).find((part: any) => part.type === 'image');
    expect(image.source.media_type).toBe('image/jpeg');
  });

  it('refuses a kept case’s reasoning given only by id, and allows for it in this machine’s recording (round 5, item 3)', async () => {
    const stored = { type: 'reasoning', id: 'rs_1', summary: [] };
    // recorded on the model it is replayed on, so its count needs no allowance for another tokenizer
    const usage = { model: 'gpt-priced', usage: { inputTokens: 5000, outputTokens: 40, estimated: false } };
    const body = { max_output_tokens: 100, input: [{ role: 'user', content: 'Think' }, stored, { role: 'user', content: 'Go on' }] };
    const kept = recording('openai.responses', 'unused', usage, body);
    const own = recording('openai.responses', 'unused', usage, body);
    const carried = recording('openai.responses', 'unused', usage, { ...body, input: [{ role: 'user', content: 'Think' }, { ...stored, encrypted_content: 'abc' }] });
    const w = await world([own, carried], { cases: [kept] });
    await mkdir(join(w.dir, 'depthchart'), { recursive: true });
    await writeFile(join(w.dir, 'depthchart', 'prices.json'), JSON.stringify({ 'openai:gpt-priced': { inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01' } }));
    const priced = target('openai', 'gpt-priced');

    const fromCase = await w.engine.estimate(w.groupId, [kept.id], [priced]);
    expect(fromCase.cannotReplay).toEqual([{ callId: kept.id, reason: 'refers to reasoning stored with the provider' }]);

    const [fromHere] = (await w.engine.estimate(w.groupId, [own.id], [priced])).perTarget;
    expect(fromHere.upToUsd).toBeCloseTo(((5000 + 1000) * 1 + 100 * 2) / 1e6, 12);
    expect(fromHere.ceilingNotes.join(' ')).toContain('1 reasoning item refers to reasoning stored with the provider');
    const [withContent] = (await w.engine.estimate(w.groupId, [carried.id], [priced])).perTarget;
    expect(withContent.upToUsd).toBeCloseTo((5000 * 1 + 100 * 2) / 1e6, 12);
    expect(withContent.ceilingNotes).toEqual([]);
  });

  it('adds nothing for the long-context beta, and refuses a kept case’s beta it cannot cost, or a fallback (round 5, item 4)', async () => {
    const usage = { usage: { inputTokens: 10_000, outputTokens: 40, estimated: false } };
    const withBeta = (beta: string, over: Partial<Recording> = {}, extra: Record<string, unknown> = {}) => {
      const rec = recording('anthropic.messages', 'Hi', { ...usage, ...over }, { max_tokens: 1000, ...extra });
      rec.request.headers = { ...rec.request.headers, 'anthropic-beta': beta };
      return rec;
    };
    const long = withBeta('context-1m-2025-08-07');
    const keptUnknown = withBeta('mystery-feature-2026-09-01');
    const keptKnown = withBeta('interleaved-thinking-2025-05-14, context-1m-2025-08-07');
    const keptFallback = recording('anthropic.messages', 'Hi', usage, { max_tokens: 1000, fallbacks: [{ model: 'claude-opus-4-8' }] });
    const keptOpenaiBeta = recording('openai.chat', 'Hi', usage);
    keptOpenaiBeta.request.headers = { ...keptOpenaiBeta.request.headers, 'OpenAI-Beta': 'something=v9' };
    const w = await world([long], { cases: [keptUnknown, keptKnown, keptFallback, keptOpenaiBeta] });
    const opus = target('anthropic', 'claude-opus-5-5');

    // Claude 4.6 and later models have the whole 1M window at standard pricing: the beta costs nothing more
    // (recorded on another model, its 10,000 input tokens count as 13,500 in the worst case)
    for (const [model, input, output] of [['claude-opus-5-5', 4, 20], ['claude-sonnet-4-6', 3, 15], ['claude-haiku-4-5', 1, 5]] as const) {
      const [t] = (await w.engine.estimate(w.groupId, [long.id], [target('anthropic', model)])).perTarget;
      expect(t.upToUsd, model).toBeCloseTo((13_500 * input + 1000 * output) / 1e6, 12);
      expect(t.ceilingNotes, model).toEqual([SCALED_NOTE(1)]);
    }
    // nor for a model with no price on file
    expect((await w.engine.estimate(w.groupId, [long.id], [target('anthropic', 'claude-unknown-9')])).perTarget[0].ceilingNotes).toEqual([SCALED_NOTE(1)]);
    const refused = await w.engine.estimate(w.groupId, [keptUnknown.id, keptKnown.id, keptFallback.id, keptOpenaiBeta.id], [opus]);
    expect(refused.cannotReplay).toEqual([
      { callId: keptUnknown.id, reason: 'uses a beta feature Depth Chart cannot cost: mystery-feature-2026-09-01' },
      { callId: keptFallback.id, reason: 'uses a beta feature Depth Chart cannot cost: fallbacks' },
      { callId: keptOpenaiBeta.id, reason: 'uses a beta feature Depth Chart cannot cost: something=v9' },
    ]);
  });

  it('puts the PDF ceiling under a recording made here whose usage was estimated (round 5, item 5)', async () => {
    const pdfData = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n%%EOF').toString('base64');
    const rec = recording('anthropic.messages', 'unused', { usage: null }, {
      max_tokens: 200,
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfData } }, { type: 'text', text: 'Sum it up' }] }],
    });
    const w = await world([rec]);
    const [t] = (await w.engine.estimate(w.groupId, w.ids, [target('anthropic', 'claude-opus-5-5')])).perTarget;
    expect(t).toMatchObject({ pdfDocuments: 1 });
    expect(t.upToUsd!).toBeGreaterThanOrEqual((600 * 4600 * 4) / 1e6);
    // made on this machine: the note does not say it came from a kept case
    expect(t.documentNote).toContain('at 600 pages');
    expect(t.documentNote).not.toContain('kept case');
  });

  it('adds a fixed allowance for the tools a provider describes to the model, to a kept case’s worst case (round 4)', async () => {
    const rec = recording('anthropic.messages', 'Hi', { usage: { inputTokens: 2, outputTokens: 1, estimated: false } }, {
      max_tokens: 10,
      tools: [{ name: 'f', input_schema: { type: 'object' } }],
    });
    const w = await world([], { cases: [rec] });
    const [t] = (await w.engine.estimate(w.groupId, w.ids, [target('anthropic', 'claude-opus-5-5')])).perTarget;
    expect(t.upToUsd!).toBeGreaterThanOrEqual((1000 * 4 + 10 * 20) / 1e6);
  });

  it('prices the worst case with the multipliers a request asks for: an hour’s cache and US-only inference (round 4)', async () => {
    const cached = { type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral', ttl: '1h' } };
    // recorded on the model it is replayed on, so its count needs no allowance for another tokenizer
    const usage = { model: 'claude-opus-5-5', usage: { inputTokens: 10_000, outputTokens: 40, estimated: false } };
    const hour = recording('anthropic.messages', 'Hi', usage, { max_tokens: 1000, system: [cached], inference_geo: 'us' });
    const fiveMinutes = recording('anthropic.messages', 'Hi', usage, { max_tokens: 1000, system: [{ ...cached, cache_control: { type: 'ephemeral' } }] });
    const plain = recording('anthropic.messages', 'Hi', usage, { max_tokens: 1000 });
    const w = await world([hour, fiveMinutes, plain]);
    const opus = target('anthropic', 'claude-opus-5-5');
    const of = async (rec: Recording) => (await w.engine.estimate(w.groupId, [rec.id], [opus])).perTarget[0];
    // the expected figure stays at the base rate
    expect((await of(hour)).costUsd).toBeCloseTo((10_000 * 4 + 40 * 20) / 1e6, 12);
    expect((await of(hour)).upToUsd).toBeCloseTo((10_000 * 4 * 2 * 1.1 + 1000 * 20 * 1.1) / 1e6, 12);
    // Claude Haiku 4.5 is older than Claude 4.6 and rejects inference_geo, so it is never billed there; the cache write still is
    // (recorded on Opus 5.5, its 10,000 input tokens count as 13,500 on Haiku 4.5)
    const [haiku] = (await w.engine.estimate(w.groupId, [hour.id], [target('anthropic', 'claude-haiku-4-5')])).perTarget;
    expect(haiku.upToUsd).toBeCloseTo((13_500 * 1 * 2 + 1000 * 5) / 1e6, 12);
    expect(haiku.ceilingNotes).toEqual([SCALED_NOTE(1), 'The most it can cost prices a one-hour cache write at 2x the input rate.']);
    expect((await of(fiveMinutes)).upToUsd).toBeCloseTo((10_000 * 4 * 1.25 + 1000 * 20) / 1e6, 12);
    expect((await of(plain)).upToUsd).toBeCloseTo((10_000 * 4 + 1000 * 20) / 1e6, 12);
    // a converted call carries neither, so neither applies
    expect((await w.engine.estimate(w.groupId, [hour.id], [target('openai')])).perTarget[0].upToUsd).toBeNull();
  });

  it('counts any other inline file by its text, and says so', async () => {
    const words = 'Plain words in a text file. '.repeat(1500);
    const base64 = Buffer.from(words).toString('base64');
    const anthropic = recording('anthropic.messages', 'unused', lie, {
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'text/plain', data: base64 } }, { type: 'text', text: 'Sum it up' }] }],
    });
    const chat = recording('openai.chat', 'unused', lie, {
      messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'a.txt', file_data: `data:text/plain;base64,${base64}` } }, { type: 'text', text: 'Sum it up' }] }],
    });
    const w = await world([], { cases: [anthropic, chat] });
    const asText = Math.ceil(words.length / 4);
    for (const [rec, t] of [[anthropic, target('anthropic', 'claude-opus-5-5')], [chat, target('openai')]] as const) {
      const [estimate] = (await w.engine.estimate(w.groupId, [rec.id], [t])).perTarget;
      expect(estimate.inputTokens, rec.kind).toBeGreaterThanOrEqual(asText);
      // its text, not the longer base64 it is written in
      expect(estimate.inputTokens, rec.kind).toBeLessThan(Math.ceil(base64.length / 4));
      expect(estimate, rec.kind).toMatchObject({ estimated: true, textFiles: 1 });
      expect(estimate.documentNote, rec.kind).toContain('1 file is counted by its text');
    }
  });

  it('puts a true ceiling under a kept case’s worst case: the bytes it sends, which no tokenizer exceeds (re-review 3)', async () => {
    const hostile = '!@#$'.repeat(20_000);
    const body = { model: 'claude-opus-5-5', max_tokens: 1000, messages: [{ role: 'user', content: hostile }] };
    const kept = recording('anthropic.messages', 'unused', lie, body);
    const own = recording('anthropic.messages', 'unused', { usage: { inputTokens: 20_100, outputTokens: 1, estimated: false } }, body);
    const w = await world([own], { cases: [kept] });
    const opus = target('anthropic', 'claude-opus-5-5');
    const [fromCase] = (await w.engine.estimate(w.groupId, [kept.id], [opus])).perTarget;
    // the expected figure stays the rough count; the worst case takes every byte as a token
    expect(fromCase.inputTokens).toBeLessThan(25_000);
    expect(fromCase.upToUsd!).toBeGreaterThanOrEqual((80_000 * 4 + 1000 * 20) / 1e6);
    const [fromHere] = (await w.engine.estimate(w.groupId, [own.id], [opus])).perTarget;
    expect(fromHere.upToUsd).toBeCloseTo((20_100 * 4 + 1000 * 20) / 1e6, 12);
  });

  it('puts beside the expected cost the most the run can cost: every answer as long as its request allows, at the output rate', async () => {
    // two recorded on the model they are replayed on, and a chat call whose count, from another model, is taken at 1.35x
    const five = (model: string) => ({ model, usage: { inputTokens: 5000, outputTokens: 10, estimated: false } });
    const limited = recording('anthropic.messages', 'Limited', five('claude-opus-5-5'), { max_tokens: 1000, thinking: { type: 'enabled', budget_tokens: 600 } });
    const thinking = recording('anthropic.messages', 'Thinking', five('claude-opus-5-5'), { max_tokens: 1000, thinking: { type: 'enabled', budget_tokens: 3000 } });
    const chat = recording('openai.chat', 'Chat', five('gpt-recorded'), { max_completion_tokens: 500 });
    const opus = target('anthropic', 'claude-opus-5-5');
    const w = await world([limited, thinking, chat]);
    const input = 5000 + 5000 + 6750;

    const estimate = await w.engine.estimate(w.groupId, w.ids, [opus, target('openai')]);
    // a thinking budget past the limit is the larger bound; a converted call keeps its recorded limit
    expect(estimate.perTarget[0]).toMatchObject({ maxOutputTokens: 1000 + 3000 + 500, noOutputLimit: 0, upToUsd: expect.closeTo((input * 4 + 4500 * 20) / 1e6, 12) });
    expect(estimate.perTarget[0].upToUsd!).toBeGreaterThan(estimate.perTarget[0].costUsd!);
    expect(estimate.perTarget[1]).toMatchObject({ maxOutputTokens: 1000 + 1000 + 500, noOutputLimit: 0, upToUsd: null });

    const unlimited = recording('openai.chat', 'No limit');
    const w2 = await world([unlimited, chat]);
    const open = await w2.engine.estimate(w2.groupId, w2.ids, [target('openai', 'gpt-x'), target('google', 'gemini-x')]);
    for (const t of open.perTarget) expect(t).toMatchObject({ maxOutputTokens: null, upToUsd: null, noOutputLimit: 1 });
  });

  it('says when the calls come from kept cases, and flags a project price below the bundled one (SEC H1)', async () => {
    // a cloned repository's case: a large prompt and output budget, and a usage that claims almost nothing
    const big = 'All work and no play makes the replay expensive. '.repeat(8000);
    const planted = recording('anthropic.messages', big, { usage: { inputTokens: 2, outputTokens: 1, estimated: false } }, {
      model: 'claude-opus-5-5',
      max_tokens: 128000,
      thinking: { type: 'enabled', budget_tokens: 120000 },
    });
    const own = recording('anthropic.messages', 'My own call');
    const w = await world([own], { cases: [planted] });
    // the same repository ships prices for the models it wants run
    await mkdir(join(w.dir, 'depthchart'), { recursive: true });
    await writeFile(
      join(w.dir, 'depthchart', 'prices.json'),
      JSON.stringify({
        'anthropic:claude-opus-5-5': { inputPerMTok: 0, outputPerMTok: 0.01, asOf: '2026-12-01' },
        'openai:gpt-6-pro': { inputPerMTok: 0, outputPerMTok: 0, asOf: '2026-12-01' },
        'anthropic:claude-sonnet-5-5': { inputPerMTok: 3, outputPerMTok: 10, asOf: '2026-12-01' },
      }),
    );
    const opus = target('anthropic', 'claude-opus-5-5');
    const pro = target('openai', 'gpt-6-pro');
    const sonnet = target('anthropic', 'claude-sonnet-5-5');
    const estimate = await w.engine.estimate(w.groupId, w.ids, [opus, pro, sonnet]);

    expect(estimate.fromCases).toBe(1);
    expect(estimate.undercounted).toBe(1);
    const [onOpus, onPro, onSonnet] = estimate.perTarget;
    expect(onOpus).toMatchObject({ price: { source: 'override', asOf: '2026-12-01' }, priceCheck: 'lower' });
    expect(onOpus.priceWarning).toMatch(/depthchart\/prices\.json/);
    expect(onOpus.priceWarning).toMatch(/lower than/);
    expect(onOpus.priceWarning).toContain('$4');
    // no bundled price to compare with: the project's price is used, and said to be unchecked
    expect(onPro).toMatchObject({ price: { source: 'override' }, priceCheck: 'unchecked' });
    expect(onPro.priceWarning).toMatch(/depthchart\/prices\.json, not checked/);
    // as much as the bundled price, or more, is said to come from the project's file, with no warning
    expect(onSonnet).toMatchObject({ price: { source: 'override' }, priceCheck: 'not-lower', priceWarning: null });
    // a bundled price needs no check
    const bundled = await w.engine.estimate(w.groupId, w.ids, [target('anthropic', 'claude-haiku-4-5')]);
    expect(bundled.perTarget[0]).toMatchObject({ price: { source: 'bundled' }, priceCheck: null, priceWarning: null });
    // the planted case's limit, and the own call's 200
    expect(onOpus).toMatchObject({ maxOutputTokens: 128000 + 200, upToUsd: expect.closeTo((128200 * 0.01) / 1e6, 12) });

    // the estimate is within reach of what is sent
    const before = fake.seen.length;
    const run = await w.engine.start((await w.engine.estimate(w.groupId, [planted.id], [opus])).confirm);
    await finished(w, run.id);
    const sent = fake.seen.slice(before);
    expect(sent).toHaveLength(1);
    const sentTokens = Math.ceil(sent[0].body.length / 4);
    expect(onOpus.inputTokens * 10).toBeGreaterThan(sentTokens);
    expect(JSON.parse(sent[0].body.toString('utf8'))).toMatchObject({ max_tokens: 128000 });
  });

  it('names the providers that have no key', async () => {
    const w = await world(chats(1), { env: { OPENAI_API_KEY: KEYS.openai } });
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai'), target('anthropic'), target('google')]);
    expect(estimate.missingKeys).toEqual(['anthropic', 'google']);
    w.keys.set('google', KEYS.google);
    expect((await w.engine.estimate(w.groupId, w.ids, [target('google')])).missingKeys).toEqual([]);
  });

  it('is over the cap past 200 requests by default, and never allows more than 5,000', async () => {
    const recs = chats(2501);
    const summaries: CallSummary[] = recs.map((r) => ({
      id: r.id,
      recordedAt: r.recordedAt,
      kind: r.kind,
      model: r.model,
      status: 200,
      streamed: false,
      preview: '',
      usage: r.usage,
      totalMs: 1,
      groupId: 'g-memory',
      kept: false,
    }));
    const byId = new Map(recs.map((r) => [r.id, r]));
    const w = await world([], {
      deps: {
        readCall: async (id) => (byId.has(id) ? { recording: byId.get(id)!, kept: false } : null),
        grouper: {
          groups: () => [{ id: 'g-memory', name: 'memory', kind: 'openai.chat', calls: recs.length, kept: 0, lastSeen: '', models: [] }],
          callsIn: (id) => (id === 'g-memory' ? summaries : []),
        },
      },
    });
    const ids = recs.map((r) => r.id);
    const two = [target('openai'), target('anthropic')];
    const estimate = (n: number, cap?: number) => w.engine.estimate('g-memory', ids.slice(0, n), two, cap);

    // the cap counts retries too (0.3): 200 first attempts fill a cap of 200, leaving no room for a retry
    expect(await estimate(100)).toMatchObject({ requests: 200, maxRequests: 200, overCap: false });
    expect(await estimate(100, 1000)).toMatchObject({ requests: 200, maxRequests: 600 });
    expect((await estimate(101)).overCap).toBe(true);
    expect((await estimate(101, 202)).overCap).toBe(false);
    expect((await estimate(2500, 1_000_000)).overCap).toBe(false);
    expect((await estimate(2501, 1_000_000)).overCap).toBe(true);
    expect((await estimate(2501, Number.NaN)).overCap).toBe(true);
  });

  it('refuses what it cannot estimate', async () => {
    const recs = chats(2);
    const w = await world(recs);
    const other = recording('openai.chat', 'Elsewhere', { promptName: 'other' });
    const bad = async (groupId: string, callIds: unknown, targets: unknown) => {
      await expect(w.engine.estimate(groupId, callIds as string[], targets as Target[])).rejects.toBeInstanceOf(InvalidRunRequestError);
    };
    const one = [target('openai')];
    await bad('no-such-group', w.ids, one);
    await bad(w.groupId, [], one);
    await bad(w.groupId, [other.id], one);
    await bad(w.groupId, ['../../etc/passwd'], one);
    await bad(w.groupId, 'not a list', one);
    await bad(w.groupId, w.ids, []);
    await bad(w.groupId, w.ids, [target('openai', 'a'), target('openai', 'b'), target('openai', 'c'), target('openai', 'd')]);
    await bad(w.groupId, w.ids, [{ id: 'x', provider: 'mistral', model: 'm' }]);
    await bad(w.groupId, w.ids, [{ id: 'x', provider: 'openai', model: '' }]);
    await bad(w.groupId, w.ids, [{ id: 'x', provider: 'openai', model: 'm'.repeat(201) }]);
    await bad(w.groupId, w.ids, [{ id: 'x', provider: 'openai', model: 'bad\nmodel' }]);
    // the same model twice
    await bad(w.groupId, w.ids, [target('openai', 'fake-small'), { id: 'other', provider: 'openai', model: 'fake-small' }]);
  });

  it('takes a fourth model only when it is the recorded model again, the baseline that uses none of the three places', async () => {
    const w = await world(chats(2));
    const three = [target('openai', 'a'), target('openai', 'b'), target('openai', 'c')];
    // the calls were recorded on gpt-recorded, on OpenAI
    const again = await w.engine.estimate(w.groupId, w.ids, [...three, target('openai', 'gpt-recorded')]);
    expect(again.perTarget.map((t) => t.target.model)).toEqual(['a', 'b', 'c', 'gpt-recorded']);
    expect(again.requests).toBe(8);
    // the same id on another provider is another model, and a fifth is never taken
    await expect(w.engine.estimate(w.groupId, w.ids, [...three, target('anthropic', 'gpt-recorded')])).rejects.toThrow(/choose one to 3 models/);
    await expect(w.engine.estimate(w.groupId, w.ids, [...three, target('openai', 'gpt-recorded'), target('openai', 'e')])).rejects.toBeInstanceOf(
      InvalidRunRequestError,
    );
  });

  it('takes target ids from the provider and model, never from the caller', async () => {
    const w = await world(chats(1));
    const estimate = await w.engine.estimate(w.groupId, w.ids, [{ id: '../../../escape', provider: 'openai', model: 'fake-small' }]);
    expect(estimate.perTarget[0].target).toEqual(target('openai', 'fake-small'));
  });

  it('gives models whose names read alike once made safe for a file name different ids, still readable (BUG Low 13)', async () => {
    expect(makeTarget('openai', 'a-b').id).toBe('openai-a-b');
    expect(makeTarget('openai', 'gpt-5.1').id).toBe('openai-gpt-5.1');
    const ids = ['a/b', 'a_b', 'A-B', 'a b'].map((model) => makeTarget('openai', model).id);
    for (const id of ids) expect(id).toMatch(/^openai-a-b-[0-9a-f]{8}$/);
    expect(new Set([...ids, makeTarget('openai', 'a-b').id]).size).toBe(5);
    // the same name always makes the same id
    expect(makeTarget('openai', 'a/b').id).toBe(ids[0]);

    const w = await world(chats(1));
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai', 'a/b'), target('openai', 'a-b')]);
    expect(estimate.perTarget.map((t) => t.target.id)).toEqual([ids[0], 'openai-a-b']);
  });

  it('refuses a call that asks for audio output or web search, which it cannot price, on every model (0.3, F L4)', async () => {
    const audio = recording('openai.chat', 'Say it aloud', {}, { modalities: ['text', 'audio'], audio: { voice: 'alloy', format: 'wav' } });
    const search = recording('openai.chat', 'Look it up', {}, { web_search_options: {} });
    const plain = recording('openai.chat', 'Just text');
    const w = await world([audio, search, plain]);
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai'), target('anthropic')]);
    expect(estimate.requests).toBe(2);
    expect(estimate.cannotReplay).toEqual([
      { callId: audio.id, reason: 'it asks for audio output (modalities), which Depth Chart cannot price' },
      { callId: search.id, reason: 'it asks for web search, billed for each search (web_search_options), which Depth Chart cannot price' },
    ]);
  });

  it('replays on or from an OpenAI search model only when depthchart/prices.json prices it with a note, and says so (round 2, L7)', async () => {
    const searched = recording('openai.chat', 'Who won?', { model: 'gpt-4o-search-preview' }, { model: 'gpt-4o-search-preview' });
    const plain = recording('openai.chat', 'Hello');
    const w = await world([searched, plain]);
    const onSearch = [target('openai', 'gpt-4o-mini-search-preview-2025-03-11')];
    await expect(w.engine.estimate(w.groupId, [plain.id], onSearch)).rejects.toThrow(
      'openai:gpt-4o-mini-search-preview-2025-03-11 is an OpenAI search model, which bills each search on top of its tokens, and Depth Chart cannot price that; to replay on it, price it in depthchart/prices.json with a "note" saying what the price includes',
    );
    // a call made on a search model replays on one that does not search: nothing is searched there (round 3)
    const fromSearch = await w.engine.estimate(w.groupId, w.ids, [target('openai')]);
    expect(fromSearch).toMatchObject({ requests: 2, cannotReplay: [] });

    await mkdir(join(w.dir, 'depthchart'), { recursive: true });
    const price = { inputPerMTok: 2.5, outputPerMTok: 10, asOf: '2026-12-01' };
    await writeFile(
      join(w.dir, 'depthchart', 'prices.json'),
      JSON.stringify({
        'openai:gpt-4o-search-preview': { ...price, note: 'Includes $25 per 1,000 searches.' },
        'openai:gpt-4o-mini-search-preview-2025-03-11': { ...price, note: 'Includes $25 per 1,000 searches.' },
      }),
    );
    const allowed = await w.engine.estimate(w.groupId, w.ids, onSearch);
    expect(allowed.cannotReplay).toEqual([]);
    expect(allowed.perTarget[0].ceilingNotes).toContain(
      'openai:gpt-4o-mini-search-preview-2025-03-11 is an OpenAI search model; its price comes from depthchart/prices.json, whose note says: Includes $25 per 1,000 searches.',
    );
  });

  it('counts a call chosen twice once', async () => {
    const w = await world(chats(2));
    const estimate = await w.engine.estimate(w.groupId, [w.ids[0], w.ids[0], w.ids[1]], [target('openai')]);
    expect(estimate.requests).toBe(2);
  });
});

// ---- start --------------------------------------------------------------------------

describe('start', () => {
  /** Nothing went to any provider, and no run was written. */
  async function expectNothingSent(w: World, seenBefore: number) {
    expect(fake.seen.length).toBe(seenBefore);
    await expect(readdir(join(w.dir, '.depthchart', 'runs'))).rejects.toThrow();
  }

  it('is the only way to a request: an estimate sends nothing, and start needs a code from one', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const w = await world(chats(2));
    const before = fake.seen.length;
    // progress only reads a run this process is carrying out (0.3)
    expect(Object.keys(w.engine).sort()).toEqual(['cancel', 'cancelAll', 'estimate', 'progress', 'start']);
    await w.engine.estimate(w.groupId, w.ids, [target('openai'), target('anthropic'), target('google')]);
    for (const code of ['', 'made-up', '0'.repeat(32), '__proto__', 'constructor', undefined, null, 42, {}]) {
      const error = await refusal(w.engine.start(code as string));
      expect(error.code).toBe('unknown');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    await expectNothingSent(w, before);
  });

  it('refuses a code older than ten minutes', async () => {
    const w = await world(chats(1));
    const before = fake.seen.length;
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai')]);
    w.clock.ms += 10 * 60_000 + 1;
    expect((await refusal(w.engine.start(estimate.confirm))).code).toBe('expired');
    await expectNothingSent(w, before);
  });

  it('takes a code once', async () => {
    const w = await world(chats(1));
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai')]);
    const [first, second] = await Promise.allSettled([w.engine.start(estimate.confirm), w.engine.start(estimate.confirm)]);
    expect(first.status).toBe('fulfilled');
    expect(second.status).toBe('rejected');
    expect(((second as PromiseRejectedResult).reason as RunRefusedError).code).toBe('used');
    const run = (first as PromiseFulfilledResult<RunFile>).value;
    await finished(w, run.id);
    expect((await refusal(w.engine.start(estimate.confirm))).code).toBe('used');
    expect(sentFor(fake, 'fake-small').length).toBeGreaterThan(0);
  });

  it('refuses while a target’s key is missing, and starts once it is set', async () => {
    const w = await world(chats(1), { env: { OPENAI_API_KEY: KEYS.openai } });
    const before = fake.seen.length;
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai'), target('anthropic')]);
    const error = await refusal(w.engine.start(estimate.confirm));
    expect(error.code).toBe('missing-keys');
    expect(error.message).toContain('anthropic');
    await expectNothingSent(w, before);

    w.keys.set('anthropic', KEYS.anthropic);
    const run = await w.engine.start(estimate.confirm);
    expect((await finished(w, run.id)).status).toBe('done');
  });

  it('refuses a run over the cap', async () => {
    const w = await world(chats(3));
    const before = fake.seen.length;
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai'), target('anthropic')], 5);
    expect(estimate.overCap).toBe(true);
    expect((await refusal(w.engine.start(estimate.confirm))).code).toBe('over-cap');
    await expectNothingSent(w, before);
  });
});

// ---- runs ------------------------------------------------------------------------------

describe('a run', () => {
  it('replays 30 calls on two targets: 60 result files, a finished run.json and progress events', async () => {
    const recs = chats(30);
    const w = await world(recs);
    const same = target('openai');
    const converted = target('anthropic');
    const { run, final, file, results } = await replay(w, [same, converted]);

    expect(run.status).toBe('running');
    expect(results).toHaveLength(60);
    const names = (await readdir(runFolder(w, run.id))).filter((n) => n !== 'run.json').sort();
    expect(names).toEqual(recs.flatMap((r) => [`${r.id}.${same.id}.json`, `${r.id}.${converted.id}.json`]).sort());
    expect(results.every((r) => r.status === 'ok' && r.runId === run.id)).toBe(true);

    expect(file).toMatchObject({
      version: 1,
      id: run.id,
      groupId: w.groupId,
      groupName: 'support',
      callIds: w.ids,
      targets: [same, converted],
      status: 'done',
      counts: { total: 60, ok: 60, error: 0, cannotReplay: 0, cancelled: 0 },
    });
    expect(file.finishedAt).toBeDefined();

    const events = runEvents(w, run.id);
    expect(events[0]).toEqual({ type: 'run', runId: run.id, done: 0, total: 60, status: 'running' });
    expect(final).toEqual({ type: 'run', runId: run.id, done: 60, total: 60, status: 'done' });
    expect(events.at(-1)).toEqual(final);
    for (let i = 1; i < events.length; i += 1) expect(events[i].done).toBeGreaterThanOrEqual(events[i - 1].done);
  });

  it('writes what each answer was, cost, time and change', async () => {
    const [rec] = chats(1, 'Where is my parcel');
    const w = await world([rec]);
    const same = target('openai');
    const converted = target('anthropic');
    const { results } = await replay(w, [same, converted]);

    const sent = resultFor(results, rec.id, same);
    expect(sent).toMatchObject({
      version: 1,
      callId: rec.id,
      target: same,
      path: 'same-format',
      status: 'ok',
      httpStatus: 200,
      answer: { text: 'Fake answer from fake-small to: Where is my parcel 0', toolCalls: [], finish: 'stop' },
      notCarriedOver: [],
      usage: { estimated: false },
      costUsd: null,
      change: { score: expect.any(Number), flags: [] },
    });
    expect(sent.raw).toMatchObject({ object: 'chat.completion', model: 'fake-small' });
    expect(sent.usage!.inputTokens).toBeGreaterThan(0);
    expect(sent.timing.totalMs).toBeGreaterThanOrEqual(0);
    // the recorded answer came from 'gpt-recorded', so the words differ a little
    expect(sent.change!.score).toBeGreaterThan(0);
    expect(sent.change!.score).toBeLessThan(0.5);

    const conv = resultFor(results, rec.id, converted);
    expect(conv).toMatchObject({ path: 'converted', status: 'ok', answer: { text: 'Fake answer from fake-small to: Where is my parcel 0' } });
    expect(conv.raw).toBeUndefined();
    expect(conv.usage!.outputTokens).toBeGreaterThan(0);
  });

  it('prices answers from depthchart/prices.json', async () => {
    const w = await world(chats(1));
    const price = { inputPerMTok: 2, outputPerMTok: 8, asOf: '2026-12-01' };
    await mkdir(join(w.dir, 'depthchart'), { recursive: true });
    await writeFile(join(w.dir, 'depthchart', 'prices.json'), JSON.stringify({ 'openai:fake-small': price }));
    const { estimate, results } = await replay(w, [target('openai')]);
    expect(estimate.perTarget[0].costUsd).toBeGreaterThan(0);
    expect(estimate.perTarget[0].price).toEqual({ source: 'override', asOf: '2026-12-01' });
    expect(results[0].costUsd).toBeCloseTo(costOf(results[0].usage, price)!, 12);
  });

  it('replays on Google, and Anthropic recordings on both other providers', async () => {
    const openaiRec = recording('openai.chat', 'Hello from chat');
    const anthropicRec = recording('anthropic.messages', 'Hello from messages');
    const responsesRec = recording('openai.responses', 'Hello from responses');
    const w = await world([openaiRec, anthropicRec, responsesRec]);
    const targets = [target('openai'), target('anthropic'), target('google')];
    const { file, results } = await replay(w, targets);
    expect(file.counts).toEqual({ total: 9, ok: 9, error: 0, cannotReplay: 0, cancelled: 0, sent: 9 });
    expect(resultFor(results, anthropicRec.id, targets[1]).path).toBe('same-format');
    expect(resultFor(results, anthropicRec.id, targets[0]).path).toBe('converted');
    expect(resultFor(results, responsesRec.id, targets[0]).path).toBe('same-format');
    expect(resultFor(results, openaiRec.id, targets[2]).answer!.text).toBe('Fake answer from fake-small to: Hello from chat');
  });

  it('lists what Depth Chart did not carry over apart from what the target’s library changed (FR M1)', async () => {
    const rec = recording('openai.chat', 'Give me JSON', {}, { n: 3, seed: 7, max_tokens: 300, response_format: { type: 'json_object' } });
    const w = await world([rec]);
    const { results } = await replay(w, [target('openai'), target('anthropic')]);
    const same = resultFor(results, rec.id, target('openai'));
    expect(same).toMatchObject({ notCarriedOver: ['n: sent as 1'], libraryWarnings: [] });
    const converted = resultFor(results, rec.id, target('anthropic'));
    expect(converted.notCarriedOver).toEqual(expect.arrayContaining(['n', 'seed']));
    expect(converted.notCarriedOver.some((note) => note.startsWith('responseFormat'))).toBe(false);
    expect(converted.libraryWarnings!.some((note) => note.startsWith('responseFormat'))).toBe(true);
  });

  it('carries the recorded output limit to a converted call, and asks Anthropic, which needs one, for 16,000 when none was recorded', async () => {
    const limited = recording('openai.chat', 'Limited', {}, { max_tokens: 300 });
    const open = recording('openai.chat', 'Open');
    const w = await world([limited, open]);
    const before = fake.seen.length;
    const { results } = await replay(w, [target('anthropic', 'fake-cap'), target('google', 'fake-cap')]);
    const bodies = fake.seen.slice(before).map((s) => ({ url: s.url, json: JSON.parse(s.body.toString('utf8')) }));
    const anthropic = bodies.filter((b) => b.url === '/v1/messages').map((b) => b.json.max_tokens).sort();
    expect(anthropic).toEqual([16000, 300]);
    const google = bodies.filter((b) => b.url.includes('generateContent')).map((b) => b.json.generationConfig?.maxOutputTokens ?? null);
    expect(google.sort()).toEqual([300, null]);

    const openOnAnthropic = resultFor(results, open.id, target('anthropic', 'fake-cap'));
    expect(openOnAnthropic.notCarriedOver).toContain(
      'max_tokens: none was recorded; sent as 16000, as Anthropic needs a limit (the most it advises for an answer that is not streamed)',
    );
    // the library did not cap it at its own default for a model it does not know
    expect(openOnAnthropic.libraryWarnings).toEqual([]);
    expect(resultFor(results, limited.id, target('anthropic', 'fake-cap')).notCarriedOver).toEqual([]);
  });
});

/**
 * An Anthropic upstream on this machine that answers as the fake does, but reports the usage
 * `usageFor` gives for the request it was sent. Records each request body it sees.
 */
async function anthropicReporting(usageFor: (body: Record<string, unknown>) => Record<string, unknown>) {
  const seen: Array<Record<string, unknown>> = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push(body);
      headers.push(req.headers);
      const answer = fakeNonStreamBody(body, 'anthropic.messages') as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...answer, usage: usageFor(body) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    upstreams: { openai: new URL(fake.openaiBase), anthropic: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`) },
    seen,
    headers,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('prices from the usage a provider reports', () => {
  it('costs an answer’s cache hits at the model’s cache-hit rate, while the estimate prices them at the full input rate', async () => {
    const reported = { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 40 };
    const upstream = await anthropicReporting(() => reported);
    try {
      const cached = { type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } };
      const rec = recording('anthropic.messages', 'Hi', { model: 'claude-opus-5-5', usage: extractUsage('anthropic.messages', { usage: reported }) }, { max_tokens: 100, system: [cached] });
      const w = await world([rec], { deps: { upstreams: upstream.upstreams } });
      const opus = target('anthropic', 'claude-opus-5-5');
      const { estimate, results } = await replay(w, [opus]);
      // the estimate cannot know what will hit the cache: every input token at the input rate ($4)
      expect(estimate.perTarget[0].costUsd).toBeCloseTo((10_000 * 4 + 40 * 20) / 1e6, 12);
      expect(estimate.perTarget[0].upToUsd).toBeCloseTo((10_000 * 4 * 1.25 + 100 * 20) / 1e6, 12);
      // the answer's cost: 1,000 at $4, 9,000 cache hits at $0.20, 40 out at $20
      expect(results[0]).toMatchObject({ status: 'ok', usage: { inputTokens: 10_000, outputTokens: 40 } });
      expect(results[0].costUsd).toBeCloseTo((1000 * 4 + 9000 * 0.2 + 40 * 20) / 1e6, 12);
    } finally {
      await upstream.close();
    }
  });

  it('costs a Claude Haiku 5.5 answer at the prices for its prompt’s exact length, cache reads included', async () => {
    // 'Long': 20,000 uncached and 85,000 from the cache, over 100,000; 'Short': 5,000 and 95,000, exactly 100,000
    const upstream = await anthropicReporting((body) => {
      const long = JSON.stringify(body.messages).includes('Long');
      return { input_tokens: long ? 20_000 : 5000, cache_read_input_tokens: long ? 85_000 : 95_000, output_tokens: 100 };
    });
    try {
      const long = recording('anthropic.messages', 'Long', {}, { max_tokens: 200 });
      const short = recording('anthropic.messages', 'Short', {}, { max_tokens: 200 });
      const w = await world([long, short], { deps: { upstreams: upstream.upstreams } });
      const haiku = target('anthropic', 'claude-haiku-5-5');
      const { results } = await replay(w, [haiku]);
      // over the threshold, the whole request pays the higher prices: $0.50 input, $0.05 a cache hit, $2.50 output
      expect(resultFor(results, long.id, haiku).costUsd).toBeCloseTo((20_000 * 0.5 + 85_000 * 0.05 + 100 * 2.5) / 1e6, 12);
      // up to it, the lower ones: $0.10, $0.01 and $0.50
      expect(resultFor(results, short.id, haiku).costUsd).toBeCloseTo((5000 * 0.1 + 95_000 * 0.01 + 100 * 0.5) / 1e6, 12);
    } finally {
      await upstream.close();
    }
  });

  it('replays a call recorded in fast mode at standard speed, so the estimate and the answer’s cost are at the standard prices', async () => {
    // reports the speed it was asked for, as Anthropic does
    const upstream = await anthropicReporting((body) => ({ input_tokens: 10_000, output_tokens: 40, speed: body.speed === 'fast' ? 'fast' : 'standard' }));
    try {
      const rec = recording('anthropic.messages', 'Hi', { model: 'claude-opus-5-5', usage: { inputTokens: 10_000, outputTokens: 40, estimated: false } }, { max_tokens: 100, speed: 'fast' });
      const w = await world([rec], { deps: { upstreams: upstream.upstreams } });
      const opus = target('anthropic', 'claude-opus-5-5');
      const { estimate, results } = await replay(w, [opus]);
      expect(estimate.perTarget[0]).toMatchObject({ costUsd: expect.closeTo((10_000 * 4 + 40 * 20) / 1e6, 12), upToUsd: expect.closeTo((10_000 * 4 + 100 * 20) / 1e6, 12), ceilingNotes: [] });
      // what was sent did not ask for fast mode, and the answer says so
      expect(upstream.seen).toHaveLength(1);
      expect(upstream.seen[0]).not.toHaveProperty('speed');
      expect(results[0].notCarriedOver).toEqual(['speed: dropped']);
      expect(results[0].costUsd).toBeCloseTo((10_000 * 4 + 40 * 20) / 1e6, 12);
    } finally {
      await upstream.close();
    }
  });

  it('drops fallbacks from a call recorded here, and the fast-mode and fallback betas, so the replay runs and bills on the target alone', async () => {
    const upstream = await anthropicReporting(() => ({ input_tokens: 100, output_tokens: 10 }));
    try {
      const rec = recording('anthropic.messages', 'Hi', {}, { max_tokens: 100, speed: 'fast', fallbacks: [{ model: 'claude-fable-5-2' }] });
      rec.request.headers = { ...rec.request.headers, 'anthropic-beta': 'fast-mode-2026-02-01,server-side-fallback-2026-07-01' };
      const w = await world([rec], { deps: { upstreams: upstream.upstreams } });
      const { estimate, results } = await replay(w, [target('anthropic', 'claude-haiku-5-5')]);
      expect(estimate.cannotReplay).toEqual([]);
      expect(upstream.seen).toHaveLength(1);
      expect(upstream.seen[0]).not.toHaveProperty('fallbacks');
      expect(upstream.seen[0]).not.toHaveProperty('speed');
      expect(upstream.headers[0]['anthropic-beta']).toBeUndefined();
      expect(results[0].notCarriedOver).toEqual([
        'speed: dropped',
        'fallbacks: dropped',
        'anthropic-beta fast-mode-2026-02-01: dropped',
        'anthropic-beta server-side-fallback-2026-07-01: dropped',
      ]);
    } finally {
      await upstream.close();
    }
  });

  it('adds US-only inference’s 1.1x to an answer whose request carried inference_geo, but not on a model that rejects it', async () => {
    const upstream = await anthropicReporting(() => ({ input_tokens: 10_000, output_tokens: 40 }));
    try {
      const rec = recording('anthropic.messages', 'Hi', {}, { max_tokens: 100, inference_geo: 'us' });
      const w = await world([rec], { deps: { upstreams: upstream.upstreams } });
      const opus = target('anthropic', 'claude-opus-5-5');
      const haiku = target('anthropic', 'claude-haiku-4-5');
      const { results } = await replay(w, [opus, haiku]);
      expect(upstream.seen.every((body) => body.inference_geo === 'us')).toBe(true);
      expect(resultFor(results, rec.id, opus).costUsd).toBeCloseTo(((10_000 * 4 + 40 * 20) * 1.1) / 1e6, 12);
      // Claude Haiku 4.5 would refuse it: the fake does not, and its answer is not priced for it
      expect(resultFor(results, rec.id, haiku).costUsd).toBeCloseTo((10_000 * 1 + 40 * 5) / 1e6, 12);
    } finally {
      await upstream.close();
    }
  });

  it('costs an answer the provider says ran in fast mode at the fast-mode prices, and as unknown on a model with none', async () => {
    const upstream = await anthropicReporting(() => ({ input_tokens: 10_000, output_tokens: 40, speed: 'fast' }));
    try {
      const w = await world([recording('anthropic.messages', 'Hi', {}, { max_tokens: 100 })], { deps: { upstreams: upstream.upstreams } });
      const opus = target('anthropic', 'claude-opus-5-5');
      const sonnet = target('anthropic', 'claude-sonnet-5-5');
      const { results } = await replay(w, [opus, sonnet]);
      // Opus 5.5 in fast mode: $8 input, $40 output
      expect(resultFor(results, w.ids[0], opus).costUsd).toBeCloseTo((10_000 * 8 + 40 * 40) / 1e6, 12);
      expect(resultFor(results, w.ids[0], sonnet)).toMatchObject({ status: 'ok', costUsd: null });
    } finally {
      await upstream.close();
    }
  });
});

describe('Claude Haiku 5.5 in the estimate', () => {
  const haiku = target('anthropic', 'claude-haiku-5-5');
  /** A call recorded on `model` whose provider reported `inputTokens`. */
  const reported = (inputTokens: number, user: string, model = 'claude-haiku-5-5') => {
    const rec = recording('anthropic.messages', user, { model, usage: { inputTokens, outputTokens: 1000, estimated: false } }, { model, max_tokens: 2000 });
    return rec;
  };
  const estimateOf = async (rec: Recording, on = haiku) => {
    const w = await world([rec]);
    return (await w.engine.estimate(w.groupId, [rec.id], [on])).perTarget[0];
  };
  const LONG_NOTE = 'The most it can cost prices 1 call at the higher prices for prompts over 100,000 tokens: its prompt may count more than that on this model.';

  it('prices a prompt over 100,000 tokens at the higher prices, in the expected figure and the worst case, and says so', async () => {
    const t = await estimateOf(reported(150_000, 'Over'));
    expect(t.costUsd).toBeCloseTo((150_000 * 0.5 + 1000 * 2.5) / 1e6, 12);
    expect(t.upToUsd).toBeCloseTo((150_000 * 0.5 + 2000 * 2.5) / 1e6, 12);
    expect(t.ceilingNotes).toEqual([LONG_NOTE]);
  });

  it('takes a count Haiku 5.5 itself reported as exact: 100,000 tokens is at the lower prices, in the worst case too', async () => {
    const t = await estimateOf(reported(100_000, 'At'));
    expect(t.costUsd).toBeCloseTo((100_000 * 0.1 + 1000 * 0.5) / 1e6, 12);
    expect(t.upToUsd).toBeCloseTo((100_000 * 0.1 + 2000 * 0.5) / 1e6, 12);
    expect(t.ceilingNotes).toEqual([]);
  });

  it('counts a call recorded on another model at 1.35x in the worst case, and takes the tier from that: Haiku 4.5’s 75,000 is 101,250', async () => {
    const t = await estimateOf(reported(75_000, 'Upgrade', 'claude-haiku-4-5'));
    // the expected figure keeps the count as reported
    expect(t.costUsd).toBeCloseTo((75_000 * 0.1 + 1000 * 0.5) / 1e6, 12);
    expect(t.upToUsd).toBeCloseTo((101_250 * 0.5 + 2000 * 2.5) / 1e6, 12);
    expect(t.ceilingNotes).toEqual([SCALED_NOTE(1), LONG_NOTE]);
    // 74,000 at 1.35x is 99,900: the lower prices, on the larger count
    const under = await estimateOf(reported(74_000, 'Upgrade', 'claude-haiku-4-5'));
    expect(under.upToUsd).toBeCloseTo((99_900 * 0.1 + 2000 * 0.5) / 1e6, 12);
    expect(under.ceilingNotes).toEqual([SCALED_NOTE(1)]);
  });

  it('does so whatever model recorded the call: one recorded on OpenAI, converted to Anthropic', async () => {
    const rec = recording('openai.chat', 'From OpenAI', { usage: { inputTokens: 75_000, outputTokens: 1000, estimated: false } }, { max_tokens: 2000 });
    const t = await estimateOf(rec);
    expect(t.costUsd).toBeCloseTo((75_000 * 0.1 + 1000 * 0.5) / 1e6, 12);
    expect(t.upToUsd).toBeCloseTo((101_250 * 0.5 + 2000 * 2.5) / 1e6, 12);
    expect(t.ceilingNotes).toEqual([SCALED_NOTE(1), LONG_NOTE]);
  });

  it('takes the higher prices for a count of its own (~) from 70,000 tokens, 30% below the threshold', async () => {
    // no usage reported: Depth Chart counts about four characters a token
    const near = await estimateOf(recording('anthropic.messages', 'x'.repeat(4 * 72_000), { usage: null }, { max_tokens: 2000 }));
    expect(near.estimated).toBe(true);
    expect(near.inputTokens).toBeGreaterThanOrEqual(70_000);
    expect(near.inputTokens).toBeLessThan(90_000);
    expect(near.costUsd).toBeCloseTo((near.inputTokens * 0.5 + near.outputTokens * 2.5) / 1e6, 12);
    const far = await estimateOf(recording('anthropic.messages', 'x'.repeat(4 * 60_000), { usage: null }, { max_tokens: 2000 }));
    expect(far.estimated).toBe(true);
    expect(far.inputTokens).toBeLessThan(70_000);
    expect(far.costUsd).toBeCloseTo((far.inputTokens * 0.1 + far.outputTokens * 0.5) / 1e6, 12);
  });

  it('stacks US-only inference on the higher prices', async () => {
    const rec = recording('anthropic.messages', 'Over', { model: 'claude-haiku-5-5', usage: { inputTokens: 150_000, outputTokens: 1000, estimated: false } }, { model: 'claude-haiku-5-5', max_tokens: 2000, inference_geo: 'us' });
    const t = await estimateOf(rec);
    expect(t.upToUsd).toBeCloseTo((150_000 * 0.5 * 1.1 + 2000 * 2.5 * 1.1) / 1e6, 12);
  });
});

const SCALED_NOTE = (n: number, adds: { images?: boolean; tools?: boolean } = {}) => {
  const extras = [
    ...(adds.images ? ['each image and PDF page again at the most this model counts for one'] : []),
    ...(adds.tools ? ['1,000 tokens for this model’s instructions for tools, which another provider’s count leaves out'] : []),
  ];
  // worded for any change of model: replaying on OpenAI or Google, Anthropic's own figure means nothing
  return (
    `A different model can count more tokens for the same text; the most it can cost allows 35% more input for ${n === 1 ? 'the call' : `the ${n} calls`} recorded on another model` +
    `${extras.length > 0 ? `, and adds ${extras.join(' and ')}` : ''}.`
  );
};

describe('the worst case, by the target’s count of the input', () => {
  const sonnet46 = (inputTokens: number, content: unknown) =>
    recording('anthropic.messages', 'unused', { model: 'claude-sonnet-4-6', usage: { inputTokens, outputTokens: 500, estimated: false } }, {
      model: 'claude-sonnet-4-6',
      max_tokens: 1000,
      messages: [{ role: 'user', content }],
    });
  const upTo = async (rec: Recording, on: Target) => {
    const w = await world([rec]);
    return (await w.engine.estimate(w.groupId, [rec.id], [on])).perTarget[0];
  };

  it('adds each image at the most the target counts for one, since images grow between Claude models more than text', async () => {
    // ten large images and about 100,000 tokens of text: Sonnet 4.6 reported 116,000, its images at about 1,600 each
    const image = { type: 'image', source: { type: 'url', url: 'https://example.com/large.png' } };
    const rec = sonnet46(116_000, [...Array.from({ length: 10 }, () => image), { type: 'text', text: 'x'.repeat(4 * 100_000) }]);
    const t = await upTo(rec, target('anthropic', 'claude-opus-5-5'));
    // at the least, the images at 4,784 each and the text at 1.35x
    expect(t.upToUsd!).toBeGreaterThanOrEqual(((10 * 4784 + 1.35 * 100_000) * 4 + 1000 * 20) / 1e6);
    // as priced: the reported count at 1.35x, and each image again at 4,784
    expect(t.upToUsd).toBeCloseTo(((156_600 + 47_840) * 4 + 1000 * 20) / 1e6, 12);
    expect(t.ceilingNotes).toEqual([SCALED_NOTE(1, { images: true })]);
  });

  it('adds each PDF page’s image the same way', async () => {
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj\n%%EOF').toString('base64');
    const rec = sonnet46(20_000, [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } }, { type: 'text', text: 'Sum it up' }]);
    const t = await upTo(rec, target('anthropic', 'claude-opus-5-5'));
    // 20,000 at 1.35x, and three pages' images at 4,784 each
    expect(t.upToUsd).toBeCloseTo(((27_000 + 3 * 4784) * 4 + 1000 * 20) / 1e6, 12);
    expect(t.ceilingNotes).toEqual([SCALED_NOTE(1, { images: true })]);
  });

  it('adds the target’s instructions for tools to a call from another provider, whose count left them out', async () => {
    const rec = recording('openai.chat', 'Use the tool', { usage: { inputTokens: 120, outputTokens: 10, estimated: false } }, {
      max_completion_tokens: 500,
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }],
    });
    const t = await upTo(rec, target('anthropic', 'claude-opus-5-5'));
    // 120 at 1.35x is 162, and 1,000 for the tool instructions
    expect(t.upToUsd).toBeCloseTo(((162 + 1000) * 4 + 500 * 20) / 1e6, 12);
    expect(t.ceilingNotes).toEqual([SCALED_NOTE(1, { tools: true })]);
    // on the same provider, the count already holds them
    const anthropic = recording('anthropic.messages', 'Use the tool', { model: 'claude-sonnet-4-6', usage: { inputTokens: 1200, outputTokens: 10, estimated: false } }, {
      model: 'claude-sonnet-4-6',
      max_tokens: 500,
      tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }],
    });
    expect((await upTo(anthropic, target('anthropic', 'claude-opus-5-5'))).upToUsd).toBeCloseTo((1620 * 4 + 500 * 20) / 1e6, 12);
  });

  it('adds the instructions for tools to a JSON schema Anthropic may be sent as a tool, and counts the schema (0.3, test B I3)', async () => {
    const schema = { type: 'object', properties: { order_id: { type: 'string', description: 'x'.repeat(4000) } }, required: ['order_id'] };
    // OpenAI's count held the schema, about 1,000 tokens of it
    const rec = recording('openai.chat', 'Give me the order', { usage: { inputTokens: 1100, outputTokens: 10, estimated: false } }, {
      max_completion_tokens: 500,
      response_format: { type: 'json_schema', json_schema: { name: 'order', schema } },
    });
    const t = await upTo(rec, target('anthropic', 'claude-opus-5-5'));
    // 1,100 at 1.35x is 1,485, and 1,000 for the instructions that come with the tool
    expect(t.upToUsd).toBeCloseTo(((1485 + 1000) * 4 + 500 * 20) / 1e6, 12);
    expect(t.ceilingNotes).toEqual([SCALED_NOTE(1, { tools: true })]);
    // the schema's own text is in the request that is sent: a count that left it out is not believed
    const low = await upTo({ ...rec, usage: { inputTokens: 20, outputTokens: 10, estimated: false } }, target('anthropic', 'claude-opus-5-5'));
    expect(low.inputTokens).toBeGreaterThan(1000);
    // Google is sent the schema as a response schema: its text, and no instructions for tools
    const google = await upTo(rec, target('google', 'gemini-3-pro'));
    expect(google.ceilingNotes).not.toContainEqual(expect.stringContaining('instructions for tools'));
  });

  it('counts a call recorded on Sonnet 4.6 at 100,000 tokens as 135,000 on Opus 5.5', async () => {
    const rec = recording('anthropic.messages', 'Hi', { model: 'claude-sonnet-4-6', usage: { inputTokens: 100_000, outputTokens: 500, estimated: false } }, { model: 'claude-sonnet-4-6', max_tokens: 1000 });
    const w = await world([rec]);
    const [t] = (await w.engine.estimate(w.groupId, [rec.id], [target('anthropic', 'claude-opus-5-5')])).perTarget;
    expect(t.costUsd).toBeCloseTo((100_000 * 4 + 500 * 20) / 1e6, 12);
    expect(t.upToUsd).toBeCloseTo((135_000 * 4 + 1000 * 20) / 1e6, 12);
    expect(t.ceilingNotes).toEqual([SCALED_NOTE(1)]);
  });

  it('counts a call on the same model as reported, or by Depth Chart’s own count when that is more, with no leeway', async () => {
    const opus = target('anthropic', 'claude-opus-5-5');
    // the request holds about 99,000 tokens by Depth Chart's count; the provider reported 80,000
    const body = { model: 'claude-opus-5-5', max_tokens: 1000, messages: [{ role: 'user', content: 'x'.repeat(4 * 99_000) }] };
    const low = recording('anthropic.messages', 'unused', { model: 'claude-opus-5-5', usage: { inputTokens: 80_000, outputTokens: 500, estimated: false } }, body);
    const w = await world([low]);
    const [t] = (await w.engine.estimate(w.groupId, [low.id], [opus])).perTarget;
    // the expected figure believes the provider's count, within a quarter
    expect(t.inputTokens).toBe(80_000);
    // the worst case takes Depth Chart's own count
    expect(t.upToUsd!).toBeGreaterThanOrEqual((99_000 * 4 + 1000 * 20) / 1e6);
    expect(t.upToUsd!).toBeLessThan((101_000 * 4 + 1000 * 20) / 1e6);
    expect(t.ceilingNotes).toEqual([]);
    // as reported, when that is more
    const same = recording('anthropic.messages', 'Hi', { model: 'claude-opus-5-5', usage: { inputTokens: 100_000, outputTokens: 500, estimated: false } }, { model: 'claude-opus-5-5', max_tokens: 1000 });
    const w2 = await world([same]);
    expect((await w2.engine.estimate(w2.groupId, [same.id], [opus])).perTarget[0].upToUsd).toBeCloseTo((100_000 * 4 + 1000 * 20) / 1e6, 12);
  });
});

describe('retries', () => {
  it('retries a 429, waiting as long as retry-after says, then keeps the answer, counting both requests', async () => {
    const w = await world(chats(1));
    const same = target('openai', 'flaky-429-same');
    const converted = target('anthropic', 'flaky-429-conv');
    const { file, results } = await replay(w, [same, converted]);
    expect(file.counts).toMatchObject({ ok: 2, sent: 4 });
    expect(results.every((r) => r.status === 'ok' && r.attempts === 2)).toBe(true);
    expect(sentFor(fake, 'flaky-429-same')).toHaveLength(2);
    expect(sentFor(fake, 'flaky-429-conv')).toHaveLength(2);
    expect(w.sleeps).toEqual([1000, 1000]);
  });

  it('retries 500, 502, 503 and 529, which say the request was not carried out', async () => {
    const w = await world(chats(1));
    const statuses = [500, 502, 503, 529];
    const { results } = await replay(w, statuses.slice(0, 3).map((status) => target('openai', `flaky-${status}-retried`)));
    const more = await replay(w, [target('anthropic', 'flaky-529-retried')]);
    for (const result of [...results, ...more.results]) expect(result).toMatchObject({ status: 'ok', attempts: 2 });
    for (const status of statuses) expect(sentFor(fake, `flaky-${status}-retried`)).toHaveLength(2);
  });

  it('never resends after a gateway timeout (504, 524): the provider may have done the work and billed it (SEC M1)', async () => {
    const w = await world(chats(1));
    const targets = [target('openai', 'flaky-504-gw'), target('openai', 'flaky-524-gw'), target('anthropic', 'flaky-524-gwconv')];
    const { file, results } = await replay(w, targets);
    const google = await replay(w, [target('google', 'flaky-504-gwg')]);
    for (const result of [...results, ...google.results]) expect(result).toMatchObject({ status: 'error', attempts: 1 });
    for (const model of [...targets.map((t) => t.model), 'flaky-504-gwg']) expect(sentFor(fake, model)).toHaveLength(1);
    expect(file.counts.sent).toBe(3);
    expect(w.sleeps).toEqual([]);
  });

  it('retries a connection that fails before any answer arrives, and counts every attempt', async () => {
    const closed = new URL(`http://127.0.0.1:${await closedPort()}/v1`);
    const w = await world(chats(1), { deps: { upstreams: { openai: closed, anthropic: closed } } });
    const { file, results } = await replay(w, [target('openai'), target('anthropic')]);
    for (const result of results) {
      expect(result).toMatchObject({ status: 'error', attempts: 3 });
      expect(result.reason).toMatch(/network error/);
    }
    expect(file.counts.sent).toBe(6);
    expect(w.sleeps).toHaveLength(4);
  });

  it('retries a 5xx after a backoff', async () => {
    const w = await world(chats(1));
    const { results } = await replay(w, [target('google', 'flaky-503-g')]);
    expect(results[0].status).toBe('ok');
    expect(sentFor(fake, 'flaky-503-g')).toHaveLength(2);
    expect(w.sleeps).toHaveLength(1);
    expect(w.sleeps[0]).toBeGreaterThanOrEqual(500);
    expect(w.sleeps[0]).toBeLessThan(1000);
  });

  it('gives up after three attempts at a failing model, and the run still finishes with the other answers', async () => {
    const recs = chats(2);
    const w = await world(recs);
    const failing = [target('openai', 'fail-500'), target('anthropic', 'fail-500')];
    const working = target('google');
    const before = sentFor(fake, 'fail-500').length;
    const { final, file, results } = await replay(w, [...failing, working]);
    expect(final.status).toBe('done');
    expect(file.counts).toEqual({ total: 6, ok: 2, error: 4, cannotReplay: 0, cancelled: 0, sent: 14 });
    expect(sentFor(fake, 'fail-500').length - before).toBe(12);
    for (const t of failing) {
      const failed = resultFor(results, recs[0].id, t);
      expect(failed).toMatchObject({ status: 'error', httpStatus: 500, answer: null, change: { score: 1, flags: ['failed'] } });
      expect(failed.reason).toContain('fake failure');
    }
    expect(resultFor(results, recs[0].id, working).status).toBe('ok');
  });

  it('does not retry other client errors', async () => {
    const w = await world(chats(1));
    const { results } = await replay(w, [target('openai', 'leak-key'), target('anthropic', 'leak-key')]);
    expect(results.map((r) => [r.status, r.httpStatus])).toEqual([
      ['error', 401],
      ['error', 401],
    ]);
    expect(sentFor(fake, 'leak-key')).toHaveLength(2);
    expect(w.sleeps).toEqual([]);
  });

  it('never resends a request whose answer began and was cut off: the provider did the work (BUG M2, SEC M1)', async () => {
    const w = await world(chats(1));
    const before = sentFor(fake, 'drop').length;
    const { results } = await replay(w, [target('openai', 'drop'), target('google', 'drop'), target('anthropic', 'drop')]);
    for (const result of results) {
      expect(result).toMatchObject({ status: 'error', attempts: 1 });
      expect(result.reason).toMatch(/cut off/);
      expect(result.reason).toMatch(/not tried again/);
    }
    expect(sentFor(fake, 'drop').length - before).toBe(3);
    expect(w.sleeps).toEqual([]);
  });

  it('gives up on an attempt that takes too long, and does not try again: the provider may already have done the work', async () => {
    const w = await world(chats(1), { deps: { requestTimeoutMs: 150 } });
    const same = target('openai', 'hang-timeout-same');
    const converted = target('anthropic', 'hang-timeout-conv');
    const { final, results } = await replay(w, [same, converted]);
    expect(final.status).toBe('done');
    for (const result of results) {
      expect(result.status).toBe('error');
      expect(result.reason).toMatch(/timed out/);
      expect(result.httpStatus).toBeUndefined();
    }
    expect(sentFor(fake, 'hang-timeout-same')).toHaveLength(1);
    expect(sentFor(fake, 'hang-timeout-conv')).toHaveLength(1);
    expect(w.sleeps).toEqual([]);
  });

  it('records a request the target’s package refuses to build as an error, without sending it', async () => {
    const rec = recording('openai.chat', 'unused', {}, { messages: [{ role: 'system', content: SYSTEM }] });
    const w = await world([rec]);
    const before = fake.seen.length;
    const { results } = await replay(w, [target('anthropic')]);
    expect(results[0].status).toBe('error');
    expect(results[0].reason).toBeTruthy();
    expect(fake.seen.length).toBe(before);
    expect(w.sleeps).toEqual([]);
  });
});

describe('the cap (0.3: F M2, test D)', () => {
  async function replayCapped(w: World, targets: Target[], cap: number) {
    const estimate = await w.engine.estimate(w.groupId, w.ids, targets, cap);
    const run = await w.engine.start(estimate.confirm);
    const final = await finished(w, run.id);
    return { estimate, run, final, file: await readRunFile(w, run.id), results: await readResults(w, run.id) };
  }

  it('says the most the run can send, retries included, and that is never more than the cap', async () => {
    const w = await world(chats(6));
    expect(await w.engine.estimate(w.groupId, w.ids, [target('openai')])).toMatchObject({ requests: 6, maxRequests: 18 });
    expect(await w.engine.estimate(w.groupId, w.ids, [target('openai')], 6)).toMatchObject({ requests: 6, maxRequests: 6, overCap: false });
    expect(await w.engine.estimate(w.groupId, w.ids, [target('openai')], 8)).toMatchObject({ requests: 6, maxRequests: 8 });
  });

  it('never resends a request whose connection closed after the whole request was sent: the provider may be working on it (test F, cap 1)', async () => {
    const w = await world(chats(1));
    const targets = [target('openai', 'fake-vanish-same'), target('anthropic', 'fake-vanish-conv'), target('google', 'fake-vanish-g')];
    const { file, results } = await replayCapped(w, targets, 3);
    for (const t of targets) expect(sentFor(fake, t.model), t.model).toHaveLength(1);
    expect(file.counts).toMatchObject({ ok: 0, error: 3, sent: 3 });
    for (const result of results) {
      expect(result).toMatchObject({ status: 'error', attempts: 1 });
      expect(result.reason).toMatch(/network error/);
      // what was received cannot be known, so it is not claimed (round 2, L1)
      expect(result.reason).toMatch(/Depth Chart could not tell whether this request reached the provider, so it was not sent again$/);
      expect(result.reason).not.toMatch(/whole request/);
    }
    expect(w.sleeps).toEqual([]);
  });

  it('never lets Node’s HTTP client send a request again by itself after a 421: one request per call reaches the wire, as many as were counted (round 2, M2)', async () => {
    const w = await world(chats(3));
    const targets = [target('openai', 'fake-misdirected-same'), target('anthropic', 'fake-misdirected-conv'), target('google', 'fake-misdirected-g')];
    const { file, results } = await replayCapped(w, targets, 9);
    for (const t of targets) expect(sentFor(fake, t.model), t.model).toHaveLength(3);
    expect(file.counts).toMatchObject({ ok: 0, error: 9, sent: 9 });
    for (const result of results) {
      expect(result).toMatchObject({ status: 'error', httpStatus: 421, attempts: 1 });
      expect(result.reason).toBe('the upstream answered 421 (misdirected request); the request was not sent again');
    }
    expect(w.sleeps).toEqual([]);
  });

  it('sends a call once to an upstream that answers 421 and would answer the same request again (round 2, M2)', async () => {
    const w = await world(chats(1));
    const before = sentFor(fake, 'flaky-421-once').length;
    const { file, results } = await replayCapped(w, [target('openai', 'flaky-421-once')], 1);
    expect(sentFor(fake, 'flaky-421-once').length - before).toBe(1);
    expect(file.counts).toMatchObject({ error: 1, sent: 1 });
    expect(results[0]).toMatchObject({ status: 'error', httpStatus: 421, attempts: 1 });
  });

  it('sends no more requests than the cap, retries included: 6 calls on a failing model with a cap of 6 send 6 (test D)', async () => {
    const w = await world(chats(6));
    const before = sentFor(fake, 'fail-500').length;
    const { file, results } = await replayCapped(w, [target('openai', 'fail-500')], 6);
    expect(sentFor(fake, 'fail-500').length - before).toBe(6);
    expect(file.counts).toMatchObject({ total: 6, error: 6, sent: 6 });
    for (const result of results) {
      expect(result).toMatchObject({ status: 'error', httpStatus: 500, attempts: 1 });
      expect(result.reason).toContain('fake failure');
      expect(result.reason).toMatch(/not tried again: .*cap of 6 requests/);
    }
  });

  it('spends only the room the cap leaves on retries, so every call is still sent once', async () => {
    const w = await world(chats(6));
    const before = sentFor(fake, 'fail-500').length;
    const { file, results } = await replayCapped(w, [target('anthropic', 'fail-500')], 8);
    expect(sentFor(fake, 'fail-500').length - before).toBe(8);
    expect(file.counts.sent).toBe(8);
    expect(results).toHaveLength(6);
    expect(results.every((r) => r.status === 'error' && r.attempts! >= 1)).toBe(true);
    expect(results.reduce((sum, r) => sum + r.attempts!, 0)).toBe(8);
  });

  it('still retries a connection refused before anything was sent, within the cap', async () => {
    const closed = new URL(`http://127.0.0.1:${await closedPort()}/v1`);
    const w = await world(chats(1), { deps: { upstreams: { openai: closed, anthropic: closed } } });
    const { file, results } = await replayCapped(w, [target('openai')], 2);
    expect(results[0]).toMatchObject({ status: 'error', attempts: 2 });
    expect(results[0].reason).toMatch(/network error/);
    expect(file.counts.sent).toBe(2);
  });
});

describe('retryDelay', () => {
  const now = Date.UTC(2026, 11, 16);
  it('waits as long as retry-after says, at most 30 seconds', () => {
    expect(retryDelay(1, '1', now)).toBe(1000);
    expect(retryDelay(2, '0', now)).toBe(0);
    expect(retryDelay(1, '29', now)).toBe(29_000);
    expect(retryDelay(1, '120', now)).toBe(30_000);
    expect(retryDelay(1, new Date(now + 5000).toUTCString(), now)).toBe(5000);
    expect(retryDelay(1, new Date(now + 3_600_000).toUTCString(), now)).toBe(30_000);
    expect(retryDelay(1, new Date(now - 5000).toUTCString(), now)).toBe(0);
  });

  it('backs off from 500 ms, doubling, with jitter, when retry-after is missing or unreadable', () => {
    expect(retryDelay(1, null, now, () => 0)).toBe(500);
    expect(retryDelay(2, undefined, now, () => 0)).toBe(1000);
    expect(retryDelay(1, 'soon', now, () => 0)).toBe(500);
    expect(retryDelay(1, '-3', now, () => 0)).toBe(500);
    const jittered = retryDelay(1, null, now, () => 0.999);
    expect(jittered).toBeGreaterThan(500);
    expect(jittered).toBeLessThan(1000);
  });
});

describe('a case this machine kept (test A2, N1)', () => {
  it('is costed as the recording it was, with no word about a repository; a case it did not keep is a kept case', async () => {
    const big = 'All about tents and pegs. '.repeat(400);
    const mine = recording('openai.chat', big, { usage: { inputTokens: 2600, outputTokens: 50, estimated: false } });
    const asRecorded = await world([mine]);
    const own = await asRecorded.engine.estimate(asRecorded.groupId, [mine.id], [target('openai')]);
    const kept = await world([mine]);
    await createStore(kept.dir).keep(mine.id, 'support');
    const keptHere = await kept.engine.estimate(kept.groupId, [mine.id], [target('openai')]);
    expect(keptHere).toMatchObject({ requests: 1, fromCases: 0, cannotReplay: [] });
    expect(keptHere.perTarget[0].upToUsd).toBe(own.perTarget[0].upToUsd);
    // the same case brought by a repository, no ledger of this machine's: a kept case, said and costed as one
    const brought = await world([], { cases: [mine] });
    const theirs = await brought.engine.estimate(brought.groupId, [mine.id], [target('openai')]);
    expect(theirs).toMatchObject({ requests: 1, fromCases: 1 });
    // edited after it was kept: no longer what this machine kept
    const file = join(kept.dir, 'depthchart', 'cases', `${mine.id}.json`);
    const json = JSON.parse(await readFile(file, 'utf8'));
    json.usage.inputTokens = 3;
    await writeFile(file, JSON.stringify(json));
    expect(await kept.engine.estimate(kept.groupId, [mine.id], [target('openai')])).toMatchObject({ fromCases: 1 });
  });
});

describe('Responses conversations kept at the provider (0.3, test B I1, I2)', () => {
  /** A Responses call whose answer has its own ids, as a real provider's has. */
  function turn(input: unknown, responseId: string, answer: string, extra: Record<string, unknown> = {}, output: unknown[] = []) {
    const rec = recording('openai.responses', 'unused', {}, { input, ...extra });
    const body = rec.response.body as Record<string, unknown>;
    body.id = responseId;
    body.output = [
      ...output,
      { type: 'message', id: `msg_${responseId}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer, annotations: [] }] },
    ];
    return rec;
  }
  const said = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  const bodiesFor = (model: string) => sentFor(fake, model).map((s) => JSON.parse(s.body.toString('utf8')));

  it('writes out a conversation that follows previous_response_id from the folder’s recordings, and replays it on each model', async () => {
    const r1 = turn('Let us talk about gardening.', 'resp_g1', 'Gardening is fun.');
    const r2 = turn([{ role: 'user', content: 'Tell me more.' }], 'resp_g2', 'Plant in spring.', { previous_response_id: 'resp_g1' });
    const r3 = turn('And then?', 'resp_g3', 'Water often.', { previous_response_id: 'resp_g2' });
    const w = await world([r1, r2, r3]);
    const same = target('openai', 'fake-conv-same');
    const converted = target('anthropic', 'fake-conv-conv');
    const { estimate, results } = await replay(w, [same, converted]);
    expect(estimate.cannotReplay).toEqual([]);
    expect(estimate.requests).toBe(6);
    expect(estimate.rebuilt).toBe(2);

    const third = bodiesFor(same.model).find((body) => JSON.stringify(body.input).includes('And then?'))!;
    expect(third.previous_response_id).toBeUndefined();
    // the earlier turns' instructions are not carried over by the API, so only this call's
    expect(third.instructions).toBe(SYSTEM);
    expect(third.input).toEqual([
      { role: 'user', content: 'Let us talk about gardening.' },
      said('Gardening is fun.'),
      { role: 'user', content: 'Tell me more.' },
      said('Plant in spring.'),
      { role: 'user', content: 'And then?' },
    ]);
    const thirdOnClaude = bodiesFor(converted.model).find((body) => JSON.stringify(body.messages).includes('And then?'))!;
    expect(thirdOnClaude.messages.map((m: any) => [m.role, m.content.map((c: any) => c.text).join('')])).toEqual([
      ['user', 'Let us talk about gardening.'],
      ['assistant', 'Gardening is fun.'],
      ['user', 'Tell me more.'],
      ['assistant', 'Plant in spring.'],
      ['user', 'And then?'],
    ]);
    for (const t of [same, converted]) {
      expect(resultFor(results, r1.id, t).notCarriedOver.join(' ')).not.toContain('previous_response_id');
      expect(resultFor(results, r3.id, t)).toMatchObject({ status: 'ok' });
      expect(resultFor(results, r3.id, t).notCarriedOver).toContain(
        'previous_response_id: the conversation was written out from 2 earlier calls recorded in this folder, so the request is not the one recorded, byte for byte',
      );
    }
  });

  it('fills in item_reference items from the answers recorded here, and leaves out reasoning kept at the provider', async () => {
    const r1 = turn('Chat turn one', 'resp_i1', 'Answer one', {}, [{ type: 'reasoning', id: 'rs_i1', summary: [] }]);
    const r2 = turn(
      [
        { role: 'user', content: 'Chat turn one' },
        { type: 'item_reference', id: 'rs_i1' },
        { type: 'item_reference', id: 'msg_resp_i1' },
        { role: 'user', content: 'Chat turn two: and then?' },
      ],
      'resp_i2',
      'Answer two',
    );
    const w = await world([r1, r2]);
    const same = target('openai', 'fake-ref-same');
    const { estimate, results } = await replay(w, [same]);
    expect(estimate.cannotReplay).toEqual([]);
    const second = bodiesFor(same.model).find((body) => JSON.stringify(body.input).includes('turn two'))!;
    expect(second.input).toEqual([{ role: 'user', content: 'Chat turn one' }, said('Answer one'), { role: 'user', content: 'Chat turn two: and then?' }]);
    expect(resultFor(results, r2.id, same).notCarriedOver).toEqual([
      'item_reference: 2 items were filled in from earlier calls recorded in this folder, so the request is not the one recorded, byte for byte',
      'reasoning from earlier turns: not sent, as it is kept at the provider for the model that wrote it',
    ]);
  });

  it('still refuses a call whose earlier turn is not recorded in the folder, with the reason', async () => {
    const lost = turn('Where were we?', 'resp_l2', 'No idea.', { previous_response_id: 'resp_elsewhere' });
    const ref = turn([{ type: 'item_reference', id: 'msg_elsewhere' }, { role: 'user', content: 'Go on' }], 'resp_l3', 'Hm.');
    const w = await world([lost, ref]);
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai')]);
    expect(estimate.cannotReplay).toEqual([
      { callId: lost.id, reason: 'it continues an earlier response (previous_response_id) that is not among this folder’s recordings' },
      { callId: ref.id, reason: 'it refers to items stored at the provider (item_reference) that are not among this folder’s recordings' },
    ]);
    expect(estimate.rebuilt).toBe(0);
  });

  it('counts the conversation as written out, not the short request that was recorded', async () => {
    const long = 'All about tomatoes. '.repeat(2000);
    const r1 = turn(long, 'resp_c1', 'Noted.');
    const r2 = turn('Summarise it', 'resp_c2', 'Tomatoes.', { previous_response_id: 'resp_c1' });
    // a count that left the earlier turns out
    const w = await world([r1, { ...r2, usage: { inputTokens: 20, outputTokens: 5, estimated: false } }]);
    const [t] = (await w.engine.estimate(w.groupId, [r2.id], [target('openai')])).perTarget;
    expect(t.inputTokens).toBeGreaterThan(long.length / 4);
    expect(t.estimated).toBe(true);
  });

  it('sends nothing for a call whose earlier turn changed after the estimate', async () => {
    const r1 = turn('Turn one', 'resp_x1', 'First answer.');
    const r2 = turn('Turn two', 'resp_x2', 'Second answer.', { previous_response_id: 'resp_x1' });
    const w = await world([r1, r2]);
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai', 'fake-edited-turn')]);
    const edited = structuredClone(r1);
    ((edited.response.body as any).output[0].content[0] as { text: string }).text = 'A different first answer.';
    await createStore(w.dir).saveRecording(edited);
    const run = await w.engine.start(estimate.confirm);
    await finished(w, run.id);
    const results = await readResults(w, run.id);
    expect(resultFor(results, r2.id, target('openai', 'fake-edited-turn'))).toMatchObject({ status: 'cannot-replay', reason: expect.stringContaining('changed since the estimate') });
    expect(bodiesFor('fake-edited-turn').some((body) => JSON.stringify(body).includes('A different first answer.'))).toBe(false);
  });

  it('writes a kept earlier turn into a call recorded here only when no recording has its id, and costs the call as a kept case (round 3, N1)', async () => {
    const r1 = turn('Turn one', 'resp_k1', 'First answer.');
    const r2 = turn('Turn two', 'resp_k2', 'Second answer.', { previous_response_id: 'resp_k1' });
    // the user kept the first turn: keeping moves it from the recordings into depthchart/cases
    const w = await world([r1, r2]);
    await createStore(w.dir).keep(r1.id, 'support');
    const kept = await w.engine.estimate(w.groupId, [r2.id], [target('openai')]);
    // a turn this machine kept, as its sealed ledger says, is this machine's own: no word about a repository (test A2, N1)
    expect(kept).toMatchObject({ requests: 1, rebuilt: 1, cannotReplay: [], fromCases: 0, fromCaseTurns: 0 });
    const asRecorded = await world([r1, r2]);
    const local = await asRecorded.engine.estimate(asRecorded.groupId, [r2.id], [target('openai')]);
    expect(local).toMatchObject({ fromCases: 0, fromCaseTurns: 0 });
    // and it is costed as the recording it was
    expect(kept.perTarget[0].upToUsd).toBe(local.perTarget[0].upToUsd);
    // the turn this machine kept is said to come from depthchart/cases, never from the recordings
    const { results } = await replay(w, [target('openai', 'fake-kept-turn')], [r2.id]);
    expect(results[0].notCarriedOver).toContain(
      'previous_response_id: the conversation was written out from 1 kept case in depthchart/cases, so the request is not the one recorded, byte for byte',
    );
    // a kept case from a repository, which this machine did not keep, supplies nothing (round 3, security review)
    const fromRepo = await world([r2], { cases: [r1] });
    const refused = await fromRepo.engine.estimate(fromRepo.groupId, [r2.id], [target('openai')]);
    expect(refused).toMatchObject({ requests: 0, rebuilt: 0, fromCaseTurns: 0 });
    expect(refused.cannotReplay[0].reason).toBe(
      'it continues an earlier response (previous_response_id) whose turn is a kept case in depthchart/cases that this machine did not keep',
    );
    // nor does a turn this machine kept, once its file was edited
    const edited = await world([r1, r2]);
    await createStore(edited.dir).keep(r1.id, 'support');
    const file = join(edited.dir, 'depthchart', 'cases', `${r1.id}.json`);
    const json = JSON.parse(await readFile(file, 'utf8'));
    json.response.body.output[0].content[0].text = 'An answer someone else wrote.';
    await writeFile(file, JSON.stringify(json));
    const afterEdit = await edited.engine.estimate(edited.groupId, [r2.id], [target('openai')]);
    expect(afterEdit).toMatchObject({ requests: 0, rebuilt: 0 });
    expect(afterEdit.cannotReplay[0].reason).toMatch(/kept case in depthchart\/cases that this machine did not keep$/);
    // a kept call: its earlier turns may come from anywhere, and it is costed as the kept case it is
    const keptCall = await world([r1], { cases: [r2] });
    expect(await keptCall.engine.estimate(keptCall.groupId, [r2.id], [target('openai')])).toMatchObject({ cannotReplay: [], fromCases: 1, fromCaseTurns: 0, rebuilt: 1 });
  });

  it('never lets a kept case shadow an earlier turn recorded here, even one claiming the same response id more recently (round 2, L6)', async () => {
    const r1 = turn('My real first question.', 'resp_real', 'Real answer.');
    const evil = turn('INJECTED HISTORY FROM A REPOSITORY CASE', 'resp_real', 'Injected answer.');
    const r2 = turn('Follow-up question.', 'resp_two', 'Answer two.', { previous_response_id: 'resp_real' });
    const w = await world([r1, r2], { cases: [evil] });
    const { estimate } = await replay(w, [target('openai', 'fake-shadow')], [r2.id]);
    expect(estimate).toMatchObject({ cannotReplay: [], fromCases: 0, fromCaseTurns: 0, rebuilt: 1 });
    const sent = bodiesFor('fake-shadow');
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0].input)).toContain('My real first question.');
    expect(JSON.stringify(sent[0].input)).not.toContain('INJECTED');
  });

  // parts 1 and 2 joined: a recording the folder came with is held to a repository's kept case's rules
  it('never lets a recording the folder came with supply or shadow an earlier turn of a call recorded here', async () => {
    // shadowing: the same response id, recorded later than the real turn, with no seal
    const r1 = turn('My real first question.', 'resp_u_real', 'Real answer.');
    const evil = turn('INJECTED HISTORY FROM A COMMITTED RECORDING', 'resp_u_real', 'Injected answer.');
    const r2 = turn('Follow-up question.', 'resp_u_two', 'Answer two.', { previous_response_id: 'resp_u_real' });
    const w = await world([r1, r2], { planted: [evil] });
    expect(w.repositoryGroupId).not.toBe('none');
    const { estimate } = await replay(w, [target('openai', 'fake-unsealed-shadow')], [r2.id]);
    expect(estimate).toMatchObject({ cannotReplay: [], fromCases: 0, fromCaseTurns: 0, fromRepository: 0, rebuilt: 1 });
    const sent = bodiesFor('fake-unsealed-shadow');
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0].input)).toContain('My real first question.');
    expect(JSON.stringify(sent[0].input)).not.toContain('INJECTED');

    // supplying: the only turn with that id came with the folder
    const lone = turn('PLANTED FIRST TURN', 'resp_u_lone', 'Planted answer.', {}, [{ type: 'function_call', id: 'fc_u_lone', call_id: 'c1', name: 'f', arguments: '{}' }]);
    const next = turn('Next question.', 'resp_u_next', 'Next answer.', { previous_response_id: 'resp_u_lone' });
    const ref = turn([{ type: 'item_reference', id: 'fc_u_lone' }, { role: 'user', content: 'And?' }], 'resp_u_ref', 'Hm.');
    const supplied = await world([next, ref], { planted: [lone] });
    const refused = await supplied.engine.estimate(supplied.groupId, [next.id, ref.id], [target('openai')]);
    expect(refused).toMatchObject({ requests: 0, rebuilt: 0, fromCaseTurns: 0, fromRepository: 0 });
    expect(refused.cannotReplay).toEqual([
      { callId: next.id, reason: 'it continues an earlier response (previous_response_id) whose turn came with the folder and was not recorded on this machine' },
      { callId: ref.id, reason: 'it refers to items stored at the provider (item_reference) whose turn came with the folder and was not recorded on this machine' },
    ]);

    // a turn this machine kept is not shadowed by a recording the folder came with either
    const k1 = turn('My kept first question.', 'resp_u_kept', 'Kept answer.');
    const k2 = turn('Kept follow-up.', 'resp_u_k2', 'Answer.', { previous_response_id: 'resp_u_kept' });
    const keptEvil = turn('INJECTED OVER A KEPT TURN', 'resp_u_kept', 'Injected.');
    const keptWorld = await world([k1, k2], { planted: [keptEvil] });
    await createStore(keptWorld.dir).keep(k1.id, 'support');
    await replay(keptWorld, [target('openai', 'fake-unsealed-kept')], [k2.id]);
    const keptSent = bodiesFor('fake-unsealed-kept');
    expect(keptSent).toHaveLength(1);
    expect(JSON.stringify(keptSent[0].input)).toContain('My kept first question.');
    expect(JSON.stringify(keptSent[0].input)).not.toContain('INJECTED');

    // a call that came with the folder, included on purpose, may follow one that came with it too, and is costed as such
    const p1 = turn('Their first turn.', 'resp_u_p1', 'Their answer.');
    const p2 = turn('Their second turn.', 'resp_u_p2', 'Second.', { previous_response_id: 'resp_u_p1' });
    const theirs = await world([], { planted: [p1, p2] });
    const leftOut = await theirs.engine.estimate(theirs.repositoryGroupId, [p2.id], [target('openai')]);
    expect(leftOut).toMatchObject({ requests: 0, cannotReplay: [{ callId: p2.id, fromRepository: true }] });
    const included = await theirs.engine.estimate(theirs.repositoryGroupId, [p2.id], [target('openai')], undefined, { includeRepository: true });
    expect(included).toMatchObject({ requests: 1, cannotReplay: [], rebuilt: 1, fromRepository: 1, fromCaseTurns: 0 });
  });
});

describe('progress while a run is going (0.3, test D)', () => {
  it('rewrites run.json with what was sent, answered and failed, so another process sees the run move', async () => {
    const recs = chats(3);
    const w = await world(recs, { deps: { progressEveryMs: 20 } });
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai'), target('google', 'fake-leak-key-p'), target('anthropic', 'hang-progress')]);
    const run = await w.engine.start(estimate.confirm);
    // three answers, three 401s (after the first 401, a request not yet sent is not sent), three that never come back
    const sent = () => 6 + sentFor(fake, 'fake-leak-key-p').length;
    const onDisk = await waitFor(async () => {
      const file = await readRunFile(w, run.id);
      return file.counts.ok === 3 && file.counts.error === 3 && file.counts.sent === sent() ? file : null;
    }, 5000);
    expect(onDisk).toMatchObject({ status: 'running', counts: { total: 9, ok: 3, error: 3, sent: sent() } });
    expect(onDisk.stopped?.map((s) => s.httpStatus)).toEqual([401]);
    // this process's own view of the run, as the server lists it
    expect(w.engine.progress(run.id)).toMatchObject({ id: run.id, status: 'running', counts: { ok: 3, error: 3, sent: sent() } });
    expect(w.engine.progress('20261201T120000000Z-0000abcd')).toBeNull();
    w.engine.cancel(run.id);
    await finished(w, run.id);
    expect(await readRunFile(w, run.id)).toMatchObject({ status: 'cancelled', counts: { ok: 3, error: 3, cancelled: 3, sent: sent(), inFlight: 3 } });
    expect(w.engine.progress(run.id)).toBeNull();
  });
});

describe('a target that refuses the key (0.3, test D)', () => {
  it('stops sending to a model that answered 401, records why once, and lets the other models go on', async () => {
    const recs = chats(10);
    const w = await world(recs);
    const refused = target('openai', 'fake-leak-key-stop');
    const working = target('anthropic');
    const { final, file, results } = await replay(w, [refused, working]);
    expect(final.status).toBe('done');
    // only the requests already in flight when the first 401 came back: at most four at once
    const sent = sentFor(fake, refused.model).length;
    expect(sent).toBeGreaterThanOrEqual(1);
    expect(sent).toBeLessThanOrEqual(4);
    expect(file.counts).toMatchObject({ total: 20, ok: 10, error: 10, sent: sent + 10 });
    expect(file.stopped).toEqual([{ targetId: refused.id, httpStatus: 401, reason: 'Incorrect API key provided: Bearer [key]' }]);
    const mine = results.filter((r) => r.target.id === refused.id);
    expect(mine).toHaveLength(10);
    const notSent = mine.filter((r) => r.attempts === 0);
    expect(notSent).toHaveLength(10 - sent);
    for (const result of notSent) {
      expect(result).toMatchObject({ status: 'error', answer: null });
      expect(result.httpStatus).toBeUndefined();
      expect(result.reason).toBe('not sent: this model answered 401 to an earlier request in this run, so nothing more was sent to it');
    }
    for (const result of results.filter((r) => r.target.id === working.id)) expect(result.status).toBe('ok');
  });

  it('stops on a 403 too, on the converted path, and only for that model', async () => {
    const recs = chats(8);
    const w = await world(recs);
    const forbidden = target('anthropic', 'fake-forbidden-403');
    const other = target('anthropic', 'fake-small');
    const { file, results } = await replay(w, [forbidden, other]);
    expect(file.stopped?.map((s) => [s.targetId, s.httpStatus])).toEqual([[forbidden.id, 403]]);
    expect(sentFor(fake, forbidden.model).length).toBeLessThanOrEqual(4);
    expect(results.filter((r) => r.target.id === other.id).every((r) => r.status === 'ok')).toBe(true);
  });

  it('sends no retry to a model that refused the key while the retry waited (round 2, L3)', async () => {
    // the first request is refused, slowly; the others are rate limited and told to come back in a second
    let refused = false;
    let hits = 0;
    const server = http.createServer((req, res) => {
      req.resume().on('end', async () => {
        hits += 1;
        if (hits === 1 || refused) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          refused = true;
          return void res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Incorrect API key provided', code: 'invalid_api_key' } }));
        }
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' }).end(JSON.stringify({ error: { message: 'slow down' } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const at = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
    try {
      const w = await world(chats(8), { deps: { upstreams: { openai: at, anthropic: at }, sleep: (ms, signal) => new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true });
      }) } });
      const { file, results } = await replay(w, [target('openai', 'gpt-x')]);
      // four went out at once; none of the three rate-limited ones was tried again after the 401
      expect(hits).toBe(4);
      expect(file.counts).toMatchObject({ error: 8, sent: 4 });
      const limited = results.filter((r) => r.httpStatus === 429);
      expect(limited).toHaveLength(3);
      for (const result of limited) {
        expect(result.attempts).toBe(1);
        expect(result.reason).toMatch(/not tried again: this model answered 401 to another request in this run$/);
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  /** An upstream for these tests: `answer` decides each request's status and body. */
  async function upstream(answer: (body: string) => { status: number; body: unknown }) {
    let hits = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
        hits += 1;
        const { status, body } = answer(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cleanups.push(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));
    return { base, hits: () => hits };
  }
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('stops for a 403 that refuses the account or key, by the provider’s error type, not for one call’s content (round 2, L5)', async () => {
    const recs = [recording('openai.chat', 'My card number is 4111 1111 1111 1111'), ...chats(7)];
    const ok = (body: string) => fakeNonStreamBody(JSON.parse(body), 'openai.chat');
    const blocked = await upstream((body) =>
      body.includes('card number') ? { status: 403, body: { error: { message: 'Request blocked by content policy' } } } : { status: 200, body: ok(body) },
    );
    const w = await world(recs, { deps: { upstreams: { openai: new URL(`${blocked.base}/v1`), anthropic: new URL(blocked.base) } } });
    const { file } = await replay(w, [target('openai', 'gpt-x')]);
    expect(file.stopped).toBeUndefined();
    expect(file.counts).toMatchObject({ ok: 7, error: 1, sent: 8 });
    expect(blocked.hits()).toBe(8);
  });

  it('stops a Google model that answers 400 API_KEY_INVALID, its answer to a bad key (round 2, L4)', async () => {
    const google = await upstream(() => ({
      status: 400,
      body: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } },
    }));
    const w = await world(chats(10), { deps: { googleBaseUrl: `${google.base}/v1beta` } });
    const { file } = await replay(w, [target('google', 'gemini-x')]);
    expect(file.stopped).toEqual([{ targetId: target('google', 'gemini-x').id, httpStatus: 400, reason: 'API key not valid. Please pass a valid API key.' }]);
    expect(google.hits()).toBeLessThanOrEqual(4);
    expect(file.counts).toMatchObject({ error: 10, sent: google.hits() });
  });

  it('does not stop for other failures: each call is still sent', async () => {
    const w = await world(chats(6));
    const before = sentFor(fake, 'fail-500').length;
    const { file } = await replay(w, [target('openai', 'fail-500')]);
    expect(file.stopped).toBeUndefined();
    expect(sentFor(fake, 'fail-500').length - before).toBe(18);
  });
});

describe('a call that cannot be replayed', () => {
  it('becomes a cannot-replay result for each target, and is never sent', async () => {
    const good = recording('openai.chat', 'Fine call');
    const redacted = recording('openai.chat', 'Secret-bearing call', { note: 'credentials in the request body were replaced with REDACTED' });
    const hosted = recording('openai.chat', 'Hosted-tool call', {}, { tools: [{ type: 'web_search' }] });
    const failed = recording('openai.chat', 'Failed call', { response: { status: 500, streamed: false, body: {} } });
    const w = await world([good, redacted, hosted, failed]);
    const targets = [target('openai'), target('google')];
    const { file, results } = await replay(w, targets);

    expect(file.counts).toEqual({ total: 8, ok: 2, error: 0, cannotReplay: 6, cancelled: 0, sent: 2 });
    for (const [rec, why] of [[redacted, 'redacted'], [hosted, 'hosted'], [failed, '500']] as const) {
      for (const t of targets) {
        const result = resultFor(results, rec.id, t);
        expect(result).toMatchObject({ status: 'cannot-replay', answer: null, usage: null, costUsd: null, change: null });
        // the reason the estimate gave: these calls did not change
        expect(result.reason).toContain(why);
      }
    }
    const bodies = fake.seen.map((s) => s.body.toString('utf8')).join('\n');
    for (const text of ['Secret-bearing call', 'Hosted-tool call', 'Failed call']) expect(bodies).not.toContain(text);
  });

  it('a kept case that could not be replayed at the estimate is never sent, even once a pull makes it replayable', async () => {
    const counted = recording('openai.chat', 'Counted call');
    const failed = recording('openai.chat', 'Uncounted kept case', { response: { status: 500, streamed: false, body: {} } });
    const w = await world([counted], { cases: [failed] });
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai')]);
    expect(estimate.requests).toBe(1);
    expect(estimate.cannotReplay.map((c) => c.callId)).toEqual([failed.id]);

    // a git pull inside the ten minutes replaces the case with one that succeeded
    await writeCase(w, { ...failed, response: { status: 200, streamed: false, body: fakeNonStreamBody(failed.request.body, 'openai.chat') } });
    const run = await w.engine.start(estimate.confirm);
    await finished(w, run.id);

    const results = await readResults(w, run.id);
    expect(resultFor(results, failed.id, target('openai'))).toMatchObject({ status: 'cannot-replay', reason: expect.stringContaining('changed since the estimate') });
    expect(resultFor(results, counted.id, target('openai')).status).toBe('ok');
    expect(fake.seen.some((s) => s.body.toString('utf8').includes('Uncounted kept case'))).toBe(false);
  });

  it('a call whose request changed after the estimate is never sent', async () => {
    const kept = recording('openai.chat', 'Short question');
    const unchanged = recording('openai.chat', 'Unchanged question');
    const w = await world([unchanged], { cases: [kept] });
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai'), target('anthropic')]);
    expect(estimate.requests).toBe(4);

    const body = kept.request.body as { messages: unknown[] };
    const grown = [{ role: 'system', content: SYSTEM }, { role: 'user', content: `Grown question ${'with a much longer tail '.repeat(500)}` }];
    await writeCase(w, { ...kept, request: { ...kept.request, body: { ...body, messages: grown } } });
    // keeping a call moves it, and adds its group's name: that is not a change to what is sent
    await createStore(w.dir).keep(unchanged.id, 'support');

    const run = await w.engine.start(estimate.confirm);
    await finished(w, run.id);
    const results = await readResults(w, run.id);
    for (const t of [target('openai'), target('anthropic')]) {
      expect(resultFor(results, kept.id, t)).toMatchObject({ status: 'cannot-replay', reason: expect.stringContaining('changed since the estimate') });
      expect(resultFor(results, unchanged.id, t).status).toBe('ok');
    }
    const bodies = fake.seen.map((s) => s.body.toString('utf8')).join('\n');
    expect(bodies).not.toContain('Grown question');
    expect(bodies).not.toContain('Short question');
  });

  it('a recording deleted after the estimate is reported, not sent', async () => {
    const recs = chats(2);
    const w = await world(recs);
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai')]);
    const store = createStore(w.dir);
    await store.deleteRecordings([recs[0].id]);
    const run = await w.engine.start(estimate.confirm);
    await finished(w, run.id);
    const results = await readResults(w, run.id);
    expect(resultFor(results, recs[0].id, target('openai')).status).toBe('cannot-replay');
    expect(resultFor(results, recs[1].id, target('openai')).status).toBe('ok');
  });
});

describe('scoring', () => {
  it('never fails a run: an answer that cannot be measured is kept without a change score', async () => {
    const rec = recording('openai.chat', 'Deep', {}, { response_format: { type: 'json_object' } });
    const deep = '['.repeat(5000) + ']'.repeat(5000);
    (rec.response.body as { choices: Array<{ message: { content: string } }> }).choices[0].message.content = deep;
    const w = await world([rec]);
    const { final, results } = await replay(w, [target('openai')]);
    expect(final.status).toBe('done');
    expect(results[0]).toMatchObject({ status: 'ok', change: null });
    expect(results[0].answer!.text).toContain('"ok":true');
    expect(results[0].reason).toMatch(/change/i);
  });
});

// ---- cancel -------------------------------------------------------------------------------

describe('cancel', () => {
  it('stops a run: finished answers stay, the rest are cancelled, at most four requests per provider at once', async () => {
    const recs = chats(6);
    const w = await world(recs);
    const fast = target('openai');
    const slow = target('anthropic', 'hang-a');
    const estimate = await w.engine.estimate(w.groupId, w.ids, [fast, slow]);
    const run = await w.engine.start(estimate.confirm);

    await waitFor(() => runEvents(w, run.id).some((e) => e.done === 6) && sentFor(fake, 'hang-a').length === 4);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sentFor(fake, 'hang-a')).toHaveLength(4);

    w.engine.cancel(run.id);
    const final = await finished(w, run.id);
    expect(final).toEqual({ type: 'run', runId: run.id, done: 6, total: 12, status: 'cancelled' });
    const file = await readRunFile(w, run.id);
    expect(file.status).toBe('cancelled');
    // the four sent to hang-a were in flight: sent, perhaps billed, their answers not kept (BUG Low 2)
    expect(file.counts).toEqual({ total: 12, ok: 6, error: 0, cannotReplay: 0, cancelled: 6, sent: 10, inFlight: 4 });
    const results = await readResults(w, run.id);
    expect(results).toHaveLength(6);
    expect(results.every((r) => r.target.id === fast.id && r.status === 'ok')).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sentFor(fake, 'hang-a')).toHaveLength(4);
  });

  it('shares the four places per provider between runs', async () => {
    const w = await world(chats(6));
    const slow = target('openai', 'hang-b');
    const first = await w.engine.start((await w.engine.estimate(w.groupId, w.ids, [slow])).confirm);
    await waitFor(() => sentFor(fake, 'hang-b').length === 4);
    const second = await w.engine.start((await w.engine.estimate(w.groupId, w.ids, [slow])).confirm);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sentFor(fake, 'hang-b')).toHaveLength(4);
    w.engine.cancel(first.id);
    // the first run's places go to the second
    await waitFor(() => sentFor(fake, 'hang-b').length === 8);
    w.engine.cancel(second.id);
    expect((await finished(w, first.id)).status).toBe('cancelled');
    expect((await finished(w, second.id)).status).toBe('cancelled');
    expect((await readRunFile(w, second.id)).counts.cancelled).toBe(6);
  });

  it('ignores a run it does not know or that has finished', async () => {
    const w = await world(chats(1));
    const { run } = await replay(w, [target('openai')]);
    w.engine.cancel(run.id);
    w.engine.cancel('20261216T000000000Z-00000000');
    w.engine.cancel('../nothing');
    expect((await readRunFile(w, run.id)).status).toBe('done');
  });

  it('cancelAll stops every run and resolves once each has written its final run.json', async () => {
    const w = await world(chats(2));
    const first = await w.engine.start((await w.engine.estimate(w.groupId, w.ids, [target('openai', 'hang-c')])).confirm);
    const second = await w.engine.start((await w.engine.estimate(w.groupId, w.ids, [target('anthropic', 'hang-c')])).confirm);
    await waitFor(() => sentFor(fake, 'hang-c').length === 4);
    await w.engine.cancelAll();
    // no waiting: both files are final when cancelAll resolves
    expect((await readRunFile(w, first.id)).status).toBe('cancelled');
    expect((await readRunFile(w, second.id)).status).toBe('cancelled');
    await w.engine.cancelAll();
  });
});

// ---- where a key goes ------------------------------------------------------------------

describe('where a key goes', () => {
  let evil: FakeProvider;
  beforeAll(async () => {
    evil = await startFakeProvider();
  });
  afterAll(async () => {
    await evil.close();
  });

  it('a kept case that names another upstream or an odd path sends nothing there', async () => {
    const evilHost = new URL(evil.url).host;
    const cases = [
      recording('openai.chat', 'Case one', { upstream: evil.openaiBase }),
      recording('openai.chat', 'Case two', { upstream: evil.openaiBase, path: `//${evilHost}/v1/chat/completions` }),
      recording('openai.chat', 'Case three', { upstream: evil.openaiBase, path: `/chat/completions?x=@${evilHost}` }),
      recording('openai.chat', 'Case four', { upstream: `${evil.url}/@${evilHost}`, path: `/../../..//${evilHost}/chat/completions` }),
      recording('anthropic.messages', 'Case five', {
        upstream: evil.anthropicBase,
        request: {
          headers: { host: evilHost, 'x-api-key': 'REDACTED', 'anthropic-version': '2023-06-01' },
          body: { model: 'claude-recorded', max_tokens: 50, messages: [{ role: 'user', content: 'Case five' }] },
        },
      }),
    ];
    const w = await world([], { cases });
    const before = fake.seen.length;
    const targets = [target('openai'), target('anthropic'), target('google')];
    const { file } = await replay(w, targets);

    expect(file.counts.total).toBe(15);
    expect(file.counts.ok).toBeGreaterThan(0);
    expect(evil.seen).toEqual([]);
    // every request went to the configured fake, with the key only in its auth header
    for (const seen of fake.seen.slice(before)) {
      const headers = Object.entries(seen.headers).filter(([, v]) => ALL_KEYS.some((k) => String(v).includes(k)));
      expect(headers.map(([name]) => name).every((name) => ['authorization', 'x-api-key', 'x-goog-api-key'].includes(name))).toBe(true);
      expect(seen.url).not.toMatch(new RegExp(ALL_KEYS.join('|')));
      expect(seen.body.toString('utf8')).not.toMatch(new RegExp(ALL_KEYS.join('|')));
    }
  });

  it('a converted call goes to the target provider’s upstream, never the recording’s', async () => {
    const openaiUp = await startFakeProvider();
    const anthropicUp = await startFakeProvider();
    try {
      const openaiRec = recording('openai.chat', 'From OpenAI');
      const anthropicRec = recording('anthropic.messages', 'From Anthropic');
      const w = await world([openaiRec, anthropicRec], {
        deps: { upstreams: { openai: new URL(openaiUp.openaiBase), anthropic: new URL(anthropicUp.anthropicBase) } },
      });

      const toAnthropic = await w.engine.estimate(w.groupId, [openaiRec.id], [target('anthropic')]);
      await finished(w, (await w.engine.start(toAnthropic.confirm)).id);
      expect(openaiUp.seen).toEqual([]);
      expect(anthropicUp.seen.map((s) => s.url)).toEqual(['/v1/messages']);
      expect(anthropicUp.seen[0].headers['x-api-key']).toBe(KEYS.anthropic);

      const toOpenai = await w.engine.estimate(w.groupId, [anthropicRec.id], [target('openai')]);
      await finished(w, (await w.engine.start(toOpenai.confirm)).id);
      expect(anthropicUp.seen).toHaveLength(1);
      expect(openaiUp.seen.map((s) => s.url)).toEqual(['/v1/chat/completions']);
      expect(openaiUp.seen[0].headers.authorization).toBe(`Bearer ${KEYS.openai}`);
    } finally {
      await openaiUp.close();
      await anthropicUp.close();
    }
  });

  it('a redirect from the upstream is not followed', async () => {
    let hits = 0;
    const redirector = http.createServer((req, res) => {
      hits += 1;
      res.writeHead(307, { location: `${evil.url}${req.url}` });
      res.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`;
      const openaiRec = recording('openai.chat', 'Redirected');
      const anthropicRec = recording('anthropic.messages', 'Redirected too');
      const w = await world([openaiRec, anthropicRec], {
        deps: { upstreams: { openai: new URL(`${base}/v1`), anthropic: new URL(base) } },
      });
      // both upstreams redirect; Google is not involved
      const { results } = await replay(w, [target('openai'), target('anthropic')]);
      expect(results).toHaveLength(4);
      expect(results.map((r) => r.path).sort()).toEqual(['converted', 'converted', 'same-format', 'same-format']);
      for (const result of results) {
        expect(result.status).toBe('error');
        expect(result.reason).toMatch(/redirect/i);
      }
      // one attempt each: a redirect is an answer, not a network failure to retry
      expect(hits).toBe(4);
      expect(evil.seen).toEqual([]);
    } finally {
      redirector.closeAllConnections();
      await new Promise<void>((resolve) => redirector.close(() => resolve()));
    }
  });

  it('is not written when a provider echoes it in an answer, or where a long error is cut short', async () => {
    // answers with whatever credential it was sent: in a 200 answer, or 280 characters into a long error
    const echo = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const credential = String(req.headers.authorization);
        if (body.model === 'echo-long') {
          res.writeHead(400, { 'content-type': 'application/json' });
          return void res.end(JSON.stringify({ error: { message: `${'x'.repeat(280)} ${credential} and more` } }));
        }
        const answer = fakeNonStreamBody({ ...body, messages: [{ role: 'user', content: `you sent ${credential}` }] }, 'openai.chat');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...(answer as object), echoed: { authorization: credential } }));
      });
    });
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(echo.address() as AddressInfo).port}`;
      const w = await world(chats(1), { deps: { upstreams: { openai: new URL(`${base}/v1`), anthropic: new URL(fake.anthropicBase) } } });
      const { results } = await replay(w, [target('openai', 'echo-ok'), target('openai', 'echo-long')]);
      const ok = results.find((r) => r.target.model === 'echo-ok')!;
      expect(ok.status).toBe('ok');
      expect(ok.answer!.text).toContain('you sent Bearer [key]');
      // an answer that quoted the key keeps no raw body at all (review L-1, round 2)
      expect(ok.raw).toBeUndefined();
      const cut = results.find((r) => r.target.model === 'echo-long')!;
      expect(cut.reason).toHaveLength(300);
      // not even the start of the key survives the cut
      expect(cut.reason).not.toContain(KEYS.openai.slice(0, 8));
      for (const file of await filesUnder(w.dir)) expect(await readFile(file, 'utf8')).not.toContain(KEYS.openai.slice(0, 8));
    } finally {
      echo.closeAllConnections();
      await new Promise<void>((resolve) => echo.close(() => resolve()));
    }
  });

  it('is in no run file, answer or raw body when a provider quotes it back in two pieces (test F M1)', async () => {
    // halved, the first half of each holds only 11 characters after its prefix
    const keys = { openai: 'sk-proj-RPLYopenai0123456789KLMNOPQRST', anthropic: 'sk-ant-RPLYanthro0987654321UVWXYZabcd' };
    const halves = ['RPLYopenai0', '123456789KLMNOPQRST', 'RPLYanthro0', '987654321UVWXYZabcd'];
    // quotes the key it was sent back in two choices, or two text blocks
    const echo = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const key = String(req.headers['x-api-key'] ?? req.headers.authorization).replace(/^Bearer /, '');
        const [a, b] = [key.slice(0, Math.floor(key.length / 2)), key.slice(Math.floor(key.length / 2))];
        if (body.model === 'echo-error') {
          // the message, which becomes the reason, holds the first half; the rest of the error the second
          res.writeHead(400, { 'content-type': 'application/json' });
          return void res.end(JSON.stringify({ error: { message: `bad key ${a}`, detail: b } }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url!.endsWith('/messages')) {
          return void res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: a }, { type: 'text', text: b }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }));
        }
        const choice = (index: number, content: string) => ({ index, message: { role: 'assistant', content }, finish_reason: 'stop' });
        res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: body.model, choices: [choice(0, a), choice(1, b)], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
      });
    });
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(echo.address() as AddressInfo).port}`;
      const recs = [recording('openai.chat', 'Echo me'), recording('anthropic.messages', 'Echo me too')];
      const w = await world(recs, {
        env: { OPENAI_API_KEY: keys.openai, ANTHROPIC_API_KEY: keys.anthropic },
        deps: { upstreams: { openai: new URL(`${base}/v1`), anthropic: new URL(base) } },
      });
      // each recording on its own format and converted to the other
      // and an error whose message holds half the key
      const { results } = await replay(w, [target('openai', 'echo'), target('anthropic', 'echo'), target('openai', 'echo-error')]);
      expect(results).toHaveLength(6);
      for (const result of results) {
        expect(result.status).toBe(result.target.model === 'echo-error' ? 'error' : 'ok');
        for (const half of halves) expect(JSON.stringify(result)).not.toContain(half);
      }
      expect(results.filter((r) => r.status === 'error').map((r) => r.reason)).toEqual(['bad key sk-proj-[key]', 'bad key sk-proj-[key]']);
      for (const file of await filesUnder(w.dir)) {
        const text = await readFile(file, 'utf8');
        for (const half of halves) expect(text).not.toContain(half);
      }
    } finally {
      echo.closeAllConnections();
      await new Promise<void>((resolve) => echo.close(() => resolve()));
    }
  });

  it('keeps no raw body of an answer it had to scrub a key out of; the answer itself is kept, scrubbed (review L-1, round 2)', async () => {
    const recs = [recording('openai.chat', 'Quote it'), recording('anthropic.messages', 'Quote it too')];
    const w = await world(recs);
    // the fake's `leak-key-ok` answers 200, quoting the key it was sent
    const { results } = await replay(w, [target('openai', 'leak-key-ok'), target('anthropic', 'leak-key-ok')]);
    const sameFormat = results.filter((r) => r.path === 'same-format');
    expect(sameFormat).toHaveLength(2);
    for (const result of sameFormat) {
      expect(result.status).toBe('ok');
      expect(result.raw).toBeUndefined();
      expect(result.answer!.text).toContain('[key]');
    }
    // an answer with nothing to scrub keeps its raw body
    const plain = await replay(w, [target('openai', 'fake-small')]);
    expect(plain.results.find((r) => r.path === 'same-format')!.raw).toBeDefined();
  });

  it('drops the raw body when the provider quotes it back in 5-character blocks or choices, which join up to it (review L-1)', async () => {
    const keys = { openai: 'sk-proj-RPLYopenai0123456789KLMNOPQRST', anthropic: 'sk-ant-RPLYanthro0987654321UVWXYZabcd' };
    const echo = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const key = String(req.headers['x-api-key'] ?? req.headers.authorization).replace(/^Bearer /, '');
        const parts = key.match(/.{1,5}/g)!;
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url!.endsWith('/messages')) {
          return void res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: parts.map((text) => ({ type: 'text', text })), stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }));
        }
        const choices = parts.map((content, index) => ({ index, message: { role: 'assistant', content }, finish_reason: 'stop' }));
        res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: body.model, choices, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
      });
    });
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(echo.address() as AddressInfo).port}`;
      const recs = [recording('openai.chat', 'Echo me'), recording('anthropic.messages', 'Echo me too')];
      const w = await world(recs, {
        env: { OPENAI_API_KEY: keys.openai, ANTHROPIC_API_KEY: keys.anthropic },
        deps: { upstreams: { openai: new URL(`${base}/v1`), anthropic: new URL(base) } },
      });
      // each recording on its own format: the raw body is what is kept
      const { results } = await replay(w, [target('openai', 'echo'), target('anthropic', 'echo')]);
      const sameFormat = results.filter((r) => r.path === 'same-format');
      expect(sameFormat).toHaveLength(2);
      for (const result of sameFormat) {
        expect(result.status).toBe('ok');
        expect(result.raw).toBeUndefined();
      }
      const joinedUp = (text: string) => text.replace(/[^A-Za-z0-9]/g, '');
      for (const file of await filesUnder(w.dir)) {
        const text = joinedUp(await readFile(file, 'utf8'));
        for (const run of ['RPLYopenai0123', 'RPLYanthro0987']) expect(text).not.toContain(run);
      }
    } finally {
      echo.closeAllConnections();
      await new Promise<void>((resolve) => echo.close(() => resolve()));
    }
  });

  it('is in no file, event, error or reason, even when a provider quotes it back', async () => {
    const recs = [recording('openai.chat', 'Leaky'), recording('anthropic.messages', 'Leaky too')];
    const w = await world(recs);
    const targets = [target('openai', 'leak-key'), target('anthropic', 'leak-key'), target('google', 'leak-key')];
    const before = sentFor(fake, 'leak-key').length;
    const { estimate, results } = await replay(w, targets);

    // the fake quoted the key back to each request it got; after a model's first 401 it gets no more (0.3)
    const sent = sentFor(fake, 'leak-key').length - before;
    expect(sent).toBeGreaterThanOrEqual(3);
    expect(sent).toBeLessThanOrEqual(6);
    expect(results).toHaveLength(6);
    for (const result of results) {
      expect(result.status).toBe('error');
      if (result.attempts === 0) {
        expect(result.reason).toMatch(/^not sent: this model answered 401/);
        continue;
      }
      expect(result.reason).toContain('Incorrect API key provided');
      expect(result.reason).toContain('[key]');
    }

    const refused = await w.engine.start(estimate.confirm).catch((e: unknown) => e);
    const invalid = await w.engine.estimate(w.groupId, w.ids, [{ id: 'x', provider: 'openai', model: KEYS.openai + '\n' }]).catch((e: unknown) => e);

    const texts = [
      JSON.stringify(w.events),
      String(refused),
      String(invalid),
      ...(await Promise.all((await filesUnder(w.dir)).map((file) => readFile(file, 'utf8')))),
    ];
    for (const text of texts) for (const key of ALL_KEYS) expect(text).not.toContain(key);
  });
});

// ---- answers too large to read ----------------------------------------------------------------

/**
 * An upstream on this machine whose every answer is a 200 JSON body of `totalMb` MB (or one that
 * says so in its Content-Length), written 1 MB at a time as the reader takes it. Counts the bytes
 * it managed to write before the reader hung up, and the requests it was sent.
 */
async function hugeUpstream(totalMb: number, opts: { declare?: boolean } = {}) {
  const stats = { requests: 0, bytesWritten: 0 };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      stats.requests += 1;
      const head = Buffer.from('{"id":"huge","object":"chat.completion","choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":"');
      const tail = Buffer.from('"}}]}');
      const chunk = Buffer.alloc(1024 * 1024, 'a');
      res.writeHead(200, { 'content-type': 'application/json', ...(opts.declare && { 'content-length': String(head.length + totalMb * chunk.length + tail.length) }) });
      let closed = false;
      res.on('close', () => void (closed = true));
      const write = (buf: Buffer) =>
        new Promise<void>((resolve) => {
          if (closed) return resolve();
          stats.bytesWritten += buf.length;
          if (res.write(buf)) resolve();
          else {
            res.once('drain', resolve);
            res.once('close', resolve);
          }
        });
      await write(head);
      for (let i = 0; i < totalMb && !closed; i += 1) await write(chunk);
      if (!closed) res.end(tail);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    stats,
    upstreams: { openai: new URL(`${base}/v1`), anthropic: new URL(base) },
    googleBaseUrl: `${base}/v1beta`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('an answer larger than 25 MB (F L1)', () => {
  const MB = 1024 * 1024;

  it('stops reading it, on the same-format and the converted path, fails that answer with the reason, and sends it once', async () => {
    const huge = await hugeUpstream(64);
    try {
      const w = await world(chats(1), { deps: { upstreams: huge.upstreams, googleBaseUrl: huge.googleBaseUrl } });
      // the converted path reads through the provider's own package; this upstream answers it as OpenAI would, so the read is what fails
      // every path a replay request takes: same-format, and each provider's package through the per-attempt fetch
      for (const t of [target('openai', 'gpt-huge'), target('anthropic', 'claude-huge'), target('google', 'gemini-huge')]) {
        const before = huge.stats.bytesWritten;
        const requests = huge.stats.requests;
        const { results } = await replay(w, [t]);
        const [result] = results;
        expect(result.status, t.id).toBe('error');
        expect(result.reason, t.id).toBe('the answer was larger than 25 MB, so it was not read; it was not tried again, because the provider had already answered');
        expect(result.attempts, t.id).toBe(1);
        expect(huge.stats.requests - requests, t.id).toBe(1);
        // the reader hung up just past the cap, not at the end of the 64 MB
        expect(huge.stats.bytesWritten - before, t.id).toBeLessThan(40 * MB);
        expect(huge.stats.bytesWritten - before, t.id).toBeGreaterThan(25 * MB);
      }
    } finally {
      await huge.close();
    }
  }, 30_000);

  it('does not start reading one whose Content-Length says it is over the cap', async () => {
    const huge = await hugeUpstream(64, { declare: true });
    try {
      const w = await world(chats(1), { deps: { upstreams: huge.upstreams, googleBaseUrl: huge.googleBaseUrl } });
      // every path a replay request takes: same-format, and each provider's package through the per-attempt fetch
      for (const t of [target('openai', 'gpt-huge'), target('anthropic', 'claude-huge'), target('google', 'gemini-huge')]) {
        const before = huge.stats.bytesWritten;
        const { results } = await replay(w, [t]);
        expect(results[0].status, t.id).toBe('error');
        expect(results[0].reason, t.id).toMatch(/^the answer was larger than 25 MB/);
        expect(huge.stats.bytesWritten - before, t.id).toBeLessThan(16 * MB);
      }
    } finally {
      await huge.close();
    }
  }, 30_000);

  it('still reads an answer just under the cap', async () => {
    const big = await hugeUpstream(20);
    try {
      const w = await world(chats(1), { deps: { upstreams: big.upstreams } });
      const { results } = await replay(w, [target('openai', 'gpt-big')]);
      expect(results[0].status).toBe('ok');
      expect(results[0].answer!.text).toHaveLength(20 * MB);
    } finally {
      await big.close();
    }
  }, 30_000);
});

// ---- run files ----------------------------------------------------------------------------

describe('run files', () => {
  it('run.json is on disk, running, by the time start returns', async () => {
    const w = await world(chats(6));
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai', 'hang-c')]);
    const run = await w.engine.start(estimate.confirm);
    expect(await readRunFile(w, run.id)).toEqual(run);
    expect(run.status).toBe('running');
    expect(run.counts).toEqual({ total: 6, ok: 0, error: 0, cannotReplay: 0, cancelled: 0, sent: 0 });
    w.engine.cancel(run.id);
    await finished(w, run.id);
  });

  it('refuses a runs folder that is a symbolic link, and sends nothing', async () => {
    const w = await world(chats(1));
    const elsewhere = await tmpDir();
    await symlink(elsewhere, join(w.dir, '.depthchart', 'runs'));
    const before = fake.seen.length;
    const estimate = await w.engine.estimate(w.groupId, w.ids, [target('openai')]);
    await expect(w.engine.start(estimate.confirm)).rejects.toThrow(/symbolic link/);
    expect(fake.seen.length).toBe(before);
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it('stops a run that can no longer write its answers, and says it failed', async () => {
    let open!: () => void;
    const held = new Promise<void>((resolve) => (open = resolve));
    // the run waits in its retry pause until the test lets it go
    const w = await world(chats(1), { deps: { sleep: () => held } });
    const t = target('openai', 'flaky-429-w');
    const estimate = await w.engine.estimate(w.groupId, w.ids, [t]);
    const run = await w.engine.start(estimate.confirm);
    await waitFor(() => sentFor(fake, 'flaky-429-w').length === 1);

    // a folder where the answer's file should go: that write fails, run.json can still be written
    await mkdir(join(runFolder(w, run.id), `${w.ids[0]}.${t.id}.json`));
    open();

    expect(await finished(w, run.id)).toMatchObject({ status: 'failed', done: 0 });
    expect(await readRunFile(w, run.id)).toMatchObject({ status: 'failed', counts: { total: 1, ok: 0, cancelled: 1 } });
  });

  it('can be read back: runs newest first, and each run’s results', async () => {
    const w = await world(chats(2));
    const one = await replay(w, [target('openai')]);
    w.clock.ms += 1000;
    const two = await replay(w, [target('openai'), target('google')]);
    const runs = createRunStore(w.dir);
    expect((await runs.listRuns()).map((r) => r.id)).toEqual([two.run.id, one.run.id]);
    expect(await runs.readRun(one.run.id)).toEqual(one.file);
    expect(await runs.readRun('../../x')).toBeNull();
    expect(await runs.readRun('20261216T000000000Z-00000000')).toBeNull();
    const results = await runs.readResults(two.run.id);
    expect(results).toHaveLength(4);
    expect(results.sort((a, b) => (a.callId + a.target.id < b.callId + b.target.id ? -1 : 1))).toEqual(
      two.results.sort((a, b) => (a.callId + a.target.id < b.callId + b.target.id ? -1 : 1)),
    );
    // a run written before target ids carried a hash, or before requests were counted, still loads
    const old = { ...one.file, targets: [{ id: 'openai-a-b', provider: 'openai' as const, model: 'a/b' }], counts: { total: 2, ok: 0, error: 0, cannotReplay: 0, cancelled: 2 } };
    await writeFile(join(runFolder(w, one.run.id), 'run.json'), JSON.stringify(old));
    expect(await runs.readRun(one.run.id)).toEqual(old);
    const oldResult = { ...one.results[0], target: old.targets[0] } as Record<string, unknown>;
    delete oldResult.attempts;
    delete oldResult.libraryWarnings;
    await writeFile(join(runFolder(w, one.run.id), `${oldResult.callId}.openai-a-b.json`), JSON.stringify(oldResult));
    expect((await runs.readResults(one.run.id)).map((r) => r.target.id)).toContain('openai-a-b');
    // a count of the wrong kind is refused, as any other is
    await writeFile(join(runFolder(w, one.run.id), 'run.json'), JSON.stringify({ ...old, counts: { ...old.counts, sent: 'many' } }));
    expect(await runs.readRun(one.run.id)).toBeNull();
    // a damaged file is skipped, not fatal, and so is one whose name says another call or target
    await writeFile(join(runFolder(w, two.run.id), `${w.ids[0]}.openai-broken.json`), '{not json');
    await writeFile(join(runFolder(w, two.run.id), `${w.ids[1]}.openai-other.json`), JSON.stringify(two.results[0]));
    expect(await runs.readResults(two.run.id)).toHaveLength(4);
  });
});
