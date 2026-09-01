import { describe, it, expect } from 'vitest';
import { SkipList, SortedSet, SKIPLIST_MAX_LEVEL } from '@myredis/data-structures';

/** Deterministic pseudo-random source, so a failure is reproducible. */
function seededRandom(seed = 12345) {
  let state = seed >>> 0;
  return () => {
    // xorshift32
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

/**
 * A deliberately stupid reference implementation: keep an array and sort it. This
 * is exactly what §14 forbids in production, which makes it the perfect oracle —
 * it is obviously correct and shares no code with the structure under test.
 */
class NaiveSortedSet {
  #entries = [];

  add(member, score) {
    const existing = this.#entries.find((entry) => entry.member === member);
    if (existing) {
      existing.score = score;
      this.#sort();
      return false;
    }
    this.#entries.push({ member, score });
    this.#sort();
    return true;
  }

  remove(member) {
    const at = this.#entries.findIndex((entry) => entry.member === member);
    if (at === -1) return false;
    this.#entries.splice(at, 1);
    return true;
  }

  #sort() {
    this.#entries.sort((a, b) => {
      if (a.score !== b.score) return a.score - b.score;
      return a.member < b.member ? -1 : a.member > b.member ? 1 : 0;
    });
  }

  get size() {
    return this.#entries.length;
  }

  rank(member) {
    const at = this.#entries.findIndex((entry) => entry.member === member);
    return at === -1 ? undefined : at;
  }

  all() {
    return this.#entries.map((entry) => ({ ...entry }));
  }

  countInScoreRange(min, max, minExcl, maxExcl) {
    return this.#entries.filter(
      (entry) =>
        (minExcl ? entry.score > min : entry.score >= min) &&
        (maxExcl ? entry.score < max : entry.score <= max),
    ).length;
  }
}

describe('ordering', () => {
  it('orders by score ascending', () => {
    const list = new SkipList();
    for (const [member, score] of [
      ['c', 3],
      ['a', 1],
      ['b', 2],
    ]) {
      list.insert(member, score);
    }
    expect([...list].map((node) => node.member)).toEqual(['a', 'b', 'c']);
  });

  it('breaks ties by member in byte order', () => {
    // Verified against the reference: `a10` sorts before `a2` before `aaa`,
    // because '1' (0x31) < '2' (0x32) < 'a' (0x61). latin1 strings compare as bytes.
    const list = new SkipList();
    for (const member of ['aaa', 'a2', 'a10', 'ccc', 'bbb']) list.insert(member, 1);

    expect([...list].map((node) => node.member)).toEqual(['a10', 'a2', 'aaa', 'bbb', 'ccc']);
  });

  it('handles infinite and negative-zero scores', () => {
    const list = new SkipList();
    list.insert('pinf', Number.POSITIVE_INFINITY);
    list.insert('ninf', Number.NEGATIVE_INFINITY);
    list.insert('zero', 0);
    list.insert('negzero', -0);

    const order = [...list].map((node) => node.member);
    expect(order[0]).toBe('ninf');
    expect(order.at(-1)).toBe('pinf');
    expect(list.checkIntegrity()).toEqual([]);
  });
});

describe('rank', () => {
  it('reports zero-based rank', () => {
    const list = new SkipList();
    for (const [member, score] of [
      ['a', 1],
      ['b', 2],
      ['c', 3],
    ]) {
      list.insert(member, score);
    }

    expect(list.rank('a', 1)).toBe(0);
    expect(list.rank('b', 2)).toBe(1);
    expect(list.rank('c', 3)).toBe(2);
  });

  it('reports -1 for a member that is not present', () => {
    const list = new SkipList();
    list.insert('a', 1);
    expect(list.rank('nope', 1)).toBe(-1);
    expect(list.rank('a', 99)).toBe(-1);
  });

  it('finds a node by rank', () => {
    const list = new SkipList();
    for (let i = 0; i < 50; i += 1) list.insert(`m${String(i).padStart(3, '0')}`, i);

    expect(list.nodeByRank(0).member).toBe('m000');
    expect(list.nodeByRank(25).member).toBe('m025');
    expect(list.nodeByRank(49).member).toBe('m049');
    expect(list.nodeByRank(50)).toBeNull();
    expect(list.nodeByRank(-1)).toBeNull();
  });
});

describe('ranges', () => {
  const build = () => {
    const list = new SkipList();
    for (let i = 0; i < 10; i += 1) list.insert(`m${i}`, i);
    return list;
  };

  it('returns an inclusive ascending rank range', () => {
    expect(
      build()
        .rangeByRank(2, 4)
        .map((node) => node.member),
    ).toEqual(['m2', 'm3', 'm4']);
  });

  it('returns an inclusive descending rank range', () => {
    expect(
      build()
        .rangeByReverseRank(0, 2)
        .map((node) => node.member),
    ).toEqual(['m9', 'm8', 'm7']);
  });

  it('returns nothing for an inverted or out-of-range range', () => {
    expect(build().rangeByRank(5, 4)).toEqual([]);
    expect(build().rangeByRank(20, 30)).toEqual([]);
  });

  it('counts a score range with inclusive and exclusive bounds', () => {
    const list = build();
    expect(list.countInScoreRange(2, 4, false, false)).toBe(3);
    expect(list.countInScoreRange(2, 4, true, false)).toBe(2);
    expect(list.countInScoreRange(2, 4, false, true)).toBe(2);
    expect(list.countInScoreRange(2, 4, true, true)).toBe(1);
  });

  it('counts an unbounded score range', () => {
    const list = build();
    expect(
      list.countInScoreRange(Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, false, false),
    ).toBe(10);
  });
});

