/**
 * Active expiration: collecting keys whose time has passed even though nobody read
 * them.
 *
 * ## Why lazy expiration is not enough
 *
 * Lazy expiration (Phase 3) hides an expired key from any read that touches it. That
 * makes the *semantics* correct, but it leaks: a key nobody ever reads again holds its
 * memory forever. A cache that writes with a TTL and never reads back — a rate
 * limiter, a session store after logout — would grow without bound. §15 therefore
 * asks for both mechanisms.
 *
 * ## Why not Redis' sampling loop
 *
 * Redis samples 20 random keys from its expiry dict per cycle and keeps going while
 * more than a quarter turn out to be expired. That works because its dict has O(1)
 * random access.
 *
 * A JavaScript `Map` has none: reaching a random entry means iterating to it, which
 * is O(n). A sampling cycle in JS would therefore be *slower* than the full scan §15
 * forbids. So MyRedis indexes expiries in a min-heap instead, and this manager simply
 * drains whatever is due.
 *
 * The result is better than sampling on both axes:
 *
 * | | Redis sampling | heap drain |
 * | --- | --- | --- |
 * | cost when nothing is due | 20 dict lookups per db per tick | **one comparison** |
 * | cost per expired key | amortised, probabilistic | O(log n), exact |
 * | keys that are never collected | possible — sampling can keep missing one | none |
 *
 * ## Bounded work
 *
 * Two bounds, because an unbounded cycle would block the event loop and stall every
 * connected client — the one thing a single-threaded server must never do:
 *
 *  - `batchSize` keys per database per pass, so no single database starves the others;
 *  - `budgetMs` for the whole cycle, checked between batches.
 *
 * A round-robin cursor over databases survives across cycles, so a database that is
 * mid-drain when the budget runs out is where the next cycle resumes.
 *
 * ## No timer here
 *
 * This class is pure logic driven by an injected clock: `runCycle()` does one pass and
 * returns what it did. The `setInterval` lives in the server app
 * (`ExpirationScheduler`), which keeps this testable without fake timers and keeps
 * `@myredis/core` free of anything that can keep a process alive.
 */
export class ExpirationManager {
  #keyspace;
  #clock;
  #batchSize;
  #budgetMs;

  /** Round-robin position across databases, preserved between cycles. */
  #cursor = 0;

  #stats = {
    cycles: 0,
    /** Cycles that did nothing — the overwhelming majority in steady state. */
    idleCycles: 0,
    keysExpired: 0,
    /** Heap entries examined, including stale ones. */
    entriesExamined: 0,
    cyclesBudgetExhausted: 0,
    indexCompactions: 0,
    totalCycleMs: 0,
    lastCycleMs: 0,
    maxCycleMs: 0,
  };

  /**
   * @param {object} deps
   * @param {import('./keyspace.js').Keyspace} deps.keyspace
   * @param {{ now(): number, monotonic(): number }} deps.clock
   * @param {number} [deps.batchSize=20] Keys per database per pass.
   * @param {number} [deps.budgetMs=25] Wall-clock ceiling for one cycle.
   */
  constructor({ keyspace, clock, batchSize = 20, budgetMs = 25 }) {
    this.#keyspace = keyspace;
    this.#clock = clock;
    this.#batchSize = batchSize;
    this.#budgetMs = budgetMs;
  }

  get stats() {
    const { cycles, totalCycleMs } = this.#stats;
    return {
      ...this.#stats,
      meanCycleMs: cycles === 0 ? 0 : totalCycleMs / cycles,
    };
  }

  /**
   * Soonest due time across every database, or `undefined` when nothing can expire.
   *
   * Exposed so a scheduler could sleep until the next expiry instead of polling. The
   * default scheduler polls at a fixed rate, matching Redis' `hz`, because a
   * timer-per-expiry pattern degrades badly when thousands of keys share a deadline.
   */
  nextExpiryAt() {
    let soonest;
    for (const db of this.#keyspace.databases()) {
      const at = db.engine.nextExpiryAt();
      if (at !== undefined && (soonest === undefined || at < soonest)) soonest = at;
    }
    return soonest;
  }

  /**
   * Runs one cycle: drains due keys until nothing is due or a bound is hit.
   *
   * @param {{ budgetMs?: number, batchSize?: number }} [options]
   * @returns {{ expired: number, examined: number, durationMs: number, budgetExhausted: boolean }}
   */
  runCycle(options = {}) {
    const budgetMs = options.budgetMs ?? this.#budgetMs;
    const batchSize = options.batchSize ?? this.#batchSize;

    const startedAt = this.#clock.monotonic();
    const deadline = startedAt + budgetMs;

    let expired = 0;
    let examined = 0;
    let budgetExhausted = false;

    const databases = [...this.#keyspace.databases()];
    const count = databases.length;
    /** Databases visited since the last one that had work, to know when to stop. */
    let idleRun = 0;

    while (idleRun < count) {
      const db = databases[this.#cursor % count];
      this.#cursor = (this.#cursor + 1) % count;

      const collected = db.collectDueKeys(batchSize);
      examined += collected.examined;
      expired += collected.expired;

      // A database that filled its batch probably has more; come back to it rather
      // than counting it as idle.
      idleRun = collected.expired === 0 ? idleRun + 1 : 0;

      if (this.#clock.monotonic() >= deadline) {
        budgetExhausted = true;
        break;
      }
    }

    for (const db of databases) {
      if (db.engine.compactExpiryIndex()) this.#stats.indexCompactions += 1;
    }

    const durationMs = this.#clock.monotonic() - startedAt;

    this.#stats.cycles += 1;
    if (expired === 0) this.#stats.idleCycles += 1;
    this.#stats.keysExpired += expired;
    this.#stats.entriesExamined += examined;
    if (budgetExhausted) this.#stats.cyclesBudgetExhausted += 1;
    this.#stats.totalCycleMs += durationMs;
    this.#stats.lastCycleMs = durationMs;
    if (durationMs > this.#stats.maxCycleMs) this.#stats.maxCycleMs = durationMs;

    return { expired, examined, durationMs, budgetExhausted };
  }

  /**
   * Drains everything currently due, ignoring the time budget.
   *
   * Used by tests, and by the shutdown path so a final snapshot (Phase 12) does not
   * persist keys that are already dead.
   *
   * @param {number} [maxPasses] Guard against a pathological loop.
   * @returns {number} keys expired
   */
  drain(maxPasses = 10_000) {
    let total = 0;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      const { expired } = this.runCycle({ budgetMs: Number.POSITIVE_INFINITY });
      total += expired;
      if (expired === 0) break;
    }
    return total;
  }
}
