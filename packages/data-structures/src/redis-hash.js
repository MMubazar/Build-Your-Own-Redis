import { ScanIndex } from './scan-index.js';

/**
 * The value behind a Redis hash: a `Map` from `latin1` field name to `Buffer` value.
 *
 * Field names become `latin1` strings for the same reason keys and set members do —
 * they must key a `Map` while remaining binary safe. Values stay as `Buffer`s,
 * because a hash field is a common place to store serialised data.
 *
 * | Operation | Cost |
 * | --- | --- |
 * | `set`, `get`, `delete`, `has`, `size` | O(1) |
 * | `fields`, `values`, `entries` | O(n) |
 *
 * `Map` preserves insertion order, which is why `HGETALL`, `HKEYS` and `HVALS`
 * return fields in a stable order that the differential tests can compare against
 * the reference server.
 */
export class RedisHash {
  /** @type {Map<string, Buffer>} */
  #fields = new Map();
  /**
   * `HSCAN` cursor support, built on first scan. See `ScanIndex`.
   * @type {import('./scan-index.js').ScanIndex<string> | null}
   */
  #scanIndex = null;

  /** @param {Iterable<[string, Buffer]>} [initial] */
  constructor(initial) {
    if (initial) for (const [field, value] of initial) this.#fields.set(field, value);
  }

  get size() {
    return this.#fields.size;
  }

  get isEmpty() {
    return this.#fields.size === 0;
  }

  /**
   * @param {string} field latin1
   * @param {Buffer} value
   * @returns {boolean} true when the field did not already exist — which is what
   *   `HSET` counts in its reply
   */
  set(field, value) {
    const isNew = !this.#fields.has(field);
    this.#fields.set(field, value);
    if (isNew && this.#scanIndex !== null) this.#scanIndex.add(field);
    return isNew;
  }

  /** @param {string} field latin1 @returns {Buffer | undefined} */
  get(field) {
    return this.#fields.get(field);
  }

  /** @param {string} field latin1 */
  has(field) {
    return this.#fields.has(field);
  }

  /** @param {string} field latin1 @returns {boolean} whether it was present */
  delete(field) {
    const removed = this.#fields.delete(field);
    if (removed && this.#scanIndex !== null) this.#scanIndex.remove(field);
    return removed;
  }

  /** Field names, in insertion order. @returns {string[]} */
  fields() {
    return [...this.#fields.keys()];
  }

  /** Values, in field insertion order. @returns {Buffer[]} */
  values() {
    return [...this.#fields.values()];
  }

  /** @returns {Array<[string, Buffer]>} */
  entries() {
    return [...this.#fields.entries()];
  }

  /** Field names plus value bytes. Feeds the memory estimate (Phase 15). */
  get payloadBytes() {
    let total = 0;
    for (const [field, value] of this.#fields) total += field.length + value.length;
    return total;
  }

  *[Symbol.iterator]() {
    yield* this.#fields;
  }

  /**
   * `HSCAN` cursor support, built on first request. O(n) once, then O(1) upkeep.
   * @returns {import('./scan-index.js').ScanIndex<string>}
   */
  scanIndex() {
    if (this.#scanIndex === null) this.#scanIndex = ScanIndex.build(this.#fields.keys());
    return this.#scanIndex;
  }

  /** Whether an index has been built. For tests. */
  get hasScanIndex() {
    return this.#scanIndex !== null;
  }
}
