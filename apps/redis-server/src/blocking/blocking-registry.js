import { encodeArrayOf, encodeBulkString, SHARED } from '@myredis/protocol';
import { RedisType, encodeKey, decodeKey } from '@myredis/core';

/**
 * Clients parked waiting for a list, and the machinery that wakes them.
 *
 * `BLPOP` is the first command that cannot answer when it runs. Everything before it
 * computed a reply and returned; this one has to say "not yet", let the connection sit
 * idle, and be answered later by *somebody else's* `LPUSH`.
 *
 * On a single-threaded server "blocking" cannot mean blocking. Nothing may stop the
 * event loop, so the command instead:
 *
 * 1. returns a sentinel meaning **no reply yet**,
 * 2. registers the connection here against every key it named,
 * 3. arms a timeout, if it asked for one,
 *
 * and is answered from `serveReadyKeys()` when a list appears, or from the timeout.
 *
 * ## When a waiter is served, and why not sooner
 *
 * A key becoming ready is noticed through the same `onKeyChange` hook `WATCH` uses, but
 * the waiter is **not** served there. Ready keys are collected and drained after the
 * whole top-level command finishes, exactly as Redis defers to
 * `handleClientsBlockedOnKeys()` after `call()` returns.
 *
 * The difference is observable inside a transaction:
 *
 * ```
 * MULTI ; RPUSH tx first ; RPUSH tx second ; LRANGE tx 0 -1 ; EXEC
 * ```
 *
 * The `LRANGE` sees **both** elements — the blocked client has not taken one yet — and
 * only afterwards does the waiter get `first`, leaving `second`. Serving eagerly from
 * the hook would make `LRANGE` see one element and change what the transaction means.
 * Verified against the reference.
 *
 * The same deferral is why `RPUSH gone x` followed by `DEL gone` in one transaction
 * leaves the waiter blocked: the key was announced ready and was empty by the time
 * anyone looked.
 *
 * ## Order
 *
 * Waiters on a key are served **first come, first served**, and a push of several
 * elements feeds several waiters in that order. `Set` gives this for free — JavaScript
 * iterates it in insertion order — and unlike an array it also deletes in O(1), which
 * matters because a waiter blocked on five keys has to be removed from all five the
 * moment one of them serves it.
 *
 * ## One timer per waiter, and why that is right here
 *
 * `docs/expiration.md` argues against a timer per key, because a million keys with TTLs
 * would mean a million timers. The reasoning does not carry over: a waiter is a
 * *connection*, so the count is bounded by `maxclients`, not by the size of the data.
 * A `setTimeout` each costs nothing at that scale, needs no polling when nobody is
 * blocked, and is more precise than the reference, which checks blocked clients on its
 * `hz` cron and so overshoots by up to 100ms. The active-expiry cycle remains the only
 * `setInterval` in the server.
 */
export class BlockingRegistry {
  /** @type {Map<number, Map<string, Set<object>>>} database -> key -> waiters, in order */
  #byKey = new Map();
  /** @type {Array<{ db: number, key: string }>} keys announced ready, not yet drained */
  #readyKeys = [];
  #keyspace;
  #deliver;
  #clock;
  #blockedCount = 0;
  #serving = false;
  #stats = { blocked: 0, served: 0, timedOut: 0, released: 0 };

  /**
   * @param {object} deps
   * @param {import('@myredis/core').Keyspace} deps.keyspace
   * @param {(client: object, bytes: Buffer) => void} deps.deliver
   * @param {{ now(): number }} deps.clock
   */
  constructor({ keyspace, deliver, clock }) {
    this.#keyspace = keyspace;
    this.#deliver = deliver;
    this.#clock = clock;
  }

  /** How many connections are parked right now. */
  get blockedCount() {
    return this.#blockedCount;
  }

