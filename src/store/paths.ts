import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

/** An id that is not in Depth Chart's own format. Ids become file names, so nothing else is accepted. */
export class InvalidIdError extends Error {
  constructor() {
    super('not a valid recording id');
  }
}

const ID = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/;

/** '<YYYYMMDD>T<HHMMSSmmm>Z-<8 hex>': sorts by time, and says which day folder it lives in. */
export function newRecordingId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:.]/g, '');
  return `${stamp}-${randomBytes(4).toString('hex')}`;
}

export function isValidId(id: string): boolean {
  return typeof id === 'string' && ID.test(id);
}

function checked(id: string): string {
  if (!isValidId(id)) throw new InvalidIdError();
  return id;
}

export const DEPTHCHART_DIR = '.depthchart';
export const RECORDINGS_DIR = join(DEPTHCHART_DIR, 'recordings');
export const CASES_DIR = join('depthchart', 'cases');

/** .depthchart/recordings/<YYYY-MM-DD>/<id>.json */
export function recordingPath(projectDir: string, id: string): string {
  checked(id);
  const day = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`;
  return join(projectDir, RECORDINGS_DIR, day, `${id}.json`);
}

/** depthchart/cases/<id>.json */
export function casePath(projectDir: string, id: string): string {
  return join(projectDir, CASES_DIR, `${checked(id)}.json`);
}
