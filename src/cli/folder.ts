import fs from 'node:fs/promises';
import { join } from 'node:path';
import { createGrouper, type Grouper } from '../group/grouper.js';
import { runningServer, serverFor, waitForClose, type InstanceFile } from '../server/instance.js';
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

/** A group's id, or else its exact name. */
export function findGroup(groups: GroupSummary[], ref: string): GroupSummary | undefined {
  return groups.find((group) => group.id === ref) ?? groups.find((group) => group.name === ref);
}

const LISTED = 20;

/** Says the group was not found and which ones there are. The exit code to return. */
export function noSuchGroup(io: CliIo, groups: GroupSummary[], ref: string): number {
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
