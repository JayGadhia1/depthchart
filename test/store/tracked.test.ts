// `trust` refuses recordings git tracks: they came with the repository (review M-1).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { gitInside, gitSaysNoRepository, spelledOtherwise, TRACKED_BY_GIT, trackedRecordings, trustRefusal } from '../../src/store/tracked.js';
import { tmpDir } from '../helpers.js';

const hasGit = await new Promise<boolean>((resolve) => {
  const child = spawn('git', ['--version'], { stdio: 'ignore' });
  child.once('error', () => resolve(false));
  child.once('exit', (code) => resolve(code === 0));
});
const itGit = it.skipIf(!hasGit);

/** git in `dir`, with an identity and local file transport, as a repository's author would run it. */
const git = (dir: string, ...args: string[]) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', '-c', 'init.defaultBranch=main', ...args], {
      cwd: dir,
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')} exited ${code}`))));
  });

async function recordingIn(folder: string): Promise<void> {
  await mkdir(join(folder, '2026-12-01'), { recursive: true });
  await writeFile(join(folder, '2026-12-01', '20261201T120000000Z-aaaaaaa1.json'), '{}');
}

itGit('finds recordings committed under .depthchart/recordings, and none in a folder outside any repository', async () => {
  const dir = await tmpDir();
  await recordingIn(join(dir, '.depthchart', 'recordings'));
  expect(await trustRefusal(dir)).toBeNull();
  await git(dir, 'init', '-q');
  expect(await trustRefusal(dir)).toBeNull();
  await git(dir, 'add', '-f', '.depthchart');
  expect(await trustRefusal(dir)).toBe(TRACKED_BY_GIT);
});

// on a file system that ignores case, .DepthChart/Recordings is the folder Depth Chart reads
const caseBlind = async () => {
  const probe = await tmpDir();
  await mkdir(join(probe, 'Probe'));
  return existsSync(join(probe, 'probe'));
};

itGit('finds recordings committed under another case of the name, where the file system ignores case', async () => {
  if (!(await caseBlind())) return;
  const source = await tmpDir();
  await recordingIn(join(source, '.DepthChart', 'Recordings'));
  await git(source, 'init', '-q');
  await git(source, 'add', '-f', '.DepthChart');
  await git(source, 'commit', '-q', '-m', 'x');
  const parent = await tmpDir();
  await git(parent, 'clone', '-q', source, 'clone');
  const clone = join(parent, 'clone');
  expect(existsSync(join(clone, '.depthchart', 'recordings', '2026-12-01'))).toBe(true);
  // git's own listing sees them; the names on disk refuse them first (round 3, N-1)
  expect(await trackedRecordings(clone)).toBe(true);
  expect(await trustRefusal(clone)).toBe(spelledOtherwise('.DepthChart/Recordings'));
});

itGit('finds recordings a submodule at .depthchart brings', async () => {
  const inner = await tmpDir();
  await recordingIn(join(inner, 'recordings'));
  await git(inner, 'init', '-q');
  await git(inner, 'add', '-f', 'recordings');
  await git(inner, 'commit', '-q', '-m', 'x');
  const outer = await tmpDir();
  await git(outer, 'init', '-q');
  await git(outer, 'submodule', 'add', '-q', inner, '.depthchart');
  await git(outer, 'commit', '-q', '-m', 'x');
  const parent = await tmpDir();
  await git(parent, 'clone', '-q', '--recurse-submodules', outer, 'clone');
  const clone = join(parent, 'clone');
  expect(existsSync(join(clone, '.depthchart', 'recordings', '2026-12-01'))).toBe(true);
  // a submodule's folder holds its .git: refused before git is even asked
  expect(await trustRefusal(clone)).toBe(gitInside('.depthchart/.git'));
});

itGit('lists a submodule’s recordings from the top of the repository too, case and all', async () => {
  const inner = await tmpDir();
  await recordingIn(join(inner, 'Recordings'));
  await git(inner, 'init', '-q');
  await git(inner, 'add', '-f', 'Recordings');
  await git(inner, 'commit', '-q', '-m', 'x');
  const outer = await tmpDir();
  await git(outer, 'init', '-q');
  await git(outer, 'submodule', 'add', '-q', inner, '.depthchart');
  await git(outer, 'commit', '-q', '-m', 'x');
  // without the submodule's .git file, only git's own listing can tell
  expect(await trackedRecordings(outer)).toBe(true);
});

itGit('is not fooled by a repository planted inside .depthchart/recordings, where git run from there would look (review M-1, round 2)', async () => {
  const dir = await tmpDir();
  await recordingIn(join(dir, '.depthchart', 'recordings'));
  await git(dir, 'init', '-q');
  await git(dir, 'add', '-f', '.depthchart');
  await git(dir, 'commit', '-q', '-m', 'x');
  // an empty repository of its own in the recordings folder: asked from there, git found it and listed nothing
  await git(join(dir, '.depthchart', 'recordings'), 'init', '-q');
  expect(await trustRefusal(dir)).toBe(gitInside('.depthchart/recordings/.git'));
});

