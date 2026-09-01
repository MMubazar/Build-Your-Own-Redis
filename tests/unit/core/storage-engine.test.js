import { describe, it, expect } from 'vitest';
import { StorageEngine, RedisValue, RedisType } from '@myredis/core';

const value = (text) => RedisValue.string(Buffer.from(text), 1000);

describe('storing and fetching', () => {
  it('starts empty', () => {
    const engine = new StorageEngine();
    expect(engine.size).toBe(0);
    expect(engine.expiresSize).toBe(0);
  });

  it('stores and returns a value', () => {
    const engine = new StorageEngine();
    engine.set('k', value('v'));

    expect(engine.get('k').data.toString()).toBe('v');
    expect(engine.size).toBe(1);
  });

  it('reports whether a write replaced an existing key', () => {
    const engine = new StorageEngine();
    expect(engine.set('k', value('a'))).toBe(false);
    expect(engine.set('k', value('b'))).toBe(true);
    expect(engine.size).toBe(1);
  });

  it('replaces a value of a different type without complaint', () => {
    // `SET` on a key holding a list succeeds on the reference server, so the raw
    // store must not enforce types. Commands that need to reject a mismatch check
    // it themselves before writing.
    const engine = new StorageEngine();
    engine.set('k', new RedisValue(RedisType.LIST, ['a'], 1000));
    engine.set('k', value('now a string'));

    expect(engine.get('k').type).toBe(RedisType.STRING);
  });

  it('returns undefined for a missing key', () => {
    expect(new StorageEngine().get('nope')).toBeUndefined();
  });

  it('answers has() without expiry semantics', () => {
    const engine = new StorageEngine();
    engine.set('k', value('v'));
    expect(engine.has('k')).toBe(true);
    expect(engine.has('other')).toBe(false);
  });

  it('treats the empty string as a valid key', () => {
    // Verified against the reference server: `SET "" v` works and DBSIZE counts it.
    const engine = new StorageEngine();
    engine.set('', value('v'));
    expect(engine.get('').data.toString()).toBe('v');
    expect(engine.size).toBe(1);
  });
});

describe('deleting', () => {
  it('removes a key and reports whether anything went', () => {
    const engine = new StorageEngine();
    engine.set('k', value('v'));

    expect(engine.delete('k')).toBe(true);
    expect(engine.delete('k')).toBe(false);
    expect(engine.size).toBe(0);
  });

  it('removes the expiry along with the key', () => {
    const engine = new StorageEngine();
    engine.set('k', value('v'));
    engine.setExpiry('k', 5000);
    engine.delete('k');

    // A stranded entry in the sparse expiry map would leak, and would make a
    // recreated key inherit a dead TTL.
    expect(engine.expiresSize).toBe(0);
    expect(engine.expiresAt('k')).toBeUndefined();
  });

  it('clears everything and reports the count', () => {
    const engine = new StorageEngine();
    engine.set('a', value('1'));
    engine.set('b', value('2'));
    engine.setExpiry('a', 1);

    expect(engine.clear()).toBe(2);
    expect(engine.size).toBe(0);
    expect(engine.expiresSize).toBe(0);
  });
});

describe('expiry storage', () => {
  it('records and reads an absolute expiry', () => {
    const engine = new StorageEngine();
    engine.set('k', value('v'));

    expect(engine.setExpiry('k', 5000)).toBe(true);
    expect(engine.expiresAt('k')).toBe(5000);
    expect(engine.expiresSize).toBe(1);
  });

  it('refuses to record an expiry for a key that does not exist', () => {
    // Otherwise the sparse map accumulates entries for keys that will never be
    // looked up, and a later key of the same name inherits a stale TTL.
    const engine = new StorageEngine();
    expect(engine.setExpiry('ghost', 5000)).toBe(false);
    expect(engine.expiresSize).toBe(0);
  });

  it('clears an expiry while leaving the value', () => {
    const engine = new StorageEngine();
    engine.set('k', value('v'));
    engine.setExpiry('k', 5000);

    expect(engine.clearExpiry('k')).toBe(true);
    expect(engine.clearExpiry('k')).toBe(false);
    expect(engine.get('k')).toBeDefined();
  });

  it('treats an expiry of exactly now as expired', () => {
    // `PEXPIRE key 0` deletes immediately on the reference server, so the boundary
    // has to be inclusive.
    const engine = new StorageEngine();
    engine.set('k', value('v'));
    engine.setExpiry('k', 1000);

    expect(engine.isExpired('k', 999)).toBe(false);
    expect(engine.isExpired('k', 1000)).toBe(true);
    expect(engine.isExpired('k', 1001)).toBe(true);
  });

  it('reports a key with no expiry as never expired', () => {
    const engine = new StorageEngine();
    engine.set('k', value('v'));
    expect(engine.isExpired('k', Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  it('does not apply expiry on read: that is the semantic layer of Database', () => {
    const engine = new StorageEngine();
    engine.set('k', value('v'));
    engine.setExpiry('k', 1);

    // The split is deliberate. DBSIZE wants the storage answer, GET wants the
    // semantic answer, and conflating them produces an engine that disagrees with
    // itself.
    expect(engine.get('k')).toBeDefined();
    expect(engine.size).toBe(1);
  });

  it('iterates only keys that carry an expiry', () => {
    const engine = new StorageEngine();
    engine.set('a', value('1'));
    engine.set('b', value('2'));
    engine.setExpiry('b', 5000);

    // Phase 5's active cycle samples from this instead of scanning the keyspace.
    expect([...engine.expiringKeys()]).toEqual(['b']);
  });
});

describe('iteration', () => {
  it('iterates keys and entries', () => {
    const engine = new StorageEngine();
    engine.set('a', value('1'));
    engine.set('b', value('2'));

    expect([...engine.keys()]).toEqual(['a', 'b']);
    expect([...engine.entries()].map(([key, item]) => [key, item.data.toString()])).toEqual([
      ['a', '1'],
      ['b', '2'],
    ]);
  });
});

describe('statistics', () => {
  it('tracks lifetime write, delete and expiry counters', () => {
    const engine = new StorageEngine();
    engine.set('a', value('1'));
    engine.set('b', value('2'));
    engine.set('a', value('3'));
    engine.delete('a');
    engine.set('c', value('4'));
    engine.setExpiry('c', 1);
    engine.delete('c', true);

    expect(engine.stats).toEqual({
      keys: 1,
      expires: 0,
      keysWritten: 4,
      keysDeleted: 1,
      keysExpired: 1,
      // The expiry index still holds the entry for the deleted key `c`; it goes
      // stale rather than being removed, and is discarded when it surfaces.
      expiryIndexSize: 1,
      expiryIndexStaleDiscarded: 0,
      // `null`, not 0: nothing has scanned, so no index has been built at all.
      scanIndexCapacity: null,
      scanIndexTombstones: null,
    });
  });

  it('does not count a delete that removed nothing', () => {
    const engine = new StorageEngine();
    engine.delete('ghost');
    expect(engine.stats.keysDeleted).toBe(0);
  });
});
