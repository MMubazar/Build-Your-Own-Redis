import { describe, it, expect } from 'vitest';
import { ScanIndex } from '@myredis/data-structures';

/**
 * `ScanIndex` exists for one property, so most of this file is about that property
 * rather than about the methods:
 *
 * > A full iteration returns every element present for its whole duration.
 *
 * The randomised test at the bottom is the one that would actually catch a redesign
 * going wrong. Everything above it pins down the mechanics that make the property
 * hold, so that a failure says *which* mechanic broke.
 */

describe('slots and tombstones', () => {
  it('hands out slots in order and keeps them stable', () => {
    const index = ScanIndex.build(['a', 'b', 'c']);

    expect(index.size).toBe(3);
    expect(index.capacity).toBe(3);
    expect(index.tombstones).toBe(0);
    expect([...index]).toEqual(['a', 'b', 'c']);
  });

  it('leaves a hole where a removed element was', () => {
    const index = ScanIndex.build(['a', 'b', 'c']);
    index.remove('b');

    // The point: `c` did not slide into slot 1. A cursor sitting at 2 still finds it.
    expect(index.read(2, 10)).toEqual({ tokens: ['c'], cursor: 0 });
    expect(index.capacity).toBe(3);
    expect(index.tombstones).toBe(1);
  });

  it('reuses a freed slot for a new element', () => {
    const index = ScanIndex.build(['a', 'b', 'c']);
    index.remove('b');
    index.add('d');

    // `d` takes slot 1 rather than growing the array. Because `d` was not present at
    // the start of any in-flight iteration, nothing is owed it — this is exactly the
    // "may or may not be returned" clause being exercised.
    expect(index.capacity).toBe(3);
    expect(index.read(0, 10).tokens).toEqual(['a', 'd', 'c']);
  });

  it('reports adds and removes that changed nothing', () => {
    const index = new ScanIndex();
    expect(index.add('a')).toBe(true);
    expect(index.add('a')).toBe(false);
    expect(index.remove('a')).toBe(true);
    expect(index.remove('a')).toBe(false);
    expect(index.remove('never-there')).toBe(false);
  });

  it('drops the slot array on clear', () => {
    const index = ScanIndex.build(['a', 'b', 'c']);
    index.remove('a');
    index.clear();

    // A collection with nothing left has no in-flight iteration to protect, which is
    // the only moment reclaiming the array is safe.
    expect(index.capacity).toBe(0);
    expect(index.size).toBe(0);
    expect(index.tombstones).toBe(0);
    expect(index.read(0, 10)).toEqual({ tokens: [], cursor: 0 });
  });

  it('keeps its invariants through heavy churn', () => {
    const index = new ScanIndex();
    for (let i = 0; i < 500; i += 1) index.add(`k${i}`);
    for (let i = 0; i < 500; i += 2) index.remove(`k${i}`);
    for (let i = 0; i < 100; i += 1) index.add(`new${i}`);

    expect(index.checkIntegrity()).toBe(true);
    expect(index.size).toBe(250 + 100);
    // 250 freed slots, 100 reused, so the array never had to grow past 500.
    expect(index.capacity).toBe(500);
  });
});

describe('reading pages', () => {
  it('walks the whole array across pages and finishes with cursor 0', () => {
    const index = ScanIndex.build(['a', 'b', 'c', 'd', 'e']);

    const first = index.read(0, 2);
    expect(first).toEqual({ tokens: ['a', 'b'], cursor: 2 });

    const second = index.read(first.cursor, 2);
    expect(second).toEqual({ tokens: ['c', 'd'], cursor: 4 });

    const third = index.read(second.cursor, 2);
    // Cursor 0 arrives with the last element, not on an extra empty page.
    expect(third).toEqual({ tokens: ['e'], cursor: 0 });
  });

  it('never returns more than the limit', () => {
    const index = ScanIndex.build(['a', 'b', 'c', 'd', 'e']);
    expect(index.read(0, 1).tokens).toHaveLength(1);
    expect(index.read(0, 3).tokens).toHaveLength(3);
    expect(index.read(0, 99).tokens).toHaveLength(5);
  });

  it('treats a cursor past the end as finished', () => {
    const index = ScanIndex.build(['a', 'b']);

    // A cursor the index never issued has no defined meaning; reporting completion
    // is the safe reading of it. `SCAN 999999` reaches here.
    expect(index.read(99, 10)).toEqual({ tokens: [], cursor: 0 });
    expect(index.read(Number.MAX_SAFE_INTEGER, 10)).toEqual({ tokens: [], cursor: 0 });
  });

  it('rejects a nonsensical cursor by reporting completion', () => {
    const index = ScanIndex.build(['a', 'b']);
    expect(index.read(-1, 10)).toEqual({ tokens: [], cursor: 0 });
    expect(index.read(Number.NaN, 10)).toEqual({ tokens: [], cursor: 0 });
    expect(index.read(Number.POSITIVE_INFINITY, 10)).toEqual({ tokens: [], cursor: 0 });
  });

  it('may return an empty page with a live cursor, and still terminates', () => {
    // A collection that shrank leaves a long run of tombstones. Rather than walk all
    // of them in one call — which is the event-loop stall §16 forbids — `read` stops
    // at its slot budget and hands back a cursor. Returning fewer elements than
    // `COUNT`, including none, is explicitly allowed by SCAN's contract.
    const index = new ScanIndex();
    for (let i = 0; i < 1000; i += 1) index.add(`k${i}`);
    for (let i = 0; i < 999; i += 1) index.remove(`k${i}`);

    let cursor = 0;
    let pages = 0;
    let emptyPages = 0;
    const seen = [];
    do {
      const page = index.read(cursor, 1);
      cursor = page.cursor;
      seen.push(...page.tokens);
      if (page.tokens.length === 0) emptyPages += 1;
      pages += 1;
      expect(pages).toBeLessThan(500); // it must not loop forever
    } while (cursor !== 0);

    expect(seen).toEqual(['k999']);
    expect(emptyPages).toBeGreaterThan(0);
    // 1000 slots at 10 per call (limit 1 x the budget factor) — bounded work per
    // call, more round trips.
    expect(pages).toBe(100);
  });
});

