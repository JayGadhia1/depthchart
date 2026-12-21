// Folders compared as the disk has them. Whether the config folder lies inside a project folder,
// and whether a folder is the home folder, decide which key seals recordings and what Depth Chart
// warns about, so a path spelt another way must not pass for another folder: on Windows another
// case, / for \, or a short 8.3 name (C:\Users\RUNNER~1); anywhere, a symbolic link.
import { realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * A path as it is on disk: its real path by the system's own call, which gives the names as the
 * disk spells them (their case on macOS and Windows, a short 8.3 name expanded) and follows links.
 * For a path not made yet, its nearest folder that exists, so read, and the rest as given.
 */
export function onDisk(p: string): string {
  const resolved = path.resolve(p);
  let head = resolved;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync.native(head), ...rest.reverse());
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return resolved;
      rest.push(path.basename(head));
      head = parent;
    }
  }
}

const api = (platform: NodeJS.Platform) => (platform === 'win32' ? path.win32 : path.posix);

/**
 * Whether `inner` is `outer` or lies inside it. On Windows, letters' case and / or \ make no
 * difference, as there; elsewhere the path is compared as the disk spells it (see onDisk). Two
 * drives never hold each other.
 */
export function isWithin(outer: string, inner: string, platform: NodeJS.Platform = process.platform): boolean {
  const paths = api(platform);
  // win32's relative compares without case, and takes / for \
  const rel = paths.relative(paths.resolve(outer), paths.resolve(inner));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel));
}

/** Whether two paths name the same folder, as isWithin compares them. */
export const samePath = (a: string, b: string, platform: NodeJS.Platform = process.platform): boolean => isWithin(a, b, platform) && isWithin(b, a, platform);
