// `trust` refuses recordings git tracks: they came with the repository (review M-1).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { TRACKED_BY_GIT, trustRefusal } from '../../src/store/tracked.js';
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
  expect(await trustRefusal(clone)).toBe(TRACKED_BY_GIT);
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
  expect(await trustRefusal(clone)).toBe(TRACKED_BY_GIT);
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
