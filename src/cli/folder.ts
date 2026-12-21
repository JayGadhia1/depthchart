import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { createGrouper, type Grouper } from '../group/grouper.js';
import { runningServer, serverFor, waitForClose, type InstanceFile } from '../server/instance.js';
import { writeProblem } from '../server/problems.js';
import type { GroupSummary } from '../shared/types.js';
import { CASES_DIR, DEPTHCHART_DIR, RECORDINGS_DIR } from '../store/paths.js';
import { createStore, groupsFileProblem, pricesFileNotice, refuseSymlink, type Store, type StoreOptions } from '../store/store.js';
import { shown, type CliIo } from './io.js';

export interface Folder {
  /** Reads only: its writes do nothing. */
  store: Store;
  grouper: Grouper;
  /** Files that could not be used, and why. */
  skipped: Array<{ file: string; reason: string }>;
  /** What the user should hear about the folder, as the server would say it: a damaged groups.json. */
  problems: string[];
}

const exists = (path: string) =>
  fs.lstat(path).then(
    () => true,
    () => false,
  );

/**
 * A folder's recordings and groups, read straight from disk, so no server is needed.
 * Null when nothing was ever recorded there. Writes nothing: a server may be serving the
 * folder, and a folder that was never used must be left as it is.
 */
export async function readFolder(dir: string, opts: StoreOptions = {}): Promise<Folder | null> {
  if (!(await exists(join(dir, DEPTHCHART_DIR))) && !(await exists(join(dir, CASES_DIR)))) return null;
  // the same refusals as the server's: a link could point anywhere
  await refuseSymlink(join(dir, DEPTHCHART_DIR), '.depthchart');
  await refuseSymlink(join(dir, RECORDINGS_DIR), '.depthchart/recordings');
  const store = createStore(dir, opts);
  // Loading tidies the groups file when it is out of date. Keeping it is the server's job.
  const readOnly: Store = { ...store, writeGroupsFile: async () => {}, setCaseGroup: async () => {} };
  const grouper = createGrouper(readOnly);
  const skipped: Folder['skipped'] = [];
  // the server sets a bad groups file aside and says so; here nothing is written, so it is only said
  const groupsFile = await groupsFileProblem(dir);
  const problems = groupsFile
    ? [`.depthchart/groups.json ${groupsFile}, so group names, merges and moves are not used here. Depth Chart sets it aside when it next starts.`]
    : [];
  const prices = await pricesFileNotice(dir);
  if (prices) problems.push(prices);
  await grouper.load(readOnly.stream(skipped));
  return { store: readOnly, grouper, skipped, problems };
}

export const WAITING_FOR_CLOSE = 'Waiting for the Depth Chart that is closing in this folder…';

/**
 * The Depth Chart serving this folder, or null. One that is closing (saving its recordings before
 * it lets the folder go) is waited for, saying so, and then the folder is free.
 */
export async function serverAfterClose(dir: string, io: CliIo): Promise<InstanceFile | null> {
  let found = await serverFor(dir);
  if (found?.closing) {
    io.err(WAITING_FOR_CLOSE);
    await waitForClose(found.instance, dir);
    found = await serverFor(dir);
  }
  return found && !found.closing ? found.instance : null;
}

/** The address of the Depth Chart serving this folder, or null when none is running. */
export async function runningAt(dir: string): Promise<string | null> {
  return (await runningServer(dir))?.url ?? null;
}

export const nothingRecorded = (dir: string) => `Nothing has been recorded in ${shown(dir)}.`;

/**
 * What `start` or `run` says when it could not start because the folder cannot be written: the
 * disk is full, or the folder (or the whole file system, as `/` is) is read-only. The system's own
 * text names a temporary file, and ENOENT for a read-only root, which reads as Depth Chart's fault.
 * Null for any other failure, whose own message is said.
 */
export function startupProblem(err: unknown, dir: string): string | null {
  const { code, syscall } = (err ?? {}) as NodeJS.ErrnoException;
  // a mkdir in a folder that exists fails with ENOENT only where nothing can be made (macOS's /)
  const why = writeProblem(err) ?? (code === 'ENOENT' && syscall === 'mkdir' ? 'read-only' : null);
  if (why === 'full') return `Depth Chart could not start: the disk holding ${dir} is full (${code}). Free some space, or record in a folder on another disk with --dir <path>.`;
  if (why === 'read-only') {
    return `Depth Chart could not start: it cannot write in ${dir} (${code}), where it keeps its recordings in .depthchart. Record in a folder you can write to with --dir <path>.`;
  }
  return null;
}

