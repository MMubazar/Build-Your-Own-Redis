import { MinHeap, ScanIndex } from '@myredis/data-structures';

/** Compares expiry-index entries by their due time. */
const byExpiry = (a, b) => a.at - b.at;

/**
 * Rebuild the expiry index once stale entries outnumber live ones by this factor.
 *
 * The session-refresh pattern — `EXPIRE session 3600` on every request — pushes a
 * fresh heap entry each time and leaves the previous one stale. Without compaction a
 * long-lived, frequently-refreshed key would grow the heap without bound.
 */
const EXPIRY_INDEX_STALE_FACTOR = 2;
const EXPIRY_INDEX_MIN_COMPACT_SIZE = 64;

/**
 * The raw keyspace of one logical database: a dictionary, a sparse expiry
 * dictionary, and a min-heap index over that expiry dictionary.
 *
 * ## What this layer deliberately does *not* do
 *
 * It stores an expiry timestamp but **never acts on it**. `get('k')` returns a
 * logically expired value quite happily. Applying expiry semantics — lazy
 * deletion, hiding the key from reads — belongs to {@link Database}, one layer up.
 *
 * That split is not ceremony. "Does this key exist?" has two legitimate answers:
 * the storage answer (is there an entry?) and the semantic answer (is there an
 * entry that has not expired?). `DBSIZE` wants the first, `GET` wants the second,
 * and conflating them is how an implementation ends up with a `DBSIZE` that
 * disagrees with itself. Keeping the mechanical layer honest also makes it
 * testable without a clock.
 *
 * The two maps mirror Redis' `db->dict` and `db->expires`. Keeping expiry separate
 * means the common case (no TTL) costs nothing, and Phase 5's active cycle can
 * sample only keys that can actually expire instead of scanning the whole keyspace.
 *
 * Keys are `latin1` strings; see `key-codec.js` for why.
 */
export class StorageEngine {
  /** @type {Map<string, import('./redis-value.js').RedisValue>} */
  #data = new Map();
  /** @type {Map<string, number>} Absolute expiry, wall-clock ms. Sparse. Authoritative. */
  #expires = new Map();

  /**
   * Min-heap of `{ at, key }` ordered by due time — a *hint*, not a source of truth.
   *
   * `#expires` is authoritative; this only answers "what is due soonest?" in O(1) so
   * the active cycle costs nothing when nothing is expiring.
   *
   * Entries are never removed on `PERSIST`, `DEL`, or a re-`EXPIRE`, because a binary
   * heap cannot delete an arbitrary item without an item-to-position index maintained
   * on every sift. Instead they go **stale** and are validated on the way out: an
   * entry whose `at` no longer matches `#expires` is discarded. That is the standard
   * lazy-invalidation trade, and it keeps `EXPIRE` at a plain O(log n) push.
   */
  #expiryIndex = new MinHeap(byExpiry);

  /**
   * Cursor support for `SCAN`, built on first use and maintained from then on.
   *
   * `null` until something scans: a server that never issues `SCAN` carries no
   * per-key index at all, and one that does pays O(n) once. After that, `set` and
   * `delete` keep it current for the cost of a null check.
   *
   * @type {import('@myredis/data-structures').ScanIndex<string> | null}
   */
  #scanIndex = null;

  /** Stale entries discarded so far, and how many are live, for compaction. */
  #staleDiscarded = 0;

  /** Lifetime counters for `INFO stats` (Phase 17). */
  #keysWritten = 0;
  #keysDeleted = 0;
  #keysExpired = 0;

  /**
   * Number of entries in the dictionary.
   *
   * This is what `DBSIZE` reports, and it **includes keys that are logically
   * expired but not yet collected** — matching Redis, whose `dbsizeCommand` is a
   * plain `dictSize(db->dict)`. A `DBSIZE` of 1 alongside a `GET` returning nil is
   * therefore correct behaviour, not a bug.
   */
  get size() {
    return this.#data.size;
  }

  /** How many keys carry an expiry. `INFO keyspace` reports this as `expires`. */
  get expiresSize() {
    return this.#expires.size;
  }

  get stats() {
    return {
      keys: this.#data.size,
      expires: this.#expires.size,
      keysWritten: this.#keysWritten,
      keysDeleted: this.#keysDeleted,
      keysExpired: this.#keysExpired,
      expiryIndexSize: this.#expiryIndex.size,
      expiryIndexStaleDiscarded: this.#staleDiscarded,
      // `null` rather than 0 while nothing has scanned, so an operator can tell
      // "no index" apart from "an empty one".
      scanIndexCapacity: this.#scanIndex === null ? null : this.#scanIndex.capacity,
      scanIndexTombstones: this.#scanIndex === null ? null : this.#scanIndex.tombstones,
    };
  }

  /**
   * Raw fetch. Does **not** consider expiry; use `Database#lookup` for that.
   *
   * @param {string} key
   * @returns {import('./redis-value.js').RedisValue | undefined}
   */
  get(key) {
    return this.#data.get(key);
  }

  /**
   * Raw existence. Does **not** consider expiry.
   * @param {string} key
   */
  has(key) {
    return this.#data.has(key);
  }