describe('deletion', () => {
  it('removes a node and keeps the structure consistent', () => {
    const list = new SkipList();
    for (let i = 0; i < 20; i += 1) list.insert(`m${i}`, i);

    expect(list.remove('m10', 10)).toBe(true);
    expect(list.length).toBe(19);
    expect(list.rank('m11', 11)).toBe(10);
    expect(list.checkIntegrity()).toEqual([]);
  });

  it('refuses to remove a member with the wrong score', () => {
    const list = new SkipList();
    list.insert('a', 1);
    expect(list.remove('a', 2)).toBe(false);
    expect(list.length).toBe(1);
  });

  it('drops unused levels as it empties', () => {
    const list = new SkipList({ random: () => 0 }); // always promote to max level
    for (let i = 0; i < 5; i += 1) list.insert(`m${i}`, i);
    expect(list.level).toBe(SKIPLIST_MAX_LEVEL);

    for (let i = 0; i < 5; i += 1) list.remove(`m${i}`, i);
    expect(list.level).toBe(1);
    expect(list.length).toBe(0);
  });

  it('maintains the tail pointer', () => {
    const list = new SkipList();
    for (let i = 0; i < 5; i += 1) list.insert(`m${i}`, i);
    expect(list.last.member).toBe('m4');

    list.remove('m4', 4);
    expect(list.last.member).toBe('m3');
    expect(list.checkIntegrity()).toEqual([]);
  });
});

describe('level distribution', () => {
  it('stays at level 1 when promotion never happens', () => {
    const list = new SkipList({ random: () => 0.99 });
    for (let i = 0; i < 100; i += 1) list.insert(`m${i}`, i);

    expect(list.level).toBe(1);
    // Still correct, just degraded to a linked list — which is the point of the
    // integrity check being independent of the level structure.
    expect(list.rank('m50', 50)).toBe(50);
    expect(list.checkIntegrity()).toEqual([]);
  });

  it('caps at the maximum level when promotion always happens', () => {
    const list = new SkipList({ random: () => 0 });
    list.insert('a', 1);
    expect(list.level).toBe(SKIPLIST_MAX_LEVEL);
  });

  it('reaches a sensible level with real randomness', () => {
    const list = new SkipList();
    for (let i = 0; i < 10_000; i += 1) list.insert(`m${i}`, Math.random() * 1000);

    // log(10000)/log(4) ≈ 6.6. Anything in this band means the coin flip works.
    expect(list.level).toBeGreaterThanOrEqual(4);
    expect(list.level).toBeLessThanOrEqual(14);
    expect(list.checkIntegrity()).toEqual([]);
  });
});

describe('randomised comparison against a naive sorted array', () => {
  // Span bookkeeping is the part of a skip list that fails *silently*: the list
  // still returns the right members while reporting the wrong rank. Only a
  // differential check against an obviously-correct oracle catches that.
  it.each([1, 7, 42, 1337])('agrees with the oracle over 4000 operations (seed %i)', (seed) => {
    const random = seededRandom(seed);
    const subject = new SortedSet({ random });
    const oracle = new NaiveSortedSet();
    const members = Array.from({ length: 120 }, (_unused, i) => `m${String(i).padStart(3, '0')}`);

    for (let step = 0; step < 4000; step += 1) {
      const member = members[Math.floor(random() * members.length)];

      if (random() < 0.65) {
        // Scores drawn from a small pool so ties are frequent — ties are where the
        // member-order tie-break and the span updates interact.
        const score = Math.floor(random() * 8);
        subject.add(member, score);
        oracle.add(member, score);
      } else {
        expect(subject.remove(member)).toBe(oracle.remove(member));
      }

      if (step % 200 === 0) {
        expect(subject.skipList.checkIntegrity(), `integrity at step ${step}`).toEqual([]);
      }
    }

    expect(subject.size).toBe(oracle.size);
    expect(subject.rangeByRank(0, -1)).toEqual(oracle.all());

    for (const member of members) {
      expect(subject.rank(member), `rank of ${member}`).toBe(oracle.rank(member));
    }

    for (const [min, max, minExcl, maxExcl] of [
      [0, 7, false, false],
      [2, 5, true, false],
      [2, 5, false, true],
      [3, 3, false, false],
      [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, false, false],
    ]) {
      expect(subject.countInScoreRange(min, max, minExcl, maxExcl), `count ${min}..${max}`).toBe(
        oracle.countInScoreRange(min, max, minExcl, maxExcl),
      );
    }

    expect(subject.skipList.checkIntegrity()).toEqual([]);
  });
});

describe('scale', () => {
  it('inserts 50k members and answers rank queries in log time', () => {
    const set = new SortedSet();
    const count = 50_000;

    const insertStart = Date.now();
    for (let i = 0; i < count; i += 1) set.add(`m${String(i).padStart(6, '0')}`, i);
    const insertMs = Date.now() - insertStart;

    const queryStart = Date.now();
    for (let i = 0; i < 20_000; i += 1) {
      set.rank(`m${String((i * 7) % count).padStart(6, '0')}`);
    }
    const queryMs = Date.now() - queryStart;

    expect(set.size).toBe(count);
    // Generous bounds: the point is to catch an accidental O(n) rank, which would
    // make 20k queries over 50k members take minutes rather than milliseconds.
    expect(insertMs).toBeLessThan(8000);
    expect(queryMs).toBeLessThan(4000);
  });
});
