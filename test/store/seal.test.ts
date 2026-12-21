// The seal on each recording, and the key it is made with, kept in the user's own config folder.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { expect, it } from 'vitest';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId, recordingPath } from '../../src/store/paths.js';
import { configDir, createSealer, KEY_FILE, sealerFor } from '../../src/store/seal.js';
import { createStore } from '../../src/store/store.js';
import { configFolderAt, homeAt, tmpDir } from '../helpers.js';

const POSIX = process.platform !== 'win32';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hasGit = async () => spawnSync('git', ['--version']).status === 0;
/** git in `dir`, as the user's own dotfiles repository would be. */
const gitIn = (dir: string, ...args: string[]) => {
  const run = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} exited ${run.status}`);
};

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
  expect(Number.isFinite(Date.parse(kept.createdAt))).toBe(true);
  if (POSIX) {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  }
  // another process, the same user: the same key, the same seals
  const again = createSealer(dir);
  const r = rec();
  expect(again.verify(r, sealer.seal(r))).toBe(true);
});

it('narrows a key file others can read to the user alone, and says so (review, round 2)', async () => {
  if (!POSIX) return;
  const dir = join(await tmpDir(), 'depthchart');
  const first = createSealer(dir);
  first.seal(rec());
  expect(first.notice()).toBeNull();
  chmodSync(join(dir, KEY_FILE), 0o644);
  const second = createSealer(dir);
  second.seal(rec());
  expect(statSync(join(dir, KEY_FILE)).mode & 0o777).toBe(0o600);
  expect(second.notice()).toBe(
    `${join(dir, KEY_FILE)} could be read by other users of this machine; it is now readable by you alone. ` +
      'If someone else may have read it, delete it: Depth Chart makes a new key, and the calls sealed with the old one then count as not recorded here until you trust them.',
  );
  expect(second.problem()).toBeNull();
});

it('will not use a config folder inside the project folder, where a repository could put a key of its own (review, round 2)', async () => {
  const project = await tmpDir();
  // XDG_CONFIG_HOME, or APPDATA on Windows
  const restore = configFolderAt(join(project, 'config'));
  try {
    const sealer = sealerFor(project);
    expect(sealer.problem()).toBe(
      `Depth Chart's config folder (${join(project, 'config', 'depthchart')}) is inside the project folder, where a repository could put a key of its own, ` +
        'so a key for this session only is used, and the calls recorded now will count as not recorded on this machine once it restarts. ' +
        'Set XDG_CONFIG_HOME (or APPDATA on Windows) to a folder outside the project.',
    );
    const r = rec();
    expect(sealer.verify(r, sealer.seal(r))).toBe(true);
    // nothing made there
    expect(existsSync(join(project, 'config'))).toBe(false);
    // a project elsewhere uses the user's own key
    expect(sealerFor(await tmpDir()).problem()).toBeNull();
  } finally {
    restore();
  }
});

it('uses the user’s own key when started in the home folder, unless git tracks the key file (round 3, N-3)', async () => {
  const home = await tmpDir();
  // ~/.config/depthchart, or %USERPROFILE%\AppData\Roaming\depthchart on Windows
  const { configDir: expected, restore } = homeAt(home);
  try {
    expect(configDir()).toBe(expected);
    // the home folder, and the top of the file system, hold the config folder by nature
    expect(sealerFor(home).problem()).toBeNull();
    expect(sealerFor('/').problem()).toBeNull();
    const r = rec();
    expect(sealerFor(home).verify(r, sealerFor(home).seal(r))).toBe(true);
    expect(existsSync(join(expected, KEY_FILE))).toBe(true);
  } finally {
    restore();
  }
});

it.skipIf(!(await hasGit()))('uses a key for this session only in a home folder whose git tracks the key file (round 3, N-3)', async () => {
  const home = await tmpDir();
  const { configDir: dir, restore } = homeAt(home);
  try {
    createSealer(dir).seal(rec());
    gitIn(home, 'init', '-q');
    gitIn(home, 'add', '-f', relative(home, join(dir, KEY_FILE)));
    expect(sealerFor(home).problem()).toMatch(/^Depth Chart's config folder \(.+\) is inside the project folder, and git tracks its key file there/);
  } finally {
    restore();
  }
});

// The same checks with the paths Windows gives: another case, / for \, a short 8.3 name. The
// comparisons are unit-tested with Windows-shaped paths in onDisk.test.ts; here, a home folder
// named in another case and through a link is still the home folder.
it('takes the home folder for what it is when it is named through a link', async () => {
  const base = await tmpDir();
  const home = join(base, 'home');
  await mkdir(home);
  await symlink(home, join(base, 'home-link'));
  const { restore } = homeAt(join(base, 'home-link'));
  try {
    // started in the home folder by its real name, the config folder named through the link
    expect(sealerFor(home).problem()).toBeNull();
  } finally {
    restore();
  }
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

// ---- the store ------------------------------------------------------------------

it('seals what it writes, reads it back as this machine’s, and never hands the seal out', async () => {
  const dir = await tmpDir();
  const store = createStore(dir, { sealer: createSealer(join(await tmpDir(), 'depthchart')) });
  await store.init();
  const r = rec();
  await store.saveRecording(r);
  expect(JSON.parse(await readFile(recordingPath(dir, r.id), 'utf8')).seal).toMatch(/^hmac-sha256:/);
  expect(await store.readCall(r.id)).toEqual({ recording: r, kept: false, keptHere: false });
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

it('never takes a recording with no seal for this machine’s on its own, however early its file was written; only `trust` seals it', async () => {
  const dir = await tmpDir();
  // as 0.2.x wrote one, as its call ended, before this version first ran and made its key
  const earlier = rec();
  await plant(dir, earlier);
  await pause(20);
  const sealer = createSealer(join(await tmpDir(), 'depthchart'));
  sealer.seal(rec());
  const before = await readFile(recordingPath(dir, earlier.id), 'utf8');
  const store = createStore(dir, { sealer });
  expect((await store.loadAll()).calls).toEqual([{ recording: earlier, kept: false, fromRepository: true }]);
  expect(await store.readCall(earlier.id)).toMatchObject({ fromRepository: true });
  // reading it changes nothing
  expect(await readFile(recordingPath(dir, earlier.id), 'utf8')).toBe(before);

  // trusted by hand: sealed, and otherwise the same recording
  const planted = rec(new Date('2026-12-01T12:00:00.000Z'));
  await plant(dir, planted);
  expect(await store.trust([earlier.id])).toBe(1);
  const { seal, ...rest } = JSON.parse(await readFile(recordingPath(dir, earlier.id), 'utf8'));
  expect(seal).toMatch(/^hmac-sha256:/);
  expect(rest).toEqual(earlier);
  expect(await store.readCall(earlier.id)).toEqual({ recording: earlier, kept: false, keptHere: false });
  // only the calls named
  expect(await store.readCall(planted.id)).toMatchObject({ fromRepository: true });
  // one already sealed, or no such call: nothing to seal
  expect(await store.trust([earlier.id, '20261201T120000000Z-ffffffff'])).toBe(0);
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
