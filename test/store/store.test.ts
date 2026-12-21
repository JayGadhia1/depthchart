import { existsSync } from 'node:fs';
import fsPromises, { mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Recording } from '../../src/shared/types.js';
import { casePath, InvalidIdError, isValidId, newRecordingId, recordingPath } from '../../src/store/paths.js';
import { DATA_FILE_BYTES } from '../../src/store/safeRead.js';
import { createSealer, sealerFor } from '../../src/store/seal.js';
import { createStore, isRecording, keptDigest, READ_BUDGET_BYTES, TooLargeToStoreError, type GroupsFile, type Store } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

const rec = (over: Partial<Recording> = {}): Recording => ({
  version: 1,
  id: newRecordingId(new Date('2026-11-28T20:30:15.123Z')),
  recordedAt: '2026-11-28T20:30:15.123Z',
  provider: 'openai',
  kind: 'openai.chat',
  upstream: 'https://api.openai.com/v1',
  path: '/chat/completions',
  model: 'm',
  request: { headers: {}, body: { model: 'm', messages: [] } },
  response: { status: 200, streamed: false, body: {} },
  timing: { firstByteMs: 5, totalMs: 9 },
  usage: null,
  ...over,
});

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await tmpDir();
  store = createStore(dir);
  await store.init();
});

it('makes ids that are valid, sortable and dated', () => {
  const id = newRecordingId(new Date('2026-11-28T20:30:15.123Z'));
  expect(id).toMatch(/^20261128T203015123Z-[0-9a-f]{8}$/);
  expect(isValidId(id)).toBe(true);
  expect(recordingPath('/p', id)).toBe(join('/p', '.depthchart', 'recordings', '2026-11-28', `${id}.json`));
  expect(casePath('/p', id)).toBe(join('/p', 'depthchart', 'cases', `${id}.json`));
  expect(newRecordingId(new Date('2026-11-28T20:30:15.124Z')) > id).toBe(true);
});

it('rejects ids that could escape the folders', async () => {
  for (const bad of ['../../etc/passwd', '20261128T203015123Z-a1b2c3d4/../x', '', 'a'.repeat(300)]) {
    expect(isValidId(bad)).toBe(false);
    await expect(store.readCall(bad)).rejects.toThrow(InvalidIdError);
    await expect(store.keep(bad, 'g')).rejects.toThrow(InvalidIdError);
    await expect(store.setCaseGroup(bad, 'g')).rejects.toThrow(InvalidIdError);
    await expect(store.deleteRecordings([bad])).rejects.toThrow(InvalidIdError);
    expect(() => recordingPath(dir, bad)).toThrow(InvalidIdError);
    expect(() => casePath(dir, bad)).toThrow(InvalidIdError);
  }
  await expect(store.saveRecording(rec({ id: '../x' }))).rejects.toThrow(InvalidIdError);
});

it('does not write a recording too large to be read back', async () => {
  const big = rec({ response: { status: 200, streamed: false, body: { text: 'x'.repeat(DATA_FILE_BYTES) } } });
  await expect(store.saveRecording(big)).rejects.toThrow(TooLargeToStoreError);
  expect(existsSync(recordingPath(dir, big.id))).toBe(false);
  // just under the limit is written, and read back
  const fits = rec({ response: { status: 200, streamed: false, body: { text: 'x'.repeat(DATA_FILE_BYTES - 2000) } } });
  await store.saveRecording(fits);
  expect((await store.readCall(fits.id))?.recording).toEqual(fits);
});

