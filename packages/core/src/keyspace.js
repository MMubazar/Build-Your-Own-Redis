import { DatabaseIndexError } from '@myredis/shared/errors';
import { Database } from './database.js';

/**
 * The set of logical databases a server exposes, and the owner of everything that
 * spans them.
 *
 * Redis calls this `server.db[]` — an array plus a handful of loops. Giving it a
 * name puts index validation, `FLUSHALL` and cross-database statistics in one
 * place, so `SELECT` cannot validate its range differently from the management API,
 * and `INFO keyspace` does not have to reach into an array from outside.
 *
 * Databases are created eagerly. Sixteen empty `Map`s cost almost nothing, and
 * lazy creation would mean every call site handling "not created yet".
 */
export class Keyspace {
  /** @type {Database[]} */
  #databases;

  /**
   * @param {object} deps
   * @param {number} deps.count How many databases, from `REDIS_DATABASES`.
   * @param {{ now(): number }} deps.clock
   * @param {Function | null} [deps.onKeyChange] Forwarded to every database.
   */
  constructor({ count, clock, onKeyChange = null }) {
    this.#databases = Array.from(
      { length: count },
      (_unused, index) => new Database({ index, clock, onKeyChange }),
    );
  }

  get count() {
    return this.#databases.length;
  }

  /**
   * Whether an index is addressable. Used by `SELECT` before it changes anything.
   * @param {number} index
   */
  has(index) {
    return Number.isInteger(index) && index >= 0 && index < this.#databases.length;
  }

  /**
   * @param {number} index
   * @returns {Database}
   * @throws {DatabaseIndexError} `ERR DB index is out of range`
   */
  get(index) {
    if (!this.has(index)) throw new DatabaseIndexError();
    return this.#databases[index];
  }

  /** Live iterator over every database, including empty ones. */
  databases() {
    return this.#databases[Symbol.iterator]();
  }

  /** Total live keys across all databases. */
  get totalKeys() {
    let total = 0;
    for (const db of this.#databases) total += db.size;
    return total;
  }

  /**
   * Empties every database.
   * @returns {number} total keys removed
   */
  flushAll() {
    let removed = 0;
    for (const db of this.#databases) removed += db.clear();
    return removed;
  }

  /**
   * Collects expired keys across all databases. Phase 5's cycle drives this.
   * @param {number} [limitPerDatabase]
   */
  collectExpired(limitPerDatabase) {
    let collected = 0;
    for (const db of this.#databases) collected += db.collectExpired(limitPerDatabase);
    return collected;
  }

  /**
   * Per-database summary in the shape `INFO keyspace` needs.
   *
   * Only non-empty databases are listed, matching Redis — `INFO keyspace` on a
   * fresh server prints nothing rather than sixteen zeroes.
   */
  stats() {
    const databases = [];
    for (const db of this.#databases) {
      if (db.size === 0) continue;
      databases.push({
        index: db.index,
        keys: db.size,
        expires: db.engine.expiresSize,
      });
    }
    return { count: this.#databases.length, totalKeys: this.totalKeys, databases };
  }
}
