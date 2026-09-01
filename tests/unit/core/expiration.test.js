import { describe, it, expect } from 'vitest';
import { Keyspace, ExpirationManager, StorageEngine, RedisValue } from '@myredis/core';
import { MinHeap } from '@myredis/data-structures';
import { ManualClock } from '@myredis/shared/util';

const key = (text) => Buffer.from(text, 'latin1');
const value = () => RedisValue.string(Buffer.from('v'), 0);

function makeKeyspace({ count = 4, startMs = 1_000_000 } = {}) {
  const clock = new ManualClock(startMs);
  const events = [];
  const keyspace = new Keyspace({
    count,
    clock,
    onKeyChange: (event, k, db) => events.push([event, k, db]),
  });
  const manager = new ExpirationManager({ keyspace, clock, batchSize: 20, budgetMs: 25 });
  return { keyspace, manager, clock, events };
}

describe('MinHeap', () => {
  it('pops in ascending order', () => {
    const heap = new MinHeap((a, b) => a - b);
    for (const v of [5, 3, 8, 1, 9, 2, 7]) heap.push(v);

    const out = [];
    while (!heap.isEmpty) out.push(heap.pop());
    expect(out).toEqual([1, 2, 3, 5, 7, 8, 9]);
  });

  it('peeks without removing, in O(1)', () => {
    const heap = new MinHeap((a, b) => a - b);
    heap.push(5);
    heap.push(1);

    expect(heap.peek()).toBe(1);
    expect(heap.peek()).toBe(1);
    expect(heap.size).toBe(2);
  });

  it('returns undefined when empty', () => {
    const heap = new MinHeap((a, b) => a - b);
    expect(heap.peek()).toBeUndefined();
    expect(heap.pop()).toBeUndefined();
  });

  it('orders by the comparator, not by natural order', () => {
    const heap = new MinHeap((a, b) => a.at - b.at);
    heap.push({ at: 30, key: 'c' });
    heap.push({ at: 10, key: 'a' });
    heap.push({ at: 20, key: 'b' });

    expect([heap.pop().key, heap.pop().key, heap.pop().key]).toEqual(['a', 'b', 'c']);
  });

  it('rebuilds in one pass', () => {
    const heap = new MinHeap((a, b) => a - b);
    heap.push(100);
    heap.rebuild([9, 4, 7, 1, 6]);

    expect(heap.size).toBe(5);
    expect(heap.pop()).toBe(1);
  });

  it('agrees with a sort over randomised input', () => {
    // The sift logic is easy to get subtly wrong in a way that only shows on
    // particular shapes, so the oracle is just Array#sort.
    const heap = new MinHeap((a, b) => a - b);
    const input = Array.from({ length: 2000 }, () => Math.floor(Math.random() * 1000));
    for (const v of input) heap.push(v);

    const popped = [];
    while (!heap.isEmpty) popped.push(heap.pop());
    expect(popped).toEqual([...input].sort((a, b) => a - b));
  });

  it('handles interleaved pushes and pops', () => {
    const heap = new MinHeap((a, b) => a - b);
    const oracle = [];

    for (let i = 0; i < 2000; i += 1) {
      if (i % 3 === 2 && oracle.length > 0) {
        oracle.sort((a, b) => a - b);
        expect(heap.pop()).toBe(oracle.shift());
      } else {
        const v = Math.floor(Math.random() * 500);
        heap.push(v);
        oracle.push(v);
      }
    }
    expect(heap.size).toBe(oracle.length);
  });
});

