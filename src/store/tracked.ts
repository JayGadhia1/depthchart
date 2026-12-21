// Whether git tracks the folder's recordings. Depth Chart's .depthchart ignores itself, so a
// recording git tracks was committed on purpose (`git add -f`): it came with the repository, and
// `trust` will not seal it as this machine's own. The folder is untrusted while this is asked:
// it decides nothing about where git looks, and anything git cannot answer plainly fails closed.
import { execFile, spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { DEPTHCHART_DIR, RECORDINGS_DIR } from './paths.js';

/** What `trust` says when git tracks the recordings. */
export const TRACKED_BY_GIT =
  'git tracks recordings in .depthchart/recordings in this folder, so they came with the repository: Depth Chart will not seal them as this machine’s own. ' +
  'If this machine did record them, stop git tracking them first (git rm -r --cached .depthchart), then trust them.';

/** What `trust` says when git was there but could not say; `why` is in git's own words, cut short. */
const couldNotTell = (why: string) =>
  `Depth Chart could not tell whether git tracks the recordings in .depthchart/recordings (${why}), so it will not seal them as this machine’s own. ` +
  'Fix what git reports, then trust them.';

/** What `trust` says when .depthchart or its recordings folder holds a git repository: `where` names it. */
export const gitInside = (where: string) =>
  `There is a git repository in ${where}, as a submodule or a planted repository has: Depth Chart will not seal the recordings there as this machine’s own.`;

/** How long git may take to say which repository holds the folder. */
const GIT_WAIT_MS = 5000;
/** How long git may take to list the recordings: a large monorepo's index takes a while to read. */
export const LIST_WAIT_MS = 30_000;
const SHOWN_REASON_CHARS = 200;
/** git's options for every run: nothing a repository's settings name is run, and no lock is taken. */
const HARDENED = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', '--no-optional-locks'];

const real = (p: string) => {
  try {
    // the native call: it gives the names as the disk spells them, as git does (their case, on macOS)
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
const within = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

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
    if (within(folder, inside)) continue;
    for (const name of names) {
      const candidate = path.join(folder, name);
      try {
        if (statSync(candidate).isFile() && !within(real(candidate), inside)) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/**
 * A git repository's marks in a folder, named for the user, or null: a `.git` (a folder, or the
 * file a submodule or a worktree has), or a bare repository's HEAD beside its objects or refs.
 */
function gitMarks(folder: string, shown: string): string | null {
  const there = (name: string) => {
    try {
      lstatSync(path.join(folder, name));
      return true;
    } catch {
      return false;
    }
  };
  if (there('.git')) return `${shown}/.git`;
  if (there('HEAD') && (there('objects') || there('refs'))) return `${shown} (${['HEAD', 'objects', 'refs'].filter(there).join(', ')})`;
  return null;
}

interface GitRun {
  /** The exit code, or a reason it did not exit: 'timeout', 'too much output', 'missing'. */
  code: number | string;
  stdout: string;
  stderr: string;
}

/** Runs git with a cleaned environment: none of the GIT_* variables (GIT_DIR, GIT_CEILING_DIRECTORIES, …), and English messages. */
/** The environment git runs in: none of the GIT_* variables (GIT_DIR, GIT_CEILING_DIRECTORIES, …), and English messages. */
function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!name.toUpperCase().startsWith('GIT_')) clean[name] = value;
  clean.LC_ALL = 'C';
  clean.LANGUAGE = 'C';
  return clean;
}

/** runGit, waiting for it: for the one question asked where nothing can wait (which key to use). */
function runGitSync(git: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, waitMs = GIT_WAIT_MS): GitRun {
  const run = spawnSync(git, [...HARDENED, ...args], { cwd, env: cleanEnv(env), timeout: waitMs, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8' });
  const out = { stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
  const failure = run.error as (NodeJS.ErrnoException & { code?: string }) | undefined;
  if (failure?.code === 'ENOENT') return { code: 'missing', ...out };
  if (failure?.code === 'ETIMEDOUT' || run.signal) return { code: 'timeout', ...out };
  if (failure?.code === 'ENOBUFS') return { code: 'too much output', ...out };
  if (failure) return { code: String(failure.code), ...out };
  return { code: run.status ?? 'no exit code', ...out };
}

function runGit(git: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, waitMs = GIT_WAIT_MS): Promise<GitRun> {
  const clean = cleanEnv(env);
  return new Promise((resolve) => {
    execFile(git, [...HARDENED, ...args], { cwd, env: clean, timeout: waitMs, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const out = { stdout: String(stdout), stderr: String(stderr) };
      if (!err) return resolve({ code: 0, ...out });
      const failed = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: unknown };
      if (failed.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve({ code: 'too much output', ...out });
      if (failed.code === 'ENOENT') return resolve({ code: 'missing', ...out });
      if (failed.killed || failed.signal) return resolve({ code: 'timeout', ...out });
      resolve({ code: typeof failed.code === 'number' ? failed.code : String(failed.code), ...out });
    });
  });
}

/**
 * Whether git said only that the folder is in no repository: it failed, printed nothing, and its
 * last line starts with git's own words, after nothing but git's own warnings. A message that holds
 * the words anywhere else (a path in it can say anything) is some other failure.
 */
export function gitSaysNoRepository(run: { code: number | string; stdout: string; stderr: string }): boolean {
  if (typeof run.code !== 'number' || run.code === 0 || run.stdout !== '') return false;
  const lines = run.stderr.replace(/\n$/, '').split('\n');
  const last = lines.pop() ?? '';
  return /^fatal: not a git repository\b/.test(last) && lines.every((line) => line.startsWith('warning: '));
}

/** git's first words on what went wrong, printable and short. */
function reasonOf(run: GitRun, waitMs = GIT_WAIT_MS, doing = 'answer'): string {
  if (run.code === 'timeout') return `git did not ${doing} within ${waitMs / 1000} s`;
  const first = run.stderr.split('\n').find((line) => line.trim() !== '') ?? `git exited with ${String(run.code)}`;
  return first.replace(/^(fatal|error): /i, '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, SHOWN_REASON_CHARS);
}

/**
 * Whether git tracks `file`, a file in the folder `dir` or under it: true or false, or why git
 * could not say. Asked as for the recordings: the repository found from `dir`, the file listed
 * from its top, in any case of its name. Not in a repository, or no git: false.
 */
export function fileTrackedSync(dir: string, file: string, env: NodeJS.ProcessEnv = process.env): boolean | { unknown: string } {
  const git = findGit(dir, env);
  if (!git) return false;
  const top = runGitSync(git, ['rev-parse', '--show-toplevel'], dir, env);
  if (gitSaysNoRepository(top) || top.code === 'missing') return false;
  if (top.code !== 0) return { unknown: reasonOf(top) };
  const lines = top.stdout.split('\n').filter((line) => line !== '');
  if (lines.length !== 1) return { unknown: 'git named no single top folder for the repository' };
  const root = real(lines[0]);
  const relative = path.relative(root, real(file));
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const listed = runGitSync(git, ['ls-files', '-z', '--', `:(icase)${relative.split(path.sep).join('/')}`], root, env);
  if (listed.code === 'too much output') return true;
  if (listed.code !== 0) return { unknown: reasonOf(listed) };
  return listed.stdout.length > 0;
}

/**
 * Whether git tracks any file under `<dir>/.depthchart/recordings`: true or false, or why git
 * could not say. The repository is found from the project folder itself, never from inside
 * .depthchart, and must hold that folder; the recordings are then listed from its top, in any
 * case of their names and in submodules. Not in a repository, or no git: false.
 */
export async function trackedRecordings(dir: string, env: NodeJS.ProcessEnv = process.env, opts: TrustOptions = {}): Promise<boolean | { unknown: string }> {
  const git = findGit(dir, env);
  if (!git) return false;
  const top = await runGit(git, ['rev-parse', '--show-toplevel'], dir, env);
  if (gitSaysNoRepository(top)) return false;
  if (top.code === 'missing') return false;
  if (top.code !== 0) return { unknown: reasonOf(top) };
  const lines = top.stdout.split('\n').filter((line) => line !== '');
  if (lines.length !== 1) return { unknown: 'git named no single top folder for the repository' };
  const root = real(lines[0]);
  const project = real(dir);
  if (!within(project, root)) return { unknown: 'git named a top folder that does not hold this folder' };
  const recordings = path.relative(root, path.join(project, RECORDINGS_DIR)).split(path.sep).join('/');
  const listMs = opts.listMs ?? LIST_WAIT_MS;
  const listed = await runGit(git, ['ls-files', '-z', '--recurse-submodules', '--', `:(icase)${recordings}`], root, env, listMs);
  // a list too long to read whole still lists some
  if (listed.code === 'too much output') return true;
  if (listed.code !== 0) return { unknown: reasonOf(listed, listMs, 'list them') };
  return listed.stdout.length > 0;
}

/** What `trust` says of a name, under .depthchart/recordings, that Depth Chart never writes: `where` spells it. */
export const spelledOtherwise = (where: string) =>
  `The recordings are under a name Depth Chart never writes (${where}), as a repository can spell one to pass for .depthchart/recordings ` +
  'on a file system that ignores case or folds letters: Depth Chart will not seal them as this machine’s own.';

const DAY_FOLDER = /^\d{4}-\d{2}-\d{2}$/;
const RECORDING_FILE = /^\d{8}T\d{9}Z-[0-9a-f]{8}\.json$/;
// eslint-disable-next-line no-control-regex
const ASCII = /^[\x20-\x7e]*$/;
const names = (folder: string) => {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
};

/**
 * Where, under .depthchart/recordings, a name is spelled otherwise than Depth Chart writes it, or
 * null. Depth Chart writes `.depthchart`, `recordings`, its day folders and its recordings' names
 * in exact ASCII. A file system that ignores case, or folds letters (macOS's folds ſ to s), takes
 * `.DepthChart/recordingſ` for `.depthchart/recordings`, and git, asked for one, does not see the
 * other: so the names are read as the disk holds them, by the folder's real path and its entries.
 */
function misspelled(dir: string): string | null {
  const recordings = path.join(dir, RECORDINGS_DIR);
  let onDisk: string;
  try {
    onDisk = realpathSync.native(recordings);
  } catch {
    // no recordings folder: nothing to seal
    return null;
  }
  const held = [path.basename(path.dirname(onDisk)), path.basename(onDisk)];
  if (held[0] !== DEPTHCHART_DIR || held[1] !== 'recordings') return held.join('/');
  if (!names(dir).some((entry) => entry.name === DEPTHCHART_DIR) || !names(path.join(dir, DEPTHCHART_DIR)).some((entry) => entry.name === 'recordings')) {
    return `${DEPTHCHART_DIR}/recordings`;
  }
  for (const day of names(recordings)) {
    const shown = `${DEPTHCHART_DIR}/recordings/${day.name}`;
    if (!ASCII.test(day.name)) return shown;
    if (!day.isDirectory()) continue;
    if (!DAY_FOLDER.test(day.name)) return shown;
    for (const file of names(path.join(recordings, day.name))) {
      const where = `${shown}/${file.name}`;
      if (!ASCII.test(file.name)) return where;
      // a recording's name, in any case: it must be exactly one Depth Chart writes (a write's leftovers end otherwise)
      if (file.name.toLowerCase().endsWith('.json') && !RECORDING_FILE.test(file.name)) return where;
    }
  }
  return null;
}

/** Why `trust` must not seal: a name under .depthchart/recordings spelled otherwise than Depth Chart writes it; or null. */
export function spellingRefusal(dir: string): string | null {
  const odd = misspelled(dir);
  return odd ? spelledOtherwise(odd) : null;
}

/**
 * Why `trust` must not seal the recordings in `<dir>/.depthchart/recordings`, or null when it may:
 * a name there spelled otherwise than Depth Chart writes it; a git repository inside .depthchart
 * or its recordings folder (a submodule, or one planted there to answer for them); git tracking
 * any of them; or git there and unable to say.
 */
/** Tests only: how long git may take to list the recordings (LIST_WAIT_MS unless given). */
export interface TrustOptions {
  listMs?: number;
}

export async function trustRefusal(dir: string, env: NodeJS.ProcessEnv = process.env, opts: TrustOptions = {}): Promise<string | null> {
  const marked = gitMarks(path.join(dir, DEPTHCHART_DIR), '.depthchart') ?? gitMarks(path.join(dir, RECORDINGS_DIR), '.depthchart/recordings');
  if (marked) return gitInside(marked);
  const odd = misspelled(dir);
  if (odd) return spelledOtherwise(odd);
  const tracked = await trackedRecordings(dir, env, opts);
  if (tracked === true) return TRACKED_BY_GIT;
  if (tracked === false) return null;
  return couldNotTell(tracked.unknown);
}
