import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BlockingRegistry } from '@myredis/redis-server';
import { Keyspace, RedisType } from '@myredis/core';
import { ManualClock } from '@myredis/shared/util';

/**
 * The waiter queue, on its own.
 *
 * The command tests cover what a client sees. What those cannot show cleanly is the
 * bookkeeping: that a waiter served on one key leaves the others, that a timer is
 * disarmed rather than left to fire into a served connection, and that the ready-key
 * list is drained rather than accumulating. Each of those is a leak or a
 * double-reply — invisible from the outside until it is not.
 */

/** @type {BlockingRegistry} */
let registry;
/** @type {Keyspace} */
let keyspace;
/** @type {Array<{ client: object, bytes: string }>} */
let delivered;

const makeClient = (db = 0) => ({ db, blocked: null });

const buffers = (...names) => names.map((name) => Buffer.from(name, 'latin1'));

/** Creates or extends a list without going near a command. */
function pushList(db, key, ...elements) {
  const database = keyspace.get(db);
  const keyBuffer = Buffer.from(key, 'latin1');
  const { data, created } = database.getOrCreateTyped(keyBuffer, RedisType.LIST);
  data.pushBack(elements);
  database.commitCollection(keyBuffer, created);
}

beforeEach(() => {
  delivered = [];
  keyspace = new Keyspace({
    count: 8,
    clock: new ManualClock(1_000_000),
    onKeyChange: (event, key, db) => registry.onKeyChange(event, key, db),
  });
  registry = new BlockingRegistry({
    keyspace,
    clock: new ManualClock(1_000_000),
    deliver: (client, bytes) => delivered.push({ client, bytes: bytes.toString('latin1') }),
  });
});

afterEach(() => {
  registry.clear();
  vi.useRealTimers();
});

describe('parking', () => {
  it('records the waiter on the client and in the count', () => {
    const client = makeClient();
    registry.block(client, buffers('a'), { fromLeft: true, timeoutMs: 0 });

    expect(client.blocked).not.toBeNull();
    expect(registry.blockedCount).toBe(1);
  });

  it('delivers nothing until a list appears', () => {
    const client = makeClient();
    registry.block(client, buffers('a'), { fromLeft: true, timeoutMs: 0 });

    pushList(0, 'unrelated', 'x');
    registry.serveReadyKeys();
    expect(delivered).toEqual([]);
  });
});

describe('serving', () => {
  it('answers with the key and the element', () => {
    const client = makeClient();
    registry.block(client, buffers('a'), { fromLeft: true, timeoutMs: 0 });

    pushList(0, 'a', 'first');
    registry.serveReadyKeys();

    expect(delivered).toHaveLength(1);
    expect(delivered[0].bytes).toBe('*2\r\n$1\r\na\r\n$5\r\nfirst\r\n');
    expect(client.blocked).toBeNull();
    expect(registry.blockedCount).toBe(0);
  });

  it('wakes a waiter for a list created by something other than a push', () => {
    // The trigger is the keyspace change hook, not `LPUSH` — so any command that puts
    // a list at that key serves the waiter. The reference shows this with `RENAME`,
    // which MyRedis does not implement yet; building the list directly proves the same
    // property without inventing a command.
    const client = makeClient();
    registry.block(client, buffers('appears'), { fromLeft: true, timeoutMs: 0 });

    pushList(0, 'appears', 'out-of-nowhere');
    registry.serveReadyKeys();

    expect(delivered[0].bytes).toContain('out-of-nowhere');
  });

  it('takes the tail when the waiter asked for it', () => {
    const client = makeClient();
    registry.block(client, buffers('a'), { fromLeft: false, timeoutMs: 0 });

    pushList(0, 'a', 'head', 'tail');
    registry.serveReadyKeys();

    expect(delivered[0].bytes).toContain('tail');
    expect(keyspace.get(0).lookupToken('a').data.length).toBe(1);
  });

  it('removes a served waiter from every key it named', () => {
    const client = makeClient();
    registry.block(client, buffers('a', 'b', 'c'), { fromLeft: true, timeoutMs: 0 });

    pushList(0, 'b', 'v');
    registry.serveReadyKeys();
    expect(registry.blockedCount).toBe(0);

    // A push to one of the *other* keys must not deliver a second reply, which would
    // desynchronise the connection for the rest of its life.
    pushList(0, 'a', 'later');
    registry.serveReadyKeys();
    expect(delivered).toHaveLength(1);
  });

  it('serves as many waiters as there are elements, in order', () => {
    const first = makeClient();
    const second = makeClient();
    const third = makeClient();
    for (const client of [first, second, third]) {
      registry.block(client, buffers('q'), { fromLeft: true, timeoutMs: 0 });
    }

    pushList(0, 'q', 'one', 'two');
    registry.serveReadyKeys();

    expect(delivered.map((entry) => entry.client)).toEqual([first, second]);
    expect(registry.blockedCount).toBe(1);
  });

  it('leaves everyone waiting when the key holds the wrong type', () => {
    const client = makeClient();
    registry.block(client, buffers('wt'), { fromLeft: true, timeoutMs: 0 });

    keyspace.get(0).setString(Buffer.from('wt', 'latin1'), Buffer.from('string', 'latin1'));
    registry.serveReadyKeys();

    expect(delivered).toEqual([]);
    expect(registry.blockedCount).toBe(1);
  });

  it('keeps databases apart', () => {
    const client = makeClient(4);
    registry.block(client, buffers('k'), { fromLeft: true, timeoutMs: 0 });

    pushList(0, 'k', 'wrong');
    registry.serveReadyKeys();
    expect(delivered).toEqual([]);

    pushList(4, 'k', 'right');
    registry.serveReadyKeys();
    expect(delivered[0].bytes).toContain('right');
  });

  it('drains the ready list so a later serve does not repeat it', () => {
    const first = makeClient();
    registry.block(first, buffers('q'), { fromLeft: true, timeoutMs: 0 });
    pushList(0, 'q', 'a', 'b');
    registry.serveReadyKeys();
    expect(delivered).toHaveLength(1);

    // A waiter arriving while the list still holds something must not be served from a
    // leftover entry — it has to wait for a *new* change. Unreachable through the
    // command path, where `BLPOP` on a non-empty list pops instead of parking, but the
    // invariant is worth keeping simple: nothing is queued while serving.
    const second = makeClient();
    registry.block(second, buffers('q'), { fromLeft: true, timeoutMs: 0 });
    registry.serveReadyKeys();
    expect(delivered).toHaveLength(1);
    expect(registry.blockedCount).toBe(1);
  });
});