describe('the guarantee, under randomised churn', () => {
  /**
   * The property in full: run a complete iteration while mutating the collection
   * between calls, and assert that every element present at the start and never
   * removed appears at least once.
   *
   * Elements added mid-iteration are excluded from the obligation, and so are elements
   * removed at any point — including one removed and re-added, which is a *new*
   * element and owed nothing. That bookkeeping is the whole test; the assertion at the
   * end is one line.
   *
   * Two knobs exist because the obvious version of this does not work, and both
   * failures were instructive enough to keep:
   *
   * - **`removeProbability`.** Left at 0.5 with heavy churn, every initial element ends
   *   up removed, `owed` empties, and the test passes having asserted nothing. The
   *   `owed.size` check at the bottom is what caught that.
   * - **`churnPages`.** Dropped below 0.5, adds outpace removes, the slot array grows
   *   faster than the cursor advances, and the iteration never ends. That is not a
   *   defect — a scan of a collection growing faster than it is read does not terminate
   *   on real Redis either, for the same reason — but it makes a hanging test rather
   *   than a failing one. So churn runs as a burst over the first `churnPages` pages
   *   and then stops: realistic, and finite.
   */
  const scenarios = [
    {
      seed: 1,
      initial: 200,
      mutationsPerPage: 1,
      limit: 5,
      removeProbability: 0.5,
      churnPages: 1e6,
    },
    {
      seed: 2,
      initial: 200,
      mutationsPerPage: 10,
      limit: 5,
      removeProbability: 0.5,
      churnPages: 1e6,
    },
    {
      seed: 3,
      initial: 500,
      mutationsPerPage: 25,
      limit: 1,
      removeProbability: 0.25,
      churnPages: 40,
    },
    {
      seed: 4,
      initial: 1000,
      mutationsPerPage: 3,
      limit: 20,
      removeProbability: 0.5,
      churnPages: 1e6,
    },
    {
      seed: 5,
      initial: 600,
      mutationsPerPage: 40,
      limit: 3,
      removeProbability: 0.2,
      churnPages: 25,
    },
  ];

  it.each(scenarios)(
    'never misses a stable element (seed $seed, $mutationsPerPage mutations per page)',
    ({ seed, initial, mutationsPerPage, limit, removeProbability, churnPages }) => {
      // A tiny deterministic PRNG, so a failure is reproducible from the seed alone.
      let state = seed * 2654435761;
      const random = () => {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        return state / 0x7fffffff;
      };
      const pick = (array) => array[Math.floor(random() * array.length)];

      const index = new ScanIndex();
      const live = new Set();
      for (let i = 0; i < initial; i += 1) {
        const token = `initial:${i}`;
        index.add(token);
        live.add(token);
      }

      // Present when the iteration began, and not yet disqualified.
      const owed = new Set(live);
      const seen = new Set();
      let nextNewToken = 0;

      let cursor = 0;
      let pages = 0;
      do {
        const page = index.read(cursor, limit);
        cursor = page.cursor;
        for (const token of page.tokens) seen.add(token);

        const churning = pages < churnPages;
        for (let m = 0; m < (churning ? mutationsPerPage : 0); m += 1) {
          if (random() < removeProbability && live.size > 0) {
            const victim = pick([...live]);
            index.remove(victim);
            live.delete(victim);
            // Removed mid-iteration: no longer present throughout, so no longer owed.
            owed.delete(victim);
          } else {
            const token = `added:${nextNewToken++}`;
            index.add(token);
            live.add(token);
            // Never added to `owed`: an element that arrived mid-iteration may be
            // skipped, and reusing a freed slot behind the cursor is how that happens.
          }
        }

        pages += 1;
        expect(pages).toBeLessThan(100_000);
      } while (cursor !== 0);

      const missed = [...owed].filter((token) => !seen.has(token));
      expect(missed).toEqual([]);
      expect(index.checkIntegrity()).toBe(true);
      // A sanity check on the test itself: a scenario where churn disqualified
      // everything would pass trivially and prove nothing.
      expect(owed.size).toBeGreaterThan(0);
    },
  );

  it('may return the same element twice, which the contract allows', () => {
    // Not a defect to be fixed — clients are told to expect duplicates. Shown here so
    // the behaviour is recorded rather than discovered.
    const index = ScanIndex.build(['a', 'b', 'c']);

    const first = index.read(0, 2); // a, b
    expect(first.tokens).toEqual(['a', 'b']);

    // A client that resumes from a stale cursor sees `b` again.
    const again = index.read(1, 2);
    expect(again.tokens).toContain('b');
  });
});