it('keeps the size on disk as a running total: after the first count, no recording is looked at again', async () => {
  const day = Date.UTC(2026, 10, 28);
  const recs = Array.from({ length: 5 }, (_, i) => rec({ id: newRecordingId(new Date(day + i * 1000)) }));
  for (const r of recs) await store.saveRecording(r);
  const counted = async () => createStore(dir).sizeBytes();
  expect(await store.sizeBytes()).toBe(await counted());

  const lstat = vi.spyOn(fsPromises, 'lstat');
  const stat = vi.spyOn(fsPromises, 'stat');
  try {
    expect(await store.sizeBytes()).toBe(await counted());
    lstat.mockClear();
    stat.mockClear();
    await store.sizeBytes();
    await store.sizeBytes();
    const looked = [...lstat.mock.calls, ...stat.mock.calls].map(([file]) => String(file));
    expect(looked.filter((file) => file.endsWith('.json'))).toEqual([]);
  } finally {
    lstat.mockRestore();
    stat.mockRestore();
  }

  // every change this store makes moves the total
  const more = rec({ id: newRecordingId(new Date(day + 10_000)) });
  await store.saveRecording(more);
  expect(await store.sizeBytes()).toBe(await counted());
  await store.keep(recs[0].id, 'a group with a long name');
  expect(await store.sizeBytes()).toBe(await counted());
  await store.setCaseGroup(recs[0].id, 'short');
  expect(await store.sizeBytes()).toBe(await counted());
  await store.deleteRecordings([recs[1].id, recs[2].id]);
  expect(await store.sizeBytes()).toBe(await counted());
});

it('init writes a .gitignore that ignores everything and creates no cases folder', async () => {
  expect(await readFile(join(dir, '.depthchart/.gitignore'), 'utf8')).toBe('*\n');
  expect(existsSync(join(dir, 'depthchart'))).toBe(false);
});

it('saves and reads back a recording', async () => {
  const r = rec();
  await store.saveRecording(r);
  expect(await store.readCall(r.id)).toEqual({ recording: r, kept: false, keptHere: false });
  expect(await store.readCall(newRecordingId(new Date('2026-11-28T20:30:16.000Z')))).toBeNull();
});

it('loads every call sorted by id, from both folders', async () => {
  const a = rec({ id: newRecordingId(new Date('2026-11-28T20:30:00.000Z')) });
  const b = rec({ id: newRecordingId(new Date('2026-11-29T08:00:00.000Z')) });
  const c = rec({ id: newRecordingId(new Date('2026-11-28T21:00:00.000Z')) });
  for (const r of [b, a, c]) await store.saveRecording(r);
  await store.keep(c.id, 'g');
  const { calls, skipped } = await store.loadAll();
  expect(calls.map((x) => [x.recording.id, x.kept])).toEqual([
    [a.id, false],
    [c.id, true],
    [b.id, false],
  ]);
  expect(skipped).toEqual([]);
});

it('skips damaged files and reports them (Review Focus 5)', async () => {
  const good = rec();
  await store.saveRecording(good);
  const day = join(dir, '.depthchart/recordings/2026-11-28');
  await writeFile(join(day, '20261128T203015124Z-00000000.json'), '{"version":1,"id":'); // truncated
  await writeFile(join(day, '20261128T203015125Z-00000000.json'), '{"hello":"world"}'); // wrong shape
  await writeFile(join(day, '20261128T203015126Z-00000000.json.tmp-ab12'), '{'); // interrupted write
  const { calls, skipped } = await store.loadAll();
  expect(calls.map((c) => c.recording.id)).toEqual([good.id]);
  expect(skipped).toHaveLength(2);
  expect(skipped.every((s) => s.file.endsWith('.json') && s.reason.length > 0)).toBe(true);
});

it('skips a file whose name does not match the id inside it', async () => {
  const r = rec();
  const day = join(dir, '.depthchart/recordings/2026-11-28');
  await mkdir(day, { recursive: true });
  await writeFile(join(day, '20261128T203015999Z-ffffffff.json'), JSON.stringify(r));
  const { calls, skipped } = await store.loadAll();
  expect(calls).toEqual([]);
  expect(skipped).toHaveLength(1);
});

it('skips a hand-edited case that is no longer a recording', async () => {
  const r = rec();
  await store.saveRecording(r);
  await store.keep(r.id, 'g');
  await writeFile(casePath(dir, r.id), JSON.stringify({ ...r, response: 'oops' }));
  const { calls, skipped } = await store.loadAll();
  expect(calls).toEqual([]);
  expect(skipped).toHaveLength(1);
});

