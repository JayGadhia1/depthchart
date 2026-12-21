import { createHash, randomBytes } from 'node:crypto';
// The default export, not named imports: tests stub `rename` on this object.
import fs from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { scrubbed } from '../record/redact.js';
import type { CompareMode } from '../replay/change.js';
import { PRICES_FILE } from '../replay/prices.js';
import type { EndpointKind, Recording } from '../shared/types.js';
import { CASES_DIR, casePath, DEPTHCHART_DIR, isValidId, newRecordingId, RECORDINGS_DIR, recordingPath } from './paths.js';
import { DATA_FILE_BYTES, RefusedFileError, safeRead, SMALL_FILE_BYTES } from './safeRead.js';
import { sealerFor, type Sealer } from './seal.js';

/** What identifies the prompt a call came from. */
export interface GroupParts {
  kind: EndpointKind;
  toolNames: string[];
  source: 'system' | 'first-user';
  system: string;
  firstUser: string;
  /** Set only when true: the request carries an earlier turn of its conversation. */
  multiTurn?: true;
  /** Such a request's messages before its last user message, as a digest (never their text); absent when there are none. */
  history?: string;
  /** Set only when true: the call came with the folder (see StoredCall), and is grouped apart from this machine's. */
  fromRepository?: true;
}

export interface GroupsFile {
  version: 1;
  groups: Array<{
    id: string;
    name: string;
    type: 'auto' | 'named' | 'catch-all';
    exemplar?: GroupParts;
    catchAllKey?: string;
    /** What the prompt's answers are compared on, as the person chose; absent for the usual rule. */
    compare?: CompareMode;
  }>;
  /** recording id -> group id */
  moved: Record<string, string>;
  /** from group id -> into group id */
  merged: Record<string, string>;
  /** The Depth Chart version that last wrote it; files from before 0.2.0 leave it out. */
  writtenBy?: string;
}

export interface StoredCall {
  recording: Recording;
  kept: boolean;
  /**
   * Set only when true: a recording in .depthchart/recordings that this machine did not write. Its
   * seal is missing, or is not this machine's, so it came with the folder (a repository can commit
   * it, an archive can carry it). Its counts are no more believed than a kept case's, replays leave
   * it out unless it is asked for, and it is never grouped with this machine's calls.
   */
  fromRepository?: true;
  /**
   * A kept case this machine kept: .depthchart/kept.json, which keep writes and git never sees,
   * holds its digest, and the file still matches it. False for a case a repository brought, or
   * one edited since; left out where it was not looked for.
   */
  keptHere?: boolean;
}

/**
 * What a kept case is known by in .depthchart/kept.json: a digest of the recording as kept, its
 * prompt's name (`group`) left out, which a rename changes. Any other edit changes the digest.
 */
export function keptDigest(rec: Recording): string {
  const { group: _group, ...kept } = rec;
  return createHash('sha256').update(JSON.stringify(kept)).digest('hex');
}

/** The calls this machine kept, by id, with the digest of each as kept and this machine’s seal of both. `{ version: 1, kept: { <id>: { sha256, seal } } }`. */
const KEPT_LEDGER = 'kept.json';

export interface Store {
  init(): Promise<void>;
  saveRecording(rec: Recording): Promise<void>;
  readCall(id: string): Promise<StoredCall | null>;
  loadAll(): Promise<{ calls: StoredCall[]; skipped: Array<{ file: string; reason: string }> }>;
  /**
   * Every stored call in id order, read one file at a time so memory does not
   * grow with the size of the folder. Files that cannot be used are added to `skipped`.
   */
  stream(skipped: Array<{ file: string; reason: string }>): AsyncIterable<StoredCall>;
  /** Rejects with FromRepositoryError for a recording the folder came with. */
  keep(id: string, groupName: string): Promise<void>;
  /**
   * Seals these recordings as this machine's own, because the user says this machine recorded
   * them (with an earlier version, which wrote no seal). Only recordings in .depthchart/recordings
   * that are not sealed as this machine's are written. Resolves with how many were sealed.
   */
  trust(ids: string[]): Promise<number>;
  setCaseGroup(id: string, groupName: string): Promise<void>;
  deleteRecordings(ids: string[]): Promise<number>;
  readGroupsFile(): Promise<GroupsFile>;
  writeGroupsFile(file: GroupsFile): Promise<void>;
  /**
   * Moves an unreadable groups file out of the way so it is not overwritten.
   * Resolves with a message for the user, or null when there was nothing to repair.
   */
  repairGroupsFile(): Promise<string | null>;
  sizeBytes(): Promise<number>;
  /** Counts the size again when next asked: files went that this store did not remove (.depthchart was deleted). */
  forgetSize(): void;
}

