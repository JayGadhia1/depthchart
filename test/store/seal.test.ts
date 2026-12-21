// The seal on each recording, and the key it is made with, kept in the user's own config folder.
import { chmodSync, existsSync, statSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId, recordingPath } from '../../src/store/paths.js';
import { adoptable, configDir, createSealer, idTime, KEY_FILE } from '../../src/store/seal.js';
import { createStore } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

const POSIX = process.platform !== 'win32';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const rec = (at = new Date(), over: Partial<Recording> = {}): Recording => ({
  version: 1,
  id: newRecordingId(at),
  recordedAt: at.toISOString(),
  provider: 'openai',
  kind: 'openai.chat',
  upstream: 'https://api.openai.com/v1',
  path: '/chat/completions',
  model: 'm',
  request: { headers: {}, body: { model: 'm', messages: [{ role: 'user', content: 'héllo 👋' }] } },
  response: { status: 200, streamed: false, body: { choices: [{ message: { role: 'assistant', content: 'hi' } }] } },
  timing: { firstByteMs: 5, totalMs: 9 },
  usage: { inputTokens: 3, outputTokens: 1, estimated: false },
  ...over,
});

/** As git clone or an archive leaves a recording: a plain file, written now, with no seal. */
async function plant(dir: string, recording: Recording, text = JSON.stringify(recording, null, 2)): Promise<string> {
  const file = recordingPath(dir, recording.id);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  return file;
}

// ---- the folder -----------------------------------------------------------------

