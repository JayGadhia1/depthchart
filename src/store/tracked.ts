// Whether git tracks the folder's recordings. Depth Chart's .depthchart ignores itself, so a
// recording git tracks was committed on purpose (`git add -f`): it came with the repository, and
// `trust` will not seal it as this machine's own.
import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { RECORDINGS_DIR } from './paths.js';

/** What `trust` says when git tracks the recordings. */
export const TRACKED_BY_GIT =
  'git tracks recordings in .depthchart/recordings in this folder, so they came with the repository: Depth Chart will not seal them as this machine’s own. ' +
  'If this machine did record them, stop git tracking them first (git rm -r --cached .depthchart), then trust them.';

/** What `trust` says when git was there but could not say; `why` is in git's own words, cut short. */
const couldNotTell = (why: string) =>
  `Depth Chart could not tell whether git tracks the recordings in .depthchart/recordings (${why}), so it will not seal them as this machine’s own. ` +
  'Fix what git reports, then trust them.';

const GIT_WAIT_MS = 5000;
const SHOWN_REASON_CHARS = 200;

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/**
 * The git program, found on PATH by hand. The folder may be someone else's repository, and on
 * Windows a program is looked for in the current folder before PATH: a `git.exe` planted there
 * must never run. So only absolute PATH entries outside the folder are searched, compared by
 * their real paths, so that no link or other spelling of the folder lets one through.
 */
function findGit(dir: string, env: NodeJS.ProcessEnv): string | null {
  const names = process.platform === 'win32' ? ['git.exe'] : ['git'];
  const inside = real(dir);
  for (const entry of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    const folder = real(entry);
    if (folder === inside || folder.startsWith(inside + path.sep)) continue;
    for (const name of names) {
      const candidate = path.join(folder, name);
      try {
        if (statSync(candidate).isFile() && !real(candidate).startsWith(inside + path.sep)) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/**
 * Why `trust` must not seal the recordings in `<dir>/.depthchart/recordings`, or null when it may:
 * - TRACKED_BY_GIT when git tracks any of them. git is asked from inside that folder, so that it
 *   finds them however they were committed: under another case of the name on a file system that
 *   ignores case (`.DepthChart/Recordings`), or in a submodule at `.depthchart`.
 * - a reason when git is there and cannot say (it took too long, it does not trust the folder's
 *   owner, its index is damaged): trusting fails closed.
 * - null when git tracks none of them, when the folder is in no repository, or when there is no git.
 * git is run with nothing a repository's own settings could turn into a command: no fsmonitor,
 * no hooks, no optional locks, and none of the GIT_* variables that would point it elsewhere.
 */
export function trustRefusal(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const git = findGit(dir, env);
  if (!git) return Promise.resolve(null);
  const clean: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!name.toUpperCase().startsWith('GIT_')) clean[name] = value;
  // git's messages in English, whatever the user's language, so that "not a git repository" reads as such
  clean.LC_ALL = 'C';
  clean.LANGUAGE = 'C';
  const folder = path.join(dir, RECORDINGS_DIR);
  const args = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', '--no-optional-locks', '-C', folder, 'ls-files', '-z', '--', '.'];
  return new Promise((resolve) => {
    execFile(git, args, { env: clean, timeout: GIT_WAIT_MS, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout).length > 0 ? TRACKED_BY_GIT : null);
      const failed = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
      // a list too long to read whole still lists some
      if (failed.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve(TRACKED_BY_GIT);
      // git went missing between the look and the run: as if there were none
      if (failed.code === 'ENOENT') return resolve(null);
      const said = String(stderr);
      if (/not a git repository/i.test(said)) return resolve(null);
      if (failed.killed || failed.signal) return resolve(couldNotTell(`git did not answer within ${GIT_WAIT_MS / 1000} s`));
      const first = said.split('\n').find((line) => line.trim() !== '') ?? `git exited with ${String(failed.code)}`;
      resolve(couldNotTell(first.replace(/^(fatal|error): /i, '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, SHOWN_REASON_CHARS)));
    });
  });
}