it('keep moves the file to depthchart/cases and adds the group name', async () => {
  const r = rec();
  await store.saveRecording(r);
  await store.keep(r.id, 'summarize-ticket');
  expect(existsSync(recordingPath(dir, r.id))).toBe(false);
  expect(JSON.parse(await readFile(casePath(dir, r.id), 'utf8')).group).toBe('summarize-ticket');
  expect(await store.readCall(r.id)).toMatchObject({ kept: true });
  await store.keep(r.id, 'another-name'); // already kept: nothing changes
  expect((await store.readCall(r.id))!.recording.group).toBe('summarize-ticket');
});

it('keep notes in .depthchart/kept.json that this machine kept the call, with a digest of what it kept (round 3)', async () => {
  const r = rec();
  await store.saveRecording(r);
  await store.keep(r.id, 'g');
  const ledger = JSON.parse(await readFile(join(dir, '.depthchart', 'kept.json'), 'utf8'));
  // (each entry also carries this machine's seal: see the next test)
  expect(ledger).toEqual({ version: 1, kept: { [r.id]: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/), seal: expect.any(String) } } });
  expect(await store.readCall(r.id)).toMatchObject({ kept: true, keptHere: true });
  // a rename of its prompt is no change to what was kept
  await store.setCaseGroup(r.id, 'renamed');
  expect(await store.readCall(r.id)).toMatchObject({ kept: true, keptHere: true });
  // an edit is: the file is no longer what this machine kept
  const file = JSON.parse(await readFile(casePath(dir, r.id), 'utf8'));
  await writeFile(casePath(dir, r.id), JSON.stringify({ ...file, model: 'edited' }));
  expect(await store.readCall(r.id)).toMatchObject({ kept: true, keptHere: false });
});

// parts 1 and 2 joined: the ledger is in .depthchart, which a repository can commit with `git add -f`
it('seals each entry of .depthchart/kept.json with this machine’s key; an entry a repository wrote vouches for nothing', async () => {
  const r = rec();
  await store.saveRecording(r);
  await store.keep(r.id, 'g');
  const ledgerFile = join(dir, '.depthchart', 'kept.json');
  const ledger = JSON.parse(await readFile(ledgerFile, 'utf8'));
  expect(ledger).toEqual({ version: 1, kept: { [r.id]: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/), seal: expect.stringMatching(/^hmac-sha256:[0-9a-f]{64}$/) } } });
  expect(await store.readCall(r.id)).toMatchObject({ kept: true, keptHere: true });
  const { sha256, seal } = ledger.kept[r.id];

  // a repository's case, with the right digest in a ledger it committed too: no seal, another key's, or another id's
  const planted = rec({ id: newRecordingId(new Date('2026-11-28T20:31:00.000Z')) });
  await writeFile(casePath(dir, planted.id), JSON.stringify({ ...planted, group: 'g' }, null, 2));
  const digest = keptDigest({ ...planted, group: 'g' });
  const other = createSealer(join(await tmpDir(), 'another-machine'));
  for (const entry of [{ sha256: digest }, { sha256: digest, seal: other.sealKept(planted.id, digest) }, { sha256: digest, seal }]) {
    await writeFile(ledgerFile, JSON.stringify({ version: 1, kept: { [r.id]: { sha256, seal }, [planted.id]: entry } }));
    expect(await store.readCall(planted.id)).toMatchObject({ kept: true, keptHere: false });
    // this machine's own entry still stands
    expect(await store.readCall(r.id)).toMatchObject({ kept: true, keptHere: true });
  }
  // a seal moved to another digest, as an edit of the case would need, does not pass either
  await writeFile(ledgerFile, JSON.stringify({ version: 1, kept: { [r.id]: { sha256: digest, seal } } }));
  expect(await store.readCall(r.id)).toMatchObject({ kept: true, keptHere: false });
});