itGit('is not fooled by a bare repository planted as the recordings folder (review M-1, round 2)', async () => {
  const dir = await tmpDir();
  await git(dir, 'init', '-q', '--bare', join('.depthchart', 'recordings'));
  await recordingIn(join(dir, '.depthchart', 'recordings'));
  expect(existsSync(join(dir, '.depthchart', 'recordings', 'HEAD'))).toBe(true);
  expect(await trustRefusal(dir)).toBe(gitInside('.depthchart/recordings (HEAD, objects, refs)'));
});

it('takes only git’s own first words for "not a git repository", never text a path put in a message (review M-1, round 2)', () => {
  expect(gitSaysNoRepository({ code: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' })).toBe(true);
  // a path, which a repository or its folder can name, holding the words
  expect(gitSaysNoRepository({ code: 128, stdout: '', stderr: "fatal: detected dubious ownership in repository at '/tmp/x/fatal: not a git repository'\n" })).toBe(false);
  expect(gitSaysNoRepository({ code: 128, stdout: '', stderr: 'warning: something\nfatal: not a git repository\n' })).toBe(false);
  expect(gitSaysNoRepository({ code: 128, stdout: '/somewhere\n', stderr: 'fatal: not a git repository\n' })).toBe(false);
  expect(gitSaysNoRepository({ code: 0, stdout: '', stderr: 'fatal: not a git repository\n' })).toBe(false);
});

// ---- the names on disk (round 3, N-1) -----------------------------------------------

/** Whether this file system takes `name` for `as`: macOS's, by default, folds case and some letters (ſ to s). */
const folds = async (name: string, as: string) => {
  const probe = await tmpDir();
  await mkdir(join(probe, name));
  return existsSync(join(probe, as));
};

it('trusts recordings only under the names Depth Chart writes, spelled exactly so on disk', async () => {
  const dir = await tmpDir();
  await recordingIn(join(dir, '.depthchart', 'recordings'));
  expect(await trustRefusal(dir)).toBeNull();
});

it('refuses recordings under a name the file system only folds into .depthchart/recordings: recordingſ, .DepthChart/Recordings (round 3, N-1)', async () => {
  for (const [depthchart, recordings] of [
    ['.depthchart', 'recordingſ'],
    ['.DepthChart', 'Recordings'],
  ]) {
    if (!(await folds(`${depthchart}-${recordings}`, '.depthchart-recordings'))) continue;
    const dir = await tmpDir();
    await recordingIn(join(dir, depthchart, recordings));
    expect(existsSync(join(dir, '.depthchart', 'recordings', '2026-12-01'))).toBe(true);
    expect(await trustRefusal(dir), recordings).toBe(spelledOtherwise(`${depthchart}/${recordings}`));
  }
});

it('refuses a day folder or a recording named otherwise than Depth Chart names them (round 3, N-1)', async () => {
  const day = await tmpDir();
  await recordingIn(join(day, '.depthchart', 'recordings'));
  await mkdir(join(day, '.depthchart', 'recordings', '2026-12-0１'));
  expect(await trustRefusal(day)).toBe(spelledOtherwise('.depthchart/recordings/2026-12-0１'));

  const file = await tmpDir();
  await mkdir(join(file, '.depthchart', 'recordings', '2026-12-01'), { recursive: true });
  // a case the file system folds to a recording's name, which Depth Chart never writes
  await writeFile(join(file, '.depthchart', 'recordings', '2026-12-01', '20261201t120000000z-aaaaaaa1.json'), '{}');
  expect(await trustRefusal(file)).toBe(spelledOtherwise('.depthchart/recordings/2026-12-01/20261201t120000000z-aaaaaaa1.json'));

  // what is left of a write, or the Finder's file, is no recording and no reason to refuse
  const leftovers = await tmpDir();
  await recordingIn(join(leftovers, '.depthchart', 'recordings'));
  await writeFile(join(leftovers, '.depthchart', 'recordings', '2026-12-01', '20261201T120000000Z-aaaaaaa1.json.tmp-0a1b2c3d'), '{');
  await writeFile(join(leftovers, '.depthchart', 'recordings', '.DS_Store'), '');
  expect(await trustRefusal(leftovers)).toBeNull();
});

itGit('refuses, saying why, when git cannot say: a damaged index', async () => {
  const dir = await tmpDir();
  await recordingIn(join(dir, '.depthchart', 'recordings'));
  await git(dir, 'init', '-q');
  await writeFile(join(dir, '.git', 'index'), 'not an index');
  const refusal = await trustRefusal(dir);
  expect(refusal).toMatch(/^Depth Chart could not tell whether git tracks the recordings in \.depthchart\/recordings \(.+\), so it will not seal them as this machine’s own\./);
  expect(refusal).not.toContain('\n');
});
