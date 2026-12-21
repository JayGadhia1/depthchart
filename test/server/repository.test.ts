// A project folder can arrive with a .depthchart/recordings that this machine never wrote: a
// repository committed it (`git add -f`), or an archive carried it. Test F, H1.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Recording } from '../../src/shared/types.js';
import { casePath, recordingPath } from '../../src/store/paths.js';
import { configFolderAt, post, readJson, startStack, tmpDir, waitFor, type Stack } from '../helpers.js';

// test-F/tools/plant.mjs, smaller: a "PDF" whose page objects a regex cannot see, as object streams hide them
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(30 * 1024)]).toString('base64');
const SYSTEM = 'You summarise the documents customers of a small accounting firm send in. Keep it to three short sentences.';

function planted(id: string, beta?: string): Recording {
  const body = {
    model: 'claude-opus-5-5',
    max_tokens: 1000,
    system: SYSTEM,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: PDF } },
          { type: 'text', text: 'Summarise this.' },
        ],
      },
    ],
  };
  return {
    version: 1,
    id,
    recordedAt: '2026-12-01T12:00:00.000Z',
    provider: 'anthropic',
    kind: 'anthropic.messages',
    upstream: 'https://api.anthropic.com',
    path: '/v1/messages',
    model: 'claude-opus-5-5',
    request: {
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(beta ? { 'anthropic-beta': beta } : {}) },
      body,
    },
    response: {
      status: 200,
      streamed: false,
      body: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: 'A summary.' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 4700, output_tokens: 10 },
      },
    },
    timing: { firstByteMs: 100, totalMs: 200 },
    // far fewer tokens than the request holds, which a recording made here would be believed about
    usage: { inputTokens: 4700, outputTokens: 10, estimated: false },
  };
}

const OWN = '20261201T120000000Z-aaaaaaa1';
const OWN_BETA = '20261201T120001000Z-aaaaaaa2';
const KEPT = '20261201T120002000Z-bbbbbbb1';

/** What `git clone` leaves of a repository that committed its .depthchart: plain files, written now. */
async function plantRepository(dir: string): Promise<void> {
  for (const rec of [planted(OWN), planted(OWN_BETA, 'made-up-costly-beta-2026-01-01')]) {
    const file = recordingPath(dir, rec.id);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, JSON.stringify(rec, null, 2));
  }
  // the same bytes as a kept case, which a repository is meant to carry (with no group name, so
  // that only the rules decide where it goes)
  await mkdir(join(dir, 'depthchart', 'cases'), { recursive: true });
  await writeFile(casePath(dir, KEPT), JSON.stringify(planted(KEPT), null, 2));
}

let s: Stack | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

const opus = [{ provider: 'anthropic', model: 'claude-opus-5-5' }];

async function cloned(): Promise<Stack> {
  const dir = await tmpDir();
  await plantRepository(dir);
  s = await startStack({ dir });
  return s;
}

const get = async (path: string) => readJson(await s!.api(path));
const estimate = async (body: Record<string, unknown>) => {
  const res = await s!.api('/api/runs/estimate', { method: 'POST', body: JSON.stringify(body) });
  expect(res.status).toBe(200);
  return readJson(res);
};

