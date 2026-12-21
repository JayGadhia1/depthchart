import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CATCH_ALL_NAME } from '../../src/group/grouper.js';
import { casePath } from '../../src/store/paths.js';
import { startServer } from '../../src/server/server.js';
import type { ServerEvent } from '../../src/shared/types.js';
import {
  closedPort,
  collectEvents,
  FIXTURE_UI_DIR,
  post,
  readJson,
  startStack,
  tmpDir,
  waitFor,
  type Stack,
} from '../helpers.js';

const LONG =
  'You are a support assistant for Acme Corp. Read the customer ticket carefully and write a short, friendly summary that a busy agent can scan quickly.';
const LONG2 =
  'Extract every invoice field from the document below and return strict JSON with keys vendor, total, currency and due date. Never invent values that are missing.';

let s: Stack;
beforeEach(async () => {
  s = await startStack();
});
afterEach(async () => {
  await s.close();
});

const call = (model = 'fake-small', user = 'Hello there', system?: string) =>
  post(
    `${s.openaiUrl}/chat/completions`,
    { model, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: user }] },
    { authorization: 'Bearer k' },
  );
const get = async (path: string) => readJson(await s.api(path));
const send = (method: string, path: string, body?: unknown) =>
  s.api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
/** Waits until the app has recorded `count` calls, then returns the groups. */
const groupsWhen = (count: number) =>
  waitFor(async () => {
    const groups = await get('/api/groups');
    return groups.reduce((n: number, g: any) => n + g.calls, 0) === count ? groups : null;
  });

it('reports state with the base URLs to use', async () => {
  expect(await get('/api/state')).toMatchObject({
    recording: true,
    dir: s.dir,
    port: s.app.port,
    baseUrls: {
      openai: `http://127.0.0.1:${s.app.port}/openai/v1`,
      anthropic: `http://127.0.0.1:${s.app.port}/anthropic`,
    },
    upstreams: { openai: s.fake.openaiBase, anthropic: s.fake.anthropicBase },
    calls: 0,
    bytes: 0,
  });
});

it('lists groups and calls after proxied calls, and streams a call event', async () => {
  await call();
  await call('fake-small', 'Hello there again');
  const groups = await groupsWhen(2);
  expect(groups).toHaveLength(1);
  expect(groups[0].name).toBe(CATCH_ALL_NAME);
  const calls = await get(`/api/groups/${groups[0].id}/calls`);
  expect(calls).toHaveLength(2);
  expect(calls[0].preview).toBe('Hello there again');
  const detail = await get(`/api/calls/${calls[0].id}`);
  expect(detail.recording.response.status).toBe(200);
  expect(detail).toMatchObject({ groupId: groups[0].id, kept: false });
  expect(s.events.filter((e) => e.type === 'call')).toHaveLength(2);
  const state = await get('/api/state');
  expect(state.calls).toBe(2);
  expect(state.bytes).toBeGreaterThan(0);
});

it('pause stops recording and resume restarts it', async () => {
  expect(await readJson(await send('POST', '/api/recording', { on: false }))).toMatchObject({ recording: false });
  await call();
  expect(await readJson(await send('POST', '/api/recording', { on: true }))).toMatchObject({ recording: true });
  await call();
  await waitFor(async () => (await get('/api/state')).calls === 1);
  expect(s.events.filter((e) => e.type === 'state')).toHaveLength(2);
});

it('keep moves the call into depthchart/cases and delete-all leaves it', async () => {
  await call();
  await call('fake-small', 'Hello there again');
  const [g] = await groupsWhen(2);
  const calls = await get(`/api/groups/${g.id}/calls`);
  expect((await send('POST', `/api/calls/${calls[0].id}/keep`)).status).toBe(200);
  expect(existsSync(casePath(s.dir, calls[0].id))).toBe(true);
  expect(JSON.parse(await readFile(casePath(s.dir, calls[0].id), 'utf8')).group).toBe(g.name);
  expect(await readJson(await send('DELETE', '/api/calls'))).toEqual({ deleted: 1 });
  expect((await get('/api/groups'))[0]).toMatchObject({ calls: 1, kept: 1 });
  expect((await get(`/api/calls/${calls[0].id}`)).kept).toBe(true);
  expect((await s.api(`/api/calls/${calls[1].id}`)).status).toBe(404);
});

