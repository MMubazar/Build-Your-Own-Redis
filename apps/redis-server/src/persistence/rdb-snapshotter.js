import {
  serialiseKeyspace,
  writeSnapshotAtomically,
  writeSnapshotAtomicallySync,
  snapshotPath,
} from '@myredis/persistence';
import { PersistenceError } from '@myredis/shared/errors';

/**
 * Taking snapshots, and remembering what happened to the last one.
 *
 * ## `BGSAVE` without `fork`
 *
 * Redis' `BGSAVE` forks. The child inherits a copy-on-write view of memory, walks it at
 * its leisure and writes the file while the parent keeps serving; the snapshot is
 * consistent because the child's pages stop changing the moment it is created.
 *
 * Node has no usable equivalent. `child_process.fork` starts a *new V8 isolate* with no
 * shared heap — the name is borrowed, the mechanism is not — and a worker thread would
 * need the whole dataset structure-cloned across, which costs as much as serialising it.
 *
 * So MyRedis splits the work where the split is actually useful:
 *
 * ```
 * serialise to a Buffer     synchronous   — blocks, and is therefore consistent
 * write, fsync, rename      asynchronous  — the slow part, off the event loop
 * ```
 *
 * The snapshot is still a true point-in-time image, because serialisation runs to
 * completion in one turn of the event loop and nothing can interleave. What differs
 * from the reference is *where the pause is*: Redis pauses for the fork (a page-table
 * copy, then scattered copy-on-write faults while the child runs), MyRedis pauses for
 * the serialisation. On a large dataset that is a real difference and it is measured in
 * `docs/persistence.md` rather than glossed over.
 *
 * `SAVE` blocks for both halves, which is what `SAVE` means on the reference too.
 *
 * ## What "in progress" means here
 *
 * `rdb_bgsave_in_progress` is true only while the *file* is being written, since the
 * serialisation is over before the command returns. A second `BGSAVE` during that window
 * is answered the same way the reference answers it — see {@link backgroundSave}.
 */
export class RdbSnapshotter {
  #keyspace;
  #config;
  #logger;
  #clock;

  #inProgress = false;
  #lastSaveTime;
  #lastStatus = 'ok';
  #lastDurationMs = 0;
  #lastBytes = 0;
  /** Keyspace changes since the last successful save; Redis calls this `dirty`. */
  #changes = 0;
  #saves = 0;
  #backgroundSaves = 0;
  #failures = 0;

  /**
   * @param {object} deps
   * @param {import('@myredis/core').Keyspace} deps.keyspace
   * @param {object} deps.config
   * @param {import('@myredis/shared/logger').Logger} deps.logger
   * @param {{ now(): number, monotonic(): number }} deps.clock
   */
  constructor({ keyspace, config, logger, clock }) {
    this.#keyspace = keyspace;
    this.#config = config;
    this.#logger = logger.child('rdb');
    this.#clock = clock;
    // Redis reports the server's start time until something is actually saved, so
    // `LASTSAVE` never answers zero on a fresh server.
    this.#lastSaveTime = Math.floor(clock.now() / 1000);
  }

  get isSaving() {
    return this.#inProgress;
  }

  /** Unix **seconds**, which is what `LASTSAVE` replies with. */
  get lastSaveTime() {
    return this.#lastSaveTime;
  }

  get path() {
    return snapshotPath(
      this.#config.persistence.dataDirResolved,
      this.#config.persistence.dbFilename,
    );
  }

  /**
   * Counts a keyspace change. Wired to the same hook `WATCH` and blocking use.
   *
   * A deliberate approximation: Redis increments `server.dirty` by the number of
   * *elements* a command touched, so `SADD k a b c` adds three. MyRedis counts one per
   * changed **key**, because that is what the hook reports. The number exists to answer
   * "is a save worth taking", and both answer that equally well — but it is not the same
   * number, so it is written down rather than presented as identical.
   */
  onKeyChange() {
    this.#changes += 1;
  }

