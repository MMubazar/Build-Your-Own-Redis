import { Deque } from './deque.js';
import { normalizeRangeIndices, normalizeIndex } from './range.js';

/**
 * The value behind a Redis list: a {@link Deque} of `Buffer` elements plus the
 * index and search semantics the list commands need.
 *
 * The semantics live here rather than in the command implementations so that each
 * command stays a thin argument-parsing shell, and so the negative-index rules —
 * which every one of them shares — have a single implementation.
 *
 * Elements stay as `Buffer`s: list values are binary safe, and a list is a common
 * place to put serialised data.
 */
export class RedisList {
  #deque;

  /** @param {Iterable<Buffer>} [initial] */
  constructor(initial) {
    this.#deque = new Deque(initial);
  }

  get length() {
    return this.#deque.size;
  }

  get isEmpty() {
    return this.#deque.size === 0;
  }

  /**
   * `LPUSH`. O(1) per element.
   * @param {Buffer[]} values Pushed in order, so each becomes the new head.
   * @returns {number} the new length
   */
  pushFront(values) {
    for (const value of values) this.#deque.pushFront(value);
    return this.#deque.size;
  }

  /**
   * `RPUSH`. O(1) per element.
   * @param {Buffer[]} values
   * @returns {number} the new length
   */
  pushBack(values) {
    for (const value of values) this.#deque.pushBack(value);
    return this.#deque.size;
  }

  /** `LPOP`. O(1). @returns {Buffer | undefined} */
  popFront() {
    return this.#deque.popFront();
  }

  /** `RPOP`. O(1). @returns {Buffer | undefined} */
  popBack() {
    return this.#deque.popBack();
  }

  /**
   * `LINDEX`. O(1), with negatives counting from the tail.
   * @param {number} index
   * @returns {Buffer | undefined}
   */
  index(index) {
    const resolved = normalizeIndex(index, this.#deque.size);
    return resolved === -1 ? undefined : this.#deque.at(resolved);
  }

  /**
   * `LSET`. O(1).
   * @param {number} index
   * @param {Buffer} value
   * @returns {boolean} false when the index is out of range
   */
  set(index, value) {
    const resolved = normalizeIndex(index, this.#deque.size);
    if (resolved === -1) return false;
    return this.#deque.set(resolved, value);
  }

  /**
   * `LRANGE`. O(k) in the number of elements returned.
   * @param {number} start
   * @param {number} stop
   * @returns {Buffer[]}
   */
  range(start, stop) {
    const bounds = normalizeRangeIndices(start, stop, this.#deque.size);
    if (bounds === null) return [];
    return this.#deque.slice(bounds.start, bounds.stop);
  }

  /**
   * `LTRIM`. O(1) plus the cost of releasing dropped references.
   *
   * An out-of-range range empties the list, which makes the key disappear — the
   * reference server deletes a list once it is empty, and `LTRIM T 5 10` on a
   * three-element list leaves `EXISTS T` answering 0.
   *
   * @param {number} start
   * @param {number} stop
   * @returns {number} the new length
   */
  trim(start, stop) {
    const bounds = normalizeRangeIndices(start, stop, this.#deque.size);
    if (bounds === null) {
      this.#deque.clear();
      return 0;
    }
    return this.#deque.trim(bounds.start, bounds.stop);
  }

  /**
   * `LREM`. O(n).
   *
   * @param {number} count Positive scans from the head, negative from the tail,
   *   zero removes every match. Verified: `LREM key -2 a` removes the last two.
   * @param {Buffer} value
   * @returns {number} how many were removed
   */
  remove(count, value) {
    const matches = (element) => element.equals(value);
    return this.#deque.removeMatching(matches, Math.abs(count), count < 0);
  }

  /**
   * `LINSERT`. O(n) — finding the pivot is a scan.
   *
   * @param {boolean} before
   * @param {Buffer} pivot
   * @param {Buffer} value
   * @returns {number} the new length, or -1 when the pivot is not present
   */
  insert(before, pivot, value) {
    const at = this.#deque.findIndex((element) => element.equals(pivot));
    if (at === -1) return -1;

    this.#deque.insertAt(before ? at : at + 1, value);
    return this.#deque.size;
  }

  /** Sum of element sizes. Feeds the memory estimate (Phase 15). */
  get payloadBytes() {
    let total = 0;
    for (const element of this.#deque) total += element.length;
    return total;
  }

  /** @returns {Buffer[]} */
  toArray() {
    return this.#deque.toArray();
  }

  *[Symbol.iterator]() {
    yield* this.#deque;
  }
}