it('deleting one group leaves the others', async () => {
  await call('fake-small', 'q1', LONG);
  await call('fake-small', 'q2', LONG2);
  const groups = await groupsWhen(2);
  expect(groups).toHaveLength(2);
  expect(await readJson(await send('DELETE', `/api/groups/${groups[0].id}/calls`))).toEqual({ deleted: 1 });
  const left = await get('/api/groups');
  expect(left.map((g: any) => g.id)).toEqual([groups[1].id]);
});

it('rename changes the group and the kept case file', async () => {
  await call();
  const [g] = await groupsWhen(1);
  const [c] = await get(`/api/groups/${g.id}/calls`);
  await send('POST', `/api/calls/${c.id}/keep`);
  const res = await send('PATCH', `/api/groups/${g.id}`, { name: 'greeting' });
  expect(res.status).toBe(200);
  expect(await readJson(res)).toMatchObject({ id: g.id, name: 'greeting' });
  expect(JSON.parse(await readFile(casePath(s.dir, c.id), 'utf8')).group).toBe('greeting');
  expect((await send('PATCH', `/api/groups/${g.id}`, { name: '   ' })).status).toBe(400);
  expect((await send('PATCH', '/api/groups/g-nope', { name: 'x' })).status).toBe(404);
});

it('keeps a prompt’s compare choice, says what each choice gives, and refuses one it does not know', async () => {
  await call('fake-small', 'q1', LONG);
  const [g] = await groupsWhen(1);
  // no replay yet: every choice counts nothing, and the usual rule compares the whole text
  expect(await get(`/api/groups/${g.id}/compare`)).toMatchObject({
    chosen: null,
    mode: 'whole',
    choices: [
      { mode: 'whole', available: true, same: 0, total: 0 },
      { mode: 'first-line', available: true, same: 0, total: 0 },
      { mode: 'json', available: false },
      { mode: 'tools', available: false },
    ],
  });
  const events: ServerEvent[] = [];
  const stop = await collectEvents(s.app, events);
  const res = await send('PUT', `/api/groups/${g.id}/compare`, { mode: 'first-line' });
  expect(res.status).toBe(200);
  expect(await readJson(res)).toMatchObject({ chosen: 'first-line', mode: 'first-line' });
  expect((await get('/api/groups'))[0]).toMatchObject({ id: g.id, compare: 'first-line' });
  // the pages that show its verdicts fetch them again
  await waitFor(() => events.some((e) => e.type === 'groups'));
  stop();
  expect((await send('PUT', `/api/groups/${g.id}/compare`, { mode: 'everything' })).status).toBe(400);
  expect((await send('PUT', `/api/groups/${g.id}/compare`, {})).status).toBe(400);
  expect((await send('PUT', '/api/groups/g-nope/compare', { mode: null })).status).toBe(404);
  expect((await s.api('/api/groups/g-nope/compare')).status).toBe(404);
  expect(await readJson(await send('PUT', `/api/groups/${g.id}/compare`, { mode: null }))).toMatchObject({ chosen: null, mode: 'whole' });
  expect((await get('/api/groups'))[0]).not.toHaveProperty('compare');
});

it('lists the models with a price, from the bundled table and the project’s prices.json, each with its source', async () => {
  const { models } = await get('/api/models');
  expect(models).toContainEqual({
    provider: 'anthropic', model: 'claude-haiku-5-5', inputPerMTok: 0.1, outputPerMTok: 0.5, source: 'bundled', asOf: '2026-12-17', priceCheck: null,
  });
  expect(models.every((m: any) => m.source === 'bundled')).toBe(true);
  await mkdir(join(s.dir, 'depthchart'), { recursive: true });
  await writeFile(
    join(s.dir, 'depthchart', 'prices.json'),
    JSON.stringify({
      'openai:gpt-own': { inputPerMTok: 1, outputPerMTok: 4, asOf: '2026-12-01' },
      'anthropic:claude-haiku-5-5': { inputPerMTok: 0.01, outputPerMTok: 0.05, asOf: '2026-12-02' },
    }),
  );
  const after = (await get('/api/models')).models;
  expect(after).toContainEqual({ provider: 'openai', model: 'gpt-own', inputPerMTok: 1, outputPerMTok: 4, source: 'override', asOf: '2026-12-01', priceCheck: 'unchecked' });
  // the project's price stands in for the bundled one, as the estimate takes it, and says it is lower
  expect(after.filter((m: any) => m.model === 'claude-haiku-5-5')).toEqual([
    { provider: 'anthropic', model: 'claude-haiku-5-5', inputPerMTok: 0.01, outputPerMTok: 0.05, source: 'override', asOf: '2026-12-02', priceCheck: 'lower' },
  ]);
});