it('never vouches for a kept case with a key for this session only', async () => {
  const project = await tmpDir();
  const was = process.env.XDG_CONFIG_HOME;
  // a config folder inside the project: a repository could hold a key of its own there
  process.env.XDG_CONFIG_HOME = join(project, 'config');
  try {
    const sealer = sealerFor(project);
    expect(sealer.problem()).not.toBeNull();
    const session = createStore(project, { sealer });
    await session.init();
    const r = rec();
    await session.saveRecording(r);
    await session.keep(r.id, 'g');
    expect(await session.readCall(r.id)).toMatchObject({ kept: true, keptHere: false });
  } finally {
    process.env.XDG_CONFIG_HOME = was;
  }
});

it('a kept case this machine did not keep, as a repository brings it, is not kept here; a recording is neither', async () => {
  const planted = rec();
  await mkdir(join(dir, 'depthchart', 'cases'), { recursive: true });
  await writeFile(casePath(dir, planted.id), JSON.stringify({ ...planted, group: 'g' }));
  expect(await store.readCall(planted.id)).toMatchObject({ kept: true, keptHere: false });
  const own = rec({ id: newRecordingId(new Date('2026-11-28T20:31:00.000Z')) });
  await store.saveRecording(own);
  expect(await store.readCall(own.id)).toMatchObject({ kept: false, keptHere: false });
});

it('keep fails for a call that does not exist', async () => {
  await expect(store.keep(newRecordingId(new Date()), 'g')).rejects.toThrow(/not found/);
});

it('never deletes kept cases', async () => {
  const a = rec();
  const b = rec({ id: newRecordingId(new Date('2026-11-28T20:31:00.000Z')) });
  await store.saveRecording(a);
  await store.saveRecording(b);
  await store.keep(a.id, 'g');
  expect(await store.deleteRecordings([a.id, b.id])).toBe(1);
  expect((await store.loadAll()).calls.map((c) => c.recording.id)).toEqual([a.id]);
  expect(await store.deleteRecordings([b.id])).toBe(0); // already gone
});

it('setCaseGroup rewrites the group of a kept case', async () => {
  const r = rec();
  await store.saveRecording(r);
  await store.keep(r.id, 'old');
  await store.setCaseGroup(r.id, 'new');
  expect((await store.readCall(r.id))!.recording.group).toBe('new');
});

it('groups file defaults to empty and round-trips', async () => {
  expect(await store.readGroupsFile()).toEqual({ version: 1, groups: [], moved: {}, merged: {} });
  const file: GroupsFile = {
    version: 1,
    groups: [{ id: 'g-1', name: 'n', type: 'named' }],
    moved: { x: 'g-1' },
    merged: {},
  };
  await store.writeGroupsFile(file);
  expect(await store.readGroupsFile()).toEqual(file);
  await writeFile(join(dir, '.depthchart/groups.json'), '{broken');
  expect(await store.readGroupsFile()).toEqual({ version: 1, groups: [], moved: {}, merged: {} });
});

it('leaves no partial file when a write is interrupted', async () => {
  const spy = vi.spyOn(fsPromises, 'rename').mockRejectedValueOnce(new Error('disk full'));
  const r = rec();
  await expect(store.saveRecording(r)).rejects.toThrow('disk full');
  expect(existsSync(recordingPath(dir, r.id))).toBe(false);
  expect(await readdir(join(dir, '.depthchart/recordings/2026-11-28'))).toEqual([]);
  spy.mockRestore();
});

it('reports the bytes it holds', async () => {
  expect(await store.sizeBytes()).toBe(0);
  const r = rec();
  await store.saveRecording(r);
  const size = (await readFile(recordingPath(dir, r.id))).length;
  expect(await store.sizeBytes()).toBe(size);
});

it('counts the bytes of what it can read, and skips a file it cannot', async () => {
  const r = rec();
  await store.saveRecording(r);
  const size = (await readFile(recordingPath(dir, r.id))).length;
  // a cloned repository can hold a link to itself: stat fails with ELOOP
  await mkdir(join(dir, 'depthchart', 'cases'), { recursive: true });
  await symlink('loop.json', join(dir, 'depthchart', 'cases', 'loop.json'));
  expect(await store.sizeBytes()).toBe(size);
});