  /**
   * Stores a value, replacing whatever was there regardless of its type.
   *
   * Type-agnostic on purpose: `SET` on a key holding a list succeeds on the
   * reference server, verified. Commands that must reject a type mismatch check it
   * themselves before writing.
   *
   * @param {string} key
   * @param {import('./redis-value.js').RedisValue} value
   * @returns {boolean} true when an existing key was replaced
   */
  set(key, value) {
    const replaced = this.#data.has(key);
    this.#data.set(key, value);
    if (this.#scanIndex !== null && !replaced) this.#scanIndex.add(key);
    this.#keysWritten += 1;
    return replaced;
  }

  /**
   * Removes a key and any expiry it carried.
   *
   * @param {string} key
   * @param {boolean} [expired=false] Count it as an expiry rather than a deletion.
   * @returns {boolean} whether anything was removed
   */
  delete(key, expired = false) {
    const removed = this.#data.delete(key);
    this.#expires.delete(key);
    if (removed && this.#scanIndex !== null) this.#scanIndex.remove(key);
    if (removed) {
      if (expired) this.#keysExpired += 1;
      else this.#keysDeleted += 1;
    }
    return removed;
  }

  /**
   * Empties the keyspace.
   * @returns {number} how many keys were removed
   */
  clear() {
    const removed = this.#data.size;
    this.#data.clear();
    this.#expires.clear();
    this.#expiryIndex.clear();
    // A database with no keys left has no in-flight iteration to protect, so this is
    // the one safe moment to reclaim the slot array outright.
    if (this.#scanIndex !== null) this.#scanIndex.clear();
    this.#keysDeleted += removed;
    return removed;
  }

  /** Live iterator over stored keys. No array is allocated. */
  keys() {
    return this.#data.keys();
  }

  /** Live iterator over `[key, value]` pairs. */
  entries() {
    return this.#data.entries();
  }

  /** Live iterator over keys that carry an expiry — Phase 5 samples from this. */
  expiringKeys() {
    return this.#expires.keys();
  }

  /**
   * Absolute expiry for a key, or `undefined` when it never expires.
   * @param {string} key
   * @returns {number | undefined}
   */
  expiresAt(key) {
    return this.#expires.get(key);
  }

  /**
   * Attaches an absolute expiry. Recording an expiry for a key that does not exist
   * would strand an entry in the sparse map, so it is refused.
   *
   * @param {string} key
   * @param {number} atMs Wall-clock milliseconds.
   * @returns {boolean} whether the expiry was recorded
   */
  setExpiry(key, atMs) {
    if (!this.#data.has(key)) return false;
    this.#expires.set(key, atMs);
    // Always push, even when replacing an existing expiry. The previous entry goes
    // stale and is discarded when it surfaces; see the field comment.
    this.#expiryIndex.push({ at: atMs, key });
    return true;
  }

  /**
   * Removes an expiry, leaving the value in place.
   * @param {string} key
   * @returns {boolean} whether the key had one
   */
  clearExpiry(key) {
    return this.#expires.delete(key);
  }

  /**
   * Due time of the soonest-expiring key, or `undefined` when nothing can expire.
   *
   * O(1) plus the cost of discarding any stale entries sitting at the top, which is
   * work that would have to happen eventually anyway.
   *
   * @returns {number | undefined}
   */
  nextExpiryAt() {
    for (;;) {
      const top = this.#expiryIndex.peek();
      if (top === undefined) return undefined;
      if (this.#expires.get(top.key) === top.at) return top.at;
      this.#expiryIndex.pop();
      this.#staleDiscarded += 1;
    }
  }

  /**
   * Collects up to `limit` keys whose expiry has passed, **without deleting them**.
   *
   * Deletion is the semantic layer's job — it has to notify — so this only
   * identifies. It stops at the first entry that is not yet due: the heap is ordered,
   * so nothing behind it can be due either.
   *
   * @param {number} nowMs
   * @param {number} limit
   * @returns {{ keys: string[], examined: number }}
   */
  takeDueKeys(nowMs, limit) {
    const keys = [];
    let examined = 0;

    while (keys.length < limit) {
      const top = this.#expiryIndex.peek();
      if (top === undefined) break;
      if (top.at > nowMs) break;

      this.#expiryIndex.pop();
      examined += 1;

      if (this.#expires.get(top.key) === top.at) keys.push(top.key);
      else this.#staleDiscarded += 1;
    }

    return { keys, examined };
  }

  /**
   * Rebuilds the expiry index from the authoritative map when stale entries have
   * accumulated, dropping them all in O(n).
   *
   * @returns {boolean} whether a rebuild happened
   */
  compactExpiryIndex() {
    const live = this.#expires.size;
    if (this.#expiryIndex.size < EXPIRY_INDEX_MIN_COMPACT_SIZE) return false;
    if (this.#expiryIndex.size <= live * EXPIRY_INDEX_STALE_FACTOR) return false;

    const entries = [];
    for (const [key, at] of this.#expires) entries.push({ at, key });
    this.#expiryIndex.rebuild(entries);
    return true;
  }

  /**
   * Whether a key's expiry has passed.
   *
   * Uses `>=` rather than `>`: an expiry set for exactly *now* has arrived. Redis
   * treats `PEXPIRE key 0` as an immediate delete, and the boundary has to agree
   * with that.
   *
   * @param {string} key
   * @param {number} nowMs
   */
  isExpired(key, nowMs) {
    const at = this.#expires.get(key);
    return at !== undefined && nowMs >= at;
  }

  /**
   * The scan index, built on first request.
   *
   * Deliberately a method rather than a lazy getter: building it is O(n) over the
   * whole keyspace, and a call site that triggers that should look like a call.
   *
   * @returns {import('@myredis/data-structures').ScanIndex<string>}
   */
  scanIndex() {
    if (this.#scanIndex === null) this.#scanIndex = ScanIndex.build(this.#data.keys());
    return this.#scanIndex;
  }

  /** Whether an index has been built. For `INFO` and for tests. */
  get hasScanIndex() {
    return this.#scanIndex !== null;
  }
}
