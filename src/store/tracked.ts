// Whether git tracks the folder's recordings. Depth Chart's .depthchart ignores itself, so a
// recording git tracks was committed on purpose (`git add -f`): it came with the repository, and
// `trust` will not seal it as this machine's own.
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { RECORDINGS_DIR } from './paths.js';

/** What `trust` says when git tracks the recordings. */
export const TRACKED_BY_GIT =
  'git tracks recordings in .depthchart/recordings in this folder, so they came with the repository: Depth Chart will not seal them as this machine’s own. ' +
  'If this machine did record them, stop git tracking them first (git rm -r --cached .depthchart), then trust them.';

const GIT_WAIT_MS = 5000;

/**
 * The git program, found on PATH by hand. The folder may be someone else's repository, and on
 * Windows a program is looked for in the current folder before PATH: a `git.exe` planted there
 * must never run. So only absolute PATH entries outside the folder are searched.
 */
function findGit(dir: string, env: NodeJS.ProcessEnv): string | null {
  const names = process.platform === 'win32' ? ['git.exe'] : ['git'];
  const inside = path.resolve(dir);
  for (const entry of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    const folder = path.resolve(entry);
    if (folder === inside || folder.startsWith(inside + path.sep)) continue;
    for (const name of names) {
      const candidate = path.join(folder, name);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/**
 * True when git tracks any file under `<dir>/.depthchart/recordings`. False when it tracks none,
 * when the folder is in no repository, or when git cannot be run (it is not installed): only
 * what git says it tracks is a reason to refuse. git is asked with nothing a repository's own
 * settings could turn into a command: no fsmonitor, no hooks, no optional locks, and none of the
 * GIT_* variables that would point it at another repository.
 */
export function recordingsTrackedByGit(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const git = findGit(dir, env);
  if (!git) return Promise.resolve(false);
  const clean: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!name.toUpperCase().startsWith('GIT_')) clean[name] = value;
  const args = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', '--no-optional-locks', 'ls-files', '-z', '--', RECORDINGS_DIR.split(path.sep).join('/')];
  return new Promise((resolve) => {
    execFile(git, args, { cwd: dir, env: clean, timeout: GIT_WAIT_MS, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout) => {
      // not a repository (128), or git failed: nothing says it is tracked; a list too long still says it is
      if (err && (err as { code?: unknown }).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve(false);
      resolve(String(stdout).length > 0);
    });
  });
}
