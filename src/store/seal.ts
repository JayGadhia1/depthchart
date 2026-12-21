// Which recordings this machine made. A project folder can come from someone else (a cloned
// repository, an archive), and with it a .depthchart/recordings this machine never wrote: its
// token counts could say anything, so the estimate must not believe it as it believes its own.
// Every recording Depth Chart writes carries a seal: an HMAC of the recording made with a key that
// lives outside every project, in the user's own config folder. A recording whose seal does not
// check out was not recorded on this machine; Depth Chart calls it "from the repository".
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants, closeSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** The file in the config folder that holds the key. */
export const KEY_FILE = 'recording-key.json';
/** What a seal starts with, so that another kind can follow it. */
const SEAL_PREFIX = 'hmac-sha256:';
/** Mixed into every seal: a seal of something else made with the same key never passes as a recording's. */
const CONTEXT = 'depthchart recording seal v1\n';
const KEY_FILE_BYTES = 4096;

export interface Sealer {
  /** The seal for a recording, its own `seal` field left out. */
  seal(recording: object): string;
  /** Whether `seal` is this machine's seal of the recording (its `seal` field left out). */
  verify(recording: object, seal: unknown): boolean;
  /**
   * When the key was made, in ms. Null when it is held for this session only (see `problem`):
   * then no recording without a seal is taken for this machine's (see `adoptable`).
   */
  keyMadeAt(): number | null;
  /** Why the key could not be kept in the config folder, in a sentence; null when it is. */
  problem(): string | null;
}

/**
 * Where Depth Chart keeps the user's own files, apart from every project: %APPDATA%\depthchart on
 * Windows, $XDG_CONFIG_HOME/depthchart or ~/.config/depthchart elsewhere. A relative value is
 * not one: it would land in whatever folder a command runs in.
 */
export function configDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const named = platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME;
  const base = named && paths.isAbsolute(named) ? named : platform === 'win32' ? paths.join(home, 'AppData', 'Roaming') : paths.join(home, '.config');
  return paths.join(base, 'depthchart');
}

interface Key {
  key: Buffer;
  madeAt: number | null;
  problem: string | null;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** A file the key cannot be read from; `reason` reads after the file's name. */
class KeyFileError extends Error {}

/**
 * The key in `file`, or null when there is no file. The folder is the user's own, but the file is
 * still read with care: only a plain file of this user's, not a link, small, and of the right shape.
 */
function readKeyFile(file: string): { key: Buffer; madeAt: number } | null {
  let info;
  try {
    info = lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (info.isSymbolicLink()) throw new KeyFileError('is a symbolic link');
  if (!info.isFile()) throw new KeyFileError('is not a regular file');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let text: string;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new KeyFileError('is not a regular file');
    if (opened.size > KEY_FILE_BYTES) throw new KeyFileError('is too large to be a key');
    if (typeof process.getuid === 'function' && opened.uid !== process.getuid()) throw new KeyFileError('belongs to another user');
    // no one else may read it: a key others can read lets them seal what this machine never recorded
    if (process.platform !== 'win32' && (opened.mode & 0o077) !== 0) fchmodSync(fd, 0o600);
    const buffer = Buffer.alloc(KEY_FILE_BYTES + 1);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    text = buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new KeyFileError('is damaged');
  }
  const madeAt = isObject(parsed) && typeof parsed.createdAt === 'string' ? Date.parse(parsed.createdAt) : NaN;
  if (!isObject(parsed) || parsed.version !== 1 || typeof parsed.key !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.key) || !Number.isFinite(madeAt)) {
    throw new KeyFileError('is damaged');
  }
  return { key: Buffer.from(parsed.key, 'hex'), madeAt };
}

