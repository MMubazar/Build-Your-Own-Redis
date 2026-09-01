/**
 * The index behind `WATCH`: which clients are watching which key, in which database.
 *
 * `WATCH` is optimistic locking, so the check is cheap and the failure is a retry:
 * a client declares the keys its transaction depends on, and `EXEC` refuses to run if
 * any of them was written in the meantime. Nothing is locked and no writer is ever
 * blocked — the *reader* pays, by having to try again.
 *
 * ## Why an index rather than a scan
 *
 * The naive version keeps the watched keys on each client and, on every write, asks
 * every connected client whether it cares. That is O(clients) **on the write path**,
 * which is the hottest path in the server, and it costs that much even when nobody is
 * watching anything at all.
 *
 * So the map runs the other way: key to watchers, exactly as Redis' `db->watched_keys`
 * does. A write costs one `Map.get` that usually misses, and `isEmpty` short-circuits
 * even that when no client is watching.
 *
 * ```
 * #byDb   0 -> { "cart:9" -> {clientA, clientB},  "stock:1" -> {clientA} }
 *         3 -> { "job:7"  -> {clientC} }
 * ```
 *
 * Nesting by database rather than concatenating `db:key` avoids building a string on
 * every write, and keeps the databases genuinely separate — which they are: watching
 * `k` in db 0 is untouched by a write to `k` in db 1. Verified on the reference.
 *
 * | Operation | Cost |
 * | --- | --- |
 * | `touch` with nothing watched | one `Map.size` check |
 * | `touch` with watchers | O(watchers of that key) |
 * | `add`, `remove` | O(1) |
 * | `touchDatabase` (`FLUSHDB`) | O(keys watched in that database) |
 */
export class WatchRegistry {
  /** @type {Map<number, Map<string, Set<object>>>} database index -> key -> watchers */
  #byDb = new Map();
  #markDirty;
  #pairs = 0;

  /**
   * @param {object} deps
   * @param {(watcher: object) => void} deps.markDirty Called once per watcher whose
   *   key was touched. Kept as a callback so this class never learns what a client is.
   */
  constructor({ markDirty }) {
    this.#markDirty = markDirty;
  }

  /** True when no client is watching anything, which is the overwhelmingly common case. */
  get isEmpty() {
    return this.#byDb.size === 0;
  }

  /** Total (watcher, key) pairs. Reported through `INFO`. */
  get size() {
    return this.#pairs;
  }

  /**
   * @param {number} db
   * @param {string} key latin1
   * @param {object} watcher
   * @returns {boolean} false when this watcher already watched this key
   */
  add(db, key, watcher) {
    let keys = this.#byDb.get(db);
    if (keys === undefined) {
      keys = new Map();
      this.#byDb.set(db, keys);
    }

    let watchers = keys.get(key);
    if (watchers === undefined) {
      watchers = new Set();
      keys.set(key, watchers);
    }

    if (watchers.has(watcher)) return false;
    watchers.add(watcher);
    this.#pairs += 1;
    return true;
  }

  /**
   * @param {number} db
   * @param {string} key latin1
   * @param {object} watcher
   */
  remove(db, key, watcher) {
    const keys = this.#byDb.get(db);
    if (keys === undefined) return false;
    const watchers = keys.get(key);
    if (watchers === undefined || !watchers.delete(watcher)) return false;

    this.#pairs -= 1;
    // Prune empty containers so `isEmpty` stays honest — otherwise one client that
    // watched once and disconnected would keep the write-path short-circuit off
    // forever.
    if (watchers.size === 0) keys.delete(key);
    if (keys.size === 0) this.#byDb.delete(db);
    return true;
  }

  /**
   * Marks everyone watching this key.
   *
   * Called for **every** key mutation in the server, so the early return matters more
   * than anything else here.
   *
   * @param {number} db
   * @param {string} key latin1
   */
  touch(db, key) {
    if (this.#byDb.size === 0) return;
    const keys = this.#byDb.get(db);
    if (keys === undefined) return;
    const watchers = keys.get(key);
    if (watchers === undefined) return;

    for (const watcher of watchers) this.#markDirty(watcher);
  }

  /**
   * `FLUSHDB` and `FLUSHALL`: marks watchers of keys that **currently exist**.
   *
   * The existence test is not an optimisation. Watching a key that does not exist and
   * then flushing the database leaves the transaction intact on the reference server,
   * because the flush did not remove anything the watcher was waiting on. Verified;
   * marking unconditionally would abort transactions Redis lets through.
   *
   * This must therefore run *before* the keys are gone, which is why
   * `Database#clear` announces the flush ahead of performing it.
   *
   * @param {number} db
   * @param {(key: string) => boolean} exists
   */
  touchDatabase(db, exists) {
    if (this.#byDb.size === 0) return;
    const keys = this.#byDb.get(db);
    if (keys === undefined) return;

    for (const [key, watchers] of keys) {
      if (!exists(key)) continue;
      for (const watcher of watchers) this.#markDirty(watcher);
    }
  }

  /**
   * Drops every registration a watcher holds. `UNWATCH`, `EXEC`, `DISCARD` and
   * disconnection all end here.
   *
   * @param {object} watcher
   * @param {Iterable<[number, Set<string>]>} entries the watcher's own db -> keys map
   */
  removeAll(watcher, entries) {
    for (const [db, keys] of entries) {
      for (const key of keys) this.remove(db, key, watcher);
    }
  }
}
