// The demo's mark, .depthchart/demo.json: which recordings the demo made in a folder, and whether it
// sent all of its calls there. It is sealed with this machine's recording key, as kept.json is, so
// that a folder someone else prepared (a cloned repository) cannot pass for one the demo made.
// `depthchart demo --dir` opens a folder again only when everything recorded in it is the demo's.
import fs from 'node:fs/promises';
import { basename, join } from 'node:path';
import { safeRead, SMALL_FILE_BYTES } from '../store/safeRead.js';
import { CASES_DIR, DEPTHCHART_DIR, isValidId, RECORDINGS_DIR } from '../store/paths.js';
import { sealerFor } from '../store/seal.js';
import { refuseSymlink, writeAtomic } from '../store/store.js';

export const DEMO_MARK = join(DEPTHCHART_DIR, 'demo.json');

export interface DemoMark {
  /** The recordings the demo made in the folder, by id. */
  ids: string[];
  /** Whether it sent all its calls there. */
  complete: boolean;
}

const NOTE = 'Made by depthchart demo: the recordings here are a sample app’s calls, answered by a fake provider. Open them again with depthchart demo --dir and this folder.';

/** The folder's mark when this machine sealed it; null when there is none, or it is not this machine's. */
export async function readMark(dir: string): Promise<DemoMark | null> {
  let parsed: unknown;
  try {
    // a mark can come with a folder: read with the care any file of a folder's is
    parsed = JSON.parse(await safeRead(join(dir, DEMO_MARK), SMALL_FILE_BYTES));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { ids, complete, seal } = parsed as Record<string, unknown>;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && isValidId(id)) || typeof complete !== 'boolean') return null;
  const mark = { ids: ids as string[], complete };
  return sealerFor(dir).verifyDemo(mark, seal) ? mark : null;
}

/** Whether the folder has a mark file at all, this machine's or not: what a replay warns of. */
export const hasMark = (dir: string): Promise<boolean> =>
  fs.lstat(join(dir, DEMO_MARK)).then(
    () => true,
    () => false,
  );

/**
 * Writes the mark, sealed, as the store writes: the folder may have come from someone else, with a
 * link in place of .depthchart or of the mark, and a write must never go where a link points. A
 * link at the mark is replaced by the rename, not followed.
 */
export async function writeMark(dir: string, mark: DemoMark): Promise<void> {
  await refuseSymlink(join(dir, DEPTHCHART_DIR), '.depthchart');
  const ids = [...mark.ids].sort();
  const body = { note: NOTE, ids, complete: mark.complete, seal: sealerFor(dir).sealDemo({ ids, complete: mark.complete }) };
  await writeAtomic(join(dir, DEMO_MARK), `${JSON.stringify(body, null, 2)}\n`);
}

const jsonIds = async (folder: string): Promise<string[]> => {
  try {
    return (await fs.readdir(folder)).filter((name) => name.endsWith('.json')).map((name) => basename(name, '.json'));
  } catch {
    return [];
  }
};

/** Every recording and kept case in the folder, by its file's name: what the demo made, or what it did not. */
export async function recordedIds(dir: string): Promise<string[]> {
  const ids = await jsonIds(join(dir, CASES_DIR));
  let days: string[] = [];
  try {
    days = await fs.readdir(join(dir, RECORDINGS_DIR));
  } catch {
    // nothing recorded yet
  }
  for (const day of days) ids.push(...(await jsonIds(join(dir, RECORDINGS_DIR, day))));
  return ids;
}

/** What a system leaves in a folder by itself, which says nothing about what the folder is for. */
const SYSTEM_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
/** What the demo, and Depth Chart, put in a folder. */
const OWN_FOLDERS = new Set([DEPTHCHART_DIR, 'depthchart']);

/**
 * What a folder named with --dir is to the demo: `empty` (nothing in it, or only a .depthchart
 * that holds nothing recorded), `demo` (everything recorded in it is what the demo made there, all
 * its calls), `incomplete` (the same, but the demo was stopped before all its calls were sent), or
 * `other` (anything else: a project's folder, another's recordings, an earlier version's).
 */
export async function folderState(dir: string): Promise<'empty' | 'demo' | 'incomplete' | 'other'> {
  const entries = (await fs.readdir(dir)).filter((name) => !SYSTEM_FILES.has(name));
  if (entries.some((name) => !OWN_FOLDERS.has(name))) return 'other';
  const recorded = await recordedIds(dir);
  const runs = await fs.readdir(join(dir, DEPTHCHART_DIR, 'runs')).catch(() => [] as string[]);
  if (recorded.length === 0 && runs.length === 0) return 'empty';
  const mark = await readMark(dir);
  if (!mark) return 'other';
  const made = new Set(mark.ids);
  if (!recorded.every((id) => made.has(id))) return 'other';
  return mark.complete ? 'demo' : 'incomplete';
}