it('keeps the key in the user’s config folder: XDG_CONFIG_HOME or ~/.config, and %APPDATA% on Windows', () => {
  expect(configDir({ XDG_CONFIG_HOME: '/x/config' }, 'linux', '/home/u')).toBe('/x/config/depthchart');
  expect(configDir({}, 'linux', '/home/u')).toBe('/home/u/.config/depthchart');
  expect(configDir({}, 'darwin', '/Users/u')).toBe('/Users/u/.config/depthchart');
  // a relative value would put the key in whatever folder a command runs in
  expect(configDir({ XDG_CONFIG_HOME: 'config' }, 'linux', '/home/u')).toBe('/home/u/.config/depthchart');
  expect(configDir({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32', 'C:\\Users\\u')).toBe('C:\\Users\\u\\AppData\\Roaming\\depthchart');
  expect(configDir({}, 'win32', 'C:\\Users\\u')).toBe('C:\\Users\\u\\AppData\\Roaming\\depthchart');
});

it('makes the key on first use, readable by the user only, and finds it again', async () => {
  const dir = join(await tmpDir(), 'depthchart');
  const sealer = createSealer(dir);
  const sealed = sealer.seal(rec());
  expect(sealed).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
  expect(sealer.problem()).toBeNull();
  const file = join(dir, KEY_FILE);
  const kept = JSON.parse(await readFile(file, 'utf8'));
  expect(kept).toEqual({ version: 1, key: expect.stringMatching(/^[0-9a-f]{64}$/), createdAt: expect.any(String) });
  expect(Date.parse(kept.createdAt)).toBe(sealer.keyMadeAt());
  if (POSIX) {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  }
  // another process, the same user: the same key, the same seals
  const again = createSealer(dir);
  expect(again.keyMadeAt()).toBe(sealer.keyMadeAt());
  const r = rec();
  expect(again.verify(r, sealer.seal(r))).toBe(true);
});

it('narrows a key file others can read to the user alone', async () => {
  if (!POSIX) return;
  const dir = join(await tmpDir(), 'depthchart');
  createSealer(dir).seal(rec());
  chmodSync(join(dir, KEY_FILE), 0o644);
  createSealer(dir).seal(rec());
  expect(statSync(join(dir, KEY_FILE)).mode & 0o777).toBe(0o600);
});

it('holds a key for this session only, and says why, when the file is a link or damaged; never repeating the key', async () => {
  const base = await tmpDir();
  const linked = join(base, 'linked');
  await mkdir(linked);
  await writeFile(join(base, 'elsewhere.json'), JSON.stringify({ version: 1, key: 'a'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z' }));
  await symlink(join(base, 'elsewhere.json'), join(linked, KEY_FILE));
  const fromLink = createSealer(linked);
  expect(fromLink.problem()).toContain(`${KEY_FILE} is a symbolic link`);
  expect(fromLink.problem()).toContain('not recorded on this machine once it restarts');
  // no recording without a seal is adopted with a key that will not last
  expect(fromLink.keyMadeAt()).toBeNull();
  // the planted key is not the one used
  const r = rec();
  expect(createSealer(join(base, 'other')).verify(r, fromLink.seal(r))).toBe(false);

  const damaged = join(base, 'damaged');
  await mkdir(damaged);
  await writeFile(join(damaged, KEY_FILE), '{"version":1,"key":"not hex"}');
  const fromDamaged = createSealer(damaged);
  expect(fromDamaged.problem()).toContain(`${KEY_FILE} is damaged`);
  // left as it was: removing it is the user's call
  expect(await readFile(join(damaged, KEY_FILE), 'utf8')).toBe('{"version":1,"key":"not hex"}');
  expect(fromDamaged.problem()).not.toContain('a'.repeat(64));
});

it('seals the recording’s every byte: a change anywhere, or another machine’s key, fails the check', async () => {
  const sealer = createSealer(join(await tmpDir(), 'depthchart'));
  const r = rec();
  const seal = sealer.seal(r);
  expect(sealer.verify(r, seal)).toBe(true);
  expect(sealer.verify(JSON.parse(JSON.stringify(r)), seal)).toBe(true);
  expect(sealer.verify({ ...r, usage: { inputTokens: 1, outputTokens: 1, estimated: false } }, seal)).toBe(false);
  expect(sealer.verify(r, seal.slice(0, -1))).toBe(false);
  expect(sealer.verify(r, `${seal.slice(0, -1)}${seal.endsWith('0') ? '1' : '0'}`)).toBe(false);
  expect(sealer.verify(r, undefined)).toBe(false);
  expect(sealer.verify(r, 42)).toBe(false);
  expect(createSealer(join(await tmpDir(), 'depthchart')).verify(r, seal)).toBe(false);
});

// ---- adoption -------------------------------------------------------------------

it('reads the time a recording id starts with', () => {
  expect(idTime('20261201T120304567Z-0a1b2c3d')).toBe(Date.UTC(2026, 11, 1, 12, 3, 4, 567));
  expect(idTime('not an id')).toBeNaN();
});

it('adopts a recording without a seal only when its file was written when it says, and before the key was made', () => {
  const id = '20261201T120000000Z-0a1b2c3d';
  const at = idTime(id);
  const madeAt = at + 86_400_000;
  expect(adoptable(id, at + 50, madeAt)).toBe(true);
  expect(adoptable(id, at + 119_000, madeAt)).toBe(true);
  // a clone or an archive writes its files when it is unpacked, not when the recording says
  expect(adoptable(id, at + 3_600_000, madeAt)).toBe(false);
  expect(adoptable(id, at - 60_000, madeAt)).toBe(false);
  // written since this version first ran: an earlier version did not write it
  expect(adoptable(id, madeAt + 1, madeAt)).toBe(false);
  expect(adoptable(id, at + 50, at + 10)).toBe(false);
  // a key for this session only adopts nothing; nor is a missing time any time
  expect(adoptable(id, at + 50, null)).toBe(false);
  expect(adoptable(id, 0, madeAt)).toBe(false);
  expect(adoptable('not an id', at + 50, madeAt)).toBe(false);
});

// ---- the store ------------------------------------------------------------------

it('seals what it writes, reads it back as this machine’s, and never hands the seal out', async () => {
  const dir = await tmpDir();
  const store = createStore(dir, { sealer: createSealer(join(await tmpDir(), 'depthchart')) });
  await store.init();
  const r = rec();
  await store.saveRecording(r);
  expect(JSON.parse(await readFile(recordingPath(dir, r.id), 'utf8')).seal).toMatch(/^hmac-sha256:/);
  expect(await store.readCall(r.id)).toEqual({ recording: r, kept: false });
  const { calls } = await store.loadAll();
  expect(calls).toEqual([{ recording: r, kept: false }]);
});

it('takes a recording with no seal, another machine’s seal, or an edit since, as one the folder came with', async () => {
  const dir = await tmpDir();
  const sealer = createSealer(join(await tmpDir(), 'depthchart'));
  // the key exists before any of these is written, as once this version has run
  sealer.seal(rec());
  await pause(20);
  const store = createStore(dir, { sealer });
  await store.init();

  const unsealed = rec(new Date(Date.now() - 1));
  await plant(dir, unsealed);
  const elsewhere = rec(new Date(Date.now() - 2));
  const otherMachine = createSealer(join(await tmpDir(), 'depthchart'));
  await plant(dir, elsewhere, JSON.stringify({ ...elsewhere, seal: otherMachine.seal(elsewhere) }, null, 2));
  const edited = rec(new Date(Date.now() - 3));
  await store.saveRecording(edited);
  const onDisk = JSON.parse(await readFile(recordingPath(dir, edited.id), 'utf8'));
  await writeFile(recordingPath(dir, edited.id), JSON.stringify({ ...onDisk, usage: { inputTokens: 1, outputTokens: 1, estimated: false } }, null, 2));

  for (const r of [unsealed, elsewhere, edited]) expect(await store.readCall(r.id), r.id).toMatchObject({ kept: false, fromRepository: true });
  const { calls } = await store.loadAll();
  expect(calls.map((call) => call.fromRepository)).toEqual([true, true, true]);
  // nor is any of them sealed now
  expect(JSON.parse(await readFile(recordingPath(dir, unsealed.id), 'utf8')).seal).toBeUndefined();
});

it('adopts and seals what an earlier version recorded here, before this version made its key (the server); the commands only judge', async () => {
  const dir = await tmpDir();
  // 0.2.x wrote these, each as its call ended
  const earlier = rec();
  await plant(dir, earlier);
  // and a planted one: written now too, but saying it was recorded long ago
  const planted = rec(new Date('2026-12-01T12:00:00.000Z'));
  await plant(dir, planted);
  await pause(20);
  // the first run of this version makes the key
  const sealer = createSealer(join(await tmpDir(), 'depthchart'));
  sealer.seal(rec());

  const before = await readFile(recordingPath(dir, earlier.id), 'utf8');
  const reader = createStore(dir, { sealer });
  const judged = await reader.loadAll();
  expect(judged.calls.map((call) => [call.recording.id, call.fromRepository])).toEqual([
    [planted.id, true],
    [earlier.id, undefined],
  ]);
  // a command that only reads leaves the file as it was
  expect(await readFile(recordingPath(dir, earlier.id), 'utf8')).toBe(before);

  const server = createStore(dir, { sealer, adopt: true });
  await server.loadAll();
  const sealed = JSON.parse(await readFile(recordingPath(dir, earlier.id), 'utf8'));
  expect(sealed.seal).toMatch(/^hmac-sha256:/);
  const { seal: _seal, ...rest } = sealed;
  expect(rest).toEqual(earlier);
  expect(JSON.parse(await readFile(recordingPath(dir, planted.id), 'utf8')).seal).toBeUndefined();
  // from now on its seal says so, whenever its file is touched
  expect(await createStore(dir, { sealer }).readCall(earlier.id)).toEqual({ recording: earlier, kept: false });
});

it('will not keep a recording the folder came with, and keeps none with a seal in it', async () => {
  const dir = await tmpDir();
  const sealer = createSealer(join(await tmpDir(), 'depthchart'));
  sealer.seal(rec());
  await pause(20);
  const store = createStore(dir, { sealer });
  await store.init();
  const planted = rec(new Date(Date.now() - 5));
  await plant(dir, planted);
  await expect(store.keep(planted.id, 'g')).rejects.toThrow('not recorded on this machine');
  expect(existsSync(recordingPath(dir, planted.id))).toBe(true);

  const mine = rec();
  await store.saveRecording(mine);
  await store.keep(mine.id, 'g');
  const kept = JSON.parse(await readFile(join(dir, 'depthchart', 'cases', `${mine.id}.json`), 'utf8'));
  expect(kept.seal).toBeUndefined();
  expect(kept.group).toBe('g');
});
