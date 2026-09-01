import { describe, it, expect, vi } from 'vitest';
import { Database, KeyEvent, RedisValue, RedisType, NO_TYPE } from '@myredis/core';
import { ManualClock } from '@myredis/shared/util';
import { WrongTypeError } from '@myredis/shared/errors';

const key = (text) => Buffer.from(text, 'latin1');

function makeDb({ startMs = 1_000_000, onKeyChange = null } = {}) {
  const clock = new ManualClock(startMs);
  return { db: new Database({ index: 0, clock, onKeyChange }), clock };
}

describe('strings', () => {
  it('stores and returns a value', () => {
    const { db } = makeDb();
    expect(db.setString(key('k'), Buffer.from('v'))).toBe(false);
    expect(db.lookupString(key('k')).toString()).toBe('v');
  });

  it('reports an overwrite', () => {
    const { db } = makeDb();
    db.setString(key('k'), Buffer.from('a'));
    expect(db.setString(key('k'), Buffer.from('b'))).toBe(true);
    expect(db.lookupString(key('k')).toString()).toBe('b');
  });

  it('returns undefined for a missing key rather than throwing', () => {
    const { db } = makeDb();
    expect(db.lookupString(key('nope'))).toBeUndefined();
  });

  it('distinguishes an empty value from a missing one', () => {
    // `GET` on a key holding "" answers `$0\r\n\r\n`; on a missing key, `$-1`.
    // Conflating the two is a classic bug, so the layer below must keep them apart.
    const { db } = makeDb();
    db.setString(key('empty'), Buffer.alloc(0));

    expect(db.lookupString(key('empty'))).toBeInstanceOf(Buffer);
    expect(db.lookupString(key('empty')).length).toBe(0);
    expect(db.lookupString(key('missing'))).toBeUndefined();
  });

  it('raises WRONGTYPE when the key holds another type', () => {
    const { db } = makeDb();
    db.engine.set('list', new RedisValue(RedisType.LIST, ['a'], 0));

    expect(() => db.lookupString(key('list'))).toThrow(WrongTypeError);
  });

  it('overwrites a value of another type, as the reference server does', () => {
    const { db } = makeDb();
    db.engine.set('list', new RedisValue(RedisType.LIST, ['a'], 0));

    // `SET mylist v` answers +OK on the reference server; it does not raise
    // WRONGTYPE. Verified, because the intuitive expectation is the opposite.
    expect(() => db.setString(key('list'), Buffer.from('v'))).not.toThrow();
    expect(db.lookup(key('list')).type).toBe(RedisType.STRING);
  });

  it('is binary safe in both key and value', () => {
    const { db } = makeDb();
    const binaryKey = Buffer.from([0x00, 0xff, 0xfe, 0x80]);
    const binaryValue = Buffer.from([0x0d, 0x0a, 0x00, 0xff]);
    db.setString(binaryKey, binaryValue);

    expect([...db.lookupString(binaryKey)]).toEqual([...binaryValue]);
    expect(db.exists(binaryKey)).toBe(true);
  });

  it('treats the empty string as a usable key', () => {
    const { db } = makeDb();
    db.setString(Buffer.alloc(0), Buffer.from('v'));
    expect(db.lookupString(Buffer.alloc(0)).toString()).toBe('v');
  });
});

describe('exists and delete', () => {
  it('answers existence', () => {
    const { db } = makeDb();
    db.setString(key('k'), Buffer.from('v'));

    expect(db.exists(key('k'))).toBe(true);
    expect(db.exists(key('nope'))).toBe(false);
  });

  it('deletes and reports whether a key went', () => {
    const { db } = makeDb();
    db.setString(key('k'), Buffer.from('v'));

    expect(db.delete(key('k'))).toBe(true);
    expect(db.delete(key('k'))).toBe(false);
  });

  it('clears the database and reports the count', () => {
    const { db } = makeDb();
    db.setString(key('a'), Buffer.from('1'));
    db.setString(key('b'), Buffer.from('2'));

    expect(db.clear()).toBe(2);
    expect(db.size).toBe(0);
  });
});

describe('DBSIZE semantics', () => {
  it('counts the raw dictionary, including keys that have logically expired', () => {
    const { db, clock } = makeDb();
    db.setString(key('k'), Buffer.from('v'));
    db.expireAt(key('k'), clock.now() + 100);
    clock.advance(200);

    // Matches Redis, whose dbsizeCommand is a plain dictSize(db->dict). A DBSIZE
    // of 1 alongside a GET returning nil is therefore correct, not a bug.
    expect(db.size).toBe(1);
    expect(db.lookupString(key('k'))).toBeUndefined();

    // …and the read collected it, so the count now agrees.
    expect(db.size).toBe(0);
  });
});

