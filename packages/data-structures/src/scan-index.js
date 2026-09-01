/**
 * How many slots one `read` may walk per requested element before giving up and
 * handing back a cursor. Redis bounds the same thing with `maxiterations = count*10`
 * in `scanGenericCommand`, for the same reason: a sparse table must not turn one
 * command into an unbounded loop.
 */
const SLOT_BUDGET_PER_ELEMENT = 10;

/**
 * The cursor support behind `SCAN`, `SSCAN`, `HSCAN` and `ZSCAN`.
 *
 * A stateless cursor has to satisfy one guarantee, and it is a strong one:
 *
 * > A full iteration returns every element that was present for the whole iteration.
 *
 * Elements added or removed part-way through may or may not appear, and any element
 * may appear more than once — but nothing that stayed put may be missed. Everything
 * below exists to buy exactly that.
 *
 * ## Why Redis' algorithm does not port
 *
 * Redis iterates hash-table **buckets** in reverse-binary order. That specific order
 * is what makes the guarantee survive rehashing: when the table doubles, every key in
 * old bucket `b` lands in `b` or `b + oldSize`, and reverse-binary order visits both
 * after `b`. It is a beautiful trick, and it needs two things JavaScript does not
 * give: bucket indices, and control over when the table resizes. A JS `Map` exposes
 * neither.
 *
 * ## What does port: position that no other element can move
 *
 * The property that actually makes Redis' cursor work is not the bit reversal. It is
 * that **an element's position depends only on the element itself** — its hash — so
 * inserting or deleting a neighbour cannot shift it. Reproduce that property and the
 * guarantee follows, whatever the ordering.
 *
 * So: a slot array, and a slot is owned for as long as the element lives.
 *
 * ```
 * #slots     [ "user:1", null, "cart:9", "user:4", null ]
 *                 0        1       2         3       4
 * #position  { "user:1" -> 0, "cart:9" -> 2, "user:4" -> 3 }
 * #free      [ 4, 1 ]
 * ```
 *
 * The cursor is simply the next slot index to visit. Deleting `cart:9` tombstones
 * slot 2 and pushes it onto the free list; `user:4` does not move, so a cursor
 * sitting at 3 still finds it. That is the whole idea.
 *
 * A **new** element may reuse a freed slot behind the cursor and be missed — which is
 * allowed, because it was not present for the whole iteration. An element that is
 * removed and re-added is likewise a new element and owed nothing.
 *
 * | Operation | Cost |
 * | --- | --- |
 * | `add`, `remove`, `has` | O(1) |
 * | `read(cursor, limit)` | O(limit) amortised, hard-bounded |
 * | `build(tokens)` | O(n), once |
 *
 * ## Two deliberate choices worth knowing
 *
 * **Tombstones, not swap-with-last.** Swapping the last element into a freed slot
 * would keep the array dense, and would move an element backwards past a live cursor
 * — silently breaking the guarantee for the one element the guarantee is about. The
 * dense-array trick is exactly what `RedisSet` rejects for `SRANDMEMBER`; here it is
 * not merely slower but wrong.
 *
 * **The array never compacts.** `#slots.length` settles at the *peak* number of
 * elements, so a collection that grew to ten million and shrank to ten keeps ten
 * million mostly-empty slots, and a scan of it costs round trips that return nothing.
 * Compaction would fix that by moving survivors — and moving a survivor is the one
 * thing that breaks the guarantee. Since a stateless cursor gives no way to tell a
 * client "your cursor is stale", the choice is between a rare silent wrong answer and
 * bounded memory that an operator can see. `capacity` and `tombstones` are reported
 * through `INFO`, and `clear()` (`DEL`, `FLUSHDB`) resets the array outright, since a
 * collection with no elements left has no guarantee to keep.
 *
 * @template {string} Token
 */
export class ScanIndex {
  /** @type {Array<Token | null>} slot -> token, `null` for a tombstone */
  #slots = [];
  /** @type {Map<Token, number>} token -> slot */
  #position = new Map();
  /** @type {number[]} tombstoned slots, reused LIFO */
  #free = [];

