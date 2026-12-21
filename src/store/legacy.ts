// Depth Chart 0.1.0 was called Sapphire, and kept its files in .sapphire/ and sapphire/cases/.
// This version reads only the new names, and moves nothing itself: a folder is the user's, and
// a move could land on top of something. It says instead what to run.
import fs from 'node:fs/promises';
import { join, sep } from 'node:path';
import { CASES_DIR, DEPTHCHART_DIR, RECORDINGS_DIR } from './paths.js';

const OLD_DIR = '.sapphire';
const OLD_CASES = join('sapphire', 'cases');
/** A path as a shell command and a message show it: with /, which Windows shells accept too. */
const shown = (path: string): string => path.split(sep).join('/');

/** A real folder: not a link, and not a file. */
async function isFolder(path: string): Promise<boolean> {
  try {
    return (await fs.lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function names(path: string): Promise<string[]> {
  try {
    return await fs.readdir(path);
  } catch {
    return [];
  }
}

/** Whether the new folders hold anything recorded: a recording, a run, or a kept case. */
export async function holdsData(dir: string): Promise<boolean> {
  for (const day of await names(join(dir, RECORDINGS_DIR))) {
    if ((await names(join(dir, RECORDINGS_DIR, day))).some((name) => name.endsWith('.json'))) return true;
  }
  if ((await names(join(dir, DEPTHCHART_DIR, 'runs'))).length > 0) return true;
  return (await names(join(dir, CASES_DIR))).some((name) => name.endsWith('.json'));
}

/**
 * What to tell a user whose folder holds 0.1.0's files and nothing of this version's, or null.
 * The commands are the ones that work as the folder is now: an empty .depthchart made by a start
 * of this version is removed first, or `mv .sapphire .depthchart` would move it inside.
 */
export async function upgradeNotice(dir: string): Promise<string | null> {
  const oldDir = await isFolder(join(dir, OLD_DIR));
  const oldCases = await isFolder(join(dir, OLD_CASES));
  if ((!oldDir && !oldCases) || (await holdsData(dir))) return null;
  const steps: string[] = [];
  if (oldDir) {
    if (await isFolder(join(dir, DEPTHCHART_DIR))) steps.push(`rm -r ${DEPTHCHART_DIR}`);
    steps.push(`mv ${OLD_DIR} ${DEPTHCHART_DIR}`);
  }
  if (oldCases) {
    if (!(await isFolder(join(dir, 'depthchart')))) steps.push('mv sapphire depthchart');
    else {
      // depthchart/ can hold prices.json: the cases go into it, not it into them
      if (await isFolder(join(dir, CASES_DIR))) steps.push(`rmdir ${shown(CASES_DIR)}`);
      steps.push(`mv ${shown(OLD_CASES)} ${shown(CASES_DIR)}`);
    }
  }
  const found = [oldDir && OLD_DIR, oldCases && OLD_CASES].filter(Boolean).map((p) => shown(String(p))).join(' and ');
  return (
    `This folder holds what Depth Chart 0.1.0 (then called Sapphire) recorded, in ${found}. ` +
    `This version reads ${DEPTHCHART_DIR} and ${shown(CASES_DIR)}, and moves nothing itself. ` +
    `To use them, stop Depth Chart, then in ${dir} run: ${steps.join(' && ')}`
  );
}