describe('lazy expiration', () => {
  it('hides an expired key from reads and collects it', () => {
    const { db, clock } = makeDb();
    db.setString(key('k'), Buffer.from('v'));
    db.expireAt(key('k'), clock.now() + 1000);

    clock.advance(999);
    expect(db.lookupString(key('k')).toString()).toBe('v');

    clock.advance(1);
    expect(db.lookupString(key('k'))).toBeUndefined();
    expect(db.engine.has('k')).toBe(false);
  });

  it('hides an expired key from exists()', () => {
    const { db, clock } = makeDb();
    db.setString(key('k'), Buffer.from('v'));
    db.expireAt(key('k'), clock.now() + 10);
    clock.advance(50);

    expect(db.exists(key('k'))).toBe(false);
  });

  it('reports an expired key as not deleted', () => {
    // `DEL` counts keys it actually removed, and an expired key is already
    // logically gone, so it must not be counted.
    const { db, clock } = makeDb();
    db.setString(key('k'), Buffer.from('v'));
    db.expireAt(key('k'), clock.now() + 10);
    clock.advance(50);

    expect(db.delete(key('k'))).toBe(false);
  });

  it('treats replacing an expired key as a creation, not an update', () => {
    const events = [];
    const { db, clock } = makeDb({ onKeyChange: (event, k) => events.push([event, k]) });
    db.setString(key('k'), Buffer.from('a'));
    db.expireAt(key('k'), clock.now() + 10);
    clock.advance(50);
    events.length = 0;

    db.setString(key('k'), Buffer.from('b'));

    expect(events).toEqual([
      [KeyEvent.EXPIRED, 'k'],
      [KeyEvent.CREATED, 'k'],
    ]);
  });
});

describe('expiry mechanics', () => {
  it('sets an absolute expiry on an existing key', () => {
    const { db, clock } = makeDb();
    db.setString(key('k'), Buffer.from('v'));

    expect(db.expireAt(key('k'), clock.now() + 5000)).toBe(true);
    expect(db.ttlMs(key('k'))).toBe(5000);
  });

  it('refuses an expiry on a key that does not exist', () => {
    const { db } = makeDb();
    expect(db.expireAt(key('ghost'), 9_999_999)).toBe(false);
  });

  it('clears an expiry with persist', () => {
    const { db, clock } = makeDb();
    db.setString(key('k'), Buffer.from('v'));
    db.expireAt(key('k'), clock.now() + 5000);

    expect(db.persist(key('k'))).toBe(true);
    expect(db.persist(key('k'))).toBe(false);
    expect(db.ttlMs(key('k'))).toBe(-1);
  });

  it('clears the expiry when a key is overwritten by SET', () => {
    // Verified against the reference server: `SET k v EX 100` then `SET k v2`
    // leaves the key persistent. KEEPTTL arrives with Phase 4's option parsing.
    const { db, clock } = makeDb();
    db.setString(key('k'), Buffer.from('a'));
    db.expireAt(key('k'), clock.now() + 100_000);
    db.setString(key('k'), Buffer.from('b'));

    expect(db.ttlMs(key('k'))).toBe(-1);
  });

  it('uses the Redis sentinel values for ttl', () => {
    const { db, clock } = makeDb();
    expect(db.ttlMs(key('missing'))).toBe(-2);

    db.setString(key('k'), Buffer.from('v'));
    expect(db.ttlMs(key('k'))).toBe(-1);

    db.expireAt(key('k'), clock.now() + 1500);
    expect(db.ttlMs(key('k'))).toBe(1500);
  });

  it('never reports a negative remaining lifetime', () => {
    const { db, clock } = makeDb();
    db.setString(key('k'), Buffer.from('v'));
    db.expireAt(key('k'), clock.now() + 10);
    clock.advance(5);

    expect(db.ttlMs(key('k'))).toBe(5);
  });

  it('collects expired keys in bulk', () => {
    const { db, clock } = makeDb();
    for (const name of ['a', 'b', 'c']) {
      db.setString(key(name), Buffer.from('v'));
      db.expireAt(key(name), clock.now() + 10);
    }
    db.setString(key('keep'), Buffer.from('v'));
    clock.advance(50);

    expect(db.collectExpired()).toBe(3);
    expect(db.size).toBe(1);
    expect(db.exists(key('keep'))).toBe(true);
  });

  it('honours a collection limit', () => {
    const { db, clock } = makeDb();
    for (const name of ['a', 'b', 'c', 'd']) {
      db.setString(key(name), Buffer.from('v'));
      db.expireAt(key(name), clock.now() + 10);
    }
    clock.advance(50);

    expect(db.collectExpired(2)).toBe(2);
    expect(db.engine.size).toBe(2);
  });
});

