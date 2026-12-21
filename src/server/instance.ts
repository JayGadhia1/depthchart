import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { directFetch } from '../proxy/direct.js';
import { DEPTHCHART_DIR } from '../store/paths.js';
import { safeRead, SMALL_FILE_BYTES } from '../store/safeRead.js';
import { refuseSymlink, renameOver, writeAtomic } from '../store/store.js';

/**
 * Another Depth Chart is serving this folder: it answered /healthz for it at `url`. Two at once
 * would each write recordings and runs the other does not know about.
 */
export class AlreadyRunningError extends Error {
  constructor(
    readonly url: string,
    /** That server was started by `run` for its command, and stops when the command ends. */
    readonly temporary = false,
  ) {
    super(`A Depth Chart server is already running for this folder at ${url}.`);
  }
}

/** `.depthchart/server.json`: which server is serving the folder. */
export interface InstanceFile {
  pid: number;
  port: number;
  url: string;
  version: string;
  startedAt: string;
  /** Started by `run` for as long as its command runs, rather than by `start`. */
  temporary: boolean;
  /** `depthchart demo`: its upstreams are the demo's fake provider, so no app is to lean on it. Set only when true. */
  demo?: true;
  /**
   * Where it forwards each provider's calls, and where its replays on Google go: origin and path,
   * never a credential. Missing from files older builds wrote; `google`, from those before 0.3.0.
   */
  upstreams?: { openai: string; anthropic: string; google?: string };
}

export const INSTANCE_FILE = join(DEPTHCHART_DIR, 'server.json');
/** Held by the server serving the folder, from before it reads anything until it has closed. */
export const LOCK_FILE = join(DEPTHCHART_DIR, 'server.lock');

/** After a connection that dropped before any answer, how long before /healthz is asked again. */
const RETRY_PAUSE_MS = 100;
/**
 * How long a server that takes connections but does not answer is asked again before it counts as
 * not there: a server loading a large folder, or busy, answers within this.
 */
export const PROBE_WAIT_MS = 3000;
/** How far a lock's time may stray from the clock and the boot time before it is not believed. */
const CLOCK_SLACK_MS = 60_000;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isPid = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;
const isPort = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 1 && (x as number) <= 65535;