/**
 * How many calls were recorded in the folder since `since`, counted by file name: an id starts
 * with the time it was recorded. Kept cases count too, as a call kept meanwhile moved there.
 */
export async function recordedSince(projectDir: string, since: Date): Promise<number> {
  const from = newRecordingId(since).slice(0, -9);
  const day = since.toISOString().slice(0, 10);
  const folders = [join(projectDir, CASES_DIR)];
  try {
    for (const entry of await fs.readdir(join(projectDir, RECORDINGS_DIR), { withFileTypes: true })) {
      if (entry.isDirectory() && DAY_DIR.test(entry.name) && entry.name >= day) folders.push(join(projectDir, RECORDINGS_DIR, entry.name));
    }
  } catch {
    // nothing recorded yet
  }
  let count = 0;
  for (const folder of folders) {
    for (const name of await listJson(folder).catch(() => [])) {
      const id = basename(name, '.json');
      if (isValidId(id) && id >= from) count += 1;
    }
  }
  return count;
}

const GROUPS_FILE = join(DEPTHCHART_DIR, 'groups.json');
const DAMAGED = 'is damaged';

/**
 * What is wrong with .depthchart/groups.json, read without changing it: "is damaged", or why it
 * was not read ("is a symbolic link"). Null when it is fine or not there.
 */
export async function groupsFileProblem(projectDir: string): Promise<string | null> {
  let text: string;
  try {
    text = await safeRead(join(projectDir, GROUPS_FILE), SMALL_FILE_BYTES);
  } catch (err) {
    if (missing(err)) return null;
    if (err instanceof RefusedFileError) return err.reason;
    throw err;
  }
  try {
    return isGroupsFile(JSON.parse(text)) ? null : DAMAGED;
  } catch {
    return DAMAGED;
  }
}

/** What to do about each kind of refused prices file. */
const PRICES_FIX: Array<[RegExp, string]> = [
  [/symbolic link/, 'copy the file instead'],
  [/not a regular file/, 'replace it with a plain file'],
  [/larger than/, `keep it under ${SMALL_FILE_BYTES / (1024 * 1024)} MB`],
];

/**
 * Why depthchart/prices.json was not read, when the reader refused it, or null. Without it every
 * cost reads "unknown" and nothing says why. A missing or malformed file is not reported here.
 */
export async function pricesFileNotice(projectDir: string): Promise<string | null> {
  try {
    await safeRead(join(projectDir, PRICES_FILE), SMALL_FILE_BYTES);
    return null;
  } catch (err) {
    if (!(err instanceof RefusedFileError)) return null;
    const fix = PRICES_FIX.find(([pattern]) => pattern.test(err.reason))?.[1];
    return `${PRICES_FILE.split(sep).join('/')} was not read because it ${err.reason}${fix ? ` (${fix})` : ''}`;
  }
}

/** Keep was asked of a recording this machine did not write: a test case is a call recorded here. */
export class FromRepositoryError extends Error {
  constructor() {
    super('this call was not recorded on this machine (it came with the folder), so it cannot be kept as a test case');
  }
}

/** A recording too large to be read back once written. */
export class TooLargeToStoreError extends Error {
  constructor() {
    super('the call is too large to record');
  }
}

/** Recordings read at once at start-up: enough to keep the disk busy, few enough that memory stays small. */
const READS_IN_FLIGHT = 16;
/** The bytes of recordings read at once at start-up, by their sizes on disk. One larger than this is read alone. */
export const READ_BUDGET_BYTES = 32 * 1024 * 1024;

/** A write that has not been renamed into place after this long was interrupted, not in progress. */
const STALE_TEMP_MS = 60_000;
const TEMP_FILE = /\.tmp-[0-9a-f]+$/;

const KINDS = new Set(['openai.chat', 'openai.responses', 'anthropic.messages']);
const PROVIDERS = new Set(['openai', 'anthropic']);
const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

const optionalString = (x: unknown) => x === undefined || typeof x === 'string';

function isUsage(x: unknown): boolean {
  return isObject(x) && typeof x.inputTokens === 'number' && typeof x.outputTokens === 'number';
}