it('recognises a recording by shape', () => {
  expect(isRecording(rec())).toBe(true);
  expect(isRecording({ ...rec(), version: 2 })).toBe(false);
  expect(isRecording({ ...rec(), kind: 'other' })).toBe(false);
  expect(isRecording({ ...rec(), response: { status: '200' } })).toBe(false);
  expect(isRecording(null)).toBe(false);
});

it('does not accept a recording whose fields have the wrong types', () => {
  const good = rec();
  for (const bad of [
    { ...good, group: 12345 },
    { ...good, promptName: ['x'] },
    { ...good, note: 7 },
    { ...good, recordedAt: undefined },
    { ...good, timing: undefined },
    { ...good, timing: { totalMs: 'fast' } },
    { ...good, usage: 'lots' },
    { ...good, usage: { inputTokens: '1', outputTokens: 2, estimated: false } },
    { ...good, model: 5 },
    { ...good, request: { headers: 'x', body: {} } },
    { ...good, response: { status: 200, streamed: 'yes', body: {} } },
    { ...good, upstream: null },
  ]) {
    expect(isRecording(bad), JSON.stringify(bad).slice(0, 80)).toBe(false);
  }
  expect(isRecording({ ...good, group: 'g', promptName: 'p', note: 'n', usage: { inputTokens: 1, outputTokens: 2, estimated: true } })).toBe(true);
});

it('skips a hand-edited case whose group is not text', async () => {
  const r = rec();
  await store.saveRecording(r);
  await store.keep(r.id, 'g');
  await writeFile(casePath(dir, r.id), JSON.stringify({ ...r, group: 12345 }));
  const { calls, skipped } = await store.loadAll();
  expect(calls).toEqual([]);
  expect(skipped).toHaveLength(1);
});

it('sets a damaged groups file aside instead of silently replacing it', async () => {
  expect(await store.repairGroupsFile()).toBeNull(); // no file: nothing to repair
  await store.writeGroupsFile({ version: 1, groups: [], moved: {}, merged: {} });
  expect(await store.repairGroupsFile()).toBeNull(); // a good file is left alone
  await writeFile(join(dir, '.depthchart/groups.json'), '{"version":1,"groups":[{"id":"g-1","na');
  const message = await store.repairGroupsFile();
  expect(message).toMatch(/groups\.json was damaged .* set aside as groups\.json\.damaged-\d+/);
  const names = await readdir(join(dir, '.depthchart'));
  expect(names).not.toContain('groups.json');
  expect(names.some((n) => /^groups\.json\.damaged-\d+$/.test(n))).toBe(true);
});

it.skipIf(process.platform === 'win32')('will not write through a .depthchart that is a symbolic link', async () => {
  const project = await tmpDir();
  const outside = await tmpDir();
  await writeFile(join(outside, '.gitignore'), 'node_modules\n');
  await symlink(outside, join(project, '.depthchart'));
  await expect(createStore(project).init()).rejects.toThrow(/\.depthchart is a symbolic link/);
  expect(await readFile(join(outside, '.gitignore'), 'utf8')).toBe('node_modules\n');
});

it.skipIf(process.platform === 'win32')('will not save a recording through a .depthchart or a recordings folder made a link after the start (review L-5)', async () => {
  for (const link of ['.depthchart', '.depthchart/recordings']) {
    const project = await tmpDir();
    const s = createStore(project);
    await s.init();
    const outside = await tmpDir();
    await rm(join(project, link), { recursive: true, force: true });
    await symlink(outside, join(project, link));
    await expect(s.saveRecording(rec()), link).rejects.toThrow(/is a symbolic link/);
    expect(await readdir(outside), link).toEqual([]);
  }
});