it('merge and move regroup calls', async () => {
  await call('fake-small', 'q1', LONG);
  await call('fake-small', 'q2', LONG2);
  await call('fake-small', 'q3', LONG2);
  const groups = await groupsWhen(3);
  const small = groups.find((g: any) => g.calls === 1);
  const big = groups.find((g: any) => g.calls === 2);
  const [one] = await get(`/api/groups/${big.id}/calls`);
  expect(await readJson(await send('POST', '/api/calls/move', { ids: [one.id], to: small.id }))).toEqual({ ok: true });
  expect((await get(`/api/groups/${small.id}/calls`)).map((c: any) => c.id)).toContain(one.id);
  expect(await readJson(await send('POST', `/api/groups/${big.id}/merge`, { into: small.id }))).toEqual({ ok: true });
  expect(await get('/api/groups')).toHaveLength(1);
  expect((await send('POST', `/api/groups/${small.id}/merge`, { into: 'g-nope' })).status).toBe(404);
  expect((await send('POST', '/api/calls/move', { ids: 'nope', to: small.id })).status).toBe(400);
});

it('only /api/calls/move moves calls, and only calls that exist', async () => {
  await call('fake-small', 'q1', LONG);
  await call('fake-small', 'q2', LONG2);
  const groups = await groupsWhen(2);
  const [from, to] = groups;
  const [one] = await get(`/api/groups/${from.id}/calls`);
  const idsIn = async (id: string) => (await get(`/api/groups/${id}/calls`)).map((c: any) => c.id);
  for (const path of ['/api/calls/anything', `/api/calls/${one.id}`, '/api/calls/movex', '/api/calls/move/x']) {
    expect((await send('POST', path, { ids: [one.id], to: to.id })).status, path).toBe(404);
  }
  expect(await idsIn(from.id)).toEqual([one.id]);
  const missing = await send('POST', '/api/calls/move', { ids: [one.id, '20261128T203015123Z-00000000'], to: to.id });
  expect(missing.status).toBe(404);
  expect(await idsIn(from.id)).toEqual([one.id]);
});

it('groups survive a restart', async () => {
  await call('fake-small', 'q1', LONG);
  const [g] = await groupsWhen(1);
  await send('PATCH', `/api/groups/${g.id}`, { name: 'kept-name' });
  const dir = s.dir;
  await s.close();
  s = await startStack({ dir });
  expect(await get('/api/groups')).toMatchObject([{ id: g.id, name: 'kept-name', calls: 1 }]);
});

it('answers errors as JSON', async () => {
  const missing = await s.api('/api/nope');
  expect(missing.status).toBe(404);
  expect(await readJson(missing)).toHaveProperty('error');
  expect((await s.api('/api/calls/20261128T203015123Z-00000000')).status).toBe(404);
  expect((await s.api('/api/calls/..%2F..%2Fetc')).status).toBe(404);
  expect((await s.api('/api/calls/%E0%A4%A')).status).toBe(404);
  expect((await s.api('/api/groups/g-nope/calls')).status).toBe(404);
  expect((await s.api('/api/recording', { method: 'POST', body: '{' })).status).toBe(400);
  expect((await send('POST', '/api/recording', { on: 'yes' })).status).toBe(400);
  expect((await send('POST', '/api/calls/20261128T203015123Z-00000000/keep')).status).toBe(404);
  expect((await s.api('/api/recording', { method: 'POST', body: JSON.stringify({ on: true, pad: 'x'.repeat(1_100_000) }) })).status).toBe(413);
});

it.skipIf(process.platform === 'win32')('a recording failure never changes what the app receives', async () => {
  await chmod(join(s.dir, '.depthchart'), 0o500);
  try {
    const res = await call();
    expect(res.status).toBe(200);
    expect((await readJson(res)).choices[0].message.content).toBe('Fake answer from fake-small to: Hello there');
    await waitFor(() => s.events.find((e) => e.type === 'notice' && e.level === 'error'));
  } finally {
    await chmod(join(s.dir, '.depthchart'), 0o700);
  }
});

it('streams through the whole app unchanged', async () => {
  const body = { model: 'fake-small', stream: true, messages: [{ role: 'user', content: 'Hello there' }] };
  const direct = await (await post(`${s.fake.openaiBase}/chat/completions`, body, { authorization: 'Bearer k' })).text();
  const via = await (await post(`${s.openaiUrl}/chat/completions`, body, { authorization: 'Bearer k' })).text();
  expect(via).toBe(direct);
  const [g] = await groupsWhen(1);
  const [c] = await get(`/api/groups/${g.id}/calls`);
  expect(c).toMatchObject({ streamed: true, usage: { estimated: true } });
});