/**
 * Is this a recording Depth Chart can load? Files in depthchart/cases are committed
 * and may be edited by hand, so every field the rest of the code reads is checked.
 */
export function isRecording(x: unknown): x is Recording {
  if (!isObject(x)) return false;
  return (
    x.version === 1 &&
    typeof x.id === 'string' &&
    isValidId(x.id) &&
    typeof x.recordedAt === 'string' &&
    KINDS.has(x.kind as string) &&
    PROVIDERS.has(x.provider as string) &&
    typeof x.upstream === 'string' &&
    typeof x.path === 'string' &&
    (x.model === null || typeof x.model === 'string') &&
    isObject(x.request) &&
    isObject(x.request.headers) &&
    isObject(x.response) &&
    typeof x.response.status === 'number' &&
    typeof x.response.streamed === 'boolean' &&
    optionalString(x.response.text) &&
    isObject(x.timing) &&
    typeof x.timing.totalMs === 'number' &&
    (x.usage === null || isUsage(x.usage)) &&
    optionalString(x.promptName) &&
    optionalString(x.group) &&
    optionalString(x.note)
  );
}

const emptyGroupsFile = (): GroupsFile => ({ version: 1, groups: [], moved: {}, merged: {} });

function isGroupsFile(x: unknown): x is GroupsFile {
  return isObject(x) && x.version === 1 && Array.isArray(x.groups) && isObject(x.moved) && isObject(x.merged);
}

const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

export async function isSymlink(path: string): Promise<boolean> {
  try {
    return (await fs.lstat(path)).isSymbolicLink();
  } catch (err) {
    if (missing(err)) return false;
    throw err;
  }
}

/**
 * A project folder can arrive from a repository someone else wrote, and git
 * stores symbolic links. Depth Chart's two folders must be real folders, or it
 * would read and write wherever the link points.
 */
export async function refuseSymlink(path: string, label: string): Promise<void> {
  if (await isSymlink(path)) throw new Error(`${label} is a symbolic link; Depth Chart will not read or write through it`);
}

/**
 * Renames `from` over `to`. On Windows a rename over a file that another reader has open can fail
 * for a moment (EPERM, EACCES, EBUSY), so it is tried again a few times; elsewhere it is one try.
 */
export async function renameOver(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fs.rename(from, to);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || attempt >= 10 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err;
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
}