it.skipIf(process.platform === 'win32')('will not keep into, or load from, a cases folder that is a symbolic link', async () => {
  const outside = await tmpDir();
  const r = rec();
  await store.saveRecording(r);
  for (const link of ['depthchart', 'depthchart/cases']) {
    await rm(join(dir, 'depthchart'), { recursive: true, force: true });
    if (link === 'depthchart/cases') await mkdir(join(dir, 'depthchart'));
    await symlink(outside, join(dir, link));
    await expect(store.keep(r.id, 'g'), link).rejects.toThrow(/symbolic link/);
    expect(await readdir(outside), link).toEqual([]);
    expect(existsSync(recordingPath(dir, r.id)), link).toBe(true);
  }
  // a planted file behind the link is not loaded either
  await writeFile(join(outside, `${r.id}.json`), JSON.stringify({ ...r, group: 'planted' }));
  const { calls, skipped } = await store.loadAll();
  expect(calls.map((c) => c.kept)).toEqual([false]);
  expect(skipped.some((x) => /symbolic link/.test(x.reason))).toBe(true);
});

it('clears out writes that never finished, but not one that may still be in progress', async () => {
  const day = join(dir, '.depthchart/recordings/2026-11-28');
  await mkdir(day, { recursive: true });
  await mkdir(join(dir, 'depthchart/cases'), { recursive: true });
  const old = new Date(Date.now() - 10 * 60_000);
  const stale = [
    join(day, '20261128T203015126Z-00000000.json.tmp-ab12'),
    join(dir, '.depthchart/groups.json.tmp-cd34'),
    join(dir, 'depthchart/cases/20261128T203015126Z-00000000.json.tmp-ef56'),
  ];
  for (const file of stale) {
    await writeFile(file, '{');
    await utimes(file, old, old);
  }
  const fresh = join(day, '20261128T203015127Z-00000000.json.tmp-0099');
  await writeFile(fresh, '{');
  await store.init();
  for (const file of stale) expect(existsSync(file), file).toBe(false);
  expect(existsSync(fresh)).toBe(true);
});

it.skipIf(process.platform === 'win32')('never sweeps or reads through a day folder that is a symbolic link', async () => {
  const outside = await tmpDir();
  const old = new Date(Date.now() - 10 * 60_000);
  const planted = join(outside, 'notes.json.tmp-ab12');
  await writeFile(planted, 'someone else\'s file');
  await utimes(planted, old, old);
  const r = rec();
  await writeFile(join(outside, `${r.id}.json`), JSON.stringify(r));
  await mkdir(join(dir, '.depthchart/recordings'), { recursive: true });
  await symlink(outside, join(dir, '.depthchart/recordings/2026-11-28'));
  await store.init();
  expect(existsSync(planted)).toBe(true);
  expect((await store.loadAll()).calls).toEqual([]);
  expect(await store.readCall(r.id)).toBeNull();
  expect(await store.deleteRecordings([r.id])).toBe(0);
  await expect(store.keep(r.id, 'g')).rejects.toThrow(/not found/);
  expect(existsSync(join(outside, `${r.id}.json`))).toBe(true);
  expect(existsSync(casePath(dir, r.id))).toBe(false);
});

it('the sweep removes old leftover folders only from .depthchart, where Depth Chart makes them, and never a link or what it points at', async () => {
  const old = new Date(Date.now() - 10 * 60_000);
  const day = join(dir, '.depthchart/recordings/2026-11-28');
  const cases = join(dir, 'depthchart/cases');
  // a folder set aside by a start that stopped partway (a lock or server.json that was a folder)
  const ours = join(dir, '.depthchart', 'server.lock.tmp-ab12');
  const inDay = join(day, 'folder.tmp-ab12');
  const inCases = join(cases, 'folder.tmp-ab12');
  for (const folder of [ours, inDay, inCases]) {
    await mkdir(join(folder, 'inside'), { recursive: true });
    await utimes(folder, old, old);
  }
  const target = await tmpDir();
  await writeFile(join(target, 'keep.txt'), 'x');
  await symlink(target, join(dir, '.depthchart', 'link.tmp-cd34'));
  await store.init();
  expect(existsSync(ours)).toBe(false);
  // committed with the project, or never made there by Depth Chart: left alone
  expect(existsSync(inDay)).toBe(true);
  expect(existsSync(inCases)).toBe(true);
  expect(existsSync(join(dir, '.depthchart', 'link.tmp-cd34'))).toBe(true);
  expect(existsSync(join(target, 'keep.txt'))).toBe(true);
});

