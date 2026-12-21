// What a running `start` or `run` says in the terminal when something goes wrong while it serves:
// one quiet line per kind of problem, so that someone who never opens the page still hears of
// it, and a stream of failing calls does not bury the app's own output.

/**
 * The kinds of problem the terminal hears of. Each is said at most once a minute. `folder`: the
 * folder was deleted and made again, or could not be; `taken`: another server took it meanwhile.
 */
export type ProblemKind = 'upstream' | 'stream' | 'disk' | 'path' | 'folder' | 'taken';

/** How long after a line of one kind another of that kind waits. */
export const PROBLEM_EVERY_MS = 60_000;

export interface ProblemLines {
  /** Says `line`, unless a line of this kind was said less than a minute ago. */
  say(kind: ProblemKind, line: string): void;
}

/** Every line starts so, so that under `run` it is not taken for the app's own output. */
const PREFIX = 'Depth Chart: ';

export function createProblemLines(out: ((line: string) => void) | undefined, now: () => number = Date.now): ProblemLines {
  const said = new Map<ProblemKind, number>();
  return {
    say(kind, line) {
      if (!out) return;
      const at = now();
      const last = said.get(kind);
      if (last !== undefined && at - last < PROBLEM_EVERY_MS) return;
      said.set(kind, at);
      try {
        out(`${PREFIX}${line}`);
      } catch {
        // a terminal that went away must not take a call down with it
      }
    },
  };
}

/** The error codes that mean the folder cannot be written: no space, no permission, or a read-only file system. */
const NO_SPACE = new Set(['ENOSPC', 'EDQUOT']);
const NO_WRITE = new Set(['EACCES', 'EPERM', 'EROFS']);

/**
 * What a failure to write in the folder means, in words, or null when it is not one: "the disk is
 * full" or "the folder cannot be written". The system's own text names a temporary file and
 * reads as a fault in Depth Chart; this says what the user can do something about.
 */
export function writeProblem(err: unknown): 'full' | 'read-only' | null {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (typeof code !== 'string') return null;
  if (NO_SPACE.has(code)) return 'full';
  if (NO_WRITE.has(code)) return 'read-only';
  return null;
}