  get stats() {
    return {
      changesSinceLastSave: this.#changes,
      bgsaveInProgress: this.#inProgress,
      lastSaveTime: this.#lastSaveTime,
      lastStatus: this.#lastStatus,
      lastDurationMs: this.#lastDurationMs,
      lastBytes: this.#lastBytes,
      saves: this.#saves,
      backgroundSaves: this.#backgroundSaves,
      failures: this.#failures,
      path: this.path,
    };
  }

  /**
   * `SAVE`. Serialises and writes, and does not return until the bytes are on disk.
   *
   * **Synchronous on purpose.** `SAVE` blocks the reference server for its whole
   * duration, and that is the documented reason nobody should call it on a large
   * dataset in production. Writing the file asynchronously here would serve other
   * clients during a `SAVE` — nicer, and a divergence from the one property the command
   * is defined by. It also keeps the command executor synchronous, which everything
   * else in the request path depends on.
   *
   * @returns {{ bytes: number, keys: number, durationMs: number }}
   * @throws {PersistenceError}
   */
  save() {
    const startedAt = this.#clock.monotonic();
    const snapshot = this.#serialise();

    try {
      writeSnapshotAtomicallySync({
        directory: this.#config.persistence.dataDirResolved,
        filename: this.#config.persistence.dbFilename,
        bytes: snapshot.bytes,
      });
    } catch (error) {
      this.#recordFailure(error);
      throw new PersistenceError(`could not write the snapshot: ${error.message}`, {
        context: { path: this.path },
      });
    }

    this.#recordSuccess(snapshot, this.#clock.monotonic() - startedAt);
    this.#saves += 1;
    this.#logger.info('snapshot written', {
      keys: snapshot.keys,
      bytes: snapshot.bytes.length,
      durationMs: Number(this.#lastDurationMs.toFixed(3)),
    });
    return { bytes: snapshot.bytes.length, keys: snapshot.keys, durationMs: this.#lastDurationMs };
  }

  /**
   * `BGSAVE`. Serialises **now** — so the snapshot is of this instant — and writes the
   * file without waiting.
   *
   * Returns as soon as the bytes exist in memory, which is why the reply is
   * `+Background saving started` and not a result. A failure afterwards can only be
   * reported through the log and `rdb_last_bgsave_status`, exactly as it is on the
   * reference, where the child's exit code arrives long after the reply did.
   *
   * @returns {boolean} false when one was already running, so the caller can decide
   */
  backgroundSave() {
    if (this.#inProgress) return false;

    const startedAt = this.#clock.monotonic();
    // Synchronous, and that is the point: taken here, the image cannot change while the
    // file is being written.
    const snapshot = this.#serialise();
    this.#inProgress = true;

    void writeSnapshotAtomically({
      directory: this.#config.persistence.dataDirResolved,
      filename: this.#config.persistence.dbFilename,
      bytes: snapshot.bytes,
    })
      .then(() => {
        this.#recordSuccess(snapshot, this.#clock.monotonic() - startedAt);
        this.#backgroundSaves += 1;
        this.#logger.info('background snapshot written', {
          keys: snapshot.keys,
          bytes: snapshot.bytes.length,
          durationMs: Number(this.#lastDurationMs.toFixed(3)),
        });
      })
      .catch((error) => {
        this.#recordFailure(error);
        // Nobody is waiting for this. An unhandled rejection would take the process
        // down over a failed save, which is a far worse outcome than a failed save.
        this.#logger.error('background snapshot failed', { err: error, path: this.path });
      })
      .finally(() => {
        this.#inProgress = false;
      });

    return true;
  }

  #serialise() {
    return serialiseKeyspace(this.#keyspace, { now: this.#clock.now() });
  }

  #recordSuccess(snapshot, durationMs) {
    this.#lastSaveTime = Math.floor(this.#clock.now() / 1000);
    this.#lastStatus = 'ok';
    this.#lastDurationMs = durationMs;
    this.#lastBytes = snapshot.bytes.length;
    // Reset only on success. Leaving the counter alone after a failure is what lets an
    // operator see that changes are piling up unsaved.
    this.#changes = 0;
  }

  #recordFailure() {
    this.#lastStatus = 'err';
    this.#failures += 1;
  }
}
