import { WrongTypeError } from '@myredis/shared/errors';
import { StorageEngine } from './storage-engine.js';
import { RedisList, RedisSet, RedisHash, SortedSet } from '@myredis/data-structures';
import { RedisValue, RedisType } from './redis-value.js';
import { encodeKey } from './key-codec.js';
import { describeKey } from './key-metadata.js';

/**
 * Keyspace change events, using the §76 names so Phase 19 can forward them to the
 * dashboard without translation.
 */
export const KeyEvent = Object.freeze({
  CREATED: 'key.created',
  UPDATED: 'key.updated',
  DELETED: 'key.deleted',
  EXPIRED: 'key.expired',
});

/**
 * One logical database: a {@link StorageEngine} plus Redis semantics.
 *
 * Where the storage engine is mechanical, this layer is where the rules live:
 *
 *  - **Lazy expiration.** Every semantic read consults the expiry map first and
 *    deletes a key whose time has passed. The TTL *commands* arrive in Phase 5, but
 *    the check has to exist at every read now: retrofitting it later would mean
 *    editing every command that touches a key, which is exactly the kind of
 *    sweeping change the phase plan exists to avoid.
 *  - **Type enforcement.** `lookupString` raises `WRONGTYPE` so no command has to
 *    remember to check, and the error wording lives in one place.
 *  - **Change notification.** Every mutation calls one hook. Phase 8's `WATCH`
 *    needs to know when a watched key moved, and Phase 19 needs the same signal for
 *    the dashboard. Adding the hook while the mutation sites are being written costs
 *    nothing; adding it across a hundred commands later is a rewrite.
 *
 * Keys arrive as `Buffer` on the public API — that is what the protocol produced —
 * and are converted once, here, on the way in.
 */
export class Database {
  #engine;
  #clock;
  #index;
  /** @type {((event: string, key: string, db: number) => void) | null} */
  #onKeyChange;

  /**
   * @param {object} deps
   * @param {number} deps.index Database index, as used by `SELECT`.
   * @param {{ now(): number }} deps.clock
   * @param {((event: string, key: string, db: number) => void) | null} [deps.onKeyChange]
   */
  constructor({ index, clock, onKeyChange = null }) {
    this.#index = index;
    this.#clock = clock;
    this.#onKeyChange = onKeyChange;
    this.#engine = new StorageEngine();
  }

  get index() {
    return this.#index;
  }

  /** The raw store. Exposed for the expiry cycle (Phase 5) and eviction (Phase 16). */
  get engine() {
    return this.#engine;
  }

  /**
   * Key count as `DBSIZE` reports it: the raw dictionary size, including keys that
   * have logically expired but not yet been collected. See {@link StorageEngine.size}.
   */
  get size() {
    return this.#engine.size;
  }

  get isEmpty() {
    return this.#engine.size === 0;
  }