/** The file anyone could have written, so only a well-formed one is returned. Null when there is none. */
export async function readInstance(dir: string): Promise<InstanceFile | null> {
  let parsed: unknown;
  try {
    // a link to /dev/stdin here would otherwise make every command wait for typing
    parsed = JSON.parse(await safeRead(join(dir, INSTANCE_FILE), SMALL_FILE_BYTES));
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const { pid, port, url, version, startedAt, temporary, upstreams, demo } = parsed;
  if (!isPid(pid) || !isPort(port) || typeof url !== 'string' || typeof version !== 'string' || typeof startedAt !== 'string') return null;
  const known = isObject(upstreams) && typeof upstreams.openai === 'string' && typeof upstreams.anthropic === 'string';
  return {
    pid,
    port,
    url,
    version,
    startedAt,
    temporary: temporary === true,
    ...(demo === true && { demo: true as const }),
    ...(known && {
      upstreams: {
        openai: upstreams.openai as string,
        anthropic: upstreams.anthropic as string,
        ...(typeof upstreams.google === 'string' && { google: upstreams.google }),
      },
    }),
  };
}

/** Whether this user has a process with this id. Depth Chart runs as the user, so another user's process is never one of its servers. */
export function ownProcessAlive(pid: number): boolean {
  try {
    // signal 0 sends nothing: it only asks whether the process exists
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * What a server's /healthz says it serves: a hash of the folder's real path, so that a command can
 * tell its own folder's server from another project's without the path being given to anyone who asks.
 * Null when the folder does not exist.
 */
export async function folderHash(dir: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await fs.realpath(dir)).digest('hex');
  } catch {
    return null;
  }
}

/** The file is untrusted: the only address ever asked is this machine's, on the port it names. */
const ownAddress = ({ pid, port, url }: InstanceFile) => isPid(pid) && isPort(port) && url === `http://127.0.0.1:${port}`;

const refused = (err: unknown) => (err as { cause?: NodeJS.ErrnoException })?.cause?.code === 'ECONNREFUSED';

/** /healthz's answer is a few dozen bytes; anything past this is not a Depth Chart's. */
const HEALTH_BODY_BYTES = 4096;

/** The body as text, or null when it runs past HEALTH_BODY_BYTES (the rest is not read). */
async function bodyOf(res: Response): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > HEALTH_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Asks http://127.0.0.1:<port>/healthz which folder it serves. `ours`: a Depth Chart serving the
 * folder whose hash is `folder`. `other`: something answered, and it is not that. `none`: nothing
 * listens there, or what does never answered within `waitMs` (it is asked again meanwhile, as a
 * busy server is slow). Ownership of a folder is only ever taken from an answer of `ours`.
 */
export async function probe(port: number, folder: string, waitMs = PROBE_WAIT_MS): Promise<'ours' | 'closing' | 'other' | 'none'> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      // one question left open for the whole wait: a busy server answers it once its event loop is free
      // a redirect is not followed: a Depth Chart never sends one, so whatever does is something else
      const res = await directFetch(`http://127.0.0.1:${port}/healthz`, { redirect: 'manual', signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return 'other';
      }
      // an answer that is endless, or not JSON (a dev server's page), is from something else: said at once
      const text = await bodyOf(res);
      if (text === null) return 'other';
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return 'other';
      }
      if (!isObject(body) || body.name !== 'depthchart' || body.folder !== folder) return 'other';
      // still this folder's, saving what it was writing before it lets the folder go
      return body.closing === true ? 'closing' : 'ours';
    } catch (err) {
      // nothing listens: no point asking again
      if (refused(err) || Date.now() >= deadline - RETRY_PAUSE_MS) return 'none';
      // a connection dropped before any answer: asked again
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    }
  }
}

/**
 * The process is alive and a Depth Chart serving `dir` answers /healthz at the file's address
 * within `waitMs`. A server that answers for another folder is never this folder's.
 */
export async function isLive(instance: InstanceFile, dir: string, waitMs = PROBE_WAIT_MS): Promise<boolean> {
  // the user's own process only: pid 1 and another user's processes are never one of its servers
  if (!ownAddress(instance) || !ownProcessAlive(instance.pid)) return false;
  const folder = await folderHash(dir);
  return folder !== null && (await probe(instance.port, folder, waitMs)) === 'ours';
}

interface LockFile {
  pid: number;
  startedAt: string;
  /** Tells this server's lock from one a later server took after it. */
  nonce: string;
  /** Where its server listens: a server binds its port before it takes the lock, so this is always known. */
  port: number;
  /** Its server was started by `run` for its command. */
  temporary: boolean;
}

/** What is at the lock's name: which file it is (null when there is none), whether a folder, its text, and the lock when well-formed. */
interface LockRead {
  id: string | null;
  folder: boolean;
  text: string | null;
  lock: LockFile | null;
}

/** A refused or damaged file is no lock. */
async function readLock(file: string): Promise<LockRead> {
  let id: string | null = null;
  let folder = false;
  try {
    const info = await fs.lstat(file);
    id = `${info.dev}:${info.ino}`;
    folder = info.isDirectory();
  } catch {
    return { id: null, folder: false, text: null, lock: null };
  }
  const text = await readText(file);
  if (text === null) return { id, folder, text, lock: null };
  try {
    const parsed: unknown = JSON.parse(text);
    if (isObject(parsed) && isPid(parsed.pid) && isPort(parsed.port) && typeof parsed.startedAt === 'string' && typeof parsed.nonce === 'string') {
      return {
        id,
        folder,
        text,
        lock: { pid: parsed.pid, startedAt: parsed.startedAt, nonce: parsed.nonce, port: parsed.port, temporary: parsed.temporary === true },
      };
    }
  } catch {
    // damaged: no one holds it
  }
  return { id, folder, text, lock: null };
}