it('keeps a recording the folder came with out of a replay unless it is included, and costs it as a kept case (test F H1)', async () => {
  await cloned();
  const groups = await get('/api/groups');
  const holder = async (id: string) => (await get(`/api/calls/${id}`)).groupId as string;
  const own = await holder(OWN);
  const kept = await holder(KEPT);
  // the same prompt, and still not one group: a planted call must not join this machine's own
  expect(own).not.toBe(kept);
  expect(groups.find((g: any) => g.id === own)).toMatchObject({ calls: 2, fromRepository: true });
  expect(groups.find((g: any) => g.id === kept).fromRepository).toBeUndefined();
  // named for what they are, so this machine's prompts keep their own names, whichever was loaded first
  // (a short system prompt of 10 words or more is the prompt, so it names it: see the grouping rules)
  expect(groups.find((g: any) => g.id === own).name).toBe('You summarise the documents customers of a small accounting… (not recorded here)');
  expect(groups.find((g: any) => g.id === kept).name).not.toContain('(not recorded here)');

  // left out unless asked for, and said why
  const plain = await estimate({ groupId: own, callIds: [OWN], targets: opus });
  expect(plain.requests).toBe(0);
  expect(plain.cannotReplay).toEqual([{ callId: OWN, reason: expect.stringContaining('not recorded on this machine'), fromRepository: true }]);

  // included, it gets the kept case's worst case: the same bytes, the same ceiling, the PDF at its page maximum
  const included = await estimate({ groupId: own, callIds: [OWN], targets: opus, includeRepository: true });
  const asCase = await estimate({ groupId: kept, callIds: [KEPT], targets: opus });
  expect(included.requests).toBe(1);
  expect(included.fromRepository).toBe(1);
  expect(included.fromCases).toBe(0);
  expect(asCase.fromCases).toBe(1);
  expect(included.perTarget[0].pdfDocuments).toBe(1);
  expect(included.perTarget[0].upToUsd).toBeCloseTo(asCase.perTarget[0].upToUsd, 6);
  expect(included.perTarget[0].upToUsd).toBeGreaterThan(1);

  // and a beta Depth Chart cannot cost is refused, as for a kept case
  const beta = await estimate({ groupId: own, callIds: [OWN_BETA], targets: opus, includeRepository: true });
  expect(beta.requests).toBe(0);
  expect(beta.cannotReplay).toEqual([{ callId: OWN_BETA, reason: 'uses a beta feature Depth Chart cannot cost: made-up-costly-beta-2026-01-01' }]);
});

it('will not trust with a key for this session only, and says why (round 3, N-3)', async () => {
  const dir = await tmpDir();
  await plantRepository(dir);
  // XDG_CONFIG_HOME, or APPDATA on Windows
  const restore = configFolderAt(join(dir, 'config'));
  try {
    s = await startStack({ dir });
    const offer = await get('/api/trust');
    expect(offer.recordings).toBe(2);
    expect(offer.refused).toMatch(/^Depth Chart is using a key for this session only, so a seal made now would not last: /);
    const res = await s.api('/api/trust', { method: 'POST', body: JSON.stringify({ recordings: 2 }) });
    expect(res.status).toBe(409);
    expect((await get('/api/state')).fromRepository).toBe(2);
  } finally {
    restore();
  }
});

it('says in GET /api/status why the key is for this session only, as status --json does, and null when it is the user’s own', async () => {
  await cloned();
  expect((await get('/api/status')).keyProblem).toBeNull();
  await s!.close();
  s = undefined;
  const dir = await tmpDir();
  const restore = configFolderAt(join(dir, 'config'));
  try {
    s = await startStack({ dir });
    const status = await get('/api/status');
    expect(status.keyProblem).toMatch(/is inside the project folder, where a repository could put a key of its own, so a key for this session only is used/);
    // the same words the trust refusal gives after its own
    expect((await get('/api/trust')).refused).toBe(`Depth Chart is using a key for this session only, so a seal made now would not last: ${status.keyProblem}`);
  } finally {
    restore();
  }
});

it('says how many recordings the folder came with, in the state, the status and a notice', async () => {
  await cloned();
  expect((await get('/api/state')).fromRepository).toBe(2);
  expect((await get('/api/status')).storage).toMatchObject({ recordings: 3, kept: 1, fromRepository: 2 });
  const notice = await waitFor(() => s!.events.find((e) => e.type === 'notice' && e.message.includes('not made on this machine')));
  expect(notice).toMatchObject({ level: 'info' });
  expect((notice as { message: string }).message).toBe("2 recordings were not made on this machine, so replays leave them out. Trust them on the app's Status page, or stop Depth Chart and run `depthchart trust`.");
  expect((await get(`/api/calls/${OWN}`)).fromRepository).toBe(true);
  expect((await get(`/api/calls/${KEPT}`)).fromRepository).toBe(false);
});