it('start-up keeps the bytes it reads at once under a budget, and the order the same', async () => {
  const start = Date.UTC(2026, 10, 28);
  const ids: string[] = [];
  // six of about 10 MB, more than the budget together, with small ones between
  for (let i = 0; i < 12; i += 1) {
    const text = i % 2 === 0 ? 'x'.repeat(10 * 1024 * 1024) : 'small';
    const r = rec({ id: newRecordingId(new Date(start + i * 1000)), response: { status: 200, streamed: false, body: { text } } });
    await store.saveRecording(r);
    ids.push(r.id);
  }
  const sizes = new Map<string, number>();
  for (const id of ids) sizes.set(recordingPath(dir, id), (await fsPromises.stat(recordingPath(dir, id))).size);
  expect([...sizes.values()].reduce((a, b) => a + b, 0)).toBeGreaterThan(READ_BUDGET_BYTES);
  let inFlight = 0;
  let most = 0;
  const original = fsPromises.open.bind(fsPromises);
  const spy = vi.spyOn(fsPromises, 'open').mockImplementation((async (...args: Parameters<typeof fsPromises.open>) => {
    const size = sizes.get(String(args[0]));
    if (size !== undefined) {
      inFlight += size;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const handle = await original(...args);
    if (size !== undefined) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        inFlight -= size;
        return close();
      };
    }
    return handle;
  }) as typeof fsPromises.open);
  const seen: string[] = [];
  try {
    for await (const call of store.stream([])) seen.push(call.recording.id);
  } finally {
    spy.mockRestore();
  }
  expect(seen).toEqual(ids);
  expect(most).toBeLessThanOrEqual(READ_BUDGET_BYTES);
}, 30_000);

it('start-up reads several recordings at a time, at most 16, and yields them in the same order as one at a time', async () => {
  const start = Date.UTC(2026, 10, 28);
  const ids: string[] = [];
  for (let i = 0; i < 60; i += 1) {
    const r = rec({ id: newRecordingId(new Date(start + ((i * 7919) % 60) * 1000)) });
    ids.push(r.id);
    await store.saveRecording(r);
  }
  let open = 0;
  let most = 0;
  const original = fsPromises.open.bind(fsPromises);
  const spy = vi.spyOn(fsPromises, 'open').mockImplementation((async (...args: Parameters<typeof fsPromises.open>) => {
    const counted = String(args[0]).includes('recordings');
    if (counted) most = Math.max(most, (open += 1));
    // each read takes a moment, as on a slow disk
    if (counted) await new Promise((resolve) => setTimeout(resolve, 2));
    const handle = await original(...args);
    if (counted) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        open -= 1;
        return close();
      };
    }
    return handle;
  }) as typeof fsPromises.open);
  const seen: string[] = [];
  try {
    for await (const call of store.stream([])) seen.push(call.recording.id);
  } finally {
    spy.mockRestore();
  }
  expect(seen).toEqual([...ids].sort());
  expect(most).toBeGreaterThan(1);
  expect(most).toBeLessThanOrEqual(16);
});

it('streams calls one at a time, in id order, preferring a kept copy', async () => {
  const a = rec({ id: newRecordingId(new Date('2026-11-28T20:30:00.000Z')) });
  const b = rec({ id: newRecordingId(new Date('2026-11-29T08:00:00.000Z')) });
  const c = rec({ id: newRecordingId(new Date('2026-11-28T21:00:00.000Z')) });
  for (const r of [b, a, c]) await store.saveRecording(r);
  await store.keep(c.id, 'g');
  // a crash between writing the case and removing the recording leaves the call in both folders
  await store.saveRecording(c);
  await writeFile(join(dir, '.depthchart/recordings/2026-11-28/20261128T203015124Z-00000000.json'), '{"version":1,"id":');
  const skipped: Array<{ file: string; reason: string }> = [];
  const seen: Array<[string, boolean]> = [];
  for await (const call of store.stream(skipped)) seen.push([call.recording.id, call.kept]);
  expect(seen).toEqual([
    [a.id, false],
    [c.id, true],
    [b.id, false],
  ]);
  expect(skipped).toHaveLength(1);
});