const realOrAsIs = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/**
 * One line when Depth Chart records in a folder that is not a project's, the home folder or the top
 * of the file system: every app pointed at it lands in one .depthchart there. Null otherwise.
 */
export function broadFolderWarning(dir: string, home = homedir()): string | null {
  const real = realOrAsIs(dir);
  const what = real === realOrAsIs(home) ? 'your home folder' : parse(real).root === real ? 'the top of the file system' : null;
  if (!what) return null;
  return (
    `Warning: Depth Chart is recording in ${dir}, ${what}: every app pointed at it is recorded into one ${join(dir, DEPTHCHART_DIR)}. ` +
    'To keep a project’s calls to itself, start Depth Chart in the project’s folder, or pass --dir <path>.'
  );
}

/** A prefix this long or longer is enough to find a prompt by, when only one name starts with it. */
const PREFIX_CHARS = 12;
/** A name as it may be typed: "..." for the "…" that ends a name cut short. */
const typed = (text: string) => text.trim().replace(/\.\.\./gu, '…');

/** How `ref` names the groups it can mean: exactly, typed loosely, or by the start of their names. */
type Meant = { by: 'exact' | 'typed' | 'prefix'; groups: GroupSummary[] };

/**
 * The groups `ref` can mean, best first: the one with that id or exact name; else those whose
 * name it is when typed with "..." for "…" or without the final "…"; else those whose name
 * starts with it, when it has at least 12 characters (a final "…" or "..." left out).
 */
function groupsMeant(groups: GroupSummary[], ref: string): Meant {
  const exact = groups.find((group) => group.id === ref) ?? groups.find((group) => group.name === ref);
  if (exact) return { by: 'exact', groups: [exact] };
  const want = typed(ref);
  if (want === '') return { by: 'typed', groups: [] };
  const loose = groups.filter((group) => {
    const name = typed(group.name);
    return name === want || (name.endsWith('…') && name.slice(0, -1) === want);
  });
  if (loose.length > 0) return { by: 'typed', groups: loose };
  const prefix = want.replace(/…$/u, '');
  if ([...prefix].length < PREFIX_CHARS) return { by: 'prefix', groups: [] };
  return { by: 'prefix', groups: groups.filter((group) => typed(group.name).startsWith(prefix)) };
}

/** The group `ref` means: its id, its name (typed with "..." for "…", or without the final "…"), or a prefix only its name has. */
export function findGroup(groups: GroupSummary[], ref: string): GroupSummary | undefined {
  const meant = groupsMeant(groups, ref).groups;
  return meant.length === 1 ? meant[0] : undefined;
}

/** Is `ref` the group's own id or exact name, not a name typed loosely or a prefix? */
export const namesExactly = (group: GroupSummary, ref: string): boolean => group.id === ref || group.name === ref;

const LISTED = 20;

/** Says the group was not found, and which ones there are or which ones `ref` could mean. The exit code to return. */
export function noSuchGroup(io: CliIo, groups: GroupSummary[], ref: string): number {
  const meant = groupsMeant(groups, ref);
  if (meant.groups.length > 1) {
    io.err(
      meant.by === 'typed'
        ? `More than one prompt has the name "${shown(ref)}" when "..." is read as "…" or a final "…" is left out:`
        : `More than one prompt's name starts with "${shown(ref)}":`,
    );
    for (const group of meant.groups.slice(0, LISTED)) io.err(`  ${shown(group.id)}  ${shown(group.name)}`);
    if (meant.groups.length > LISTED) io.err(`  and ${meant.groups.length - LISTED} more: depthchart groups`);
    io.err(meant.by === 'typed' ? 'Give the exact name, or the id.' : 'Give more of the name, or the id.');
    return 1;
  }
  io.err(`No group has the id or name "${shown(ref)}".`);
  if (groups.length === 0) {
    io.err('There are no groups here yet.');
    return 1;
  }
  io.err('The groups are:');
  for (const group of groups.slice(0, LISTED)) io.err(`  ${shown(group.id)}  ${shown(group.name)}`);
  if (groups.length > LISTED) io.err(`  and ${groups.length - LISTED} more: depthchart groups`);
  return 1;
}
