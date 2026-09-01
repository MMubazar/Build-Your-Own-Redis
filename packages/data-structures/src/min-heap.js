/**
 * Binary min-heap over an array.
 *
 * Built for the expiry index (§15's `ExpirationHeap`), which needs exactly three
 * things and nothing else:
 *
 * - `peek()` in **O(1)** — "is anything due yet?" is asked on every cycle tick, and
 *   the answer is almost always no. That has to be free.
 * - `pop()` in O(log n) — paid only for keys that actually expire.
 * - `push()` in O(log n) — paid once per `EXPIRE`.
 *
 * ## Why a heap rather than sampling
 *
 * Redis samples 20 random keys from its expiry dict per cycle and repeats while the
 * expired fraction stays high. That works because its dict offers O(1) random
 * access. A JavaScript `Map` does not: reaching a random entry means iterating to
 * it, which is O(n) — so a sampling cycle would be *worse* than the full scan it was
 * meant to avoid.
 *
 * A heap sidesteps the problem entirely and is strictly better than sampling: no
 * probabilistic residue of keys that happen never to be sampled, and near-zero cost
 * when nothing is due.
 *
 * No `remove(item)`: it would need an index from item to heap position, maintained
 * on every sift. The expiry index does not need it — see `StorageEngine`, which
 * treats heap entries as hints and validates them against the authoritative map on
 * the way out.
 */
export class MinHeap {
  /** @type {unknown[]} */
  #items = [];
  /** @type {(a: unknown, b: unknown) => number} */
  #compare;

  /**
   * @param {(a: unknown, b: unknown) => number} compare Negative when `a` comes first.
   */
  constructor(compare) {
    this.#compare = compare;
  }

  get size() {
    return this.#items.length;
  }

  get isEmpty() {
    return this.#items.length === 0;
  }

  /** Smallest item, or undefined. O(1). */
  peek() {
    return this.#items[0];
  }

  /** @param {unknown} item O(log n). */
  push(item) {
    this.#items.push(item);
    this.#siftUp(this.#items.length - 1);
    return this.#items.length;
  }

  /** Removes and returns the smallest item. O(log n). */
  pop() {
    const items = this.#items;
    if (items.length === 0) return undefined;

    const top = items[0];
    const last = items.pop();
    if (items.length > 0) {
      items[0] = last;
      this.#siftDown(0);
    }
    return top;
  }

  /** Discards everything. */
  clear() {
    this.#items = [];
  }

  /**
   * Rebuilds the heap from a fresh set of items in O(n) — Floyd's method, which is
   * cheaper than n pushes at O(n log n).
   *
   * Used to compact away stale entries; see `StorageEngine#compactExpiryIndex`.
   *
   * @param {Iterable<unknown>} items
   */
  rebuild(items) {
    this.#items = [...items];
    for (let i = (this.#items.length >> 1) - 1; i >= 0; i -= 1) this.#siftDown(i);
  }

  /** Snapshot in arbitrary (heap) order. Tests and debugging only. */
  toArray() {
    return [...this.#items];
  }

  #siftUp(start) {
    const items = this.#items;
    let at = start;
    const item = items[at];

    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (this.#compare(item, items[parent]) >= 0) break;
      items[at] = items[parent];
      at = parent;
    }
    items[at] = item;
  }

  #siftDown(start) {
    const items = this.#items;
    const length = items.length;
    let at = start;
    const item = items[at];

    for (;;) {
      const left = at * 2 + 1;
      if (left >= length) break;

      const right = left + 1;
      const child = right < length && this.#compare(items[right], items[left]) < 0 ? right : left;
      if (this.#compare(items[child], item) >= 0) break;

      items[at] = items[child];
      at = child;
    }
    items[at] = item;
  }
}