describe('timeouts', () => {
  it('delivers a nil array when it fires', () => {
    vi.useFakeTimers();
    const client = makeClient();
    registry.block(client, buffers('a'), { fromLeft: true, timeoutMs: 250 });

    vi.advanceTimersByTime(249);
    expect(delivered).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(delivered[0].bytes).toBe('*-1\r\n');
    expect(registry.blockedCount).toBe(0);
  });

  it('is disarmed once the waiter is served', () => {
    vi.useFakeTimers();
    const client = makeClient();
    registry.block(client, buffers('a'), { fromLeft: true, timeoutMs: 250 });

    pushList(0, 'a', 'v');
    registry.serveReadyKeys();
    expect(delivered).toHaveLength(1);

    vi.advanceTimersByTime(1000);
    // Two replies to one command is worse than none: the connection never recovers.
    expect(delivered).toHaveLength(1);
  });

  it('arms nothing at all for a timeout of zero', () => {
    vi.useFakeTimers();
    registry.block(makeClient(), buffers('a'), { fromLeft: true, timeoutMs: 0 });

    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(delivered).toEqual([]);
    expect(registry.blockedCount).toBe(1);
  });
});

describe('release', () => {
  it('drops a waiter without answering it', () => {
    const client = makeClient();
    registry.block(client, buffers('a'), { fromLeft: true, timeoutMs: 0 });

    registry.releaseClient(client);
    expect(registry.blockedCount).toBe(0);
    expect(client.blocked).toBeNull();
    // A disconnected socket must not be written to.
    expect(delivered).toEqual([]);

    pushList(0, 'a', 'v');
    registry.serveReadyKeys();
    expect(delivered).toEqual([]);
  });

  it('ignores a client that was never blocked', () => {
    expect(() => registry.releaseClient(makeClient())).not.toThrow();
  });

  it('disarms the timer too', () => {
    vi.useFakeTimers();
    const client = makeClient();
    registry.block(client, buffers('a'), { fromLeft: true, timeoutMs: 100 });
    registry.releaseClient(client);

    vi.advanceTimersByTime(500);
    expect(delivered).toEqual([]);
  });

  it('leaves other waiters on the same key alone', () => {
    const leaving = makeClient();
    const staying = makeClient();
    registry.block(leaving, buffers('q'), { fromLeft: true, timeoutMs: 0 });
    registry.block(staying, buffers('q'), { fromLeft: true, timeoutMs: 0 });

    registry.releaseClient(leaving);
    pushList(0, 'q', 'v');
    registry.serveReadyKeys();

    expect(delivered).toHaveLength(1);
    expect(delivered[0].client).toBe(staying);
  });
});

describe('statistics', () => {
  it('separates served, timed out and released', () => {
    vi.useFakeTimers();
    const served = makeClient();
    const expired = makeClient();
    const dropped = makeClient();

    registry.block(served, buffers('a'), { fromLeft: true, timeoutMs: 0 });
    registry.block(expired, buffers('b'), { fromLeft: true, timeoutMs: 50 });
    registry.block(dropped, buffers('c'), { fromLeft: true, timeoutMs: 0 });

    pushList(0, 'a', 'v');
    registry.serveReadyKeys();
    vi.advanceTimersByTime(100);
    registry.releaseClient(dropped);

    expect(registry.stats).toEqual({ blocked: 0, served: 1, timedOut: 1, released: 1 });
  });
});