  get stats() {
    return { index: this.#index, ...this.#engine.stats };
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  /**
   * Fetches a value, applying expiry and recording the access.
   *
   * @param {Buffer} keyBuffer
   * @returns {import('./redis-value.js').RedisValue | undefined}
   */
  lookup(keyBuffer) {
    return this.lookupToken(encodeKey(keyBuffer));
  }

  /**
   * The same lookup, for a caller that already holds the encoded key.
   *
   * `SCAN` reads its keys out of the scan index, where they are already latin1
   * strings. Going through {@link lookup} would mean `decodeKey` to a `Buffer` and
   * `encodeKey` straight back again — two allocations and two conversions per key, for
   * nothing. Removing it took a full 200,000-key iteration at `COUNT 100` from 557ms to
   * 414ms; the numbers and the method are in `docs/scanning.md` §14.
   *
   * @param {string} key latin1, as stored
   * @returns {import('./redis-value.js').RedisValue | undefined}
   */
  lookupToken(key) {
    const value = this.#lookupInternal(key);
    if (value !== undefined) value.touch(this.#clock.now());
    return value;
  }

  /**
   * Fetches a string value.
   *
   * @param {Buffer} keyBuffer
   * @returns {Buffer | undefined} the payload, or undefined when absent
   * @throws {WrongTypeError} when the key holds a different type
   */
  lookupString(keyBuffer) {
    const value = this.lookup(keyBuffer);
    if (value === undefined) return undefined;
    if (value.type !== RedisType.STRING) throw new WrongTypeError();
    return value.data;
  }

  /**
   * Whether a key exists and has not expired.
   * @param {Buffer} keyBuffer
   */
  exists(keyBuffer) {
    return this.#lookupInternal(encodeKey(keyBuffer)) !== undefined;
  }

  /**
   * Metadata view for `TYPE`, `OBJECT`, `MEMORY USAGE` and the key inspector.
   * @param {Buffer} keyBuffer
   */
  describeKey(keyBuffer) {
    const key = encodeKey(keyBuffer);
    const value = this.#lookupInternal(key);
    return describeKey({
      key,
      value,
      expiresAt: this.#engine.expiresAt(key),
      nowMs: this.#clock.now(),
    });
  }

  // ── writes ─────────────────────────────────────────────────────────────────

  /**
   * Stores a string, replacing any existing value of any type.
   *
   * Two behaviours verified against the reference server rather than assumed:
   *
   *  - `SET` on a key holding a list **succeeds**; it does not raise `WRONGTYPE`.
   *  - `SET` **clears any TTL**. `SET k v EX 100` followed by `SET k v` leaves the
   *    key persistent. (`KEEPTTL` arrives with the option parsing in Phase 4.)
   *
   * @param {Buffer} keyBuffer
   * @param {Buffer} valueBuffer
   * @returns {boolean} true when an existing key was replaced
   */
  setString(keyBuffer, valueBuffer) {
    const key = encodeKey(keyBuffer);
    const now = this.#clock.now();

    // Expire first, so replacing a logically dead key counts as a creation and
    // notifies `key.created` rather than `key.updated`.
    this.#expireIfNeeded(key, now);

    const replaced = this.#engine.set(key, RedisValue.string(valueBuffer, now));
    this.#engine.clearExpiry(key);
    this.#notify(replaced ? KeyEvent.UPDATED : KeyEvent.CREATED, key);
    return replaced;
  }

  /**
   * Deletes a key of any type.
   *
   * @param {Buffer} keyBuffer
   * @returns {boolean} whether a live key was removed
   */
  delete(keyBuffer) {
    const key = encodeKey(keyBuffer);

    // A key that has already expired must report as *not* deleted: `DEL` counts
    // keys it actually removed, and an expired key is already logically gone.
    if (this.#expireIfNeeded(key, this.#clock.now())) return false;

    const removed = this.#engine.delete(key);
    if (removed) this.#notify(KeyEvent.DELETED, key);
    return removed;
  }

  /**
   * Empties this database.
   * @returns {number} how many keys were removed
   */
  clear() {
    const removed = this.#engine.size;

    // One aggregate notification, not one per key: `FLUSHDB` on a million keys must
    // not emit a million events at the dashboard.
    //
    // Announced *before* the keys go, which Phase 7 made load-bearing. A listener may
    // need to know which keys were present — `WATCH` does, because flushing a database
    // breaks a watch only on keys that actually existed — and after the clear there is
    // nothing left to ask.
    if (removed > 0) this.#notify(KeyEvent.DELETED, null, { flushed: removed });

    this.#engine.clear();
    return removed;
  }

  // ── collections ────────────────────────────────────────────────────────────

  /**
   * Fetches a collection of a specific type.
   *
   * @param {Buffer} keyBuffer
   * @param {string} type One of {@link RedisType}.
   * @returns {object | undefined} the underlying structure, or undefined when absent
   * @throws {WrongTypeError} when the key holds a different type
   */
  lookupTyped(keyBuffer, type) {
    const value = this.lookup(keyBuffer);
    if (value === undefined) return undefined;
    if (value.type !== type) throw new WrongTypeError();
    return value.data;
  }

  /** @param {Buffer} keyBuffer @returns {RedisList | undefined} */
  lookupList(keyBuffer) {
    return this.lookupTyped(keyBuffer, RedisType.LIST);
  }

  /** @param {Buffer} keyBuffer @returns {RedisSet | undefined} */
  lookupSet(keyBuffer) {
    return this.lookupTyped(keyBuffer, RedisType.SET);
  }

  /** @param {Buffer} keyBuffer @returns {RedisHash | undefined} */
  lookupHash(keyBuffer) {
    return this.lookupTyped(keyBuffer, RedisType.HASH);
  }

  /** @param {Buffer} keyBuffer @returns {SortedSet | undefined} */
  lookupSortedSet(keyBuffer) {
    return this.lookupTyped(keyBuffer, RedisType.ZSET);
  }

  /**
   * Fetches a collection, creating an empty one when the key is absent.
   *
   * This is the shape every collection *write* needs — `LPUSH`, `SADD`, `HSET`,
   * `ZADD` all create the key on first use — and it deliberately returns whether it
   * created, because the caller has to know which keyspace event to emit.
   *
   * @param {Buffer} keyBuffer
   * @param {string} type
   * @returns {{ data: object, created: boolean }}
   * @throws {WrongTypeError}
   */
  getOrCreateTyped(keyBuffer, type) {
    const key = encodeKey(keyBuffer);
    const now = this.#clock.now();
    this.#expireIfNeeded(key, now);

    const existing = this.#engine.get(key);
    if (existing !== undefined) {
      if (existing.type !== type) throw new WrongTypeError();
      existing.touch(now);
      return { data: existing.data, created: false };
    }

    const value = makeEmptyValue(type, now);
    this.#engine.set(key, value);
    return { data: value.data, created: true };
  }

  /**
   * Called once by every collection-mutating command, after it has finished.
   *
   * It does two things that would otherwise be repeated — and eventually forgotten —
   * in every command:
   *
   *  1. **Drops an emptied key.** The reference server deletes a collection key the
   *     moment it becomes empty: `RPUSH E only` then `LPOP E` leaves `EXISTS E`
   *     answering 0, and the same holds for `SREM`, `HDEL`, `ZREM` and `LTRIM`.
   *     Verified for all five.
   *  2. **Emits the right keyspace event.** Created, updated, or deleted — exactly
   *     one per mutation, which is what Phase 8's WATCH and Phase 19's dashboard
   *     need.
   *
   * @param {Buffer} keyBuffer
   * @param {boolean} created Whether this command created the key.
   * @param {boolean} [changed] Whether the command actually altered anything.
   *
   *   Not cosmetic, and `WATCH` is what made it visible. The reference signals a key
   *   as modified only when the command's own change counter moved: `SADD k a` where
   *   `a` is already a member, `SREM` of an absent member, `HDEL` of an absent field,
   *   `ZADD` with an unchanged score and `LREM` with no match all leave a watching
   *   transaction **intact**. Passing `changed` through is how a command says so.
   *
   *   It is per command rather than "did the value change", because three commands
   *   signal unconditionally — `HSET` does so even when the field and value are
   *   identical, and so do `LTRIM` and `LSET`. All of it read off the reference.
   *
   * @returns {boolean} whether the key was dropped for being empty
   */
  commitCollection(keyBuffer, created, changed = true) {
    return this.commitCollectionToken(encodeKey(keyBuffer), created, changed);
  }

  /**
   * The same commit, for a caller that already holds the encoded key.
   *
   * `BLPOP`'s waiter queue does: it stores keys in their stored form, and going back
   * through a `Buffer` only to re-encode would be the round trip `lookupToken` exists
   * to avoid.
   *
   * @param {string} key latin1, as stored
   * @param {boolean} created
   * @param {boolean} [changed]
   * @returns {boolean} whether the key was dropped for being empty
   */
  commitCollectionToken(key, created, changed = true) {
    const value = this.#engine.get(key);
    if (value === undefined) return false;

    if (value.isEmptyCollection) {
      this.#engine.delete(key);
      this.#notify(KeyEvent.DELETED, key);
      return true;
    }

    if (changed) this.#notify(created ? KeyEvent.CREATED : KeyEvent.UPDATED, key);
    return false;
  }

  /**
   * Signals that an existing value changed in place, without creating or removing
   * the key. Used by `APPEND`, `INCR`, `LSET` and friends.
   *
   * @param {Buffer} keyBuffer
   */
  signalModified(keyBuffer) {
    this.#notify(KeyEvent.UPDATED, encodeKey(keyBuffer));
  }

  /**
   * Replaces a string value in place, keeping any TTL.
   *
   * `SET` clears the TTL; `APPEND`, `INCR` and `SETRANGE` do not. Keeping the two
   * paths separate is what makes that distinction impossible to get wrong by
   * accident.
   *
   * @param {Buffer} keyBuffer
   * @param {Buffer} valueBuffer
   */
  replaceStringKeepingTtl(keyBuffer, valueBuffer) {
    const key = encodeKey(keyBuffer);
    const now = this.#clock.now();
    this.#expireIfNeeded(key, now);

    const existing = this.#engine.get(key);
    if (existing === undefined) {
      this.#engine.set(key, RedisValue.string(valueBuffer, now));
      this.#notify(KeyEvent.CREATED, key);
      return;
    }
    if (existing.type !== RedisType.STRING) throw new WrongTypeError();

    existing.data = valueBuffer;
    existing.touch(now);
    this.#notify(KeyEvent.UPDATED, key);
  }

  // ── expiry mechanics (the TTL commands land in Phase 5) ────────────────────

  /**
   * Sets an absolute expiry.
   *
   * The mechanism is here because every read and write must respect it. `EXPIRE`,
   * `TTL`, `PERSIST` and the active expiry cycle are Phase 5.
   *
   * @param {Buffer} keyBuffer
   * @param {number} atMs Absolute wall-clock milliseconds.
   * @returns {boolean} whether the key existed and the expiry was set
   */
  expireAt(keyBuffer, atMs) {
    const key = encodeKey(keyBuffer);
    if (this.#expireIfNeeded(key, this.#clock.now())) return false;

    const applied = this.#engine.setExpiry(key, atMs);
    // Changing a TTL is a write. `EXPIRE k 100` breaks a `WATCH` on the reference,
    // and a transaction that read the key before the TTL was set genuinely is looking
    // at stale information. Verified in both directions.
    if (applied) this.#notify(KeyEvent.UPDATED, key);
    return applied;
  }

  /**
   * Removes a key's expiry.
   * @param {Buffer} keyBuffer
   * @returns {boolean} whether the key had one
   */
  persist(keyBuffer) {
    const key = encodeKey(keyBuffer);
    if (this.#expireIfNeeded(key, this.#clock.now())) return false;

    const cleared = this.#engine.clearExpiry(key);
    // Only when a TTL was actually removed: `PERSIST` on a key that had none answers
    // 0 and leaves a watching transaction intact. Verified.
    if (cleared) this.#notify(KeyEvent.UPDATED, key);
    return cleared;
  }

  /**
   * Remaining lifetime in milliseconds.
   *
   * Uses Redis' sentinel values so the `TTL`/`PTTL` commands are a thin wrapper:
   * `-2` when the key does not exist, `-1` when it exists but never expires.
   *
   * @param {Buffer} keyBuffer
   * @returns {number}
   */
  ttlMs(keyBuffer) {
    const key = encodeKey(keyBuffer);
    const value = this.#lookupInternal(key);
    if (value === undefined) return -2;

    const at = this.#engine.expiresAt(key);
    if (at === undefined) return -1;
    return Math.max(0, at - this.#clock.now());
  }

  /**
   * Collects keys that are due, using the expiry index rather than a scan.
   *
   * Phase 3 walked `expiringKeys()`; Phase 5 replaced that with the min-heap, so a
   * cycle that finds nothing due costs one comparison instead of a walk over every
   * key that has a TTL.
   *
   * @param {number} limit Maximum keys to collect in this pass.
   * @returns {{ expired: number, examined: number }}
   */
  /**
   * Whether a key carries an expiry that has already passed, whether or not anything
   * has collected it yet.
   *
   * The same test as Redis' `keyIsExpired`, and deliberately **not** the same question
   * as "does this key exist": a key with no TTL answers false, and so does one that is
   * already gone. `EXEC` uses it to refuse a transaction guarded on a key the client
   * would see as expired — see `TransactionManager#watchesBroken`.
   *
   * @param {string} key latin1, as stored
   * @returns {boolean}
   */
  isExpiredKey(key) {
    return this.#engine.isExpired(key, this.#clock.now());
  }

  /**
   * The `SCAN` cursor index for this database, built on first use.
   *
   * Lives on `StorageEngine`, which owns the key dictionary and so is the only place
   * that can keep the index current. Exposed here because commands hold a `Database`.
   *
   * @returns {import('@myredis/data-structures').ScanIndex<string>}
   */
  scanIndex() {
    return this.#engine.scanIndex();
  }

  collectDueKeys(limit) {
    const now = this.#clock.now();
    const { keys, examined } = this.#engine.takeDueKeys(now, limit);

    let expired = 0;
    for (const key of keys) {
      // The heap said this key is due and its entry matched the authoritative map,
      // so deletion is unconditional here — but it still goes through the notifying
      // path so `key.expired` reaches WATCH and the dashboard.
      this.#engine.delete(key, true);
      this.#notify(KeyEvent.EXPIRED, key);
      expired += 1;
    }

    return { expired, examined };
  }

  /**
   * Collects due keys, for callers that only want the count.
   * @param {number} [limit]
   * @returns {number}
   */
  collectExpired(limit = Number.POSITIVE_INFINITY) {
    let total = 0;
    for (;;) {
      const { expired } = this.collectDueKeys(Math.min(limit - total, 1000));
      total += expired;
      if (expired === 0 || total >= limit) break;
    }
    return total;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  /**
   * Fetch with lazy expiry, without recording an access. The single funnel every
   * semantic read goes through.
   *
   * @param {string} key
   * @returns {import('./redis-value.js').RedisValue | undefined}
   */
  #lookupInternal(key) {
    const value = this.#engine.get(key);
    if (value === undefined) return undefined;
    if (this.#expireIfNeeded(key, this.#clock.now())) return undefined;
    return value;
  }

  /**
   * Deletes `key` if its expiry has passed.
   *
   * @param {string} key
   * @param {number} nowMs
   * @returns {boolean} whether the key was collected
   */
  #expireIfNeeded(key, nowMs) {
    if (!this.#engine.isExpired(key, nowMs)) return false;
    this.#engine.delete(key, true);
    this.#notify(KeyEvent.EXPIRED, key);
    return true;
  }

  /**
   * Single notification point. The `null` check keeps the cost of an unwired hook
   * to one comparison per mutation, which matters because this sits on the write
   * path of every command.
   *
   * @param {string} event
   * @param {string | null} key
   * @param {object} [detail]
   */
  #notify(event, key, detail) {
    if (this.#onKeyChange === null) return;
    this.#onKeyChange(event, key, this.#index, detail);
  }
}

/**
 * Builds an empty value of the given type.
 *
 * @param {string} type
 * @param {number} now
 * @returns {RedisValue}
 */
function makeEmptyValue(type, now) {
  switch (type) {
    case RedisType.LIST:
      return RedisValue.list(new RedisList(), now);
    case RedisType.SET:
      return RedisValue.set(new RedisSet(), now);
    case RedisType.HASH:
      return RedisValue.hash(new RedisHash(), now);
    case RedisType.ZSET:
      return RedisValue.zset(new SortedSet(), now);
    /* c8 ignore next 2 */
    default:
      throw new WrongTypeError();
  }
}
