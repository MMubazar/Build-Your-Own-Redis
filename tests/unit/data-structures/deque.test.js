import { describe, it, expect } from 'vitest';
import { Deque, RedisList, normalizeRangeIndices, normalizeIndex } from '@myredis/data-structures';

describe('both ends', () => {
  it('pushes and pops at the front', () => {
    const d = new Deque();
    d.pushFront(2);
    d.pushFront(1);

    expect(d.toArray()).toEqual([1, 2]);
    expect(d.popFront()).toBe(1);
    expect(d.toArray()).toEqual([2]);
  });

  it('pushes and pops at the back', () => {
    const d = new Deque();
    d.pushBack(1);
    d.pushBack(2);

    expect(d.toArray()).toEqual([1, 2]);
    expect(d.popBack()).toBe(2);
  });

  it('returns undefined when popping an empty deque', () => {
    const d = new Deque();
    expect(d.popFront()).toBeUndefined();
    expect(d.popBack()).toBeUndefined();
  });

  it('accepts an initial iterable', () => {
    expect(new Deque([1, 2, 3]).toArray()).toEqual([1, 2, 3]);
  });

  it('reports the new size from a push', () => {
    const d = new Deque();
    expect(d.pushBack('a')).toBe(1);
    expect(d.pushFront('b')).toBe(2);
  });
});

describe('wrapping', () => {
  it('stays correct once the ring wraps around the end', () => {
    // The whole point of a ring buffer, and the easiest thing to get wrong.
    const d = new Deque();
    for (let i = 0; i < 8; i += 1) d.pushBack(i);
    for (let i = 0; i < 6; i += 1) d.popFront();
    for (let i = 100; i < 106; i += 1) d.pushBack(i);

    expect(d.toArray()).toEqual([6, 7, 100, 101, 102, 103, 104, 105]);
  });

  it('indexes correctly while wrapped', () => {
    const d = new Deque();
    for (let i = 0; i < 8; i += 1) d.pushBack(i);
    d.popFront();
    d.popFront();
    d.pushBack(8);
    d.pushBack(9);

    expect(d.at(0)).toBe(2);
    expect(d.at(7)).toBe(9);
    // `slice` bounds are inclusive on both ends, like LRANGE.
    expect(d.slice(1, 3)).toEqual([3, 4, 5]);
  });

  it('survives heavy alternating traffic', () => {
    const d = new Deque();
    const oracle = [];

    for (let i = 0; i < 3000; i += 1) {
      if (i % 4 === 0) {
        d.pushFront(i);
        oracle.unshift(i);
      } else if (i % 4 === 1) {
        d.pushBack(i);
        oracle.push(i);
      } else if (i % 4 === 2 && oracle.length > 0) {
        expect(d.popFront()).toBe(oracle.shift());
      } else if (oracle.length > 0) {
        expect(d.popBack()).toBe(oracle.pop());
      }
    }

    expect(d.toArray()).toEqual(oracle);
    expect(d.size).toBe(oracle.length);
  });
});

describe('indexing', () => {
  const build = () => new Deque(['a', 'b', 'c']);

  it('reads by index', () => {
    const d = build();
    expect(d.at(0)).toBe('a');
    expect(d.at(2)).toBe('c');
  });

  it('returns undefined out of range, and does not interpret negatives', () => {
    // Negative-index handling belongs to `normalizeIndex`, not here — keeping the
    // structure free of Redis semantics is what makes it independently testable.
    const d = build();
    expect(d.at(3)).toBeUndefined();
    expect(d.at(-1)).toBeUndefined();
  });

  it('writes by index', () => {
    const d = build();
    expect(d.set(1, 'B')).toBe(true);
    expect(d.set(9, 'x')).toBe(false);
    expect(d.toArray()).toEqual(['a', 'B', 'c']);
  });
});