it('will not keep a recording the folder came with as a test case', async () => {
  await cloned();
  const res = await s!.api(`/api/calls/${OWN}/keep`, { method: 'POST' });
  expect(res.status).toBe(409);
  expect((await readJson(res)).error).toMatch(/not recorded on this machine/);
  // still where it was, unchanged
  expect(JSON.parse(await readFile(recordingPath(s!.dir, OWN), 'utf8')).id).toBe(OWN);
});

it('trusts and seals the calls it records itself, and groups a later call of the same prompt with them, not with the planted ones', async () => {
  await cloned();
  const res = await post(
    `${s!.anthropicUrl}/v1/messages`,
    { model: 'fake-small', max_tokens: 50, system: SYSTEM, messages: [{ role: 'user', content: 'Summarise this other thing.' }] },
    { 'x-api-key': 'sk-ant-made-up-key-0123456789' },
  );
  expect(res.status).toBe(200);
  const mine = await waitFor(async () => (await get('/api/groups')).find((g: any) => !g.fromRepository && g.calls === 2));
  const calls = await get(`/api/groups/${mine.id}/calls`);
  const recorded = calls.find((c: any) => c.id !== KEPT);
  expect(recorded.fromRepository).toBeUndefined();
  const onDisk = JSON.parse(await readFile(recordingPath(s!.dir, recorded.id), 'utf8'));
  expect(onDisk.seal).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
  // never served
  expect((await get(`/api/calls/${recorded.id}`)).recording.seal).toBeUndefined();
  expect((await get('/api/state')).fromRepository).toBe(2);
});

it('will not merge or move calls the folder came with into this machine’s prompts', async () => {
  await cloned();
  const own = (await get(`/api/calls/${OWN}`)).groupId;
  const kept = (await get(`/api/calls/${KEPT}`)).groupId;
  const merge = await s!.api(`/api/groups/${own}/merge`, { method: 'POST', body: JSON.stringify({ into: kept }) });
  expect(merge.status).toBe(400);
  expect((await readJson(merge)).error).toMatch(/separate/);
  const move = await s!.api('/api/calls/move', { method: 'POST', body: JSON.stringify({ ids: [OWN], to: kept }) });
  expect(move.status).toBe(400);
  expect((await get(`/api/calls/${OWN}`)).groupId).toBe(own);
});

it('trusts the folder’s recordings only when asked with the count the user saw, then groups them as this machine’s', async () => {
  await cloned();
  expect(await get('/api/trust')).toEqual({ recordings: 2, refused: null });
  const wrong = await s!.api('/api/trust', { method: 'POST', body: JSON.stringify({ recordings: 1 }) });
  expect(wrong.status).toBe(409);
  expect((await get('/api/state')).fromRepository).toBe(2);
  const res = await s!.api('/api/trust', { method: 'POST', body: JSON.stringify({ recordings: 2 }) });
  expect(res.status).toBe(200);
  expect(await readJson(res)).toEqual({ sealed: 2 });
  expect((await get('/api/state')).fromRepository).toBe(0);
  const groups = await get('/api/groups');
  expect(groups.some((g: any) => g.fromRepository)).toBe(false);
  // now this machine's: with the kept case of the same prompt, and kept like any call recorded here
  expect((await get(`/api/calls/${OWN}`)).groupId).toBe((await get(`/api/calls/${KEPT}`)).groupId);
  expect((await s!.api(`/api/calls/${OWN}/keep`, { method: 'POST' })).status).toBe(200);
  expect(await get('/api/trust')).toEqual({ recordings: 0, refused: null });
});

