const MINIMUM_CAPACITY = 8;

/**
 * Double-ended queue over a ring buffer.
 *
 * ## Why not a plain array
 *
 * §12 asks for "an efficient structure instead of repeatedly shifting normal
 * JavaScript arrays", and the reason is `LPUSH`/`LPOP`. `Array#unshift` and
 * `Array#shift` move every element, so a list used as a queue costs **O(n) per
 * operation** — a million-element list makes each `LPOP` a million-element memmove.
 * A ring buffer makes both ends O(1).
 *
 * ## Why not a linked list
 *
 * The other obvious answer, a doubly-linked list, also gives O(1) at both ends —
 * but `LINDEX`, `LSET` and `LRANGE` all address by position, and a linked list makes
 * those O(n) with a pointer chase per element. A ring buffer keeps them O(1)/O(k)
 * and costs one object instead of one node object per element.
 *
 * Redis solves this with a quicklist (a linked list of compressed chunks), which
 * trades some indexing speed for memory density. That trade is worth revisiting in
 * Phase 29 with measurements; a ring buffer is the right starting point because
 * every operation the list commands need is either O(1) or unavoidably O(n).
 *
 * ```
 *   #items  [ . . . D E A D . . . ]      logical order: items[head .. head+size)
 *                   ▲       ▲            wrapping around the end
 *                 head   head+size
 * ```
 *
 * | Operation | Cost |
 * | --- | --- |
 * | `pushFront`, `pushBack`, `popFront`, `popBack` | O(1) amortised |
 * | `at`, `set` | O(1) |
 * | `slice` | O(k) |
 * | `trim` | O(1) plus O(dropped) to release references |
 * | `insertAt`, `removeAt` | O(n), shifting the shorter side |
 */
export class Deque {
  /** @type {Array<unknown>} */
  #items;
  #head = 0;
  #size = 0;

  /**
   * @param {Iterable<unknown>} [initial]
   */
  constructor(initial) {
    this.#items = new Array(MINIMUM_CAPACITY);
    if (initial) for (const item of initial) this.pushBack(item);
  }

  get size() {
    return this.#size;
  }

  get capacity() {
    return this.#items.length;
  }

  get isEmpty() {
    return this.#size === 0;
  }

