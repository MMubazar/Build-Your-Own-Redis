import { open, mkdir, rename, unlink } from 'node:fs/promises';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Writing a snapshot so that a crash can never leave a broken one in its place.
 *
 * The obvious implementation — open the real file, write, close — has a window in which
 * the file on disk is a truncated snapshot. A machine that loses power inside that
 * window comes back with a `dump.rdb` that is half a database, and the loader either
 * refuses it or, worse, accepts a prefix. The snapshot that existed before is already
 * gone.
 *
 * So the write goes somewhere else first:
 *
 * ```
 * 1. write   temp-<pid>-<n>.rdb        a name nothing else will pick
 * 2. fsync   the file                  bytes are on the medium, not in a cache
 * 3. rename  onto dump.rdb             atomic within a filesystem
 * 4. fsync   the directory             the rename itself is durable
 * ```
 *
 * Step 3 is the one that buys the property: POSIX `rename` over an existing path either
 * happens or does not, so a reader sees the old snapshot or the new one and never a
 * mixture. Steps 2 and 4 are what make that true after a power cut rather than merely
 * after a process crash — without the directory fsync the rename itself can still sit
 * in a cache, and the file can come back under its temporary name.
 *
 * Redis does exactly this in `rdbSave`: temp file, `fsync`, `rename`, `fsyncFileDir`.
 *
 * ## Why there are two of everything
 *
 * `SAVE` **blocks the server**, on the reference and here, so it uses the synchronous
 * calls; wrapping async I/O in a command that is supposed to block would hand other
 * clients a window Redis does not give them. `BGSAVE` has already taken its consistent
 * image by the time the bytes are written, so it uses the async ones and keeps the
 * event loop free. The pair below is the same four steps twice, and the duplication is
 * preferred to a callback-shaped abstraction over `fs` and `fs/promises`.
 */

let temporaryCounter = 0;

/**
 * The temporary name. The pid keeps two servers sharing a directory apart; the counter
 * keeps two saves from the same server apart, which `BGSAVE` makes possible.
 */
function temporaryName() {
  temporaryCounter += 1;
  return `temp-${process.pid}-${temporaryCounter}.rdb`;
}

/**
 * @param {object} options
 * @param {string} options.directory
 * @param {string} options.filename
 * @param {Buffer} options.bytes
 * @returns {Promise<{ path: string, bytes: number }>}
 */
export async function writeSnapshotAtomically({ directory, filename, bytes }) {
  await mkdir(directory, { recursive: true });

  const finalPath = join(directory, filename);
  const temporaryPath = join(directory, temporaryName());

  let handle;
  try {
    handle = await open(temporaryPath, 'wx');
    await handle.writeFile(bytes);
    // Before the rename, not after: renaming a file whose contents are still in the
    // page cache would publish a name that may point at nothing.
    await handle.sync();
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
  await handle.close();

  try {
    await rename(temporaryPath, finalPath);
  } catch (error) {
    // A directory slowly filling with `temp-*.rdb` is a confusing way to learn that
    // saving is broken.
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }

  await syncDirectoryAsync(directory);
  return { path: finalPath, bytes: bytes.length };
}

/**
 * The same four steps, blocking. Used by `SAVE`, which is supposed to block.
 *
 * @param {object} options
 * @param {string} options.directory
 * @param {string} options.filename
 * @param {Buffer} options.bytes
 * @returns {{ path: string, bytes: number }}
 */
export function writeSnapshotAtomicallySync({ directory, filename, bytes }) {
  mkdirSync(directory, { recursive: true });

  const finalPath = join(directory, filename);
  const temporaryPath = join(directory, temporaryName());

  let descriptor;
  try {
    descriptor = openSync(temporaryPath, 'wx');
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    safeUnlinkSync(temporaryPath);
    throw error;
  }

  try {
    renameSync(temporaryPath, finalPath);
  } catch (error) {
    safeUnlinkSync(temporaryPath);
    throw error;
  }

  syncDirectorySync(directory);
  return { path: finalPath, bytes: bytes.length };
}

/**
 * Makes the rename itself durable.
 *
 * Best-effort, in both forms: some platforms refuse to open a directory for this, and
 * on those the rename is already atomic with respect to a process crash — only a power
 * cut can expose the difference. Failing the whole save over it would trade a real
 * snapshot for a theoretical one.
 */
async function syncDirectoryAsync(directory) {
  let handle;
  try {
    handle = await open(directory, 'r');
    await handle.sync();
  } catch {
    // Deliberately swallowed; see above.
  } finally {
    await handle?.close().catch(() => {});
  }
}

function syncDirectorySync(directory) {
  let descriptor;
  try {
    descriptor = openSync(directory, 'r');
    fsyncSync(descriptor);
  } catch {
    // Deliberately swallowed; see above.
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        /* already gone */
      }
    }
  }
}

function safeUnlinkSync(path) {
  try {
    unlinkSync(path);
  } catch {
    /* it may never have been created */
  }
}

/** Where a snapshot would go, without writing anything. For `INFO` and for errors. */
export function snapshotPath(directory, filename) {
  return join(directory, filename);
}
