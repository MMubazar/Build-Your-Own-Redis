import { SkipList } from './skip-list.js';
import { ScanIndex } from './scan-index.js';
import { normalizeRangeIndices } from './range.js';

/**
 * A Redis sorted set: a skip list for order, plus a hash map for score lookup.
 *
 * The pairing is the whole design, and Redis uses the same one. Neither structure
 * alone is enough:
 *
 * - the skip list gives O(log n) insert, delete, rank and range, but finding a
 *   member's score without knowing it would mean scanning;
 * - the map gives O(1) `ZSCORE` and O(1) "does this member exist", but no order.
 *
 * Together, `ZADD` on an existing member is O(log n): look the old score up in the
 * map, remove that exact node, insert the new one.
 *
 * Members are `latin1` strings so they can key a `Map` while staying binary safe.
 * The caller converts; see `key-codec.js` in `@myredis/core` for the reasoning.
 */
export class SortedSet {
  /** @type {Map<string, number>} member -> score */
  #scores = new Map();
  #list;
  /**
   * `ZSCAN` cursor support, built on first scan.
   *
   * The skip list cannot serve the cursor even though it is ordered, because a Redis
   * cursor has to be an unsigned integer on the wire — there is nowhere to put a
   * `(score, member)` position. Rank would fit, but a rank shifts when a neighbour
   * is inserted, which is exactly the guarantee `ScanIndex` exists to keep.
   *
   * @type {import('./scan-index.js').ScanIndex<string> | null}
   */
  #scanIndex = null;

  constructor({ random } = {}) {
    this.#list = new SkipList(random ? { random } : undefined);
  }

  get size() {
    return this.#scores.size;
  }

  get isEmpty() {
    return this.#scores.size === 0;
  }

  /** The skip list, for tests and integrity checks. */
  get skipList() {
    return this.#list;
  }

  /**
   * Adds a member, or updates its score.
   *
   * @param {string} member latin1
   * @param {number} score
   * @returns {{ added: boolean, changed: boolean }} `added` for a new member,
   *   `changed` when a new member was added or an existing score moved — which is
   *   what `ZADD`'s `CH` option reports.
   */
  add(member, score) {
    const existing = this.#scores.get(member);

    if (existing === undefined) {
      this.#scores.set(member, score);
      this.#list.insert(member, score);
      if (this.#scanIndex !== null) this.#scanIndex.add(member);
      return { added: true, changed: true };
    }

    // Comparing with Object.is so that moving between 0 and -0 counts as a change,
    // and so NaN never slips through as "unchanged" (scores are validated upstream).
    if (Object.is(existing, score)) return { added: false, changed: false };

    // Moving a node is delete plus insert; there is no cheaper reposition.
    this.#list.remove(member, existing);
    this.#scores.set(member, score);
    this.#list.insert(member, score);
    return { added: false, changed: true };
  }

  /**
   * @param {string} member latin1
   * @returns {number | undefined}
   */
  score(member) {
    return this.#scores.get(member);
  }

  /** @param {string} member latin1 */
  has(member) {
    return this.#scores.has(member);
  }

  /**
   * @param {string} member latin1
   * @returns {boolean} whether the member was present
   */
  remove(member) {
    const score = this.#scores.get(member);
    if (score === undefined) return false;
    this.#scores.delete(member);
    this.#list.remove(member, score);
    if (this.#scanIndex !== null) this.#scanIndex.remove(member);
    return true;
  }

  /**
   * Zero-based rank, ascending by default.
   *
   * @param {string} member latin1
   * @param {boolean} [reverse]
   * @returns {number | undefined} undefined when the member is absent
   */
  rank(member, reverse = false) {
    const score = this.#scores.get(member);
    if (score === undefined) return undefined;

    const rank = this.#list.rank(member, score);
    /* c8 ignore next */
    if (rank === -1) return undefined;
    return reverse ? this.size - 1 - rank : rank;
  }

  /**
   * Members in an inclusive rank range, with Redis' negative-index handling.
   *
   * @param {number} start
   * @param {number} stop
   * @param {boolean} [reverse]
   * @returns {Array<{ member: string, score: number }>}
   */
  rangeByRank(start, stop, reverse = false) {
    const bounds = normalizeRangeIndices(start, stop, this.size);
    if (bounds === null) return [];

    const nodes = reverse
      ? this.#list.rangeByReverseRank(bounds.start, bounds.stop)
      : this.#list.rangeByRank(bounds.start, bounds.stop);

    return nodes.map((node) => ({ member: node.member, score: node.score }));
  }

  /**
   * @param {number} min
   * @param {number} max
   * @param {boolean} [minExclusive]
   * @param {boolean} [maxExclusive]
   * @returns {number}
   */
  countInScoreRange(min, max, minExclusive = false, maxExclusive = false) {
    if (this.size === 0) return 0;
    return this.#list.countInScoreRange(min, max, minExclusive, maxExclusive);
  }

  /** Ascending iterator over `{ member, score }`. */
  *[Symbol.iterator]() {
    for (const node of this.#list) yield { member: node.member, score: node.score };
  }

  /**
   * Member-name bytes plus eight bytes per score. Feeds the memory estimate
   * (Phase 15); every collection type exposes this field under the same name so
   * `RedisValue` needs no per-type special casing.
   */
  get payloadBytes() {
    let total = 0;
    for (const member of this.#scores.keys()) total += member.length + 8;
    return total;
  }

  /**
   * `ZSCAN` cursor support, built on first request. O(n) once, then O(1) upkeep.
   * Note that a score *change* is not a position change: the member keeps its slot,
   * so `ZADD` on an existing member leaves the index alone.
   *
   * @returns {import('./scan-index.js').ScanIndex<string>}
   */
  scanIndex() {
    if (this.#scanIndex === null) this.#scanIndex = ScanIndex.build(this.#scores.keys());
    return this.#scanIndex;
  }

  /** Whether an index has been built. For tests. */
  get hasScanIndex() {
    return this.#scanIndex !== null;
  }
}