/**
 * A lock is held only while a server proves it: its process is the user's own and alive, it was
 * taken since the machine last started (process ids start again after a reboot), and a Depth Chart
 * for this folder answers /healthz at the port it records. Anything else is stale: a planted file,
 * a crashed server's, a pid now used by another process. `ownPort` is the asking server's own port:
 * a lock naming it cannot be another server's, as only one process can listen there.
 */
async function isHeld(lock: LockFile | null, dir: string, ownPort: number): Promise<boolean> {
  if (!lock || lock.port === ownPort) return false;
  const at = Date.parse(lock.startedAt);
  const bootedAt = Date.now() - uptime() * 1000;
  if (!Number.isFinite(at) || at < bootedAt - CLOCK_SLACK_MS || at > Date.now() + CLOCK_SLACK_MS || !ownProcessAlive(lock.pid)) return false;
  const folder = await folderHash(dir);
  if (folder === null) return false;
  // a server that is closing still writes to the folder until it lets the lock go
  const answer = await probe(lock.port, folder);
  return answer === 'ours' || answer === 'closing';
}

/** The folder is locked by a live server for it, which answered at `port`. */
export class FolderLockedError extends Error {
  constructor(
    readonly port: number,
    readonly temporary: boolean,
  ) {
    super(`the folder is locked by the server at port ${port}`);
  }
}

export interface FolderLock {
  /** A stale lock was found and replaced: the server says so in a notice. */
  replaced: boolean;
  /**
   * Whether the lock is still this one. `restored`: it was gone (.depthchart deleted, say) and is
   * now made again, the folder with it. `lost`: another lock is there, another server's; it is
   * left alone.
   */
  check(): Promise<'held' | 'restored' | 'lost'>;
  /** Removes the lock, only while it is still this one. */
  release(): Promise<void>;
}

/** What the server says when it replaced a stale lock. */
export const STALE_LOCK_NOTICE =
  '.depthchart/server.lock was stale and has been replaced: no Depth Chart server for this folder answered at the address it names.';

/** A file system with no hard links: files are then created in place, still exclusively. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

const readText = (file: string) => safeRead(file, SMALL_FILE_BYTES).catch(() => null);
/** Named like writeAtomic's temporary files, so a crash's leftovers are swept the same way. */
const tempName = (file: string) => `${file}.tmp-${randomBytes(4).toString('hex')}`;