  get stats() {
    return { ...this.#stats, blocked: this.#blockedCount };
  }

  // ── parking ─────────────────────────────────────────────────────────────────

  /**
   * Parks a connection.
   *
   * @param {object} client
   * @param {Buffer[]} keyBuffers every key it is willing to be woken by
   * @param {object} options
   * @param {boolean} options.fromLeft `BLPOP` takes the head, `BRPOP` the tail
   * @param {number} options.timeoutMs `0` means wait indefinitely
   */
  block(client, keyBuffers, { fromLeft, timeoutMs }) {
    const keys = keyBuffers.map((buffer) => encodeKey(buffer));
    const waiter = {
      client,
      db: client.db,
      keys,
      fromLeft,
      timer: null,
      startedAt: this.#clock.now(),
    };

    for (const key of keys) this.#add(client.db, key, waiter);
    client.blocked = waiter;
    this.#blockedCount += 1;
    this.#stats.blocked += 1;

    if (timeoutMs > 0) {
      waiter.timer = setTimeout(() => this.#expire(waiter), timeoutMs);
      // A pending timeout must not keep the process alive after a graceful shutdown
      // has closed every socket — the same trap the expiry interval has.
      waiter.timer.unref?.();
    }
  }

  // ── waking ──────────────────────────────────────────────────────────────────

  /**
   * Wired to the keyspace change hook.
   *
   * Records the key as ready rather than serving now; see the class note. The type is
   * not checked here because it is checked at serve time anyway, and because a key can
   * change type between the two — a waiter must survive `SET k string` and still be
   * woken by a later `RPUSH k`. Verified.
   *
   * @param {string} _event
   * @param {string | null} key latin1; `null` for a whole-database flush
   * @param {number} db
   */
  onKeyChange(_event, key, db) {
    // Serving pops from the list, which fires this hook again for the very key being
    // drained. The serve loop already keeps going while there are elements and
    // waiters, so re-announcing it adds nothing — and would leave a stale entry behind
    // for the *next* command to trip over.
    if (this.#serving) return;
    if (this.#byKey.size === 0 || key === null) return;
    const keys = this.#byKey.get(db);
    if (keys === undefined || !keys.has(key)) return;

    this.#readyKeys.push({ db, key });
  }

  /**
   * Serves everyone who can be served, then clears the ready list.
   *
   * Called once per **top-level** command, never from inside `EXEC`'s loop.
   */
  serveReadyKeys() {
    if (this.#readyKeys.length === 0) return;

    // Taken as a batch: serving a waiter pops from a list, which fires the change hook
    // again and would otherwise append to the array being iterated.
    const ready = this.#readyKeys;
    this.#readyKeys = [];

    this.#serving = true;
    try {
      for (const { db, key } of ready) this.#serveKey(db, key);
    } finally {
      this.#serving = false;
    }
  }

  #serveKey(db, key) {
    const keys = this.#byKey.get(db);
    const waiters = keys?.get(key);
    if (waiters === undefined) return;

    const database = this.#keyspace.get(db);

    for (const waiter of [...waiters]) {
      const value = database.lookupToken(key);
      // Gone, emptied, or holding something that is not a list: everyone still waiting
      // stays waiting. `SET k v` on a key a client is blocked on does not wake it.
      if (value === undefined || value.type !== RedisType.LIST || value.data.isEmpty) return;

      const element = waiter.fromLeft ? value.data.popFront() : value.data.popBack();
      database.commitCollectionToken(key, false);

      this.#finish(waiter);
      this.#stats.served += 1;
      this.#deliver(
        waiter.client,
        encodeArrayOf([encodeBulkString(decodeKey(key)), encodeBulkString(element)]),
      );
    }
  }

  // ── ending a wait ───────────────────────────────────────────────────────────

  /** The timeout fired: answer with a nil array and stop waiting. */
  #expire(waiter) {
    if (waiter.client.blocked !== waiter) return; // already served
    this.#finish(waiter);
    this.#stats.timedOut += 1;
    this.#deliver(waiter.client, SHARED.nilArray);
  }

  /** The connection went away. No reply, just bookkeeping. */
  releaseClient(client) {
    const waiter = client.blocked;
    if (waiter === undefined || waiter === null) return;
    this.#finish(waiter);
    this.#stats.released += 1;
  }

  /** Removes a waiter from every key it named and disarms its timeout. */
  #finish(waiter) {
    for (const key of waiter.keys) this.#remove(waiter.db, key, waiter);
    if (waiter.timer !== null) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    waiter.client.blocked = null;
    this.#blockedCount -= 1;
  }

  /** Disarms every outstanding timer. The shutdown sequence calls this. */
  clear() {
    for (const keys of this.#byKey.values()) {
      for (const waiters of keys.values()) {
        for (const waiter of waiters) {
          if (waiter.timer !== null) clearTimeout(waiter.timer);
          waiter.client.blocked = null;
        }
      }
    }
    this.#byKey.clear();
    this.#readyKeys = [];
    this.#blockedCount = 0;
  }

  #add(db, key, waiter) {
    let keys = this.#byKey.get(db);
    if (keys === undefined) {
      keys = new Map();
      this.#byKey.set(db, keys);
    }
    let waiters = keys.get(key);
    if (waiters === undefined) {
      waiters = new Set();
      keys.set(key, waiters);
    }
    waiters.add(waiter);
  }

  #remove(db, key, waiter) {
    const keys = this.#byKey.get(db);
    if (keys === undefined) return;
    const waiters = keys.get(key);
    if (waiters === undefined) return;

    waiters.delete(waiter);
    // Pruned so `onKeyChange` keeps its one-`Map.size` early return, exactly as
    // `WatchRegistry` does.
    if (waiters.size === 0) keys.delete(key);
    if (keys.size === 0) this.#byKey.delete(db);
  }
}
