import { TransactionError } from '@myredis/shared/errors';
import { SHARED, encodeArrayOf } from '@myredis/protocol';
import { KeyEvent, encodeKey } from '@myredis/core';
import { WatchRegistry } from './watch-registry.js';

/**
 * `MULTI`, `EXEC`, `DISCARD`, `WATCH`, `UNWATCH` — the whole of Phase 7's state.
 *
 * ## What a Redis transaction is, and is not
 *
 * It is **not** a database transaction. There is no rollback: a command that fails
 * mid-`EXEC` leaves everything before it applied, and everything after it still runs.
 * What `MULTI`/`EXEC` actually guarantees is **isolation** — the queued commands run
 * back to back with nothing interleaved — and that falls out for free on a
 * single-threaded server, because the whole batch runs inside one turn of the event
 * loop.
 *
 * `WATCH` supplies the missing half: optimistic concurrency control. Declare the keys
 * your transaction depends on, and `EXEC` refuses to run if any of them moved. The
 * client retries. No locks, so no writer is ever blocked and no deadlock is possible.
 *
 * ## The three states a client can be in
 *
 * ```
 *              WATCH k                MULTI                 EXEC / DISCARD
 *   normal  ───────────>  watching  ─────────>  queueing  ──────────────────> normal
 *      ^                     │                     │                            │
 *      └─────────────────────┴─── UNWATCH ─────────┘         watches cleared ────┘
 * ```
 *
 * `WATCH` before `MULTI` is not a convention, it is the only order that works: `WATCH`
 * inside `MULTI` is an error, because a watch queued for later would be established
 * *after* the check it exists to inform.
 *
 * ## Two different failures, two different replies
 *
 * | What went wrong | When | `EXEC` answers |
 * | --- | --- | --- |
 * | a command failed to queue (unknown, bad arity) | queue time | `-EXECABORT …` |
 * | a watched key was touched | any time before `EXEC` | `*-1` (nil array) |
 *
 * The first is a **client bug** — the transaction could never have run — so it is an
 * error. The second is ordinary contention, so it is a nil reply the client is
 * expected to handle by retrying. When both apply, `EXECABORT` wins; verified.
 *
 * A runtime error inside `EXEC` is neither: it becomes one element of the reply array
 * and the rest of the transaction proceeds.
 */
export class TransactionManager {
  #keyspace;
  #runCommand;
  #registry;

