import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRunStore, failInterruptedRuns } from '../../src/replay/runs.js';
import { startServer } from '../../src/server/server.js';
import type { ServerEvent } from '../../src/shared/types.js';
import { startFakeProvider } from '../fakes/provider.js';
import { collectEvents, FIXTURE_UI_DIR, post, rawRequest, startStack, tmpDir, waitFor, type Stack } from '../helpers.js';

const SYSTEM = 'You answer questions from customers of a small online shop. Keep answers short and polite.';
const KEY = `sk-session-${randomBytes(12).toString('hex')}`;
const NO_SUCH_RUN = '20261201T120000000Z-0000abcd';

let s: Stack;
/** Every response body the API gave in this test. */
let seen: string[];
beforeEach(async () => {
  s = await startStack();
  seen = [];
});
afterEach(async () => {
  await s.close();
});

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await s.api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  seen.push(text);
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const ask = (user: string) =>
  post(
    `${s.openaiUrl}/chat/completions`,
    { model: 'fake-small', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }] },
    { authorization: 'Bearer app-key' },
  );

/** Records `n` calls of one prompt through the proxy and returns their group's id. */
async function recordGroup(n: number): Promise<string> {
  for (let i = 0; i < n; i += 1) expect((await ask(`Question ${i}`)).status).toBe(200);
  const groups = await waitFor(async () => {
    const list = (await api('GET', '/api/groups')).body;
    return list.reduce((total: number, g: any) => total + g.calls, 0) === n ? list : null;
  });
  expect(groups).toHaveLength(1);
  return groups[0].id;
}

type RunEvent = Extract<ServerEvent, { type: 'run' }>;
const finished = (runId: string) =>
  waitFor(() => s.events.find((e): e is RunEvent => e.type === 'run' && e.runId === runId && e.status !== 'running'), 8000);