describe('change notification', () => {
  it('emits created, updated and deleted with the §76 event names', () => {
    const events = [];
    const { db } = makeDb({ onKeyChange: (event, k, index) => events.push([event, k, index]) });

    db.setString(key('k'), Buffer.from('a'));
    db.setString(key('k'), Buffer.from('b'));
    db.delete(key('k'));

    expect(events).toEqual([
      [KeyEvent.CREATED, 'k', 0],
      [KeyEvent.UPDATED, 'k', 0],
      [KeyEvent.DELETED, 'k', 0],
    ]);
  });

  it('emits expired when a key is collected lazily', () => {
    const events = [];
    const { db, clock } = makeDb({ onKeyChange: (event) => events.push(event) });
    db.setString(key('k'), Buffer.from('v'));
    db.expireAt(key('k'), clock.now() + 10);
    clock.advance(50);
    events.length = 0;

    db.lookup(key('k'));
    expect(events).toEqual([KeyEvent.EXPIRED]);
  });

  it('emits one aggregate event for a flush, not one per key', () => {
    // FLUSHDB on a million keys must not push a million events at the dashboard.
    const events = [];
    const { db } = makeDb({
      onKeyChange: (event, k, index, detail) => events.push([event, k, detail]),
    });
    db.setString(key('a'), Buffer.from('1'));
    db.setString(key('b'), Buffer.from('2'));
    events.length = 0;

    db.clear();
    expect(events).toEqual([[KeyEvent.DELETED, null, { flushed: 2 }]]);
  });

  it('emits nothing for a flush of an empty database', () => {
    const onKeyChange = vi.fn();
    const { db } = makeDb({ onKeyChange });
    db.clear();
    expect(onKeyChange).not.toHaveBeenCalled();
  });

  it('emits nothing for a delete that removed nothing', () => {
    const onKeyChange = vi.fn();
    const { db } = makeDb({ onKeyChange });
    db.delete(key('ghost'));
    expect(onKeyChange).not.toHaveBeenCalled();
  });

  it('works with no hook attached, which is the default', () => {
    const { db } = makeDb();
    expect(() => db.setString(key('k'), Buffer.from('v'))).not.toThrow();
  });
});

describe('access bookkeeping', () => {
  it('records the read time and count, for LRU and LFU in Phase 16', () => {
    const { db, clock } = makeDb();
    db.setString(key('k'), Buffer.from('v'));
    clock.advance(500);

    db.lookup(key('k'));
    db.lookup(key('k'));

    const value = db.engine.get('k');
    expect(value.accessCount).toBe(2);
    expect(value.lastAccessAt).toBe(1_000_500);
  });

  it('does not count an existence check as an access', () => {
    const { db } = makeDb();
    db.setString(key('k'), Buffer.from('v'));
    db.exists(key('k'));

    expect(db.engine.get('k').accessCount).toBe(0);
  });
});

describe('describeKey', () => {
  it('describes a live key', () => {
    const { db, clock } = makeDb();
    db.setString(key('user:1'), Buffer.from('Mubazar'));
    clock.advance(250);

    const meta = db.describeKey(key('user:1'));
    expect(meta).toMatchObject({
      key: 'user:1',
      exists: true,
      type: 'string',
      keyBytes: 6,
      payloadBytes: 7,
      expiresAt: null,
      ttlMs: -1,
      idleMs: 250,
    });
    expect(meta.estimatedBytes).toBeGreaterThan(13);
  });

  it('describes a missing key with the TTL sentinel', () => {
    const { db } = makeDb();
    expect(db.describeKey(key('nope'))).toMatchObject({
      exists: false,
      type: NO_TYPE,
      ttlMs: -2,
      estimatedBytes: 0,
    });
  });

  it('includes the remaining TTL when one is set', () => {
    const { db, clock } = makeDb();
    db.setString(key('k'), Buffer.from('v'));
    db.expireAt(key('k'), clock.now() + 3000);

    const meta = db.describeKey(key('k'));
    expect(meta.ttlMs).toBe(3000);
    expect(meta.expiresAt).toBe(1_003_000);
  });
});

describe('statistics', () => {
  it('reports its index alongside the engine counters', () => {
    const clock = new ManualClock(0);
    const db = new Database({ index: 5, clock });
    db.setString(key('k'), Buffer.from('v'));

    expect(db.stats).toMatchObject({ index: 5, keys: 1, keysWritten: 1 });
  });

  it('reports emptiness', () => {
    const { db } = makeDb();
    expect(db.isEmpty).toBe(true);
    db.setString(key('k'), Buffer.from('v'));
    expect(db.isEmpty).toBe(false);
  });
});
