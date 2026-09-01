/** Maximum levels. 32 supports ~2^64 elements at p=0.25, the same as Redis. */
export const SKIPLIST_MAX_LEVEL = 32;

/** Probability of promoting a node to the next level. Redis uses 0.25. */
export const SKIPLIST_P = 0.25;

/**
 * Ordered structure with O(log n) insert, delete, rank lookup and range scan.
 *
 * ## Why a skip list
 *
 * §14 is explicit: "Do NOT implement sorted sets by sorting the complete collection
 * on every query." The naive approaches and why each fails:
 *
 * | Approach | ZADD | ZRANK | ZRANGE by rank |
 * | --- | --- | --- | --- |
 * | Sort on every query | O(1) | O(n log n) | O(n log n) |
 * | Keep a sorted array | O(n) — insertion memmove | O(log n) | O(k) |
 * | Balanced tree | O(log n) | O(log n) with subtree sizes | O(log n + k) |
 * | **Skip list with spans** | **O(log n)** | **O(log n)** | **O(log n + k)** |
 *
 * A skip list gets the same bounds as a balanced tree with a fraction of the code
 * and no rebalancing, which is exactly why Redis chose one. The randomised level
 * assignment does the balancing statistically.
 *
 * ## Spans are what make rank work
 *
 * A plain skip list can find an element but cannot say *where* it is. Each forward
 * pointer therefore carries a **span**: how many nodes it jumps over. Summing the
 * spans along the search path gives the rank, so `ZRANK` and rank-based `ZRANGE`
 * cost O(log n) instead of a full walk. Keeping the spans correct through insert
 * and delete is the fiddly part, and the randomised cross-check in the test suite
 * exists because of it.
 *
 * ## Ordering
 *
 * By score ascending; ties broken by member, comparing bytes. Members are `latin1`
 * strings, so JavaScript's `<` on them *is* byte order — verified against the
 * reference, where `a10` sorts before `a2` before `aaa`.
 */
export class SkipList {
  /** Head sentinel. Its forward array is the entry point at every level. */
  #head;
  #tail = null;
  #level = 1;
  #length = 0;
  #random;

  /**
   * @param {object} [options]
   * @param {() => number} [options.random] Injected for deterministic tests.
   */
  constructor({ random = Math.random } = {}) {
    this.#random = random;
    this.#head = makeNode(null, 0, SKIPLIST_MAX_LEVEL);
  }

  get length() {
    return this.#length;
  }

  /** Current number of levels in use. Exposed for tests and for `DEBUG` output. */
  get level() {
    return this.#level;
  }

  /** Lowest-ranked node, or null. */
  get first() {
    return this.#head.forward[0];
  }

  /** Highest-ranked node, or null. */
  get last() {
    return this.#tail;
  }

  /**
   * Coin-flip level for a new node: level 1 with probability 0.75, level 2 with
   * 0.1875, and so on. Capped at {@link SKIPLIST_MAX_LEVEL}.
   */
  #randomLevel() {
    let level = 1;
    while (level < SKIPLIST_MAX_LEVEL && this.#random() < SKIPLIST_P) level += 1;
    return level;
  }