/** Writes a whole file or nothing: a temp file in the same folder, then a rename. */
export async function writeAtomic(file: string, content: string): Promise<void> {
  await fs.mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomBytes(4).toString('hex')}`;
  try {
    await fs.writeFile(tmp, content, 'utf8');
    await renameOver(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

async function listJson(dir: string): Promise<string[]> {
  try {
    const names = await fs.readdir(dir);
    // *.tmp-* files are writes that never finished
    return names.filter((name) => name.endsWith('.json')).map((name) => join(dir, name));
  } catch (err) {
    if (missing(err)) return [];
    throw err;
  }
}

export interface StoreOptions {
  /**
   * Keys and credentials to keep out of what is read and kept. Recordings are scrubbed when
   * written; this also cleans one an older build wrote with a key quoted back in it.
   */
  secrets?: () => string[];
  /** Seals each recording as it is written, and checks it as it is read. The user's own unless replaced (tests). */
  sealer?: Sealer;
}

export function createStore(projectDir: string, opts: StoreOptions = {}): Store {
  const secrets = opts.secrets ?? (() => []);
  const sealer = opts.sealer ?? sealerFor(projectDir);
  const depthchartDir = join(projectDir, DEPTHCHART_DIR);
  const recordingsDir = join(projectDir, RECORDINGS_DIR);
  const casesDir = join(projectDir, CASES_DIR);
  const groupsFile = join(depthchartDir, 'groups.json');

  const refuseLinkedCases = async () => {
    await refuseSymlink(join(projectDir, 'depthchart'), 'depthchart');
    await refuseSymlink(casesDir, 'depthchart/cases');
  };
  const casesAreLinked = async () => (await isSymlink(join(projectDir, 'depthchart'))) || (await isSymlink(casesDir));

  /** The day folders under recordings. Only real folders: a symbolic link here could point anywhere. */
  async function dayFolders(): Promise<string[]> {
    try {
      const entries = await fs.readdir(recordingsDir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory() && DAY_DIR.test(entry.name))
        .map((entry) => join(recordingsDir, entry.name));
    } catch (err) {
      if (missing(err)) return [];
      throw err;
    }
  }

  async function recordingFiles(): Promise<string[]> {
    const perDay = await Promise.all((await dayFolders()).map((folder) => listJson(folder)));
    return perDay.flat();
  }

  /** Where a recording lives, or null when its day folder is a symbolic link. */
  async function ownRecordingPath(id: string): Promise<string | null> {
    const file = recordingPath(projectDir, id);
    return (await isSymlink(dirname(file))) ? null : file;
  }

  /**
   * The bytes of recordings and kept cases, once counted: /api/state asks after every call, and
   * looking at every file each time grows with the folder. Only this store writes those files.
   */
  let total: number | null = null;
  let counting: Promise<number> | null = null;
  const counted = (delta: number) => {
    if (total !== null) total += delta;
  };
  const sizeOf = async (file: string) => {
    try {
      const info = await fs.lstat(file);
      return info.isFile() ? info.size : 0;
    } catch {
      return 0;
    }
  };
  /** writeAtomic, with the total moved by what the file grew or shrank by. */
  const write = async (file: string, text: string) => {
    const before = await sizeOf(file);
    await writeAtomic(file, text);
    counted(Buffer.byteLength(text) - before);
  };

  /** Removes the leftovers of writes that were cut off by a crash or a kill. */
  async function sweepTempFiles(): Promise<void> {
    const folders = [depthchartDir, ...(await dayFolders())];
    if (!(await casesAreLinked())) folders.push(casesDir);
    const cutoff = Date.now() - STALE_TEMP_MS;
    for (const folder of folders) {
      let names: string[];
      try {
        names = await fs.readdir(folder);
      } catch {
        continue;
      }
      for (const name of names.filter((n) => TEMP_FILE.test(n))) {
        const file = join(folder, name);
        try {
          // lstat: only a plain file or folder of Depth Chart's own making is ever removed, never a
          // link (a folder: a lock or server.json that was a folder, set aside by a start that stopped)
          const info = await fs.lstat(file);
          if (info.mtimeMs >= cutoff) continue;
          if (info.isFile()) await fs.unlink(file);
          // only .depthchart ever gets such folders; elsewhere (the committed cases) one is not Depth Chart's
          else if (info.isDirectory() && folder === depthchartDir) await fs.rm(file, { recursive: true, force: true });
        } catch {
          // a leftover that cannot be removed is not worth failing the start for
        }
      }
    }
  }

  /** The recording in a file, or the reason it cannot be used. */
  async function readFile(file: string): Promise<Recording | string> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await safeRead(file, DATA_FILE_BYTES));
    } catch (err) {
      if (err instanceof RefusedFileError) return `${err.reason}; not read`;
      return missing(err) ? 'file is missing' : 'not valid JSON';
    }
    if (!isRecording(parsed)) return 'not a Depth Chart recording';
    if (basename(file) !== `${parsed.id}.json`) return 'file name does not match its id';
    return parsed;
  }

  /**
   * A recording as the folder holds it, and where it came from. Its seal is checked, then left out:
   * it is nobody's business but this store's. A kept case is a kept case, whatever it carries.
   */
  async function readStored(file: string, kept: boolean): Promise<StoredCall | string> {
    const result = await readFile(file);
    if (typeof result === 'string') return result;
    const { seal, ...recording } = result as Recording & { seal?: unknown };
    if (kept) return { recording, kept: true };
    // no seal, another machine's, or changed since: whatever its file's dates, nothing here vouches for it
    if (sealer.verify(recording, seal)) return { recording, kept: false };
    return { recording, kept: false, fromRepository: true };
  }

  /** A recording as it is written: with this machine's seal. */
  const sealedText = (recording: Recording) => {
    const { seal: _replaced, ...plain } = recording as Recording & { seal?: unknown };
    return JSON.stringify({ ...plain, seal: sealer.seal(plain) }, null, 2);
  };

  async function readIfPresent(file: string, kept: boolean): Promise<StoredCall | null> {
    const result = await readStored(file, kept);
    return typeof result === 'string' ? null : result;
  }

  const ledgerFile = join(depthchartDir, KEPT_LEDGER);
  /**
   * The calls this machine kept, each with the digest of the case as kept and this machine's seal
   * of the two; empty when there is no ledger or it cannot be read. An entry without that seal is
   * left out: .depthchart can be committed (`git add -f`), and a ledger a repository brings vouches for nothing.
   */
  async function readLedger(): Promise<Record<string, { sha256: string; seal: string }>> {
    try {
      const parsed: unknown = JSON.parse(await safeRead(ledgerFile, DATA_FILE_BYTES));
      const kept = typeof parsed === 'object' && parsed !== null ? (parsed as { kept?: unknown }).kept : undefined;
      if (typeof kept !== 'object' || kept === null) return {};
      const entries: Record<string, { sha256: string; seal: string }> = Object.create(null);
      for (const [id, entry] of Object.entries(kept)) {
        const { sha256, seal } = typeof entry === 'object' && entry !== null ? (entry as { sha256?: unknown; seal?: unknown }) : {};
        if (isValidId(id) && typeof sha256 === 'string' && typeof seal === 'string' && sealer.verifyKept(id, sha256, seal)) entries[id] = { sha256, seal };
      }
      return entries;
    } catch {
      return {};
    }
  }
  /** One ledger write after another, so two keeps at once both stay. */
  let ledgerWrites: Promise<void> = Promise.resolve();
  const noteKept = (id: string, sha256: string) => {
    ledgerWrites = ledgerWrites
      .catch(() => undefined)
      .then(async () => {
        const kept = await readLedger();
        kept[id] = { sha256, seal: sealer.sealKept(id, sha256) };
        await writeAtomic(ledgerFile, JSON.stringify({ version: 1, kept }, null, 2));
      });
    return ledgerWrites;
  };

  return {
    async init() {
      await refuseSymlink(depthchartDir, '.depthchart');
      await refuseSymlink(recordingsDir, '.depthchart/recordings');
      await fs.mkdir(depthchartDir, { recursive: true });
      // Recordings can hold end-user data, so the folder ignores itself.
      // Written by rename, which replaces a planted link instead of following it.
      await writeAtomic(join(depthchartDir, '.gitignore'), '*\n');
      await sweepTempFiles();
    },

    async saveRecording(rec) {
      const file = recordingPath(projectDir, rec.id);
      // checked again on every write, as at the start: either can be swapped for a link meanwhile
      await refuseSymlink(depthchartDir, '.depthchart');
      await refuseSymlink(recordingsDir, '.depthchart/recordings');
      await refuseSymlink(dirname(file), 'a recordings folder');
      const text = sealedText(rec);
      // a file this large would be refused when read back, so it is not written
      if (Buffer.byteLength(text) > DATA_FILE_BYTES) throw new TooLargeToStoreError();
      await write(file, text);
    },

    async readCall(id) {
      const kept = (await casesAreLinked()) ? null : await readIfPresent(casePath(projectDir, id), true);
      if (kept) {
        const noted = (await readLedger())[id];
        // the digest is of the file as kept, before anything is scrubbed on the way out
        return { ...kept, recording: scrubbed(kept.recording, secrets()), keptHere: noted !== undefined && noted.sha256 === keptDigest(kept.recording) };
      }
      const own = await ownRecordingPath(id);
      const stored = own ? await readIfPresent(own, false) : null;
      return stored ? { ...stored, recording: scrubbed(stored.recording, secrets()), keptHere: false } : null;
    },

    async loadAll() {
      const skipped: Array<{ file: string; reason: string }> = [];
      const calls: StoredCall[] = [];
      for await (const call of this.stream(skipped)) calls.push(call);
      return { calls, skipped };
    },

    async *stream(skipped) {
      const files = (await recordingFiles()).map((file) => ({ file, kept: false }));
      if (await casesAreLinked()) skipped.push({ file: casesDir, reason: 'is a symbolic link; not read' });
      else files.push(...(await listJson(casesDir)).map((file) => ({ file, kept: true })));
      // File names are ids, and ids sort by time. A kept copy sorts first, so it
      // wins if a crash left the same call in both folders.
      const name = (entry: { file: string }) => basename(entry.file);
      files.sort((a, b) => (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : Number(b.kept) - Number(a.kept)));
      let last = '';
      // A few reads in flight: one at a time, start-up spent most of its time waiting on the disk.
      // Bounded by count and by bytes (their sizes on disk), so memory stays small however large the
      // recordings; one larger than the budget is read alone. Each is taken in the order of `files`,
      // so what grouping sees, and in what order, is unchanged.
      const reads: Array<{ bytes: number; result: Promise<StoredCall | string> }> = [];
      let bytes = 0;
      let next = 0;
      let nextBytes: number | null = null;
      const fill = async () => {
        while (reads.length < READS_IN_FLIGHT && next < files.length) {
          nextBytes ??= await sizeOf(files[next].file);
          if (reads.length > 0 && bytes + nextBytes > READ_BUDGET_BYTES) return;
          reads.push({ bytes: nextBytes, result: readStored(files[next].file, files[next].kept) });
          bytes += nextBytes;
          next += 1;
          nextBytes = null;
        }
      };
      await fill();
      for (const { file } of files) {
        const read = reads.shift()!;
        const result = await read.result;
        bytes -= read.bytes;
        await fill();
        if (typeof result === 'string') skipped.push({ file, reason: result });
        else if (result.recording.id !== last) {
          last = result.recording.id;
          yield result;
        }
      }
    },

    async keep(id, groupName) {
      const target = casePath(projectDir, id);
      await refuseLinkedCases();
      if (await readIfPresent(target, true)) return;
      const source = await ownRecordingPath(id);
      const stored = source ? await readIfPresent(source, false) : null;
      if (!source || !stored) throw new Error(`recording ${id} not found`);
      // a kept case is replayed as one of the project's own tests: one the folder came with would pass as such
      if (stored.fromRepository) throw new FromRepositoryError();
      // a case is meant for git: whatever an older build let through stops here (the seal is this machine's business only)
      const kept = scrubbed({ ...stored.recording, group: groupName }, secrets());
      await write(target, JSON.stringify(kept, null, 2));
      // this machine kept it: what lets it be an earlier turn of a conversation recorded here
      await noteKept(id, keptDigest(kept));
      const size = await sizeOf(source);
      await fs.rm(source, { force: true });
      counted(-size);
    },

    async trust(ids) {
      let sealed = 0;
      for (const id of new Set(ids)) {
        const file = await ownRecordingPath(id);
        const stored = file ? await readIfPresent(file, false) : null;
        if (!file || !stored?.fromRepository) continue;
        await write(file, sealedText(stored.recording));
        sealed += 1;
      }
      return sealed;
    },

    async setCaseGroup(id, groupName) {
      const file = casePath(projectDir, id);
      await refuseLinkedCases();
      const stored = await readIfPresent(file, true);
      if (!stored) return;
      await write(file, JSON.stringify(scrubbed({ ...stored.recording, group: groupName }, secrets()), null, 2));
    },

    async deleteRecordings(ids) {
      // every id is checked before anything is removed
      const paths = ids.map((id) => recordingPath(projectDir, id));
      let deleted = 0;
      for (const path of paths) {
        const file = (await isSymlink(dirname(path))) ? null : path;
        if (!file) continue;
        try {
          const size = await sizeOf(file);
          await fs.unlink(file);
          counted(-size);
          deleted += 1;
        } catch (err) {
          if (!missing(err)) throw err;
        }
      }
      return deleted;
    },

    async readGroupsFile() {
      try {
        const parsed: unknown = JSON.parse(await safeRead(groupsFile, SMALL_FILE_BYTES));
        return isGroupsFile(parsed) ? parsed : emptyGroupsFile();
      } catch {
        return emptyGroupsFile();
      }
    },

    async writeGroupsFile(file) {
      await writeAtomic(groupsFile, JSON.stringify(file, null, 2));
    },

    async repairGroupsFile() {
      const problem = await groupsFileProblem(projectDir);
      if (problem === null) return null;
      // a rename moves a link or a FIFO itself, never what it points at
      const aside = `groups.json.damaged-${Date.now()}`;
      await fs.rename(groupsFile, join(depthchartDir, aside));
      const what = problem === DAMAGED ? 'was damaged and' : `${problem}, so it was not read. It`;
      return `.depthchart/groups.json ${what} has been set aside as ${aside}. Group names, merges and moves were reset.`;
    },

    forgetSize() {
      total = null;
    },

    async sizeBytes() {
      if (total !== null) return total;
      // counted once; from then on every write and removal here moves the total
      counting ??= (async () => {
        const files = [...(await recordingFiles()), ...((await casesAreLinked()) ? [] : await listJson(casesDir))];
        let sum = 0;
        // a link or anything else that is not a plain file is not counted, as `stream` skips it
        for (const file of files) sum += await sizeOf(file);
        total = sum;
        return sum;
      })().finally(() => {
        counting = null;
      });
      return counting;
    },
  };
}