/** Creates `file` holding `text`, only if there is no file there. False when there is. */
async function createExclusive(file: string, text: string): Promise<boolean> {
  const tmp = tempName(file);
  await fs.writeFile(tmp, text, { flag: 'wx' });
  try {
    // linked in whole, so no other server ever reads a half-written lock
    await fs.link(tmp, file);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') return false;
    if (!NO_LINKS.has(code)) throw err;
    try {
      await fs.writeFile(file, text, { flag: 'wx' });
      return true;
    } catch (inPlace) {
      if ((inPlace as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw inPlace;
    }
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

/** Makes `.depthchart`, refusing one that is a link: the lock and everything else go inside it. */
export async function prepareFolder(dir: string): Promise<void> {
  const folder = join(dir, DEPTHCHART_DIR);
  await refuseSymlink(folder, '.depthchart');
  await fs.mkdir(folder, { recursive: true });
}

/** Taken, briefly, by the one start replacing a stale lock. */
export const GUARD_FILE = join(DEPTHCHART_DIR, 'server.lock.replacing');
/** A guard older than this was left by a start that stopped partway: replacing takes milliseconds. */
const GUARD_STALE_MS = 5000;
/** How long a start that finds the guard taken waits before it reads the lock again. */
const GUARD_PAUSE_MS = 50;
/** How long a start keeps trying for the lock before it gives up. */
const LOCK_TRY_MS = GUARD_STALE_MS + 10_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Moves `path` aside under a name of its own and removes it, a folder and all: never followed if it is a link. */
async function removeAside(path: string): Promise<void> {
  const aside = tempName(path);
  await fs.rename(path, aside);
  await fs.rm(aside, { recursive: true, force: true });
}

/**
 * Takes the guard, or null when another start holds it. A guard older than GUARD_STALE_MS is set
 * aside (only while it is still the one found old; a fresh one taken meanwhile is put back), and
 * the caller tries again.
 */
async function takeGuard(guard: string): Promise<{ release(): Promise<void> } | null> {
  const nonce = randomBytes(8).toString('hex');
  if (await createExclusive(guard, nonce)) {
    return {
      release: async () => {
        if ((await readText(guard)) === nonce) await fs.rm(guard, { force: true });
      },
    };
  }
  const found = await fs.lstat(guard).catch(() => null);
  // either way: a guard dated in the future (a downloaded archive, a fast clock elsewhere) is no fresher
  if (!found || Math.abs(Date.now() - found.mtimeMs) < GUARD_STALE_MS) return null;
  const aside = tempName(guard);
  if (!(await fs.rename(guard, aside).then(() => true, () => false))) return null;
  const moved = await fs.lstat(aside).catch(() => null);
  if (moved && (moved.dev !== found.dev || moved.ino !== found.ino)) await fs.link(aside, guard).catch(() => undefined);
  await fs.rm(aside, { recursive: true, force: true });
  return null;
}

/**
 * Takes `.depthchart/server.lock` for the server listening on `port`: one server per folder. The
 * caller listens first, so the lock names a port where /healthz already answers. Rejects with
 * FolderLockedError when a server for the folder proves it holds the lock.
 *
 * The lock never goes missing while it might be live. A stale one is replaced only by the start
 * holding `server.lock.replacing`, and only while it is still the very file judged stale (same
 * file, same text): the new lock is renamed over it in one step. A start that finds the guard taken
 * waits briefly and reads the lock again. So however many starts race, one takes the folder.
 */
export async function lockFolder(dir: string, port: number, temporary = false, tryMs = LOCK_TRY_MS): Promise<FolderLock> {
  await prepareFolder(dir);
  const file = join(dir, LOCK_FILE);
  const guard = join(dir, GUARD_FILE);
  const mine: LockFile = { pid: process.pid, startedAt: new Date().toISOString(), nonce: randomBytes(8).toString('hex'), port, temporary };
  const text = JSON.stringify(mine);
  let replaced = false;
  const taken = (): FolderLock => ({
    replaced,
    check: async () => {
      const seen = await readLock(file);
      if (seen.lock?.nonce === mine.nonce) return 'held';
      if (seen.id !== null) return 'lost';
      // gone, and .depthchart perhaps with it: made again, as exclusively as at the start
      await prepareFolder(dir);
      if (await createExclusive(file, text)) return 'restored';
      return (await readLock(file)).lock?.nonce === mine.nonce ? 'held' : 'lost';
    },
    // under the guard, as a replacement is made: one that lands between the read and the removal
    // would otherwise be removed in this lock's place
    release: async () => {
      const until = Date.now() + GUARD_STALE_MS + 1000;
      while (Date.now() < until) {
        const held = await takeGuard(guard);
        if (!held) {
          await pause(GUARD_PAUSE_MS);
          continue;
        }
        try {
          const { lock } = await readLock(file);
          if (lock?.nonce === mine.nonce) await fs.rm(file, { force: true });
        } finally {
          await held.release();
        }
        return;
      }
    },
  });

  const deadline = Date.now() + tryMs;
  /** Why the last try did not take the lock: said when the tries run out. */
  let blocked: 'guard' | 'changing' = 'changing';
  for (let tries = 0; Date.now() < deadline; tries += 1) {
    if (tries > 0) await pause(GUARD_PAUSE_MS);
    if (await createExclusive(file, text)) return taken();
    const seen = await readLock(file);
    // gone since: try again to create it
    if (seen.id === null) {
      blocked = 'changing';
      continue;
    }
    if (seen.lock && (await isHeld(seen.lock, dir, port))) throw new FolderLockedError(seen.lock.port, seen.lock.temporary);
    const held = await takeGuard(guard);
    if (!held) {
      blocked = 'guard';
      continue;
    }
    try {
      const now = await readLock(file);
      // changed since it was judged (another start replaced it, or its server let it go): judged again
      if (now.id !== seen.id || now.text !== seen.text) {
        blocked = 'changing';
        continue;
      }
      replaced = true;
      // a folder cannot be renamed over: it is removed, and the lock created as any other
      if (now.folder) {
        await removeAside(file);
        continue;
      }
      // in one step: there is no moment without a lock for a third start to fill
      const tmp = tempName(file);
      await fs.writeFile(tmp, text, { flag: 'wx' });
      try {
        // a rename replaces a link or a FIFO itself, never what it points at
        await renameOver(tmp, file);
      } catch (err) {
        await fs.rm(tmp, { force: true });
        throw err;
      }
      return taken();
    } finally {
      await held.release();
    }
  }
  throw new Error(
    blocked === 'guard'
      ? `could not take ${LOCK_FILE}: ${GUARD_FILE} stayed taken by another start. If no other Depth Chart is starting in this folder, remove ${GUARD_FILE}.`
      : `could not take ${LOCK_FILE}: it kept changing while this start tried to replace it, as when other starts in this folder are going on at once. Try again.`,
  );
}

/** The server serving this folder, or null: only one that answers /healthz for this folder counts. */
export async function runningServer(dir: string, waitMs = PROBE_WAIT_MS): Promise<InstanceFile | null> {
  const found = await serverFor(dir, waitMs);
  return found && !found.closing ? found.instance : null;
}

/**
 * The folder's server as /healthz says it: serving, or closing (saving what it was writing before
 * it lets the folder go). Null when none answers for this folder.
 */
export async function serverFor(dir: string, waitMs = PROBE_WAIT_MS): Promise<{ instance: InstanceFile; closing: boolean } | null> {
  const instance = await readInstance(dir);
  // the user's own process only: pid 1 and another user's processes are never one of its servers
  if (!instance || !ownAddress(instance) || !ownProcessAlive(instance.pid)) return null;
  const folder = await folderHash(dir);
  const answer = folder === null ? 'none' : await probe(instance.port, folder, waitMs);
  return answer === 'ours' || answer === 'closing' ? { instance, closing: answer === 'closing' } : null;
}

/** How long a closing server may take: its recordings (10 s), its lock under the guard (6 s), and some to spare. */
export const CLOSE_WAIT_MS = 20_000;
const CLOSE_POLL_MS = 200;

/** Resolves once the server that was closing no longer answers as this folder's, or after CLOSE_WAIT_MS. */
export async function waitForClose(instance: InstanceFile, dir: string): Promise<void> {
  const folder = await folderHash(dir);
  if (folder === null) return;
  const until = Date.now() + CLOSE_WAIT_MS;
  while (Date.now() < until && (await probe(instance.port, folder, 1000)) === 'closing') await pause(CLOSE_POLL_MS);
}

/**
 * Rejects with AlreadyRunningError when a server is serving the folder. One that is closing is
 * waited for, then the folder is the caller's. A stale or damaged file is left to be replaced.
 */
export async function refuseIfRunning(dir: string): Promise<void> {
  let found = await serverFor(dir);
  if (found?.closing) {
    await waitForClose(found.instance, dir);
    found = await serverFor(dir);
  }
  if (found) throw new AlreadyRunningError(found.instance.url, found.instance.temporary);
}

export async function writeInstance(dir: string, instance: InstanceFile): Promise<void> {
  const file = join(dir, INSTANCE_FILE);
  // a folder there would refuse the rename that writes the file: it is no server's, so it goes
  if ((await fs.lstat(file).catch(() => null))?.isDirectory()) await removeAside(file);
  await writeAtomic(file, JSON.stringify(instance, null, 2));
}

/** Removes the file only while it still names this server, so closing never removes a newer server's file. */
export async function removeInstance(dir: string, instance: InstanceFile): Promise<void> {
  const current = await readInstance(dir);
  if (current && current.pid === instance.pid && current.port === instance.port && current.startedAt === instance.startedAt) {
    await fs.rm(join(dir, INSTANCE_FILE), { force: true });
  }
}
