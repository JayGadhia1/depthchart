// Which recordings this machine made. A project folder can come from someone else (a cloned
// repository, an archive), and with it a .depthchart/recordings this machine never wrote: its
// token counts could say anything, so the estimate must not believe it as it believes its own.
// Every recording Depth Chart writes carries a seal: an HMAC of the recording made with a key that
// lives outside every project, in the user's own config folder. A recording whose seal does not
// check out was not recorded on this machine; Depth Chart calls it "from the repository". Nothing
// it can see on disk tells an earlier version's recording made here from one a clone or an archive
// just wrote, so a recording without a seal stays "from the repository" until the user says
// otherwise: `depthchart trust`, or the page, seals the folder's recordings as this machine's.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants, closeSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isWithin, onDisk } from './onDisk.js';
import { fileTrackedSync } from './tracked.js';

/** The file in the config folder that holds the key. */
export const KEY_FILE = 'recording-key.json';
/** What a seal starts with, so that another kind can follow it. */
const SEAL_PREFIX = 'hmac-sha256:';
/** Mixed into every seal: a seal of something else made with the same key never passes as a recording's. */
const CONTEXT = 'depthchart recording seal v1\n';
/** Mixed into the seal of each entry of .depthchart/kept.json, which is not a recording's either. */
const KEPT_CONTEXT = 'depthchart kept ledger v1\n';
/** Mixed into the seal of the demo's mark, .depthchart/demo.json. */
const DEMO_CONTEXT = 'depthchart demo mark v1\n';
const KEY_FILE_BYTES = 4096;

export interface Sealer {
  /** The seal for a recording, its own `seal` field left out. */
  seal(recording: object): string;
  /** Whether `seal` is this machine's seal of the recording (its `seal` field left out). */
  verify(recording: object, seal: unknown): boolean;
  /**
   * The seal of one entry of .depthchart/kept.json: this machine kept the call `id` as the case
   * whose digest is `sha256`. The ledger sits in .depthchart, which a repository can commit too.
   */
  sealKept(id: string, sha256: string): string;
  /**
   * Whether `seal` is this machine's seal of that entry. Never with a key for this session only:
   * a case kept now would be vouched for only until the restart, and nothing kept before is.
   */
  verifyKept(id: string, sha256: string, seal: unknown): boolean;
  /**
   * The seal of the demo's mark, .depthchart/demo.json: the demo made these recordings in the
   * folder, all of its calls or not yet. The mark sits in .depthchart, which a repository can commit.
   */
  sealDemo(mark: { ids: string[]; complete: boolean }): string;
  /** Whether `seal` is this machine's seal of that mark. Never with a key for this session only, as verifyKept. */
  verifyDemo(mark: { ids: string[]; complete: boolean }, seal: unknown): boolean;
  /** Why the key could not be kept in the config folder, in a sentence; null when it is. */
  problem(): string | null;
  /** Something about the key the user should hear of, which does not stop it being used; null when nothing. */
  notice(): string | null;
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
  problem: string | null;
  notice?: string;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** A file the key cannot be read from; `reason` reads after the file's name. */
class KeyFileError extends Error {}

/**
 * The key in `file`, or null when there is no file. The folder is the user's own, but the file is
 * still read with care: only a plain file of this user's, not a link, small, and of the right shape.
 */
function readKeyFile(file: string): { key: Buffer; notice?: string } | null {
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
  let narrowed = false;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new KeyFileError('is not a regular file');
    if (opened.size > KEY_FILE_BYTES) throw new KeyFileError('is too large to be a key');
    if (typeof process.getuid === 'function' && opened.uid !== process.getuid()) throw new KeyFileError('belongs to another user');
    // no one else may read it: a key others can read lets them seal what this machine never recorded
    if (process.platform !== 'win32' && (opened.mode & 0o077) !== 0) {
      fchmodSync(fd, 0o600);
      narrowed = true;
    }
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
  const key = Buffer.from(parsed.key, 'hex');
  return narrowed
    ? {
        key,
        notice:
          `${file} could be read by other users of this machine; it is now readable by you alone. ` +
          'If someone else may have read it, delete it: Depth Chart makes a new key, and the calls sealed with the old one then count as not recorded here until you trust them.',
      }
    : { key };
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
    const key = randomBytes(32);
    if (createExclusive(file, JSON.stringify({ version: 1, key: key.toString('hex'), createdAt: new Date().toISOString() }))) {
      return { key, problem: null };
    }
    // another Depth Chart made it meanwhile
    const theirs = readKeyFile(file);
    if (theirs) return { ...theirs, problem: null };
    throw new KeyFileError('kept changing while it was made');
  } catch (err) {
    const why = err instanceof KeyFileError ? `${KEY_FILE} ${err.message}` : ((err as NodeJS.ErrnoException).code ?? 'it could not be written');
    return {
      key: randomBytes(32),
      problem:
        `Depth Chart could not keep its recording key in ${dir} (${why}), so the calls it records now will count as ` +
        'not recorded on this machine once it restarts. Fix or remove the file, or make the folder writable, then restart.',
    };
  }
}