/** A file system with no hard links: the file is then created in place, still exclusively. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/** Creates `file` holding `text`, readable by the user only, only if there is none. False when there is. */
function createExclusive(file: string, text: string): boolean {
  const tmp = `${file}.tmp-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
  try {
    // linked in whole, so another Depth Chart starting at the same moment never reads half a key
    linkSync(tmp, file);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') return false;
    if (!NO_LINKS.has(code)) throw err;
    try {
      writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
      return true;
    } catch (inPlace) {
      if ((inPlace as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw inPlace;
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** The key in `dir`, made there on first use; a key for this session only when it cannot be kept there. */
function loadKey(dir: string): Key {
  const file = path.join(dir, KEY_FILE);
  try {
    const found = readKeyFile(file);
    if (found) return { ...found, problem: null };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const madeAt = Date.now();
    const key = randomBytes(32);
    if (createExclusive(file, JSON.stringify({ version: 1, key: key.toString('hex'), createdAt: new Date(madeAt).toISOString() }))) {
      return { key, madeAt, problem: null };
    }
    // another Depth Chart made it meanwhile
    const theirs = readKeyFile(file);
    if (theirs) return { ...theirs, problem: null };
    throw new KeyFileError('kept changing while it was made');
  } catch (err) {
    const why = err instanceof KeyFileError ? `${KEY_FILE} ${err.message}` : ((err as NodeJS.ErrnoException).code ?? 'it could not be written');
    return {
      key: randomBytes(32),
      madeAt: null,
      problem:
        `Depth Chart could not keep its recording key in ${dir} (${why}), so the calls it records now will count as ` +
        'not recorded on this machine once it restarts. Fix or remove the file, or make the folder writable, then restart.',
    };
  }
}

/** A sealer with its key in `dir`, read (or made) when it is first needed. */
export function createSealer(dir: string): Sealer {
  let loaded: Key | null = null;
  const key = () => (loaded ??= loadKey(dir));
  const mac = (recording: object) => createHmac('sha256', key().key).update(CONTEXT).update(JSON.stringify(recording)).digest();
  return {
    seal: (recording) => `${SEAL_PREFIX}${mac(recording).toString('hex')}`,
    verify(recording, seal) {
      if (typeof seal !== 'string' || !seal.startsWith(SEAL_PREFIX)) return false;
      const given = Buffer.from(seal.slice(SEAL_PREFIX.length), 'hex');
      const wanted = mac(recording);
      return given.length === wanted.length && timingSafeEqual(given, wanted);
    },
    keyMadeAt: () => key().madeAt,
    problem: () => key().problem,
  };
}

const sealers = new Map<string, Sealer>();

/** This user's sealer: one per config folder in a process, so the key is read once. */
export function machineSealer(): Sealer {
  const dir = configDir();
  let sealer = sealers.get(dir);
  if (!sealer) sealers.set(dir, (sealer = createSealer(dir)));
  return sealer;
}

/** What the app, the terminal and `status` say about the recordings the folder came with; null when there are none. */
export function fromRepositoryNotice(count: number): string | null {
  if (count === 0) return null;
  const [calls, were, they] = count === 1 ? ['1 call', 'was', 'It is'] : [`${count} calls`, 'were', 'They are'];
  return (
    `${calls} in .depthchart/recordings ${were} not recorded on this machine: the folder came with ${count === 1 ? 'it' : 'them'}, as from a repository. ` +
    `${they} kept in prompts of ${count === 1 ? 'its' : 'their'} own, costed as kept cases are, and left out of replays unless you include them.`
  );
}

/**
 * How far before a recording's own time its file may have been written (a clock set back a
 * little), and how long after: an earlier version wrote each recording as soon as the call ended.
 */
const WRITTEN_BEFORE_MS = 5_000;
const WRITTEN_WITHIN_MS = 2 * 60_000;

/** The time a recording id starts with ('<YYYYMMDD>T<HHMMSSmmm>Z-…'), in ms; NaN when it has none. */
export function idTime(id: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-/.exec(id);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]) : NaN;
}

/**
 * Whether a recording without a seal was written by an earlier version of Depth Chart on this
 * machine, and so is taken (and sealed) as this machine's own. `changedAt` is its file's status
 * change time (ctime), which the system sets on every write, rename or change of a file's details,
 * and which no unprivileged program can set back: a file a clone or an archive wrote has the time
 * it was written there. Adopted only when that time is (a) before this machine's key was made,
 * which 0.3.0 does the first time it runs, so nothing written since then is ever adopted, and
 * (b) within moments of the time the recording says it was made, as when Depth Chart wrote it.
 */
export function adoptable(recordingId: string, changedAt: number, keyMadeAt: number | null): boolean {
  const at = idTime(recordingId);
  if (keyMadeAt === null || !Number.isFinite(at) || !Number.isFinite(changedAt) || changedAt <= 0) return false;
  return changedAt < keyMadeAt && changedAt >= at - WRITTEN_BEFORE_MS && changedAt <= at + WRITTEN_WITHIN_MS;
}