  /**
   * Builds an index over an existing collection in one pass.
   *
   * Callers create the index lazily, on the first scan of a collection, so a server
   * that never scans pays nothing at all and one that does pays O(n) once.
   *
   * @param {Iterable<Token>} tokens
   * @returns {ScanIndex<Token>}
   */
  static build(tokens) {
    const index = new ScanIndex();
    for (const token of tokens) index.add(token);
    return index;
  }

  /** Live elements. */
  get size() {
    return this.#position.size;
  }

  /** Slots allocated: the peak size, and what a full scan has to walk. */
  get capacity() {
    return this.#slots.length;
  }

  /** Freed slots waiting to be reused. */
  get tombstones() {
    return this.#free.length;
  }

  /**
   * @param {Token} token
   * @returns {boolean} true when the token was newly added
   */
  add(token) {
    if (this.#position.has(token)) return false;

    const slot = this.#free.length > 0 ? this.#free.pop() : this.#slots.length;
    this.#slots[slot] = token;
    this.#position.set(token, slot);
    return true;
  }

  /**
   * @param {Token} token
   * @returns {boolean} true when the token was present
   */
  remove(token) {
    const slot = this.#position.get(token);
    if (slot === undefined) return false;

    this.#slots[slot] = null;
    this.#position.delete(token);
    this.#free.push(slot);
    return true;
  }

  /** @param {Token} token */
  has(token) {
    return this.#position.has(token);
  }

  /** Drops everything, including the slot array. */
  clear() {
    this.#slots = [];
    this.#position.clear();
    this.#free = [];
  }

  /**
   * One step of an iteration.
   *
   * @param {number} cursor slot to resume at; `0` starts a fresh iteration
   * @param {number} limit how many elements to aim for — a hint, like `COUNT`
   * @returns {{ tokens: Token[], cursor: number }} `cursor` is `0` when the iteration
   *   is complete, and otherwise the value to pass back next time
   *
   * Three things a caller must not assume, all of which real Redis also refuses to
   * promise:
   *
   * - `tokens` may be **shorter than `limit`, including empty**, while `cursor` is
   *   still non-zero. A run of tombstones produces exactly that, and it is why the
   *   slot budget below cannot cause an incomplete iteration — only extra round
   *   trips.
   * - `tokens` may be **longer than nothing but never longer than `limit`**; unlike
   *   Redis, which returns a whole bucket and so can overshoot, this returns at most
   *   `limit`.
   * - A cursor past the end of the array reads as *finished*. Redis masks an
   *   out-of-range cursor into its bucket space and returns whatever lands there;
   *   both behaviours are arbitrary, because a cursor the server never issued has no
   *   defined meaning. Reporting completion is the safer of the two.
   */
  read(cursor, limit) {
    /** @type {Token[]} */
    const tokens = [];

    if (cursor < 0 || !Number.isFinite(cursor)) return { tokens, cursor: 0 };

    let at = Math.trunc(cursor);
    let budget = limit * SLOT_BUDGET_PER_ELEMENT;

    while (at < this.#slots.length && tokens.length < limit && budget > 0) {
      const token = this.#slots[at];
      at += 1;
      budget -= 1;
      if (token !== null && token !== undefined) tokens.push(token);
    }

    return { tokens, cursor: at >= this.#slots.length ? 0 : at };
  }

  /** Every live token, in slot order. Test and debug use only; O(capacity). */
  *[Symbol.iterator]() {
    for (const token of this.#slots) {
      if (token !== null && token !== undefined) yield token;
    }
  }

  /**
   * Asserts the three invariants that make the guarantee hold. Tests call this after
   * randomised churn; nothing on the serving path does.
   *
   * @throws {Error} on any inconsistency
   */
  checkIntegrity() {
    if (this.#position.size + this.#free.length !== this.#slots.length) {
      throw new Error(
        `slot accounting: ${this.#position.size} live + ${this.#free.length} free ` +
          `!= ${this.#slots.length} slots`,
      );
    }

    for (const [token, slot] of this.#position) {
      if (this.#slots[slot] !== token) {
        throw new Error(`slot ${slot} should hold ${JSON.stringify(token)}`);
      }
    }

    const free = new Set(this.#free);
    if (free.size !== this.#free.length) throw new Error('the free list has duplicates');
    for (const slot of free) {
      if (this.#slots[slot] !== null) throw new Error(`free slot ${slot} is not a tombstone`);
    }

    return true;
  }
}