  /**
   * @param {object} deps
   * @param {import('@myredis/core').Keyspace} deps.keyspace
   * @param {(client: object, command: object) => Buffer} deps.runCommand The
   *   executor's single-command path. Injected rather than imported: `EXEC` has to run
   *   commands, and the executor has to know about queueing, so one of the two
   *   directions has to be a callback.
   */
  constructor({ keyspace, runCommand }) {
    this.#keyspace = keyspace;
    this.#runCommand = runCommand;
    this.#registry = new WatchRegistry({
      markDirty: (client) => {
        client.watchBroken = true;
      },
    });
  }

  get watchRegistry() {
    return this.#registry;
  }

  get stats() {
    return { watchedKeys: this.#registry.size };
  }

  // ── the keyspace hook ───────────────────────────────────────────────────────

  /**
   * Wired to `Keyspace`'s `onKeyChange`, which fires for every mutation.
   *
   * The rule this implements is narrower than it looks: a watch breaks when the key
   * was **written**, not when its value changed. `SET k v` over an identical `v`
   * still breaks it, and a write that did nothing — `SETNX` on an existing key, `DEL`
   * of a missing one, `SREM` of an absent member — does not, because those never
   * signal at all. Both halves verified against the reference.
   *
   * @param {string} event One of {@link KeyEvent}.
   * @param {string | null} key latin1; `null` for a whole-database flush.
   * @param {number} db
   */
  onKeyChange(event, key, db) {
    if (this.#registry.isEmpty) return;

    if (key === null) {
      // A flush. It is announced *before* the keys go, so existence is still
      // answerable — and it has to be, because only keys that actually existed
      // break a watch.
      if (event !== KeyEvent.DELETED) return;
      const database = this.#keyspace.get(db);
      this.#registry.touchDatabase(db, (watched) => database.engine.has(watched));
      return;
    }

    this.#registry.touch(db, key);
  }

  // ── client lifecycle ────────────────────────────────────────────────────────

  /** Every client starts with no transaction, no watches and a clean CAS flag. */
  reset(client) {
    if (client.watchedKeys.size > 0) {
      this.#registry.removeAll(client, client.watchedKeys);
      client.watchedKeys.clear();
    }
    client.transaction = null;
    client.watchBroken = false;
  }

  /** Called when a connection goes away, so the registry does not leak entries. */
  onDisconnect(client) {
    this.reset(client);
  }

  // ── the commands ────────────────────────────────────────────────────────────

  /** `MULTI`. */
  begin(client) {
    if (client.transaction !== null) throw TransactionError.nestedMulti();
    client.transaction = { queue: [], dirty: false };
    return SHARED.ok;
  }

  /** `DISCARD`. Throws away the queue *and* the watches. */
  discard(client) {
    if (client.transaction === null) throw TransactionError.discardWithoutMulti();
    this.reset(client);
    return SHARED.ok;
  }

  /** `WATCH key [key …]`. */
  watch(client, keyBuffers) {
    // Not merely disallowed but meaningless: a queued `WATCH` would take effect after
    // `EXEC` had already decided whether to run.
    if (client.transaction !== null) throw TransactionError.watchInsideMulti();

    for (const keyBuffer of keyBuffers) {
      const key = encodeKey(keyBuffer);
      let keys = client.watchedKeys.get(client.db);
      if (keys === undefined) {
        keys = new Set();
        client.watchedKeys.set(client.db, keys);
      }
      // `WATCH k k` and `WATCH k` twice are both fine; the set makes them idempotent.
      keys.add(key);
      this.#registry.add(client.db, key, client);
    }

    return SHARED.ok;
  }

  /**
   * `UNWATCH`. Always succeeds, even with nothing watched, and — unlike `DISCARD` —
   * leaves any open `MULTI` alone.
   *
   * It is queueable inside `MULTI`, and doing so does nothing useful: `EXEC` checks
   * the watches before it runs a single queued command, so an `UNWATCH` sitting in the
   * queue arrives too late to save the transaction. Reproduced deliberately; verified.
   */
  unwatch(client) {
    if (client.watchedKeys.size > 0) {
      this.#registry.removeAll(client, client.watchedKeys);
      client.watchedKeys.clear();
    }
    client.watchBroken = false;
    return SHARED.ok;
  }

  /** `EXEC`. */
  exec(client) {
    const transaction = client.transaction;
    if (transaction === null) throw TransactionError.execWithoutMulti();

    try {
      // Leaving `MULTI` happens on every path, including both failures: after an
      // aborted `EXEC` the connection is back to normal and a fresh `MULTI` works.
      client.transaction = null;

      if (transaction.dirty) throw TransactionError.aborted();
      if (this.#watchesBroken(client)) return SHARED.nilArray;

      // Nothing inside a transaction may park the connection: the batch runs to
      // completion in one turn of the event loop, so there is nobody who could wake it.
      // `BLPOP` therefore answers nil instead of blocking. Verified.
      client.denyBlocking = true;
      try {
        const replies = new Array(transaction.queue.length);
        for (let i = 0; i < transaction.queue.length; i += 1) {
          replies[i] = this.#runQueued(client, transaction.queue[i]);
        }
        return encodeArrayOf(replies);
      } finally {
        client.denyBlocking = false;
      }
    } finally {
      // `EXEC` always ends the watch, whether it ran, aborted or was discarded.
      this.unwatch(client);
    }
  }

  // ── queueing, called from the executor ──────────────────────────────────────

  /**
   * Whether this command should go on the queue instead of running.
   *
   * `MULTI`, `EXEC`, `DISCARD` and `WATCH` carry `no-multi` and so run immediately —
   * a queued `EXEC` could never execute itself. Everything else queues, `UNWATCH`
   * and `SELECT` included.
   */
  shouldQueue(client, definition) {
    return client.transaction !== null && !definition.hasFlag('no-multi');
  }

  queue(client, command) {
    client.transaction.queue.push(command);
    return SHARED.queued;
  }

  /**
   * `EXEC` was itself rejected before it could run — by arity, or by the auth gate.
   *
   * The reference reports this as `EXECABORT` carrying the underlying reason, and
   * discards the transaction on the way, rather than answering the plain error a
   * rejected command normally gets. See {@link TransactionError.abortedBecause}.
   *
   * **Whether the reason carries its error code depends on where the rejection came
   * from**, which is not a distinction anyone would invent:
   *
   * ```
   * EXEC extra           →  …because of: wrong number of arguments for 'exec' command
   * EXEC (unauthenticated) → …because of: NOAUTH Authentication required.
   * ```
   *
   * In the C, the first comes from `rejectCommandFormat`, which builds a bare string,
   * and the second from `rejectCommand(c, shared.noautherr)`, which passes a whole
   * pre-rendered error frame that `execCommandAbort` only strips the leading `-` from.
   * The shared frames are exactly the ones with a code other than `ERR` — `NOAUTH`,
   * `OOM`, `LOADING` — so "keep the code unless it is `ERR`" reproduces both, and will
   * reproduce the memory ceiling in Phase 15 without another special case.
   */
  abortForRejectedExec(client, error) {
    this.reset(client);
    const reason =
      error.code !== undefined && error.code !== 'ERR'
        ? error.respMessage
        : (error.detail ?? String(error.message));
    return TransactionError.abortedBecause(reason);
  }

  /**
   * Poisons the transaction so `EXEC` refuses to run it.
   *
   * Called for the failures Redis calls `flagTransaction` on — an unknown command, a
   * wrong argument count — and for nothing else. An error raised by a command that
   * genuinely *ran* does not poison anything, which is why `WATCH` inside `MULTI`
   * returns its error and leaves the transaction executable. Verified.
   */
  flagDirty(client) {
    if (client.transaction !== null) client.transaction.dirty = true;
  }

  // ── internals ───────────────────────────────────────────────────────────────

  /**
   * Two independent reasons a watch is broken.
   *
   * The second is easy to miss and the reference really does implement it: a watched
   * key whose TTL has passed aborts `EXEC` **even if nothing has collected it yet**.
   * Proven by watching a key with a short TTL on a server with active expiry switched
   * off — `DBSIZE` reads 1 before and after, so nothing touched the key, and `EXEC`
   * still answers nil. Without this check MyRedis would run a transaction guarded on
   * a key the client would see as gone.
   */
  #watchesBroken(client) {
    if (client.watchBroken) return true;
    if (client.watchedKeys.size === 0) return false;

    for (const [db, keys] of client.watchedKeys) {
      const database = this.#keyspace.get(db);
      for (const key of keys) {
        if (database.isExpiredKey(key)) return true;
      }
    }
    return false;
  }

  /**
   * Runs one queued command, turning an operational failure into an error *element*
   * rather than an aborted transaction.
   *
   * This is the "no rollback" property made concrete: `INCR` on a string yields an
   * error in slot 2, and slot 3 runs anyway. Redis behaves identically, and the
   * reason it can is that these errors are all detected before anything was written.
   */
  #runQueued(client, command) {
    try {
      return this.#runCommand(client, command);
    } catch (error) {
      // A non-operational error is a bug in the server, not a client mistake. Let it
      // out: the connection layer logs and closes, which is far better than burying
      // it inside an array element.
      if (error.operational !== true) throw error;
      return error.toWire();
    }
  }
}