  /**
   * Inserts a new node. The caller guarantees `member` is not already present —
   * `SortedSet` removes and reinserts on a score change, because moving a node is
   * the same work as delete plus insert.
   *
   * @param {string} member latin1
   * @param {number} score
   * @returns {object} the inserted node
   */
  insert(member, score) {
    const update = new Array(SKIPLIST_MAX_LEVEL);
    /** Rank of `update[i]`, so spans can be split correctly. */
    const rank = new Array(SKIPLIST_MAX_LEVEL).fill(0);

    let node = this.#head;
    for (let i = this.#level - 1; i >= 0; i -= 1) {
      rank[i] = i === this.#level - 1 ? 0 : rank[i + 1];
      while (node.forward[i] !== null && isBefore(node.forward[i], score, member)) {
        rank[i] += node.span[i];
        node = node.forward[i];
      }
      update[i] = node;
    }

    const level = this.#randomLevel();
    if (level > this.#level) {
      for (let i = this.#level; i < level; i += 1) {
        rank[i] = 0;
        update[i] = this.#head;
        // The head's span at a brand new level covers the whole list.
        update[i].span[i] = this.#length;
      }
      this.#level = level;
    }

    const inserted = makeNode(member, score, level);
    for (let i = 0; i < level; i += 1) {
      inserted.forward[i] = update[i].forward[i];
      update[i].forward[i] = inserted;

      // Split the span that used to cross this position.
      inserted.span[i] = update[i].span[i] - (rank[0] - rank[i]);
      update[i].span[i] = rank[0] - rank[i] + 1;
    }

    // Levels above the new node's height now skip one more node.
    for (let i = level; i < this.#level; i += 1) update[i].span[i] += 1;

    inserted.backward = update[0] === this.#head ? null : update[0];
    if (inserted.forward[0] !== null) inserted.forward[0].backward = inserted;
    else this.#tail = inserted;

    this.#length += 1;
    return inserted;
  }

  /**
   * Removes the node with this exact score and member.
   *
   * @param {string} member latin1
   * @param {number} score
   * @returns {boolean} whether a node was removed
   */
  remove(member, score) {
    const update = new Array(SKIPLIST_MAX_LEVEL);

    let node = this.#head;
    for (let i = this.#level - 1; i >= 0; i -= 1) {
      while (node.forward[i] !== null && isBefore(node.forward[i], score, member)) {
        node = node.forward[i];
      }
      update[i] = node;
    }

    const target = node.forward[0];
    if (target === null || target.score !== score || target.member !== member) return false;

    this.#unlink(target, update);
    this.#length -= 1;
    return true;
  }

  #unlink(target, update) {
    for (let i = 0; i < this.#level; i += 1) {
      if (update[i].forward[i] === target) {
        // Absorb the removed node's span, minus the node itself.
        update[i].span[i] += target.span[i] - 1;
        update[i].forward[i] = target.forward[i];
      } else {
        update[i].span[i] -= 1;
      }
    }

    if (target.forward[0] !== null) target.forward[0].backward = target.backward;
    else this.#tail = target.backward;

    // Drop levels that no longer hold anything.
    while (this.#level > 1 && this.#head.forward[this.#level - 1] === null) this.#level -= 1;
  }

  /**
   * Zero-based rank of an element, or -1 when absent.
   *
   * O(log n) rather than a walk, because the search path's spans sum to the rank.
   *
   * @param {string} member latin1
   * @param {number} score
   * @returns {number}
   */
  rank(member, score) {
    let node = this.#head;
    let rank = 0;

    for (let i = this.#level - 1; i >= 0; i -= 1) {
      while (
        node.forward[i] !== null &&
        !isAfter(node.forward[i], score, member) // forward <= (score, member)
      ) {
        rank += node.span[i];
        node = node.forward[i];
      }
      // Both halves of the identity must match. Checking only the member would
      // report a rank for `rank('a', 99)` when `a` actually holds score 1 — the
      // search lands on `a` because it sorts before `(99, 'a')`.
      if (node !== this.#head && node.score === score && node.member === member) {
        return rank - 1;
      }
    }
    return -1;
  }

  /**
   * Node at a zero-based rank, or null.
   * @param {number} rank
   */
  nodeByRank(rank) {
    if (rank < 0 || rank >= this.#length) return null;

    let node = this.#head;
    let traversed = 0;
    for (let i = this.#level - 1; i >= 0; i -= 1) {
      while (node.forward[i] !== null && traversed + node.span[i] <= rank + 1) {
        traversed += node.span[i];
        node = node.forward[i];
      }
      if (traversed === rank + 1) return node;
    }
    /* c8 ignore next */
    return null;
  }

  /**
   * Nodes in the inclusive rank range, ascending.
   *
   * O(log n) to reach the start, then O(k) along the level-0 chain.
   *
   * @param {number} start
   * @param {number} stop
   * @returns {object[]}
   */
  rangeByRank(start, stop) {
    const out = [];
    if (start > stop || start >= this.#length) return out;

    let node = this.nodeByRank(start);
    for (let rank = start; rank <= stop && node !== null; rank += 1) {
      out.push(node);
      node = node.forward[0];
    }
    return out;
  }

  /**
   * Nodes in the inclusive rank range, descending. Walks the backward chain, which
   * is exactly why nodes carry one.
   *
   * @param {number} start Rank from the end, 0 being the highest score.
   * @param {number} stop
   */
  rangeByReverseRank(start, stop) {
    const out = [];
    if (start > stop || start >= this.#length) return out;

    let node = this.nodeByRank(this.#length - 1 - start);
    for (let rank = start; rank <= stop && node !== null; rank += 1) {
      out.push(node);
      node = node.backward;
    }
    return out;
  }

  /**
   * First node whose score satisfies the lower bound, or null.
   *
   * @param {number} min
   * @param {boolean} minExclusive
   */
  firstInScoreRange(min, minExclusive) {
    let node = this.#head;
    for (let i = this.#level - 1; i >= 0; i -= 1) {
      while (
        node.forward[i] !== null &&
        !scoreSatisfiesMin(node.forward[i].score, min, minExclusive)
      ) {
        node = node.forward[i];
      }
    }
    return node.forward[0];
  }

  /**
   * Number of nodes whose score falls in the range.
   *
   * O(log n) for the lower bound, then O(k) along level 0. Redis does the same
   * (`zslGetRank` on both ends) and could be O(log n) overall; the walk is kept for
   * now because it is obviously correct, and Phase 29 optimises against measurements
   * rather than guesses.
   *
   * @param {number} min
   * @param {number} max
   * @param {boolean} minExclusive
   * @param {boolean} maxExclusive
   */
  countInScoreRange(min, max, minExclusive, maxExclusive) {
    let node = this.firstInScoreRange(min, minExclusive);
    let count = 0;
    while (node !== null && scoreSatisfiesMax(node.score, max, maxExclusive)) {
      count += 1;
      node = node.forward[0];
    }
    return count;
  }

  /** Ascending iterator over `{ member, score }`. */
  *[Symbol.iterator]() {
    let node = this.#head.forward[0];
    while (node !== null) {
      yield node;
      node = node.forward[0];
    }
  }

  /**
   * Verifies every span and link. Not used in production — the randomised test
   * suite calls it after each mutation, because span bookkeeping is the one part of
   * a skip list that fails silently and produces subtly wrong ranks.
   *
   * @returns {string[]} problems found; empty when consistent
   */
  checkIntegrity() {
    const problems = [];
    let walked = 0;
    for (let node = this.#head.forward[0]; node !== null; node = node.forward[0]) walked += 1;
    if (walked !== this.#length)
      problems.push(`level-0 chain has ${walked}, length says ${this.#length}`);

    for (let i = 0; i < this.#level; i += 1) {
      let spanTotal = 0;
      let node = this.#head;
      while (node.forward[i] !== null) {
        spanTotal += node.span[i];
        node = node.forward[i];
      }
      // The head's spans plus the last node's reach must cover the whole list.
      if (spanTotal > this.#length) {
        problems.push(`level ${i} spans total ${spanTotal}, exceeds length ${this.#length}`);
      }
    }

    let previous = null;
    for (const node of this) {
      if (previous !== null && !isBefore(previous, node.score, node.member)) {
        problems.push(`order violated at member ${node.member}`);
      }
      if (node.backward !== previous) problems.push(`backward pointer wrong at ${node.member}`);
      previous = node;
    }
    if (this.#tail !== previous) problems.push('tail pointer wrong');

    return problems;
  }
}

function makeNode(member, score, level) {
  return {
    member,
    score,
    backward: null,
    forward: new Array(level).fill(null),
    span: new Array(level).fill(0),
  };
}

/** True when `node` sorts strictly before `(score, member)`. */
function isBefore(node, score, member) {
  if (node.score < score) return true;
  if (node.score > score) return false;
  // latin1 keeps one byte per code unit, so `<` on these strings is byte order.
  return node.member < member;
}

/** True when `node` sorts strictly after `(score, member)`. */
function isAfter(node, score, member) {
  if (node.score > score) return true;
  if (node.score < score) return false;
  return node.member > member;
}

function scoreSatisfiesMin(score, min, exclusive) {
  return exclusive ? score > min : score >= min;
}

function scoreSatisfiesMax(score, max, exclusive) {
  return exclusive ? score < max : score <= max;
}
