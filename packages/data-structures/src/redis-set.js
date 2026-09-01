import { ScanIndex } from './scan-index.js';

/**
 * The value behind a Redis set.
 *
 * Members are held as `latin1` strings in a native `Set`, for the same reason keys
 * are: a `Buffer` cannot be a `Set` member without comparing by reference, and
 * `latin1` is the only lossless byte-to-primitive mapping. Conversion happens at
 * this boundary so no command has to remember it.
 *
 * | Operation | Cost |
 * | --- | --- |
 * | `add`, `remove`, `has`, `size` | O(1) |
 * | `members`, `union`, `intersect`, `difference` | O(n) |
 * | `randomMembers`, `popRandom` | **O(n)** — see below |
 *
 * ## The one honest weakness
 *
 * `SPOP` and `SRANDMEMBER` are O(1) on Redis, which reaches into a random hash
 * bucket. A JavaScript `Set` offers no indexed access, so picking a random member
 * means iterating to a random offset: **O(n)**.
 *
 * Fixing it means carrying a parallel array plus an index map and doing
 * swap-with-last on removal — three structures instead of one, and a slower `SREM`,
 * to speed up two commands that are far less hot than `SADD` and `SISMEMBER`. That
 * is precisely the premature optimisation §79 warns against: correctness first,
 * then measure, then optimise what the measurements point at. Recorded here and in
 * `docs/data-structures.md` so it is a known cost rather than a surprise.
 *
 * Phase 6 added a `ScanIndex`, which *is* a parallel array plus an index map — but a
 * tombstoned one, never swap-with-last, because swapping moves a live element past a
 * cursor. `SRANDMEMBER` is deliberately not rerouted through it: the index exists
 * only after something scans the set, so leaning on it would make `SPOP`'s cost
 * depend on whether an unrelated client ever ran `SSCAN`. Consistently O(n) beats
 * unpredictably O(1).
 */
export class RedisSet {
  /** @type {Set<string>} latin1 members */
  #members = new Set();
  #random;
  /**
   * `SSCAN` cursor support, built on first scan. See `ScanIndex`.
   * @type {import('./scan-index.js').ScanIndex<string> | null}
   */
  #scanIndex = null;

  /**
   * @param {object} [options]
   * @param {Iterable<string>} [options.initial] latin1 members.
   * @param {() => number} [options.random] Injected so tests are deterministic.
   */
  constructor({ initial, random = Math.random } = {}) {
    this.#random = random;
    if (initial) for (const member of initial) this.#members.add(member);
  }

  get size() {
    return this.#members.size;
  }

  get isEmpty() {
    return this.#members.size === 0;
  }

  /** @param {string} member latin1 @returns {boolean} true when newly added */
  add(member) {
    if (this.#members.has(member)) return false;
    this.#members.add(member);
    if (this.#scanIndex !== null) this.#scanIndex.add(member);
    return true;
  }

  /** @param {string} member latin1 @returns {boolean} true when present */
  remove(member) {
    const removed = this.#members.delete(member);
    if (removed && this.#scanIndex !== null) this.#scanIndex.remove(member);
    return removed;
  }

  /** @param {string} member latin1 */
  has(member) {
    return this.#members.has(member);
  }

  /** All members, in insertion order. @returns {string[]} */
  members() {
    return [...this.#members];
  }

  /** The underlying set, for the algebra helpers. Read-only by convention. */
  get raw() {
    return this.#members;
  }

  /**
   * `SRANDMEMBER`.
   *
   * @param {number} count Negative allows duplicates and always returns exactly
   *   `|count|` members — verified: `SRANDMEMBER key -3` on a one-member set
   *   returns that member three times.
   * @returns {string[]}
   */
  randomMembers(count) {
    if (this.#members.size === 0 || count === 0) return [];

    if (count < 0) {
      const wanted = -count;
      const out = new Array(wanted);
      for (let i = 0; i < wanted; i += 1) out[i] = this.#pickOne();
      return out;
    }

    // Positive count never repeats and is capped at the set size.
    if (count >= this.#members.size) return this.members();

    const all = this.members();
    // Partial Fisher-Yates: shuffle only the prefix we return.
    for (let i = 0; i < count; i += 1) {
      const j = i + Math.floor(this.#random() * (all.length - i));
      [all[i], all[j]] = [all[j], all[i]];
    }
    return all.slice(0, count);
  }

  /**
   * `SPOP`. Removes and returns random members.
   * @param {number} count
   * @returns {string[]}
   */
  popRandom(count) {
    const chosen = this.randomMembers(count);
    // Through `remove`, not `#members.delete`, so the scan index stays consistent.
    for (const member of chosen) this.remove(member);
    return chosen;
  }

  /** One random member, or undefined. O(n): see the class note. */
  #pickOne() {
    const target = Math.floor(this.#random() * this.#members.size);
    let index = 0;
    for (const member of this.#members) {
      if (index === target) return member;
      index += 1;
    }
    /* c8 ignore next */
    return undefined;
  }

  /** Total bytes of member names. Feeds the memory estimate (Phase 15). */
  get payloadBytes() {
    let total = 0;
    for (const member of this.#members) total += member.length;
    return total;
  }

  *[Symbol.iterator]() {
    yield* this.#members;
  }

  /**
   * `SSCAN` cursor support, built on first request. O(n) once, then O(1) upkeep.
   * @returns {import('./scan-index.js').ScanIndex<string>}
   */
  scanIndex() {
    if (this.#scanIndex === null) this.#scanIndex = ScanIndex.build(this.#members);
    return this.#scanIndex;
  }

  /** Whether an index has been built. For tests. */
  get hasScanIndex() {
    return this.#scanIndex !== null;
  }

  // ── set algebra ────────────────────────────────────────────────────────────
  //
  // These take plain `Set<string>` collections rather than `RedisSet` instances so
  // a missing key can be passed as an empty set without allocating a wrapper. All
  // three preserve the first set's insertion order, which is what makes the
  // reference server's output order reproducible for the differential tests.

  /**
   * `SUNION`. O(total members).
   * @param {Array<Set<string>>} sets
   * @returns {string[]}
   */
  static union(sets) {
    const out = new Set();
    for (const set of sets) for (const member of set) out.add(member);
    return [...out];
  }

  /**
   * `SINTER`. O(smallest set × number of sets).
   *
   * Iterating the *smallest* set matters: intersecting a 10-member set with a
   * million-member one should cost ten lookups, not a million.
   *
   * @param {Array<Set<string>>} sets
   * @returns {string[]}
   */
  static intersect(sets) {
    if (sets.length === 0) return [];
    if (sets.some((set) => set.size === 0)) return [];

    const smallest = sets.reduce((a, b) => (a.size <= b.size ? a : b));
    const others = sets.filter((set) => set !== smallest);

    const out = [];
    for (const member of smallest) {
      if (others.every((set) => set.has(member))) out.push(member);
    }
    return out;
  }

  /**
   * `SDIFF`: members of the first set that appear in none of the rest.
   * O(first set × number of sets).
   *
   * @param {Array<Set<string>>} sets
   * @returns {string[]}
   */
  static difference(sets) {
    if (sets.length === 0) return [];
    const [first, ...rest] = sets;

    const out = [];
    for (const member of first) {
      if (!rest.some((set) => set.has(member))) out.push(member);
    }
    return out;
  }
}