describe('the expiry index on StorageEngine', () => {
  const build = () => {
    const engine = new StorageEngine();
    for (const name of ['a', 'b', 'c']) engine.set(name, value());
    return engine;
  };

  it('reports the soonest due time in O(1)', () => {
    const engine = build();
    engine.setExpiry('a', 3000);
    engine.setExpiry('b', 1000);
    engine.setExpiry('c', 2000);

    expect(engine.nextExpiryAt()).toBe(1000);
  });

  it('reports undefined when nothing can expire', () => {
    expect(build().nextExpiryAt()).toBeUndefined();
  });

  it('takes only keys that are actually due', () => {
    const engine = build();
    engine.setExpiry('a', 1000);
    engine.setExpiry('b', 5000);

    expect(engine.takeDueKeys(2000, 10)).toEqual({ keys: ['a'], examined: 1 });
    // The heap is ordered, so it stopped at `b` rather than scanning past it.
    expect(engine.nextExpiryAt()).toBe(5000);
  });

  it('honours the limit', () => {
    const engine = new StorageEngine();
    for (let i = 0; i < 10; i += 1) {
      engine.set(`k${i}`, value());
      engine.setExpiry(`k${i}`, 100 + i);
    }
    expect(engine.takeDueKeys(9999, 4).keys).toHaveLength(4);
  });

  it('discards an entry left stale by PERSIST', () => {
    const engine = build();
    engine.setExpiry('a', 1000);
    engine.clearExpiry('a');

    // The heap still holds the entry; validating against the authoritative map is
    // what keeps it from resurrecting a cleared expiry.
    const taken = engine.takeDueKeys(5000, 10);
    expect(taken.keys).toEqual([]);
    expect(taken.examined).toBe(1);
    expect(engine.stats.expiryIndexStaleDiscarded).toBe(1);
  });

  it('discards an entry left stale by a re-EXPIRE that extended the deadline', () => {
    const engine = build();
    engine.setExpiry('a', 1000);
    engine.setExpiry('a', 9000);

    expect(engine.takeDueKeys(5000, 10).keys).toEqual([]);
    expect(engine.expiresAt('a')).toBe(9000);
  });

  it('uses the earlier entry when a re-EXPIRE shortened the deadline', () => {
    const engine = build();
    engine.setExpiry('a', 9000);
    engine.setExpiry('a', 1000);

    expect(engine.nextExpiryAt()).toBe(1000);
    expect(engine.takeDueKeys(1500, 10).keys).toEqual(['a']);
  });

  it('discards an entry left stale by DEL', () => {
    const engine = build();
    engine.setExpiry('a', 1000);
    engine.delete('a');

    expect(engine.takeDueKeys(5000, 10).keys).toEqual([]);
  });

  it('drops the whole index on clear', () => {
    const engine = build();
    engine.setExpiry('a', 1000);
    engine.clear();

    expect(engine.nextExpiryAt()).toBeUndefined();
    expect(engine.stats.expiryIndexSize).toBe(0);
  });

  it('compacts once stale entries outgrow the live ones', () => {
    // The session-refresh pattern: re-EXPIRE the same key over and over. Without
    // compaction the index would grow without bound.
    const engine = new StorageEngine();
    engine.set('session', value());
    for (let i = 0; i < 500; i += 1) engine.setExpiry('session', 100_000 + i);

    expect(engine.stats.expiryIndexSize).toBe(500);
    expect(engine.compactExpiryIndex()).toBe(true);
    expect(engine.stats.expiryIndexSize).toBe(1);
    expect(engine.expiresAt('session')).toBe(100_499);
  });

  it('does not compact a small or healthy index', () => {
    const engine = build();
    engine.setExpiry('a', 1000);
    expect(engine.compactExpiryIndex()).toBe(false);
  });
});

describe('Database#collectDueKeys', () => {
  it('deletes due keys and notifies', () => {
    const { keyspace, clock, events } = makeKeyspace();
    const db = keyspace.get(0);
    db.setString(key('a'), Buffer.from('v'));
    db.expireAt(key('a'), clock.now() + 100);
    db.setString(key('keep'), Buffer.from('v'));
    events.length = 0;

    clock.advance(150);
    expect(db.collectDueKeys(10)).toEqual({ expired: 1, examined: 1 });
    expect(db.size).toBe(1);
    expect(events).toEqual([['key.expired', 'a', 0]]);
  });

  it('does nothing before anything is due', () => {
    const { keyspace, clock } = makeKeyspace();
    const db = keyspace.get(0);
    db.setString(key('a'), Buffer.from('v'));
    db.expireAt(key('a'), clock.now() + 100);

    expect(db.collectDueKeys(10)).toEqual({ expired: 0, examined: 0 });
  });

  it('collects everything due through collectExpired', () => {
    const { keyspace, clock } = makeKeyspace();
    const db = keyspace.get(0);
    for (let i = 0; i < 50; i += 1) {
      db.setString(key(`k${i}`), Buffer.from('v'));
      db.expireAt(key(`k${i}`), clock.now() + 10);
    }
    clock.advance(50);

    expect(db.collectExpired()).toBe(50);
    expect(db.size).toBe(0);
  });
});