  /** Physical slot for a logical index. */
  #slot(index) {
    const at = this.#head + index;
    const capacity = this.#items.length;
    return at >= capacity ? at - capacity : at;
  }

  #ensureCapacity() {
    if (this.#size < this.#items.length) return;

    // Copy in logical order so the new buffer starts unwrapped at 0.
    const next = new Array(Math.max(MINIMUM_CAPACITY, this.#items.length * 2));
    for (let i = 0; i < this.#size; i += 1) next[i] = this.#items[this.#slot(i)];
    this.#items = next;
    this.#head = 0;
  }

  /** @param {unknown} value */
  pushBack(value) {
    this.#ensureCapacity();
    this.#items[this.#slot(this.#size)] = value;
    this.#size += 1;
    return this.#size;
  }

  /** @param {unknown} value */
  pushFront(value) {
    this.#ensureCapacity();
    this.#head = this.#head === 0 ? this.#items.length - 1 : this.#head - 1;
    this.#items[this.#head] = value;
    this.#size += 1;
    return this.#size;
  }

  /** @returns {unknown} the removed value, or undefined when empty */
  popFront() {
    if (this.#size === 0) return undefined;
    const slot = this.#head;
    const value = this.#items[slot];
    // Release the reference so a popped value can be collected.
    this.#items[slot] = undefined;
    this.#head = slot === this.#items.length - 1 ? 0 : slot + 1;
    this.#size -= 1;
    if (this.#size === 0) this.#head = 0;
    return value;
  }

  /** @returns {unknown} the removed value, or undefined when empty */
  popBack() {
    if (this.#size === 0) return undefined;
    const slot = this.#slot(this.#size - 1);
    const value = this.#items[slot];
    this.#items[slot] = undefined;
    this.#size -= 1;
    if (this.#size === 0) this.#head = 0;
    return value;
  }

  /**
   * @param {number} index Logical index; negative values are *not* interpreted here.
   * @returns {unknown} undefined when out of range
   */
  at(index) {
    if (index < 0 || index >= this.#size) return undefined;
    return this.#items[this.#slot(index)];
  }

  /**
   * @param {number} index
   * @param {unknown} value
   * @returns {boolean} false when out of range
   */
  set(index, value) {
    if (index < 0 || index >= this.#size) return false;
    this.#items[this.#slot(index)] = value;
    return true;
  }

  /**
   * Elements in `[start, end]` inclusive, in logical order.
   * @param {number} start
   * @param {number} end
   * @returns {unknown[]}
   */
  slice(start, end) {
    const out = [];
    const last = Math.min(end, this.#size - 1);
    for (let i = Math.max(0, start); i <= last; i += 1) out.push(this.#items[this.#slot(i)]);
    return out;
  }

  /**
   * Keeps only `[start, end]` inclusive.
   *
   * O(1) in the common case: the head moves and the size shrinks. The dropped slots
   * are cleared so their values can be collected — without that, `LTRIM` on a large
   * list would keep every trimmed value alive behind the ring buffer.
   *
   * @param {number} start
   * @param {number} end
   * @returns {number} the new size
   */
  trim(start, end) {
    const from = Math.max(0, start);
    const to = Math.min(end, this.#size - 1);

    if (from > to) {
      this.clear();
      return 0;
    }

    for (let i = 0; i < from; i += 1) this.#items[this.#slot(i)] = undefined;
    for (let i = to + 1; i < this.#size; i += 1) this.#items[this.#slot(i)] = undefined;

    this.#head = this.#slot(from);
    this.#size = to - from + 1;
    return this.#size;
  }

  /**
   * @param {number} index Insert before this logical index; `size` appends.
   * @param {unknown} value
   * @returns {boolean}
   */
  insertAt(index, value) {
    if (index < 0 || index > this.#size) return false;
    if (index === 0) {
      this.pushFront(value);
      return true;
    }
    if (index === this.#size) {
      this.pushBack(value);
      return true;
    }

    this.#ensureCapacity();
    // Shift whichever side is shorter.
    if (index < this.#size / 2) {
      this.#head = this.#head === 0 ? this.#items.length - 1 : this.#head - 1;
      this.#size += 1;
      for (let i = 0; i < index; i += 1) {
        this.#items[this.#slot(i)] = this.#items[this.#slot(i + 1)];
      }
    } else {
      this.#size += 1;
      for (let i = this.#size - 1; i > index; i -= 1) {
        this.#items[this.#slot(i)] = this.#items[this.#slot(i - 1)];
      }
    }
    this.#items[this.#slot(index)] = value;
    return true;
  }

  /**
   * @param {number} index
   * @returns {unknown} the removed value, or undefined when out of range
   */
  removeAt(index) {
    if (index < 0 || index >= this.#size) return undefined;
    if (index === 0) return this.popFront();
    if (index === this.#size - 1) return this.popBack();

    const value = this.#items[this.#slot(index)];
    if (index < this.#size / 2) {
      for (let i = index; i > 0; i -= 1) {
        this.#items[this.#slot(i)] = this.#items[this.#slot(i - 1)];
      }
      this.popFront();
    } else {
      for (let i = index; i < this.#size - 1; i += 1) {
        this.#items[this.#slot(i)] = this.#items[this.#slot(i + 1)];
      }
      this.popBack();
    }
    return value;
  }

  /**
   * Removes matching elements.
   *
   * @param {(value: unknown) => boolean} matches
   * @param {number} limit `0` removes every match.
   * @param {boolean} fromBack Scan from the tail, as `LREM` with a negative count does.
   * @returns {number} how many were removed
   */
  removeMatching(matches, limit, fromBack = false) {
    const target = limit === 0 ? Number.POSITIVE_INFINITY : limit;
    let removed = 0;

    if (fromBack) {
      for (let i = this.#size - 1; i >= 0 && removed < target; i -= 1) {
        if (matches(this.#items[this.#slot(i)])) {
          this.removeAt(i);
          removed += 1;
        }
      }
    } else {
      for (let i = 0; i < this.#size && removed < target;) {
        if (matches(this.#items[this.#slot(i)])) {
          this.removeAt(i);
          removed += 1;
        } else {
          i += 1;
        }
      }
    }
    return removed;
  }

  /**
   * Logical index of the first element satisfying `matches`, or -1.
   * @param {(value: unknown) => boolean} matches
   */
  findIndex(matches) {
    for (let i = 0; i < this.#size; i += 1) {
      if (matches(this.#items[this.#slot(i)])) return i;
    }
    return -1;
  }

  clear() {
    this.#items = new Array(MINIMUM_CAPACITY);
    this.#head = 0;
    this.#size = 0;
  }

  /** @returns {unknown[]} */
  toArray() {
    return this.slice(0, this.#size - 1);
  }

  *[Symbol.iterator]() {
    for (let i = 0; i < this.#size; i += 1) yield this.#items[this.#slot(i)];
  }
}