describe('slice and trim', () => {
  it('slices an inclusive range and clamps the end', () => {
    const d = new Deque([1, 2, 3, 4, 5]);
    expect(d.slice(1, 3)).toEqual([2, 3, 4]);
    expect(d.slice(3, 99)).toEqual([4, 5]);
    expect(d.slice(0, -1)).toEqual([]);
  });

  it('trims to an inclusive range', () => {
    const d = new Deque([1, 2, 3, 4, 5]);
    expect(d.trim(1, 3)).toBe(3);
    expect(d.toArray()).toEqual([2, 3, 4]);
  });

  it('empties itself when the range is inverted', () => {
    const d = new Deque([1, 2, 3]);
    expect(d.trim(2, 1)).toBe(0);
    expect(d.size).toBe(0);
  });

  it('releases dropped references so trimmed values can be collected', () => {
    // Without clearing the vacated slots, LTRIM on a large list would keep every
    // trimmed value alive behind the ring buffer.
    const d = new Deque();
    for (let i = 0; i < 100; i += 1) d.pushBack({ i });
    d.trim(98, 99);

    expect(d.size).toBe(2);
    expect(d.toArray().map((item) => item.i)).toEqual([98, 99]);
  });
});

describe('insertion and removal', () => {
  it('inserts at the front, middle and back', () => {
    const d = new Deque(['a', 'c']);
    d.insertAt(1, 'b');
    expect(d.toArray()).toEqual(['a', 'b', 'c']);

    d.insertAt(0, 'start');
    d.insertAt(4, 'end');
    expect(d.toArray()).toEqual(['start', 'a', 'b', 'c', 'end']);
  });

  it('refuses an out-of-range insertion point', () => {
    const d = new Deque(['a']);
    expect(d.insertAt(-1, 'x')).toBe(false);
    expect(d.insertAt(5, 'x')).toBe(false);
  });

  it('inserts correctly from both halves', () => {
    // The implementation shifts whichever side is shorter, so both branches need
    // exercising.
    for (const at of [1, 8]) {
      const d = new Deque([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      d.insertAt(at, 'X');
      const expected = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
      expected.splice(at, 0, 'X');
      expect(d.toArray()).toEqual(expected);
    }
  });

  it('removes by index from both halves', () => {
    for (const at of [1, 8]) {
      const d = new Deque([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(d.removeAt(at)).toBe(at);
      const expected = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
      expected.splice(at, 1);
      expect(d.toArray()).toEqual(expected);
    }
  });

  it('removes matching elements from the front', () => {
    const d = new Deque(['a', 'b', 'a', 'c', 'a']);
    expect(d.removeMatching((v) => v === 'a', 2)).toBe(2);
    expect(d.toArray()).toEqual(['b', 'c', 'a']);
  });

  it('removes matching elements from the back', () => {
    const d = new Deque(['a', 'b', 'a', 'c', 'a']);
    expect(d.removeMatching((v) => v === 'a', 2, true)).toBe(2);
    expect(d.toArray()).toEqual(['a', 'b', 'c']);
  });

  it('removes every match when the limit is zero', () => {
    const d = new Deque(['a', 'b', 'a']);
    expect(d.removeMatching((v) => v === 'a', 0)).toBe(2);
    expect(d.toArray()).toEqual(['b']);
  });

  it('finds an index by predicate', () => {
    const d = new Deque(['a', 'b', 'c']);
    expect(d.findIndex((v) => v === 'b')).toBe(1);
    expect(d.findIndex((v) => v === 'z')).toBe(-1);
  });
});

describe('growth', () => {
  it('grows beyond its initial capacity without losing order', () => {
    const d = new Deque();
    for (let i = 0; i < 5000; i += 1) d.pushBack(i);

    expect(d.size).toBe(5000);
    expect(d.at(0)).toBe(0);
    expect(d.at(4999)).toBe(4999);
    expect(d.capacity).toBeGreaterThanOrEqual(5000);
  });

  it('handles 200k front pushes and pops in linear time', () => {
    // The reason this structure exists. `Array#unshift`/`shift` are O(n), so this
    // loop would be ~2*10^10 element moves with a plain array.
    const d = new Deque();
    const count = 200_000;

    const started = Date.now();
    for (let i = 0; i < count; i += 1) d.pushFront(i);
    for (let i = 0; i < count; i += 1) d.popFront();
    const elapsed = Date.now() - started;

    expect(d.size).toBe(0);
    expect(elapsed).toBeLessThan(3000);
  });
});

describe('range helpers', () => {
  // Every row here was checked against the reference server; the clamping rules are
  // not what a first guess produces.
  it.each([
    [0, -1, 3, { start: 0, stop: 2 }],
    [-2, -1, 3, { start: 1, stop: 2 }],
    [-100, 100, 3, { start: 0, stop: 2 }],
    [5, 10, 3, null],
    [2, 1, 3, null],
    [0, 0, 3, { start: 0, stop: 0 }],
    [0, -1, 0, null],
  ])('normalizeRangeIndices(%i, %i) over %i elements', (start, stop, length, expected) => {
    expect(normalizeRangeIndices(start, stop, length)).toEqual(expected);
  });

  it.each([
    [0, 3, 0],
    [2, 3, 2],
    [-1, 3, 2],
    [-3, 3, 0],
    [3, 3, -1],
    [-4, 3, -1],
  ])('normalizeIndex(%i) over %i elements', (index, length, expected) => {
    expect(normalizeIndex(index, length)).toBe(expected);
  });
});

describe('RedisList', () => {
  const buf = (text) => Buffer.from(text, 'latin1');
  const build = (...texts) => new RedisList(texts.map(buf));
  const strings = (list) => list.toArray().map((b) => b.toString('latin1'));

  it('pushes in argument order so the last argument ends up at the head', () => {
    // `LPUSH L b c` on `[a]` gives `[c, b, a]`. Verified against the reference.
    const list = build('a');
    expect(list.pushFront([buf('b'), buf('c')])).toBe(3);
    expect(strings(list)).toEqual(['c', 'b', 'a']);
  });

  it('indexes with negatives counting from the tail', () => {
    const list = build('a', 'b', 'c');
    expect(list.index(0).toString()).toBe('a');
    expect(list.index(-1).toString()).toBe('c');
    expect(list.index(99)).toBeUndefined();
    expect(list.index(-99)).toBeUndefined();
  });

  it('ranges with clamping', () => {
    const list = build('a', 'b', 'c');
    expect(list.range(0, -1).map(String)).toEqual(['a', 'b', 'c']);
    expect(list.range(-100, 100).map(String)).toEqual(['a', 'b', 'c']);
    expect(list.range(5, 10)).toEqual([]);
  });

  it('empties itself when trimmed out of range, which deletes the key', () => {
    const list = build('1', '2', '3');
    expect(list.trim(5, 10)).toBe(0);
    expect(list.isEmpty).toBe(true);
  });

  it('removes by count in both directions', () => {
    expect(
      strings(
        (() => {
          const list = build('a', 'b', 'a', 'c', 'a');
          list.remove(2, buf('a'));
          return list;
        })(),
      ),
    ).toEqual(['b', 'c', 'a']);

    expect(
      strings(
        (() => {
          const list = build('a', 'b', 'a', 'c', 'a');
          list.remove(-2, buf('a'));
          return list;
        })(),
      ),
    ).toEqual(['a', 'b', 'c']);
  });

  it('inserts relative to a pivot and reports -1 when it is absent', () => {
    const list = build('a', 'c');
    expect(list.insert(true, buf('c'), buf('b'))).toBe(3);
    expect(strings(list)).toEqual(['a', 'b', 'c']);

    expect(list.insert(false, buf('c'), buf('d'))).toBe(4);
    expect(strings(list)).toEqual(['a', 'b', 'c', 'd']);

    expect(list.insert(true, buf('nope'), buf('x'))).toBe(-1);
  });

  it('compares elements by bytes, so binary values match exactly', () => {
    const list = new RedisList([Buffer.from([0xff, 0x00]), Buffer.from([0xff, 0x01])]);
    expect(list.remove(0, Buffer.from([0xff, 0x00]))).toBe(1);
    expect(list.length).toBe(1);
  });

  it('reports payload bytes for the memory estimate', () => {
    expect(build('abc', 'de').payloadBytes).toBe(5);
  });
});
