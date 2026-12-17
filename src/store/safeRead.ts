// The one way Depth Chart reads a file it did not just write in this process. A project
// folder can come from someone else's repository, and git stores symbolic links: a file
// there can point at /dev/zero (endless), /dev/stdin (waits for typing), or a FIFO (waits
// for a writer, holding one of libuv's few file threads while it does). So a file is read
// only when it is a plain file, not a link, and not too large to hold in memory.
import { constants } from 'node:fs';
import fs from 'node:fs/promises';

/** Settings and small state: prices.json, groups.json, server.json. */
export const SMALL_FILE_BYTES = 1024 * 1024;
/** Recordings, kept cases, and run files. A recording larger than this is not written either. */
export const DATA_FILE_BYTES = 25 * 1024 * 1024;

/** A file that is there but will not be read. `reason` reads after the file's name: "is a symbolic link". */
export class RefusedFileError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

const READ_CHUNK_BYTES = 1024 * 1024;

const megabytes = (bytes: number) => (bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${bytes} bytes`);

// O_NOFOLLOW: a link swapped in after the lstat is refused by the open itself.
// O_NONBLOCK: a FIFO swapped in opens at once instead of waiting for a writer.
// Neither exists on Windows, where 0 leaves the open as it was.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * The file's text, read only when it is a regular file of at most `maxBytes`. A symbolic
 * link is refused, wherever it points: Depth Chart never writes one, so one in its folders
 * was put there by hand or by a repository, and following only some would need a check of
 * where it leads that a second link could undo between the check and the read.
 * Rejects with RefusedFileError when the file will not be read, and with the error of the
 * file system otherwise (ENOENT when there is no file).
 */
export async function safeRead(path: string, maxBytes: number): Promise<string> {
  const info = await fs.lstat(path);
  if (info.isSymbolicLink()) throw new RefusedFileError('is a symbolic link');
  if (!info.isFile()) throw new RefusedFileError('is not a regular file');
  if (info.size > maxBytes) throw new RefusedFileError(`is larger than ${megabytes(maxBytes)}`);

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(path, OPEN_FLAGS);
  } catch (err) {
    // the link O_NOFOLLOW found
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') throw new RefusedFileError('is a symbolic link');
    throw err;
  }
  try {
    // checked again on what was opened: the name may have been pointed elsewhere since the lstat
    const opened = await handle.stat();
    if (!opened.isFile()) throw new RefusedFileError('is not a regular file');
    if (opened.size > maxBytes) throw new RefusedFileError(`is larger than ${megabytes(maxBytes)}`);
    // Never more than one byte past the limit, so a file that grows while it is read cannot run on.
    // The first read is sized from the file, plus a byte to notice growth: usually the whole file in
    // one read and a one-byte read to find its end, with no large buffer to clear for each of
    // thousands of small recordings.
    const chunks: Buffer[] = [];
    let length = 0;
    let want = Math.min(opened.size + 1, maxBytes + 1);
    for (;;) {
      // only the bytes read are ever used, so the buffer need not be cleared
      const chunk = Buffer.allocUnsafe(want);
      const { bytesRead } = await handle.read(chunk, 0, want, length);
      if (bytesRead > 0) chunks.push(chunk.subarray(0, bytesRead));
      length += bytesRead;
      if (length > maxBytes) throw new RefusedFileError(`is larger than ${megabytes(maxBytes)}`);
      // only a read of nothing is the end: a FUSE or network file system can read short mid-file
      if (bytesRead === 0) break;
      // the rest of what fstat said; at that size, one byte to find the end; past it (the file grew), chunks
      const toSize = opened.size - length;
      const next = toSize > 0 ? Math.min(READ_CHUNK_BYTES, toSize + 1) : toSize === 0 ? 1 : READ_CHUNK_BYTES;
      want = Math.min(next, maxBytes + 1 - length);
    }
    return Buffer.concat(chunks, length).toString('utf8');
  } finally {
    await handle.close();
  }
}