async function replay(groupId: string, targets: unknown[], extra: Record<string, unknown> = {}) {
  const estimate = await api('POST', '/api/runs/estimate', { groupId, targets, ...extra });
  expect(estimate.status).toBe(200);
  const started = await api('POST', '/api/runs', { confirm: estimate.body.confirm });
  expect(started.status).toBe(202);
  return { estimate: estimate.body, run: started.body };
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

const sentWithKey = () => s.fake.seen.filter((r) => r.headers.authorization === `Bearer ${KEY}`);

it('replays a group on other models: key, estimate, start, done, then the summary and rows', async () => {
  await mkdir(join(s.dir, 'depthchart'), { recursive: true });
  await writeFile(
    join(s.dir, 'depthchart/prices.json'),
    JSON.stringify({
      'openai:fake-small': { inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01' },
      'openai:fake-other': { inputPerMTok: 3, outputPerMTok: 4, asOf: '2026-12-02' },
    }),
  );
  const groupId = await recordGroup(3);
  expect(await api('POST', '/api/keys', { provider: 'openai', key: KEY })).toEqual({ status: 200, body: { ok: true } });

  const targets = [
    { provider: 'openai', model: 'fake-small' },
    { provider: 'openai', model: 'fake-other' },
  ];
  const estimate = await api('POST', '/api/runs/estimate', { groupId, targets });
  expect(estimate.status).toBe(200);
  expect(estimate.body).toMatchObject({ requests: 6, cannotReplay: [], overCap: false, missingKeys: [], confirm: expect.any(String) });
  expect(estimate.body.perTarget.map((t: any) => t.price)).toEqual([
    { source: 'override', asOf: '2026-12-01' },
    { source: 'override', asOf: '2026-12-02' },
  ]);

  const started = await api('POST', '/api/runs', { confirm: estimate.body.confirm });
  expect(started.status).toBe(202);
  expect(started.body).toMatchObject({ status: 'running', groupId, counts: { total: 6 } });
  expect((await finished(started.body.id)).status).toBe('done');
  // the session key went to the configured upstream, once per request
  expect(sentWithKey()).toHaveLength(6);

  const list = await api('GET', '/api/runs');
  expect(list.body.map((r: any) => [r.id, r.status])).toEqual([[started.body.id, 'done']]);

  const view = (await api('GET', `/api/runs/${started.body.id}`)).body;
  expect(Object.keys(view).sort()).toEqual(['baseline', 'compare', 'rows', 'run', 'targets']);
  expect(view.run).toMatchObject({ id: started.body.id, status: 'done', counts: { total: 6, ok: 6, error: 0, cannotReplay: 0, cancelled: 0 } });
  expect(view.baseline).toMatchObject({ model: 'fake-small', calls: 3, estimated: false });
  expect(view.baseline.costUsd).toBeGreaterThan(0);
  expect(view.baseline.costPer1000).toBeCloseTo((view.baseline.costUsd / 3) * 1000, 12);
  expect(view.baseline.medianMs).toEqual(expect.any(Number));
  expect(view.baseline.p95Ms).toBeGreaterThanOrEqual(view.baseline.medianMs);

  const [same, other] = view.targets;
  expect(same).toMatchObject({
    target: { provider: 'openai', model: 'fake-small' },
    ok: 3, same: 3, differs: 0, flagged: 0, failed: 0, cannotReplay: 0,
    price: { source: 'override', asOf: '2026-12-01' },
  });
  expect(other).toMatchObject({
    target: { provider: 'openai', model: 'fake-other' },
    ok: 3, same: 0, differs: 3, failed: 0, cannotReplay: 0,
    price: { source: 'override', asOf: '2026-12-02' },
  });
  for (const t of view.targets) {
    expect(t.costUsd).toBeGreaterThan(0);
    expect(t.costPer1000).toBeCloseTo((t.costUsd / 3) * 1000, 12);
    expect(t.p95Ms).toBeGreaterThanOrEqual(t.medianMs);
  }

  expect(view.rows).toHaveLength(3);
  expect(view.rows.map((row: any) => row.preview).sort()).toEqual(['Question 0', 'Question 1', 'Question 2']);
  for (const row of view.rows) {
    expect(row.baseline).toEqual({ text: `Fake answer from fake-small to: ${row.preview}`, toolCalls: [], finish: 'stop' });
    expect(Date.parse(row.recordedAt)).not.toBeNaN();
    expect(row.results.map((r: any) => [r.targetId, r.status])).toEqual([
      [same.target.id, 'ok'],
      [other.target.id, 'ok'],
    ]);
    expect(row.results[0]).toMatchObject({ answer: { text: `Fake answer from fake-small to: ${row.preview}` }, change: { score: 0, flags: [] } });
    expect(row.results[0].costUsd).toBeGreaterThan(0);
    expect(row.results[1].answer.text).toBe(`Fake answer from fake-other to: ${row.preview}`);
    expect(row.results[1].change.score).toBeGreaterThan(0);
  }
});

it('every new API endpoint needs the session token and refuses another origin and host', async () => {
  const host = `127.0.0.1:${s.app.port}`;
  const endpoints: Array<[string, string, unknown?]> = [
    ['GET', '/api/status'],
    ['GET', '/api/keys'],
    ['POST', '/api/keys', { provider: 'openai', key: KEY }],
    ['POST', '/api/runs/estimate', { groupId: 'g-1', targets: [{ provider: 'openai', model: 'm' }] }],
    ['POST', '/api/runs', { confirm: 'x' }],
    ['GET', '/api/runs'],
    ['GET', `/api/runs/${NO_SUCH_RUN}`],
    ['POST', `/api/runs/${NO_SUCH_RUN}/cancel`],
  ];
  const token = { 'x-depthchart-token': s.app.token };
  for (const [method, path, body] of endpoints) {
    const at = (headers: Record<string, string>) => rawRequest(method, s.app.url, { path, body, headers });
    const label = `${method} ${path}`;
    expect((await at({ host })).status, label).toBe(401);
    expect((await at({ host, 'x-depthchart-token': 'wrong' })).status, label).toBe(401);
    expect((await at({ host, ...token, origin: 'http://evil.example' })).status, label).toBe(403);
    expect((await at({ host, ...token, origin: 'null' })).status, label).toBe(403);
    expect((await at({ host, ...token, 'sec-fetch-site': 'cross-site' })).status, label).toBe(403);
    expect((await at({ host: `evil.example:${s.app.port}`, ...token })).status, label).toBe(403);
    // and with everything right, each one answers (not 401/403)
    expect((await at({ host, ...token, origin: s.app.url })).status, label).not.toBeOneOf([401, 403]);
  }
});

it('a key sent without the token or from another origin is not set', async () => {
  const host = `127.0.0.1:${s.app.port}`;
  await rawRequest('POST', s.app.url, { path: '/api/keys', headers: { host }, body: { provider: 'openai', key: KEY } });
  await rawRequest('POST', s.app.url, {
    path: '/api/keys',
    headers: { host, 'x-depthchart-token': s.app.token, origin: 'http://evil.example' },
    body: { provider: 'anthropic', key: KEY },
  });
  expect((await api('GET', '/api/keys')).body).toEqual({ openai: null, anthropic: null, google: null });
});

it('starting a run needs a confirmation code from an estimate; anything else is 409 and sends nothing', async () => {
  const groupId = await recordGroup(3);
  const targets = [{ provider: 'openai', model: 'fake-other' }];
  const sentBefore = s.fake.seen.length;

  for (const body of [{ confirm: 'made-up' }, { confirm: randomBytes(16).toString('hex') }, {}, { confirm: 12 }, null]) {
    const res = await api('POST', '/api/runs', body);
    expect(res.status, JSON.stringify(body)).toBe(409);
    expect(res.body.error).toMatch(/estimate the run again/);
  }

  const noKey = await api('POST', '/api/runs/estimate', { groupId, targets });
  expect(noKey.body.missingKeys).toEqual(['openai']);
  const refused = await api('POST', '/api/runs', { confirm: noKey.body.confirm });
  expect(refused).toEqual({ status: 409, body: { error: 'no API key for openai' } });

  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  const overCap = await api('POST', '/api/runs/estimate', { groupId, targets, cap: 2 });
  expect(overCap.body).toMatchObject({ requests: 3, overCap: true });
  const tooMany = await api('POST', '/api/runs', { confirm: overCap.body.confirm });
  expect(tooMany.status).toBe(409);
  expect(tooMany.body.error).toMatch(/more than the cap of 2/);
  expect(s.fake.seen.length).toBe(sentBefore);

  const { estimate, run } = await replay(groupId, targets);
  const again = await api('POST', '/api/runs', { confirm: estimate.confirm });
  expect(again.status).toBe(409);
  expect(again.body.error).toMatch(/already started a run/);
  await finished(run.id);
  expect(sentWithKey()).toHaveLength(3);

  // a second run, on some of the calls, is listed first
  const calls = (await api('GET', `/api/groups/${groupId}/calls`)).body;
  const second = await replay(groupId, targets, { callIds: [calls[0].id] });
  await finished(second.run.id);
  expect((await api('GET', '/api/runs')).body.map((r: any) => r.id)).toEqual([second.run.id, run.id]);
  expect((await api('GET', `/api/runs/${second.run.id}`)).body.rows.map((row: any) => row.callId)).toEqual([calls[0].id]);
});

it('refuses an estimate it cannot run with 400', async () => {
  const groupId = await recordGroup(1);
  const m = (model: string) => ({ provider: 'openai', model });
  const bad: unknown[] = [
    { groupId, targets: [] },
    { groupId },
    { groupId, targets: [m('a'), m('b'), m('c'), m('d')] },
    { groupId, targets: [{ provider: 'azure', model: 'a' }] },
    { groupId, targets: [{ provider: 'openai' }] },
    { groupId, targets: [m('x'.repeat(201))] },
    { groupId, targets: [m('a'), m('a')] },
    { groupId: 'g-nope', targets: [m('a')] },
    { targets: [m('a')] },
    { groupId, callIds: [], targets: [m('a')] },
    { groupId, callIds: 'all', targets: [m('a')] },
    { groupId, callIds: ['20261128T203015123Z-00000000'], targets: [m('a')] },
    [],
  ];
  for (const body of bad) {
    const res = await api('POST', '/api/runs/estimate', body);
    expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
    expect(typeof res.body.error).toBe('string');
  }
  expect((await s.api('/api/runs/estimate', { method: 'POST', body: '{' })).status).toBe(400);
  expect((await api('POST', '/api/runs/estimate', { groupId, targets: [m('x'.repeat(200))] })).status).toBe(200);
});

it('a session key is held in memory only and appears in no response, event or file', async () => {
  const groupId = await recordGroup(2);
  expect(await api('POST', '/api/keys', { provider: 'openai', key: KEY })).toEqual({ status: 200, body: { ok: true } });
  expect((await api('GET', '/api/keys')).body).toEqual({ openai: 'session', anthropic: null, google: null });
  expect((await api('GET', '/api/status')).body.keys).toEqual({ openai: 'session', anthropic: null, google: null });

  // `leak-key`: a provider that quotes the key back in its error text
  const { run } = await replay(groupId, [
    { provider: 'openai', model: 'fake-other' },
    { provider: 'openai', model: 'fake-leak-key' },
  ]);
  await finished(run.id);
  const view = (await api('GET', `/api/runs/${run.id}`)).body;
  // a model that answered 401 gets no more requests (0.3): the reason it gave is on the answer that was sent
  const leaked = view.rows.flatMap((row: any) => row.results).filter((r: any) => r.targetId.includes('leak-key'));
  expect(leaked.every((r: any) => r.status === 'error')).toBe(true);
  expect(leaked.some((r: any) => r.reason.includes('[key]'))).toBe(true);
  expect(view.targets[1]).toMatchObject({ ok: 0, failed: 2 });
  await api('GET', '/api/runs');
  await api('GET', '/api/state');
  await api('GET', '/api/status');
  expect(sentWithKey().length).toBeGreaterThan(0);

  for (const text of seen) expect(text).not.toContain(KEY);
  expect(JSON.stringify(s.events)).not.toContain(KEY);
  const files = await filesUnder(s.dir);
  expect(files.some((file) => file.endsWith('server.json'))).toBe(true);
  expect(files.filter((file) => file.includes(join('runs', run.id))).length).toBeGreaterThan(1);
  for (const file of files) expect(await readFile(file, 'utf8'), file).not.toContain(KEY);
});

it('refuses a key it could not use, without repeating it', async () => {
  const bad: Array<Record<string, unknown>> = [
    { provider: 'openai', key: 'sk-short-0123' },
    { provider: 'openai', key: 'sk-has a-space-0123456789' },
    { provider: 'openai', key: 'sk-tab\t-0123456789abcdef' },
    { provider: 'openai', key: 'sk-newline\n0123456789abcdef' },
    { provider: 'openai', key: 'sk-nbsp 0123456789abcdef' },
    { provider: 'openai', key: `sk-${'x'.repeat(498)}` },
    { provider: 'openai', key: '' },
    { provider: 'openai', key: 12345678901234567890 },
    { provider: 'openai' },
    { provider: 'azure', key: KEY },
    { provider: 'constructor', key: KEY },
    { key: KEY },
  ];
  for (const body of bad) {
    const res = await api('POST', '/api/keys', body);
    expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400);
    expect(typeof res.body.error).toBe('string');
    if (typeof body.key === 'string' && body.key !== '') expect(res.body.error).not.toContain(body.key);
  }
  const short = await api('POST', '/api/keys', { provider: 'openai', key: 'sk-short-0123' });
  expect(short.body.error).toMatch(/at least 16 characters/);
  expect((await s.api('/api/keys', { method: 'POST', body: `{"provider":"openai","key":"${KEY}"` })).status).toBe(400);
  expect((await api('GET', '/api/keys')).body).toEqual({ openai: null, anthropic: null, google: null });
  for (const text of seen) expect(text).not.toContain(KEY);
});

it('cancels a run in progress', async () => {
  const groupId = await recordGroup(2);
  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  const { run } = await replay(groupId, [{ provider: 'openai', model: 'fake-hang' }]);
  await waitFor(() => sentWithKey().length === 2);
  expect(await api('POST', `/api/runs/${run.id}/cancel`)).toEqual({ status: 200, body: { ok: true } });
  expect((await finished(run.id)).status).toBe('cancelled');
  const view = (await api('GET', `/api/runs/${run.id}`)).body;
  expect(view.run).toMatchObject({ status: 'cancelled', counts: { total: 2, ok: 0, cancelled: 2 } });
  expect(view.rows.every((row: any) => row.results.length === 0)).toBe(true);
  // cancelling a finished run changes nothing
  expect(await api('POST', `/api/runs/${run.id}/cancel`)).toEqual({ status: 200, body: { ok: true } });

  expect((await api('POST', `/api/runs/${NO_SUCH_RUN}/cancel`)).status).toBe(404);
  expect((await api('GET', `/api/runs/${NO_SUCH_RUN}`)).status).toBe(404);
  expect((await api('GET', '/api/runs/..%2F..%2Fetc')).status).toBe(404);
  expect((await api('GET', `/api/runs/${run.id}/extra`)).status).toBe(404);
});

it('the runs list and the run view count what was sent, answered and failed while the run is going (0.3, test D)', async () => {
  const groupId = await recordGroup(3);
  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  await api('POST', '/api/keys', { provider: 'anthropic', key: `sk-ant-${KEY}` });
  // three answers come back at once; three never do
  const { run } = await replay(groupId, [
    { provider: 'openai', model: 'fake-small' },
    { provider: 'anthropic', model: 'fake-hang' },
  ]);
  const listed = await waitFor(async () => {
    const mine = (await api('GET', '/api/runs')).body.find((r: any) => r.id === run.id);
    return mine?.counts.ok === 3 && mine.counts.sent === 6 ? mine : null;
  }, 5000);
  expect(listed).toMatchObject({ status: 'running', counts: { total: 6, ok: 3, error: 0, sent: 6 } });
  expect((await api('GET', `/api/runs/${run.id}`)).body.run).toMatchObject({ status: 'running', counts: { ok: 3, sent: 6 } });
  await api('POST', `/api/runs/${run.id}/cancel`);
  expect((await finished(run.id)).status).toBe('cancelled');
});

it('closing the server cancels runs that are still going, and their run.json says so', async () => {
  const groupId = await recordGroup(2);
  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  const { run } = await replay(groupId, [{ provider: 'openai', model: 'fake-hang' }]);
  await waitFor(() => sentWithKey().length === 2);
  await s.app.close();
  const file = JSON.parse(await readFile(join(s.dir, '.depthchart/runs', run.id, 'run.json'), 'utf8'));
  expect(file).toMatchObject({ status: 'cancelled', counts: { total: 2, cancelled: 2 } });
});

it('a run that a crash left saying running is marked failed at start, counted from its result files', async () => {
  const dir = await tmpDir();
  const runsDir = join(dir, '.depthchart/runs');
  const target = { id: 'openai-fake-other', provider: 'openai', model: 'fake-other' };
  const calls = ['20261201T115900000Z-00000001', '20261201T115900000Z-00000002', '20261201T115900000Z-00000003', '20261201T115900000Z-00000004'];
  const runFile = (id: string, status: string, counts: Record<string, number>) => ({
    version: 1, id, createdAt: '2026-12-01T12:00:00.000Z', groupId: 'g-1', groupName: 'support', callIds: calls, targets: [target], status,
    counts: { total: 4, ok: 0, error: 0, cannotReplay: 0, cancelled: 0, ...counts },
  });
  const result = (runId: string, callId: string, status: 'ok' | 'error' | 'cannot-replay') => ({
    version: 1, runId, callId, target, path: 'same-format', status,
    ...(status !== 'ok' && { reason: 'it did not work' }),
    answer: status === 'ok' ? { text: 'Hello', toolCalls: [], finish: 'stop' } : null,
    notCarriedOver: [], timing: { totalMs: 5 }, usage: null, costUsd: null, change: null,
  });
  const write = async (runId: string, run: unknown, results: Array<[string, 'ok' | 'error' | 'cannot-replay']>) => {
    await mkdir(join(runsDir, runId), { recursive: true });
    await writeFile(join(runsDir, runId, 'run.json'), JSON.stringify(run));
    for (const [callId, status] of results) {
      await writeFile(join(runsDir, runId, `${callId}.${target.id}.json`), JSON.stringify(result(runId, callId, status)));
    }
  };
  const crashed = '20261201T120000000Z-0000c4a5';
  const done = '20261201T110000000Z-0000d0e1';
  await write(crashed, runFile(crashed, 'running', {}), [
    [calls[0], 'ok'],
    [calls[1], 'error'],
    [calls[2], 'cannot-replay'],
  ]);
  const finishedRun = runFile(done, 'done', { ok: 4 });
  await write(done, finishedRun, calls.map((id) => [id, 'ok']));

  await s.close();
  s = await startStack({ dir });
  const view = (await api('GET', `/api/runs/${crashed}`)).body;
  expect(view.run).toMatchObject({ status: 'failed', counts: { total: 4, ok: 1, error: 1, cannotReplay: 1, cancelled: 1 } });
  expect(JSON.parse(await readFile(join(runsDir, crashed, 'run.json'), 'utf8'))).toEqual(view.run);
  expect(JSON.parse(await readFile(join(runsDir, done, 'run.json'), 'utf8'))).toEqual(finishedRun);

  // the recorded calls are gone: their rows have no preview and no baseline
  expect(view.rows.map((row: any) => [row.callId, row.preview, row.baseline])).toEqual(
    expect.arrayContaining(calls.map((id) => [id, '', null])),
  );
  expect(view.baseline).toMatchObject({ model: null, calls: 0, costUsd: null, costPer1000: null, medianMs: null, p95Ms: null });
});

/** A process id that belonged to a process which has exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid!;
}

it('a run.json names the process carrying out the run', async () => {
  const groupId = await recordGroup(1);
  await api('POST', '/api/keys', { provider: 'openai', key: KEY });
  const { run } = await replay(groupId, [{ provider: 'openai', model: 'fake-hang' }]);
  expect(run.pid).toBe(process.pid);
  const file = JSON.parse(await readFile(join(s.dir, '.depthchart/runs', run.id, 'run.json'), 'utf8'));
  expect(file).toMatchObject({ status: 'running', pid: process.pid });
});

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

/** A process that keeps running until the test ends: stands in for a replay from the command line. */
function liveProcess(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  children.push(child);
  return child.pid!;
}

const runTarget = { id: 'openai-fake-other', provider: 'openai', model: 'fake-other' };
const runningRun = (id: string, pid: number, createdAt = new Date().toISOString()) => ({
  version: 1, id, createdAt, groupId: 'g-1', groupName: 'support',
  callIds: ['20261201T115900000Z-00000001'], targets: [runTarget], status: 'running', pid,
  counts: { total: 1, ok: 0, error: 0, cannotReplay: 0, cancelled: 0 },
});

async function writeRuns(dir: string, runs: Array<ReturnType<typeof runningRun>>): Promise<void> {
  for (const run of runs) {
    await mkdir(join(dir, '.depthchart/runs', run.id), { recursive: true });
    await writeFile(join(dir, '.depthchart/runs', run.id, 'run.json'), JSON.stringify(run));
  }
}

const readRun = async (dir: string, id: string) => JSON.parse(await readFile(join(dir, '.depthchart/runs', id, 'run.json'), 'utf8'));

it('at start, a run another live process is carrying out is left running; one whose process is gone, or is this server, is marked failed', async () => {
  const dir = await tmpDir();
  const live = runningRun('20261201T120000000Z-0000a11e', liveProcess());
  const gone = runningRun('20261201T120100000Z-0000dead', await deadPid());
  // this server has started nothing yet, so a run naming its own process is an orphan
  const mine = runningRun('20261201T120200000Z-0000aaaa', process.pid);
  await writeRuns(dir, [live, gone, mine]);

  await s.close();
  s = await startStack({ dir });
  expect(await readRun(dir, live.id)).toEqual(live);
  expect(await readRun(dir, gone.id)).toMatchObject({ status: 'failed', counts: { total: 1, cancelled: 1 } });
  expect(await readRun(dir, mine.id)).toMatchObject({ status: 'failed', counts: { total: 1, cancelled: 1 } });
  expect((await api('GET', '/api/runs')).body.map((r: any) => [r.id, r.status])).toEqual([
    [mine.id, 'failed'],
    [gone.id, 'failed'],
    [live.id, 'running'],
  ]);
});

it('a run created before the machine last started is marked failed, whatever process now has its pid', async () => {
  const dir = await tmpDir();
  // after a reboot process ids start again, so an old run's pid can belong to anything
  const pid = liveProcess();
  const before = runningRun('20261201T120000000Z-0000b4f0', pid, '2026-12-01T12:00:00.000Z');
  const after = runningRun('20261201T140000000Z-0000af7e', pid, '2026-12-01T14:00:00.000Z');
  await writeRuns(dir, [before, after]);
  await failInterruptedRuns(createRunStore(dir), Date.parse('2026-12-01T13:00:00.000Z'));
  expect(await readRun(dir, before.id)).toMatchObject({ status: 'failed', counts: { total: 1, cancelled: 1 } });
  expect(await readRun(dir, after.id)).toEqual(after);
});

it('an upstream address with credentials in it: same-format and converted replays succeed, and the credentials reach no file, response or event', async () => {
  const SECRET = 'SECRET-TOKEN';
  const ANTHROPIC_KEY = `sk-ant-session-${randomBytes(12).toString('hex')}`;
  const fake = await startFakeProvider();
  const port = new URL(fake.url).port;
  const dir = await tmpDir();
  const app = await startServer({
    dir,
    port: 0,
    openaiUpstream: `http://user:${SECRET}@127.0.0.1:${port}/v1?key=${SECRET}#${SECRET}`,
    anthropicUpstream: `http://user:${SECRET}@127.0.0.1:${port}?key=${SECRET}`,
    uiDir: FIXTURE_UI_DIR,
    env: { OPENAI_API_KEY: KEY, ANTHROPIC_API_KEY: ANTHROPIC_KEY },
  });
  const events: ServerEvent[] = [];
  const stopEvents = await collectEvents(app, events);
  const bodies: string[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(app.url + path, {
      method,
      headers: { 'x-depthchart-token': app.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    bodies.push(text);
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    for (let i = 0; i < 2; i += 1) {
      const res = await post(
        `${app.url}/openai/v1/chat/completions`,
        { model: 'fake-small', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: `Question ${i}` }] },
        { authorization: 'Bearer app-key' },
      );
      expect(res.status).toBe(200);
    }
    const [group] = await waitFor(async () => {
      const list = (await call('GET', '/api/groups')).body;
      return list.length === 1 && list[0].calls === 2 ? list : null;
    });
    // same-format on OpenAI, converted on Anthropic
    const targets = [
      { provider: 'openai', model: 'fake-other' },
      { provider: 'anthropic', model: 'fake-claude' },
    ];
    const estimate = await call('POST', '/api/runs/estimate', { groupId: group.id, targets });
    const started = await call('POST', '/api/runs', { confirm: estimate.body.confirm });
    expect(started.status).toBe(202);
    await waitFor(() => events.some((e) => e.type === 'run' && e.runId === started.body.id && e.status !== 'running'), 8000);

    const view = (await call('GET', `/api/runs/${started.body.id}`)).body;
    expect(view.run.status).toBe('done');
    expect(view.targets.map((t: any) => [t.target.provider, t.ok, t.failed, t.cannotReplay])).toEqual([
      ['openai', 2, 0, 0],
      ['anthropic', 2, 0, 0],
    ]);
    expect(fake.seen.filter((r) => r.headers.authorization === `Bearer ${KEY}`)).toHaveLength(2);
    expect(fake.seen.filter((r) => r.headers['x-api-key'] === ANTHROPIC_KEY)).toHaveLength(2);

    // the addresses the status lists, as the UI will show them next to the key fields
    const status = (await call('GET', '/api/status')).body;
    expect(status.upstreams.map((u: any) => [u.provider, u.url])).toEqual([
      ['openai', `http://127.0.0.1:${port}/v1`],
      ['anthropic', `http://127.0.0.1:${port}`],
    ]);
    await call('GET', '/api/state');
    await call('GET', '/api/runs');
    await call('GET', '/api/keys');

    for (const text of bodies) expect(text).not.toContain(SECRET);
    expect(JSON.stringify(events)).not.toContain(SECRET);
    for (const file of await filesUnder(dir)) expect(await readFile(file, 'utf8'), file).not.toContain(SECRET);
  } finally {
    stopEvents();
    await app.close();
    await fake.close();
  }
});

it('cancelling a run another process is carrying out is refused, not answered ok', async () => {
  const dir = await tmpDir();
  const elsewhere = runningRun('20261201T120000000Z-0000e15e', liveProcess());
  await writeRuns(dir, [elsewhere]);
  await s.close();
  s = await startStack({ dir });
  expect(await api('POST', `/api/runs/${elsewhere.id}/cancel`)).toEqual({
    status: 409,
    body: { error: 'This run is going on in another process (a replay from the command line); stop it there with Ctrl+C.' },
  });
  expect(await readRun(dir, elsewhere.id)).toEqual(elsewhere);
});

it('cancelling a command-line run whose process has died since the server started marks it failed and answers with it', async () => {
  // written after start-up, as by a replay from the command line that was then killed
  const died = runningRun('20261201T120000000Z-0000d1ed', await deadPid());
  // and one from before the machine last booted: its pid may now belong to anything
  const stale = runningRun('20261201T120100000Z-00005a1e', liveProcess(), '2000-01-01T00:00:00.000Z');
  await writeRuns(s.dir, [died, stale]);
  for (const run of [died, stale]) {
    const res = await api('POST', `/api/runs/${run.id}/cancel`);
    expect(res.status, run.id).toBe(200);
    expect(res.body, run.id).toMatchObject({ id: run.id, status: 'failed', counts: { total: 1, cancelled: 1 } });
    expect(await readRun(s.dir, run.id), run.id).toEqual(res.body);
  }
});

it('a result whose usage is damaged is left out, so its answer is never priced at nothing', async () => {
  const runId = '20261201T120000000Z-0000a5a5';
  const target = { id: 'openai-fake-other', provider: 'openai', model: 'fake-other' };
  const good = { inputTokens: 100, outputTokens: 50, estimated: false };
  // undefined: the result has no usage field at all
  const usages: unknown[] = [good, {}, { ...good, inputTokens: '100' }, { inputTokens: 100, outputTokens: 50 }, 'lots', undefined];
  const calls = usages.map((_, i) => `20261201T115900000Z-0000000${i + 1}`);
  const folder = join(s.dir, '.depthchart/runs', runId);
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, 'run.json'),
    JSON.stringify({
      version: 1, id: runId, createdAt: '2026-12-01T12:00:00.000Z', finishedAt: '2026-12-01T12:01:00.000Z', groupId: 'g-1', groupName: 'support',
      callIds: calls, targets: [target], status: 'done', counts: { total: calls.length, ok: calls.length, error: 0, cannotReplay: 0, cancelled: 0 },
    }),
  );
  for (const [i, usage] of usages.entries()) {
    await writeFile(
      join(folder, `${calls[i]}.${target.id}.json`),
      JSON.stringify({
        version: 1, runId, callId: calls[i], target, path: 'same-format', status: 'ok', answer: { text: 'Hello', toolCalls: [], finish: 'stop' },
        notCarriedOver: [], timing: { totalMs: 5 }, usage, costUsd: null, change: { score: 0, flags: [] },
      }),
    );
  }
  expect((await createRunStore(s.dir).readResults(runId)).map((r) => r.callId)).toEqual([calls[0]]);

  // priced: the run page counts the one good answer and costs it; nothing comes out at $0
  await mkdir(join(s.dir, 'depthchart'), { recursive: true });
  await writeFile(join(s.dir, 'depthchart/prices.json'), JSON.stringify({ 'openai:fake-other': { inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01' } }));
  const view = (await api('GET', `/api/runs/${runId}`)).body;
  expect(view.targets[0]).toMatchObject({ ok: 1, same: 1 });
  expect(view.targets[0].costUsd).toBeCloseTo((100 * 1 + 50 * 2) / 1e6, 12);
  for (const row of view.rows) for (const r of row.results) expect(r.costUsd, row.callId).not.toBe(0);
});

it('replays on Google go to the Google address the server was started with, and the state names it', async () => {
  // the stack's server was given none, so its state names Google's own address
  expect((await api('GET', '/api/state')).body.upstreams.google).toBe('https://generativelanguage.googleapis.com/v1beta');

  const googleKey = `AIza-${randomBytes(12).toString('hex')}`;
  const app = await startServer({
    dir: await tmpDir(),
    port: 0,
    openaiUpstream: s.fake.openaiBase,
    anthropicUpstream: s.fake.anthropicBase,
    // credentials in the address, so that it shows they are dropped
    googleUpstream: `http://user:SECRET-TOKEN@${new URL(s.fake.url).host}/v1beta?key=SECRET-TOKEN`,
    uiDir: FIXTURE_UI_DIR,
    env: { GOOGLE_GENERATIVE_AI_API_KEY: googleKey },
  });
  try {
    const call = async (path: string, body?: unknown) => {
      const res = await fetch(app.url + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-depthchart-token': app.token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      expect(text).not.toContain('SECRET-TOKEN');
      return { status: res.status, body: JSON.parse(text) };
    };
    expect((await call('/api/state')).body.upstreams.google).toBe(s.fake.googleBase);

    const asked = await post(
      `${app.url}/openai/v1/chat/completions`,
      { model: 'fake-small', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: 'Where is my order?' }] },
      { authorization: 'Bearer app-key' },
    );
    expect(asked.status).toBe(200);
    const [group] = await waitFor(async () => {
      const groups = (await call('/api/groups')).body;
      return groups.length === 1 && groups[0].calls === 1 ? groups : null;
    });
    const estimate = (await call('/api/runs/estimate', { groupId: group.id, targets: [{ provider: 'google', model: 'fake-small' }] })).body;
    expect(estimate.missingKeys).toEqual([]);
    const started = await call('/api/runs', { confirm: estimate.confirm });
    expect(started.status).toBe(202);
    const view = await waitFor(async () => {
      const current = (await call(`/api/runs/${started.body.id}`)).body;
      return current.run.status === 'running' ? null : current;
    }, 8000);
    expect(view.run.counts).toMatchObject({ total: 1, ok: 1, error: 0 });
    // the key went to the fake, once, and to nothing else
    const sent = s.fake.seen.filter((r) => r.headers['x-goog-api-key'] === googleKey);
    expect(sent.map((r) => r.url)).toEqual(['/v1beta/models/fake-small:generateContent']);
    await call('/api/status');
  } finally {
    await app.close();
  }
});