it('reports damaged files found at startup as notices', async () => {
  const dir = await tmpDir();
  const day = join(dir, '.depthchart/recordings/2026-11-28');
  await mkdir(day, { recursive: true });
  await writeFile(join(day, '20261128T203015124Z-00000000.json'), '{"version":1,"id":');
  const other = await startStack({ dir });
  try {
    const notice: any = await waitFor(() => other.events.find((e) => e.type === 'notice'));
    expect(notice.level).toBe('error');
    expect(notice.message).toMatch(/^Skipped a damaged file: .*20261128T203015124Z-00000000\.json \(not valid JSON\)$/);
  } finally {
    await other.close();
  }
});

it('holds at most 50 notices while no UI is connected', async () => {
  const port = await closedPort();
  const app = await startServer({
    dir: await tmpDir(),
    port: 0,
    openaiUpstream: `http://127.0.0.1:${port}/v1`,
    anthropicUpstream: `http://127.0.0.1:${port}`,
    uiDir: FIXTURE_UI_DIR,
  });
  try {
    for (let i = 0; i < 60; i += 1) {
      const res = await post(`${app.url}/openai/v1/chat/completions`, { model: 'm', messages: [] }, { authorization: 'Bearer k' });
      expect(res.status).toBe(502);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    const events: ServerEvent[] = [];
    const stop = await collectEvents(app, events);
    await waitFor(() => events.length >= 50);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toHaveLength(50);
    stop();
  } finally {
    await app.close();
  }
});

it('starts despite a hand-edited case and a damaged groups file, and reports both', async () => {
  const dir = await tmpDir();
  await mkdir(join(dir, 'depthchart/cases'), { recursive: true });
  await mkdir(join(dir, '.depthchart'), { recursive: true });
  const id = '20261128T203015124Z-00000000';
  await writeFile(
    join(dir, 'depthchart/cases', `${id}.json`),
    JSON.stringify({
      version: 1, id, recordedAt: '2026-11-28T20:30:15.124Z', provider: 'openai', kind: 'openai.chat',
      upstream: 'http://x', path: '/chat/completions', model: 'm', request: { headers: {}, body: {} },
      response: { status: 200, streamed: false, body: {} }, timing: { firstByteMs: 1, totalMs: 2 }, usage: null,
      group: 12345,
    }),
  );
  await writeFile(join(dir, '.depthchart/groups.json'), '{"version":1,"groups":[{"id":"g-1","na');
  const other = await startStack({ dir });
  try {
    await waitFor(() => other.events.filter((e) => e.type === 'notice').length >= 2);
    const messages = other.events.flatMap((e) => (e.type === 'notice' ? [e.message] : []));
    expect(messages.some((m) => /^Skipped a damaged file: .*20261128T203015124Z-00000000\.json/.test(m))).toBe(true);
    expect(messages.some((m) => /groups\.json was damaged/.test(m))).toBe(true);
    expect((await other.api('/api/groups')).status).toBe(200);
  } finally {
    await other.close();
  }
});

it('deleting recordings leaves none of their text in the project', async () => {
  await call('fake-small', 'Translate to French: Mrs Okonkwo-Hartley has a heart condition');
  await call('fake-small', 'Translate to French: Mrs Okonkwo-Hartley called again');
  await groupsWhen(2);
  expect(await readJson(await send('DELETE', '/api/calls'))).toEqual({ deleted: 2 });
  expect(await get('/api/groups')).toEqual([]);
  const left = await readFile(join(s.dir, '.depthchart/groups.json'), 'utf8');
  expect(left).not.toContain('Okonkwo');
});

it('closing waits for recordings that are still being written', async () => {
  // What Ctrl+C does: every call below has been answered, but its file may not be on disk yet.
  const big = 'lorem ipsum dolor sit amet '.repeat(20_000); // about half a megabyte per request
  const answers = await Promise.all(Array.from({ length: 25 }, (_, i) => call('fake-small', `${i} ${big}`, LONG)));
  expect(answers.every((res) => res.status === 200)).toBe(true);
  await Promise.all(answers.map((res) => res.arrayBuffer()));
  await s.app.close();
  const days = await readdir(join(s.dir, '.depthchart/recordings'));
  const files = (await Promise.all(days.map((day) => readdir(join(s.dir, '.depthchart/recordings', day))))).flat();
  expect(files.filter((name) => name.endsWith('.json'))).toHaveLength(25);
  expect(files.filter((name) => name.includes('.tmp-'))).toEqual([]);
});