describe('ExpirationManager', () => {
  it('finds the soonest expiry across every database', () => {
    const { keyspace, manager, clock } = makeKeyspace();
    keyspace.get(0).setString(key('a'), Buffer.from('v'));
    keyspace.get(0).expireAt(key('a'), clock.now() + 500);
    keyspace.get(3).setString(key('b'), Buffer.from('v'));
    keyspace.get(3).expireAt(key('b'), clock.now() + 100);

    expect(manager.nextExpiryAt()).toBe(clock.now() + 100);
  });

  it('reports undefined when nothing can expire', () => {
    const { manager } = makeKeyspace();
    expect(manager.nextExpiryAt()).toBeUndefined();
  });

  it('costs nothing when nothing is due', () => {
    const { keyspace, manager, clock } = makeKeyspace();
    for (let i = 0; i < 1000; i += 1) {
      keyspace.get(0).setString(key(`k${i}`), Buffer.from('v'));
      keyspace.get(0).expireAt(key(`k${i}`), clock.now() + 100_000);
    }

    const result = manager.runCycle();
    // One heap comparison per database, not 1000 lookups. This is the property that
    // makes a 10Hz cycle affordable.
    expect(result).toMatchObject({ expired: 0, examined: 0 });
    expect(manager.stats.idleCycles).toBe(1);
  });

  it('collects across all databases', () => {
    const { keyspace, manager, clock } = makeKeyspace();
    for (const index of [0, 1, 2, 3]) {
      const db = keyspace.get(index);
      for (let i = 0; i < 5; i += 1) {
        db.setString(key(`k${i}`), Buffer.from('v'));
        db.expireAt(key(`k${i}`), clock.now() + 10);
      }
    }
    clock.advance(50);

    expect(manager.runCycle({ budgetMs: Number.POSITIVE_INFINITY }).expired).toBe(20);
    expect(keyspace.totalKeys).toBe(0);
  });

  it('stops at the time budget and resumes where it left off', () => {
    const { keyspace, manager, clock } = makeKeyspace({ count: 2 });
    for (const index of [0, 1]) {
      const db = keyspace.get(index);
      for (let i = 0; i < 100; i += 1) {
        db.setString(key(`k${i}`), Buffer.from('v'));
        db.expireAt(key(`k${i}`), clock.now() + 10);
      }
    }
    clock.advance(50);

    // A ManualClock only advances when told, so a zero budget means the deadline has
    // already passed after the first batch — exactly the "budget exhausted" path.
    const first = manager.runCycle({ budgetMs: 0, batchSize: 20 });
    expect(first.expired).toBe(20);
    expect(first.budgetExhausted).toBe(true);
    expect(keyspace.totalKeys).toBe(180);

    // The cursor moved on, so the next cycle starts at the other database rather
    // than hammering the first one again.
    const second = manager.runCycle({ budgetMs: 0, batchSize: 20 });
    expect(second.expired).toBe(20);
    expect(keyspace.get(1).size).toBeLessThan(100);
  });

  it('drains everything regardless of budget', () => {
    const { keyspace, manager, clock } = makeKeyspace({ count: 2 });
    for (const index of [0, 1]) {
      const db = keyspace.get(index);
      for (let i = 0; i < 250; i += 1) {
        db.setString(key(`k${i}`), Buffer.from('v'));
        db.expireAt(key(`k${i}`), clock.now() + 10);
      }
    }
    clock.advance(50);

    expect(manager.drain()).toBe(500);
    expect(keyspace.totalKeys).toBe(0);
  });

  it('leaves keys without an expiry alone', () => {
    const { keyspace, manager, clock } = makeKeyspace();
    keyspace.get(0).setString(key('forever'), Buffer.from('v'));
    keyspace.get(0).setString(key('doomed'), Buffer.from('v'));
    keyspace.get(0).expireAt(key('doomed'), clock.now() + 10);
    clock.advance(50);

    manager.drain();
    expect(keyspace.get(0).exists(key('forever'))).toBe(true);
    expect(keyspace.get(0).exists(key('doomed'))).toBe(false);
  });

  it('tracks the statistics §15 asks for', () => {
    const { keyspace, manager, clock } = makeKeyspace();
    const db = keyspace.get(0);
    for (let i = 0; i < 5; i += 1) {
      db.setString(key(`k${i}`), Buffer.from('v'));
      db.expireAt(key(`k${i}`), clock.now() + 10);
    }
    db.persist(key('k0')); // leaves a stale index entry
    clock.advance(50);
    manager.drain();

    const stats = manager.stats;
    expect(stats.keysExpired).toBe(4);
    expect(stats.entriesExamined).toBe(5); // four real, one stale
    expect(stats.cycles).toBeGreaterThanOrEqual(2);
    expect(stats.idleCycles).toBeGreaterThanOrEqual(1);
    expect(stats).toHaveProperty('meanCycleMs');
    expect(stats).toHaveProperty('maxCycleMs');
  });

  it('emits one key.expired event per collected key', () => {
    const { keyspace, manager, clock, events } = makeKeyspace();
    const db = keyspace.get(2);
    for (let i = 0; i < 3; i += 1) {
      db.setString(key(`k${i}`), Buffer.from('v'));
      db.expireAt(key(`k${i}`), clock.now() + 10);
    }
    clock.advance(50);
    events.length = 0;

    manager.drain();

    // Sorted before comparing: a binary heap is not stable, so keys sharing an
    // expiry come out in an arbitrary order. Asserting a specific one would be
    // testing an implementation detail the structure never promised.
    expect(events.map(([event, k, db]) => `${event} ${k} ${db}`).sort()).toEqual([
      'key.expired k0 2',
      'key.expired k1 2',
      'key.expired k2 2',
    ]);
  });

  it('handles a large expiry burst in linear time', () => {
    const { keyspace, manager, clock } = makeKeyspace({ count: 1 });
    const db = keyspace.get(0);
    for (let i = 0; i < 50_000; i += 1) {
      db.setString(key(`k${i}`), Buffer.from('v'));
      db.expireAt(key(`k${i}`), clock.now() + 10);
    }
    clock.advance(50);

    const started = Date.now();
    expect(manager.drain()).toBe(50_000);
    // O(log n) per key. An accidental O(n) per key would make this minutes.
    expect(Date.now() - started).toBeLessThan(5000);
    expect(db.size).toBe(0);
  });
});