/** Whether `seal` is `wanted`, written as a seal is. */
function sameSeal(seal: unknown, wanted: Buffer): boolean {
  if (typeof seal !== 'string' || !seal.startsWith(SEAL_PREFIX)) return false;
  const given = Buffer.from(seal.slice(SEAL_PREFIX.length), 'hex');
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** A sealer over the key `key()` gives, which is for this session only when `problem()` says why. */
function sealerWith(key: () => Buffer, problem: () => string | null, notice: () => string | null): Sealer {
  const mac = (recording: object) => createHmac('sha256', key()).update(CONTEXT).update(JSON.stringify(recording)).digest();
  const keptMac = (id: string, sha256: string) => createHmac('sha256', key()).update(KEPT_CONTEXT).update(JSON.stringify([id, sha256])).digest();
  const demoMac = (mark: { ids: string[]; complete: boolean }) =>
    createHmac('sha256', key()).update(DEMO_CONTEXT).update(JSON.stringify([[...mark.ids].sort(), mark.complete === true])).digest();
  return {
    seal: (recording) => `${SEAL_PREFIX}${mac(recording).toString('hex')}`,
    verify: (recording, seal) => sameSeal(seal, mac(recording)),
    sealKept: (id, sha256) => `${SEAL_PREFIX}${keptMac(id, sha256).toString('hex')}`,
    verifyKept: (id, sha256, seal) => problem() === null && sameSeal(seal, keptMac(id, sha256)),
    sealDemo: (mark) => `${SEAL_PREFIX}${demoMac(mark).toString('hex')}`,
    verifyDemo: (mark, seal) => problem() === null && sameSeal(seal, demoMac(mark)),
    problem,
    notice,
  };
}

/** A sealer with its key in `dir`, read (or made) when it is first needed. */
export function createSealer(dir: string): Sealer {
  let loaded: Key | null = null;
  const key = () => (loaded ??= loadKey(dir));
  return sealerWith(
    () => key().key,
    () => key().problem,
    () => key().notice ?? null,
  );
}

/** A sealer whose key is made now and held for this session only, with `problem` saying why. */
function sessionSealer(problem: string): Sealer {
  const key = randomBytes(32);
  return sealerWith(
    () => key,
    () => problem,
    () => null,
  );
}

const sealers = new Map<string, Sealer>();

/** This user's sealer: one per config folder in a process, so the key is read once. */
export function machineSealer(): Sealer {
  const dir = configDir();
  let sealer = sealers.get(dir);
  if (!sealer) sealers.set(dir, (sealer = createSealer(dir)));
  return sealer;
}

/**
 * The sealer for recordings in `projectDir`: the user's own, unless the config folder is inside
 * the project folder (XDG_CONFIG_HOME, or HOME, pointed into it), where a repository could ship a
 * key of its own and seal what it planted. Then a key for this session only, and why.
 */
export function sealerFor(projectDir: string): Sealer {
  const dir = configDir();
  const config = onDisk(dir);
  const project = onDisk(projectDir);
  // both as the disk has them (a link, another case, a Windows short name), compared as the system does
  if (!isWithin(project, config)) return machineSealer();
  const id = `inside\0${dir}\0${project}`;
  const known = sealers.get(id);
  if (known) return known;
  // Started in the home folder, or above it: the config folder is inside by nature, and the key
  // is the user's own unless a repository there (dotfiles, say) tracks the file.
  let problem: string | null = null;
  if (isWithin(project, onDisk(homedir()))) {
    const tracked = fileTrackedSync(projectDir, path.join(dir, KEY_FILE));
    if (tracked === false) {
      sealers.set(id, machineSealer());
      return machineSealer();
    }
    problem =
      tracked === true
        ? `Depth Chart's config folder (${dir}) is inside the project folder, and git tracks its key file there, so a key for this session only is used`
        : `Depth Chart's config folder (${dir}) is inside the project folder, and git could not say whether it tracks the key file there (${tracked.unknown}), so a key for this session only is used`;
    problem += ', and the calls recorded now will count as not recorded on this machine once it restarts. Stop git tracking the key file, or start Depth Chart in a project folder.';
  }
  const sealer = sessionSealer(
    problem ??
      `Depth Chart's config folder (${dir}) is inside the project folder, where a repository could put a key of its own, ` +
        'so a key for this session only is used, and the calls recorded now will count as not recorded on this machine once it restarts. ' +
        'Set XDG_CONFIG_HOME (or APPDATA on Windows) to a folder outside the project.',
  );
  sealers.set(id, sealer);
  return sealer;
}

/** Why `trust` will not seal while the key is for this session only: the seal would not outlast it. */
export const sessionKeyRefusal = (problem: string) => `Depth Chart is using a key for this session only, so a seal made now would not last: ${problem}`;

/** The one line said about the recordings the folder came with: how many, and what follows from it. */
export const notMadeHereLine = (count: number): string =>
  count === 1 ? '1 recording was not made on this machine, so replays leave it out.' : `${count} recordings were not made on this machine, so replays leave them out.`;

/** What trusting them means, in two sentences: said before anything is sealed, by `depthchart trust` and the app. */
export function trustMeaningText(count: number): string {
  const [it, its, a] = count === 1 ? ['it', 'its', 'a recording'] : ['them', 'their', 'recordings'];
  return (
    `Trusting ${it} seals ${it} as made here, so the estimate believes ${its} token counts and replays include ${it}. ` +
    `Do this only if this machine made ${it} (with Depth Chart 0.2 or earlier), never for ${a} from a repository or an archive.`
  );
}

/**
 * What the app, the terminal and `status` say about the recordings the folder came with: the one
 * line, then where to trust them; null when there are none. `refused`: why `trust` would not seal
 * them (git tracks them, or git could not say), said in place of where to trust them.
 */
export function fromRepositoryNotice(count: number, refused: string | null = null): string | null {
  if (count === 0) return null;
  const them = count === 1 ? 'it' : 'them';
  return `${notMadeHereLine(count)} ${refused ?? `Trust ${them} on the app's Status page, or stop Depth Chart and run \`depthchart trust\`.`}`;
}