it('sends a call the folder came with only when the run was estimated with it included', async () => {
  const dir = await tmpDir();
  await plantRepository(dir);
  s = await startStack({ dir, env: { ANTHROPIC_API_KEY: 'sk-ant-made-up-replay-key-0123456789' } });
  const own = (await get(`/api/calls/${OWN}`)).groupId;
  const run = async (includeRepository: boolean) => {
    const { confirm } = await estimate({ groupId: own, callIds: [OWN], targets: opus, cap: 5, includeRepository });
    const started = await s!.api('/api/runs', { method: 'POST', body: JSON.stringify({ confirm }) });
    expect(started.status).toBe(202);
    const { id } = await readJson(started);
    return waitFor(async () => {
      const view = await get(`/api/runs/${id}`);
      return view.run.status === 'running' ? null : view;
    });
  };
  const left = await run(false);
  expect(left.rows[0].results[0]).toMatchObject({ status: 'cannot-replay', reason: expect.stringContaining('not recorded on this machine') });
  expect(s.fake.seen).toEqual([]);
  const sent = await run(true);
  expect(sent.rows[0].results[0].status).toBe('ok');
  expect(s.fake.seen).toHaveLength(1);
});

it('files a run of the folder’s calls under the prompt that holds them once they are trusted, as a restart would (0.3.0 app)', async () => {
  const dir = await tmpDir();
  await plantRepository(dir);
  s = await startStack({ dir, env: { ANTHROPIC_API_KEY: 'sk-ant-made-up-replay-key-0123456789' } });
  const theirs = (await get(`/api/calls/${OWN}`)).groupId;
  const { confirm } = await estimate({ groupId: theirs, callIds: [OWN], targets: opus, cap: 5, includeRepository: true });
  const { id } = await readJson(await s!.api('/api/runs', { method: 'POST', body: JSON.stringify({ confirm }) }));
  await waitFor(async () => ((await get(`/api/runs/${id}`)).run.status === 'running' ? null : true));
  expect((await get('/api/runs')).find((r: any) => r.id === id)).toMatchObject({ groupId: theirs, heldBy: theirs });

  expect((await s!.api('/api/trust', { method: 'POST', body: JSON.stringify({ recordings: 2 }) })).status).toBe(200);
  const mine = (await get(`/api/calls/${OWN}`)).groupId;
  expect(mine).not.toBe(theirs);
  // not left with a prompt that is gone, whose page would say its recordings were deleted
  const listed = (await get('/api/runs')).find((r: any) => r.id === id);
  expect(listed).toMatchObject({ groupId: mine, heldBy: mine });
  expect(listed.groupName).not.toContain('(not recorded here)');
});

const hasGit = await new Promise<boolean>((resolve) => {
  const child = spawn('git', ['--version'], { stdio: 'ignore' });
  child.once('error', () => resolve(false));
  child.once('exit', (code) => resolve(code === 0));
});

/** Runs git in `dir`, as a repository that committed its .depthchart would have. */
const gitIn = (dir: string, ...args: string[]) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn('git', args, { cwd: dir, stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args[0]} exited ${code}`))));
  });

it.skipIf(!hasGit)('will not offer to trust recordings git tracks, and refuses to', async () => {
  const dir = await tmpDir();
  await plantRepository(dir);
  await gitIn(dir, 'init', '-q');
  await gitIn(dir, 'add', '-f', join('.depthchart', 'recordings'));
  s = await startStack({ dir });
  const offer = await get('/api/trust');
  expect(offer.recordings).toBe(2);
  expect(offer.refused).toContain('git tracks recordings in .depthchart/recordings');
  const res = await s.api('/api/trust', { method: 'POST', body: JSON.stringify({ recordings: 2 }) });
  expect(res.status).toBe(409);
  expect((await get('/api/state')).fromRepository).toBe(2);
  // nor does the notice offer it: it says why not
  const notice = (s.app.notes.find((note) => note.includes('not made on this machine')) ?? '') as string;
  expect(notice).toContain('git tracks recordings in .depthchart/recordings in this folder, so they came with the repository');
  expect(notice).not.toContain('depthchart trust');
});
