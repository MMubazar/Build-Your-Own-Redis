import { describe, it, expect } from 'vitest';
import { Keyspace, encodeKey, decodeKey, keyByteLength } from '@myredis/core';
import { ManualClock } from '@myredis/shared/util';
import { DatabaseIndexError } from '@myredis/shared/errors';

const key = (text) => Buffer.from(text, 'latin1');

function makeKeyspace(count = 16) {
  const clock = new ManualClock(1_000_000);
  return { keyspace: new Keyspace({ count, clock }), clock };
}

describe('addressing', () => {
  it('creates the configured number of databases', () => {
    const { keyspace } = makeKeyspace(4);
    expect(keyspace.count).toBe(4);
    expect([...keyspace.databases()]).toHaveLength(4);
  });

  it('validates an index without mutating anything', () => {
    const { keyspace } = makeKeyspace(4);
    expect(keyspace.has(0)).toBe(true);
    expect(keyspace.has(3)).toBe(true);
    expect(keyspace.has(4)).toBe(false);
    expect(keyspace.has(-1)).toBe(false);
    expect(keyspace.has(1.5)).toBe(false);
  });

  it('raises the reference error message for an out-of-range index', () => {
    const { keyspace } = makeKeyspace(16);
    expect(() => keyspace.get(16)).toThrow(DatabaseIndexError);
    expect(() => keyspace.get(16)).toThrow('ERR DB index is out of range');
    expect(() => keyspace.get(-1)).toThrow(DatabaseIndexError);
  });

  it('gives each database its own index', () => {
    const { keyspace } = makeKeyspace(3);
    expect([...keyspace.databases()].map((db) => db.index)).toEqual([0, 1, 2]);
  });
});

describe('isolation', () => {
  it('keeps keys in the database they were written to', () => {
    const { keyspace } = makeKeyspace();
    keyspace.get(0).setString(key('k'), Buffer.from('in-zero'));
    keyspace.get(3).setString(key('k'), Buffer.from('in-three'));

    expect(keyspace.get(0).lookupString(key('k')).toString()).toBe('in-zero');
    expect(keyspace.get(3).lookupString(key('k')).toString()).toBe('in-three');
    expect(keyspace.get(1).exists(key('k'))).toBe(false);
  });

  it('returns the same database object for the same index', () => {
    const { keyspace } = makeKeyspace();
    expect(keyspace.get(2)).toBe(keyspace.get(2));
  });
});

describe('totals and flushing', () => {
  it('sums keys across databases', () => {
    const { keyspace } = makeKeyspace();
    keyspace.get(0).setString(key('a'), Buffer.from('1'));
    keyspace.get(0).setString(key('b'), Buffer.from('2'));
    keyspace.get(7).setString(key('c'), Buffer.from('3'));

    expect(keyspace.totalKeys).toBe(3);
  });

  it('flushAll empties every database and reports the total', () => {
    const { keyspace } = makeKeyspace();
    keyspace.get(0).setString(key('a'), Buffer.from('1'));
    keyspace.get(5).setString(key('b'), Buffer.from('2'));

    expect(keyspace.flushAll()).toBe(2);
    expect(keyspace.totalKeys).toBe(0);
  });

  it('flushing one database leaves the others alone', () => {
    const { keyspace } = makeKeyspace();
    keyspace.get(0).setString(key('a'), Buffer.from('1'));
    keyspace.get(5).setString(key('b'), Buffer.from('2'));

    keyspace.get(0).clear();

    expect(keyspace.get(0).size).toBe(0);
    expect(keyspace.get(5).size).toBe(1);
  });

  it('collects expired keys across every database', () => {
    const { keyspace, clock } = makeKeyspace();
    keyspace.get(0).setString(key('a'), Buffer.from('1'));
    keyspace.get(0).expireAt(key('a'), clock.now() + 10);
    keyspace.get(4).setString(key('b'), Buffer.from('2'));
    keyspace.get(4).expireAt(key('b'), clock.now() + 10);
    clock.advance(50);

    expect(keyspace.collectExpired()).toBe(2);
  });
});

describe('stats', () => {
  it('lists only non-empty databases, as INFO keyspace does', () => {
    const { keyspace, clock } = makeKeyspace();
    keyspace.get(0).setString(key('a'), Buffer.from('1'));
    keyspace.get(0).setString(key('b'), Buffer.from('2'));
    keyspace.get(9).setString(key('c'), Buffer.from('3'));
    keyspace.get(9).expireAt(key('c'), clock.now() + 5000);

    // A fresh server prints nothing for `INFO keyspace` rather than sixteen zeroes.
    expect(keyspace.stats()).toEqual({
      count: 16,
      totalKeys: 3,
      databases: [
        { index: 0, keys: 2, expires: 0 },
        { index: 9, keys: 1, expires: 1 },
      ],
    });
  });

  it('reports no databases on a fresh keyspace', () => {
    const { keyspace } = makeKeyspace();
    expect(keyspace.stats().databases).toEqual([]);
  });
});

describe('change notification', () => {
  it('forwards the hook to every database with its index', () => {
    const clock = new ManualClock(0);
    const events = [];
    const keyspace = new Keyspace({
      count: 4,
      clock,
      onKeyChange: (event, k, index) => events.push([event, k, index]),
    });

    keyspace.get(0).setString(key('a'), Buffer.from('1'));
    keyspace.get(2).setString(key('b'), Buffer.from('2'));

    expect(events).toEqual([
      ['key.created', 'a', 0],
      ['key.created', 'b', 2],
    ]);
  });
});

describe('key codec', () => {
  it('round-trips every byte value', () => {
    const all = Buffer.from(Array.from({ length: 256 }, (_unused, i) => i));
    expect([...decodeKey(encodeKey(all))]).toEqual([...all]);
  });

  it('round-trips NUL bytes and the empty key', () => {
    for (const bytes of [[0x00], [0x00, 0x00], []]) {
      const buffer = Buffer.from(bytes);
      expect([...decodeKey(encodeKey(buffer))]).toEqual(bytes);
    }
  });

  it('keeps distinct byte sequences distinct', () => {
    // utf8 would collapse every invalid sequence onto U+FFFD, so `\xff` and
    // `\xfe` would become the same key. latin1 is a bijection and cannot.
    const a = encodeKey(Buffer.from([0xff]));
    const b = encodeKey(Buffer.from([0xfe]));
    expect(a).not.toBe(b);
  });

  it('reports byte length without re-encoding', () => {
    expect(keyByteLength(encodeKey(Buffer.from([0x00, 0xff, 0x41])))).toBe(3);
    expect(keyByteLength(encodeKey(Buffer.from('héllo', 'utf8')))).toBe(6);
  });
});
