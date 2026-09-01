import { describe, it, expect, beforeEach } from 'vitest';
import { createCommandHarness } from '../../helpers/command-harness.js';

/**
 * `MULTI`, `EXEC`, `DISCARD`, `WATCH`, `UNWATCH` on exact wire bytes.
 *
 * Every expectation is a reference-server observation. `pnpm verify:transactions`
 * re-runs 281 of them against a live Redis across two connections; this file is the
 * fast, named half, so a regression says *which* rule broke.
 *
 * The harness gives each test a second client (`h.newClient()`) sharing one executor
 * and keyspace. `WATCH` cannot be tested with a single connection — the whole point is
 * what someone else's write does to your transaction.
 */

/** @type {ReturnType<typeof createCommandHarness>} */
let h;
/** @type {ReturnType<ReturnType<typeof createCommandHarness>['newClient']>} */
let other;

beforeEach(() => {
  h = createCommandHarness();
  other = h.newClient();
});

describe('queueing and running', () => {
  it('queues, then runs everything in order', () => {
    expect(h.run('MULTI')).toBe('+OK\r\n');
    expect(h.run('SET', 'k', '1')).toBe('+QUEUED\r\n');
    expect(h.run('INCR', 'k')).toBe('+QUEUED\r\n');
    expect(h.run('GET', 'k')).toBe('+QUEUED\r\n');

    expect(h.run('EXEC')).toBe('*3\r\n+OK\r\n:2\r\n$1\r\n2\r\n');
    expect(h.run('GET', 'k')).toBe('$1\r\n2\r\n');
  });

  it('does not apply a queued command until EXEC', () => {
    h.run('MULTI');
    h.run('SET', 'k', 'v');
    // The write is still sitting in the queue, so nothing in the keyspace moved.
    expect(h.db.size).toBe(0);

    h.run('EXEC');
    expect(h.db.size).toBe(1);
  });

  it('runs an empty transaction', () => {
    h.run('MULTI');
    expect(h.run('EXEC')).toBe('*0\r\n');
  });

  it('lets a transaction see its own writes', () => {
    h.run('MULTI');
    for (const args of [
      ['SET', 'c', '10'],
      ['INCR', 'c'],
      ['GET', 'c'],
      ['DEL', 'c'],
      ['EXISTS', 'c'],
    ]) {
      h.run(...args);
    }
    expect(h.run('EXEC')).toBe('*5\r\n+OK\r\n:11\r\n$2\r\n11\r\n:1\r\n:0\r\n');
  });

  it('throws the queue away on DISCARD', () => {
    h.run('MULTI');
    h.run('SET', 'never', '1');
    expect(h.run('DISCARD')).toBe('+OK\r\n');
    expect(h.run('EXISTS', 'never')).toBe(':0\r\n');
  });

  it('leaves SELECT inside a transaction in effect afterwards', () => {
    // Surprising and reproduced deliberately: the queued `SELECT` runs against the
    // real connection, so the database change outlives the transaction.
    h.run('MULTI');
    h.run('SELECT', '3');
    h.run('SET', 'in3', 'yes');
    expect(h.run('EXEC')).toBe('*2\r\n+OK\r\n+OK\r\n');

    expect(h.client.db).toBe(3);
    expect(h.run('GET', 'in3')).toBe('$3\r\nyes\r\n');
  });
});

describe('misuse', () => {
  it('refuses to nest', () => {
    h.run('MULTI');
    expect(h.runExpectingError('MULTI')).toBe('ERR MULTI calls can not be nested');
    // …and the transaction it refused to nest into is still usable.
    expect(h.run('PING')).toBe('+QUEUED\r\n');
    expect(h.run('EXEC')).toBe('*1\r\n+PONG\r\n');
  });

  it('refuses EXEC and DISCARD outside a transaction', () => {
    expect(h.runExpectingError('EXEC')).toBe('ERR EXEC without MULTI');
    expect(h.runExpectingError('DISCARD')).toBe('ERR DISCARD without MULTI');
  });

  it('accepts UNWATCH with nothing watched', () => {
    expect(h.run('UNWATCH')).toBe('+OK\r\n');
  });

  it('reports a rejected EXEC as EXECABORT, even with no transaction open', () => {
    // Redis keys this on the command being `EXEC`, not on the client's state:
    // `rejectCommandSds` routes to `execCommandAbort`, which uses a *different* string
    // from the queue-time abort — note the colon.
    expect(h.runExpectingError('EXEC', 'extra')).toBe(
      "EXECABORT Transaction discarded because of: wrong number of arguments for 'exec' command",
    );
    // The others get the ordinary error.
    expect(h.runExpectingError('MULTI', 'extra')).toBe(
      "ERR wrong number of arguments for 'multi' command",
    );
    expect(h.runExpectingError('DISCARD', 'extra')).toBe(
      "ERR wrong number of arguments for 'discard' command",
    );
    expect(h.runExpectingError('WATCH')).toBe("ERR wrong number of arguments for 'watch' command");
  });
});

describe('errors at queue time poison the transaction', () => {
  it('aborts EXEC after an unknown command', () => {
    h.run('MULTI');
    expect(h.runExpectingError('NOSUCHCOMMAND', 'x')).toContain('unknown command');
    h.run('SET', 'ok', '1');

    expect(h.runExpectingError('EXEC')).toBe(
      'EXECABORT Transaction discarded because of previous errors.',
    );
    // The queued SET never ran.
    expect(h.run('GET', 'ok')).toBe('$-1\r\n');
  });

  it('aborts EXEC after a wrong argument count', () => {
    h.run('MULTI');
    expect(h.runExpectingError('GET')).toBe("ERR wrong number of arguments for 'get' command");
    expect(h.runExpectingError('EXEC')).toContain('EXECABORT');
  });

  it('leaves the connection usable afterwards', () => {
    h.run('MULTI');
    h.runExpectingError('GET');
    h.runExpectingError('EXEC');

    // Out of MULTI: a fresh transaction works.
    expect(h.run('MULTI')).toBe('+OK\r\n');
    h.run('SET', 'fresh', '1');
    expect(h.run('EXEC')).toBe('*1\r\n+OK\r\n');
  });

  it('is not triggered by an error from a command that actually ran', () => {
    // `WATCH` inside `MULTI` is an error, but the command executed — so unlike a
    // failed *queueing*, it leaves the transaction runnable. Verified.
    h.run('MULTI');
    expect(h.runExpectingError('WATCH', 'k')).toBe('ERR WATCH inside MULTI is not allowed');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*1\r\n+PONG\r\n');
  });
});

describe('runtime errors inside EXEC', () => {
  it('become elements of the reply and do not stop the rest', () => {
    // There is no rollback. This is the single most misunderstood thing about Redis
    // transactions, so it is asserted on exact bytes.
    h.run('SET', 'str', 'v');
    h.run('MULTI');
    h.run('SET', 'before', '1');
    h.run('INCR', 'str');
    h.run('LPUSH', 'str', 'x');
    h.run('SET', 'after', '1');

    expect(h.run('EXEC')).toBe(
      '*4\r\n' +
        '+OK\r\n' +
        '-ERR value is not an integer or out of range\r\n' +
        '-WRONGTYPE Operation against a key holding the wrong kind of value\r\n' +
        '+OK\r\n',
    );
    // Both writes landed, either side of two failures.
    expect(h.run('MGET', 'before', 'after')).toBe('*2\r\n$1\r\n1\r\n$1\r\n1\r\n');
  });
});

describe('WATCH', () => {
  it('aborts EXEC with a nil array when another client writes the key', () => {
    h.run('SET', 'k', '1');
    h.run('WATCH', 'k');
    h.run('MULTI');
    h.run('SET', 'k', 'mine');

    other.run('SET', 'k', 'theirs');

    // A *nil array*, not an error: contention is expected, and the client retries.
    expect(h.run('EXEC')).toBe('*-1\r\n');
    expect(h.run('GET', 'k')).toBe('$6\r\ntheirs\r\n');
  });

  it('breaks on the watcher’s own write', () => {
    // WATCH asks "did this key change", not "did somebody else change it".
    h.run('SET', 'k', '1');
    h.run('WATCH', 'k');
    h.run('SET', 'k', 'me');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*-1\r\n');
  });

  it('breaks on a write of an identical value', () => {
    // The signal is on the write, not on the value moving.
    h.run('SET', 'k', 'v');
    h.run('WATCH', 'k');
    other.run('SET', 'k', 'v');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*-1\r\n');
  });

  it('breaks when a watched key that did not exist is created', () => {
    h.run('WATCH', 'ghost');
    other.run('SET', 'ghost', 'born');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*-1\r\n');
  });

  it('breaks when the watched key is deleted', () => {
    h.run('SET', 'k', 'v');
    h.run('WATCH', 'k');
    other.run('DEL', 'k');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*-1\r\n');
  });

  it('ignores writes to other keys', () => {
    h.run('SET', 'k', 'v');
    h.run('WATCH', 'k');
    other.run('SET', 'unrelated', 'x');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*1\r\n+PONG\r\n');
  });

  it('watches several keys at once, repeats included', () => {
    h.run('MSET', 'a', '1', 'b', '2');
    expect(h.run('WATCH', 'a', 'b', 'a')).toBe('+OK\r\n');
    other.run('SET', 'b', 'changed');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*-1\r\n');
  });
});

describe('writes that change nothing do not break a watch', () => {
  /**
   * The rule is not "did the value change" but "did the command's own change counter
   * move" — which is why `HSET`, `LTRIM` and `LSET` appear in the *other* list below
   * despite sometimes changing nothing at all. Every row was read off the reference.
   */
  const harmless = [
    ['SETNX on an existing key', ['SET', 'k', 'v'], ['SETNX', 'k', 'other']],
    ['SET XX on a missing key', ['SET', 'k', 'v'], ['SET', 'absent', 'v', 'XX']],
    ['DEL of a missing key', ['SET', 'k', 'v'], ['DEL', 'ghost']],
    ['SADD of a member already there', ['SADD', 'k', 'a'], ['SADD', 'k', 'a']],
    ['SREM of an absent member', ['SADD', 'k', 'a'], ['SREM', 'k', 'zzz']],
    ['SPOP with a count of zero', ['SADD', 'k', 'a'], ['SPOP', 'k', '0']],
    ['HDEL of an absent field', ['HSET', 'k', 'f', 'v'], ['HDEL', 'k', 'zzz']],
    ['ZADD with an unchanged score', ['ZADD', 'k', '1', 'm'], ['ZADD', 'k', '1', 'm']],
    ['ZREM of an absent member', ['ZADD', 'k', '1', 'm'], ['ZREM', 'k', 'zzz']],
    ['LREM with no match', ['RPUSH', 'k', 'a'], ['LREM', 'k', '0', 'zzz']],
    ['LINSERT with a missing pivot', ['RPUSH', 'k', 'a'], ['LINSERT', 'k', 'BEFORE', 'no', 'x']],
    ['PERSIST on a key with no TTL', ['SET', 'k', 'v'], ['PERSIST', 'k']],
    ['a plain read', ['SET', 'k', 'v'], ['GET', 'k']],
  ];

  it.each(harmless)('survives %s', (_label, setup, write) => {
    h.run(...setup);
    h.run('WATCH', 'k');
    other.run(...write);
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*1\r\n+PONG\r\n');
  });

  const breaking = [
    ['SADD of a new member', ['SADD', 'k', 'a'], ['SADD', 'k', 'b']],
    ['SREM of a present member', ['SADD', 'k', 'a', 'b'], ['SREM', 'k', 'b']],
    ['HSET with an identical field and value', ['HSET', 'k', 'f', 'v'], ['HSET', 'k', 'f', 'v']],
    ['HDEL of a present field', ['HSET', 'k', 'f', 'v', 'g', 'w'], ['HDEL', 'k', 'g']],
    ['ZADD moving a score', ['ZADD', 'k', '1', 'm'], ['ZADD', 'k', '2', 'm']],
    ['ZREM of a present member', ['ZADD', 'k', '1', 'm', '2', 'n'], ['ZREM', 'k', 'n']],
    ['LREM with a match', ['RPUSH', 'k', 'a', 'b'], ['LREM', 'k', '0', 'b']],
    ['LTRIM that removes nothing', ['RPUSH', 'k', 'a', 'b'], ['LTRIM', 'k', '0', '-1']],
    ['LSET to the same value', ['RPUSH', 'k', 'a'], ['LSET', 'k', '0', 'a']],
    ['LINSERT with the pivot found', ['RPUSH', 'k', 'a'], ['LINSERT', 'k', 'BEFORE', 'a', 'x']],
    ['APPEND of an empty string', ['SET', 'k', 'v'], ['APPEND', 'k', '']],
    ['INCRBY 0', ['SET', 'k', '5'], ['INCRBY', 'k', '0']],
    ['GETSET to the same value', ['SET', 'k', 'v'], ['GETSET', 'k', 'v']],
    ['EXPIRE setting a TTL', ['SET', 'k', 'v'], ['EXPIRE', 'k', '100']],
    ['PERSIST clearing a TTL', ['SET', 'k', 'v', 'EX', '50'], ['PERSIST', 'k']],
  ];

  it.each(breaking)('breaks on %s', (_label, setup, write) => {
    h.run(...setup);
    h.run('WATCH', 'k');
    other.run(...write);
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*-1\r\n');
  });
});

describe('WATCH and expiry', () => {
  it('breaks when a watched key expires and is collected', () => {
    h.run('SET', 'k', 'v', 'PX', '100');
    h.run('WATCH', 'k');
    h.clock.advance(200);
    // A read anywhere collects it lazily, which signals.
    other.run('GET', 'k');

    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*-1\r\n');
  });

  it('breaks when a watched key is merely past its TTL, with nobody having touched it', () => {
    // The subtle one, and the reference really does implement it: `EXEC` itself tests
    // whether any watched key is logically expired. Proven on the reference with
    // active expiry switched off — DBSIZE reads 1 before *and* after the aborted EXEC,
    // so nothing collected the key.
    h.run('SET', 'k', 'v', 'PX', '100');
    h.run('WATCH', 'k');
    h.clock.advance(200);

    // Still in the dictionary: no read, and this harness runs no active cycle.
    expect(h.db.size).toBe(1);

    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*-1\r\n');
  });

  it('leaves a TTL that has not passed alone', () => {
    h.run('SET', 'k', 'v', 'PX', '100000');
    h.run('WATCH', 'k');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*1\r\n+PONG\r\n');
  });
});

describe('WATCH and flushing', () => {
  it('breaks when a database holding the watched key is flushed', () => {
    h.run('SET', 'k', 'v');
    h.run('WATCH', 'k');
    other.run('FLUSHDB');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*-1\r\n');
  });

  it('survives a flush when the watched key does not exist', () => {
    // The flush removed nothing the watcher was waiting on, so there is nothing to
    // report. This is why the flush notification has to reach `WATCH` *before* the
    // keys are gone — afterwards, existence is unanswerable.
    h.run('SET', 'other', 'v');
    h.run('WATCH', 'ghost');
    other.run('FLUSHDB');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*1\r\n+PONG\r\n');
  });

  it('breaks on FLUSHALL the same way', () => {
    h.run('SET', 'k', 'v');
    h.run('WATCH', 'k');
    other.run('FLUSHALL');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*-1\r\n');
  });
});

describe('WATCH is per database', () => {
  it('ignores the same key name in another database', () => {
    h.run('SET', 'k', 'in-0');
    h.run('WATCH', 'k');

    other.run('SELECT', '1');
    other.run('SET', 'k', 'in-1');

    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*1\r\n+PONG\r\n');
  });

  it('notices the same key name in the same database', () => {
    h.run('SET', 'k', 'in-0');
    h.run('WATCH', 'k');
    other.run('SET', 'k', 'changed');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*-1\r\n');
  });
});

describe('what clears a watch', () => {
  const clears = [
    ['UNWATCH', (harness) => harness.run('UNWATCH')],
    [
      'a clean EXEC',
      (harness) => {
        harness.run('MULTI');
        harness.run('EXEC');
      },
    ],
    [
      'DISCARD',
      (harness) => {
        harness.run('MULTI');
        harness.run('DISCARD');
      },
    ],
  ];

  it.each(clears)('%s releases the watch', (_label, act) => {
    h.run('SET', 'k', 'v');
    h.run('WATCH', 'k');
    act(h);

    other.run('SET', 'k', 'changed');
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*1\r\n+PONG\r\n');
  });

  it('an aborted EXEC also releases it', () => {
    h.run('SET', 'k', 'v');
    h.run('WATCH', 'k');
    other.run('SET', 'k', 'x');
    h.run('MULTI');
    expect(h.run('EXEC')).toBe('*-1\r\n');

    // The next transaction starts from a clean slate.
    h.run('MULTI');
    h.run('PING');
    expect(h.run('EXEC')).toBe('*1\r\n+PONG\r\n');
  });

  it('a queued UNWATCH arrives too late to help', () => {
    // Queueable, and useless: EXEC checks the watches before it runs a single queued
    // command. Reproduced deliberately.
    h.run('SET', 'k', 'v');
    h.run('WATCH', 'k');
    h.run('MULTI');
    expect(h.run('UNWATCH')).toBe('+QUEUED\r\n');
    h.run('PING');
    other.run('SET', 'k', 'too-late');

    expect(h.run('EXEC')).toBe('*-1\r\n');
  });

  it('gives EXECABORT precedence over a broken watch', () => {
    h.run('SET', 'k', 'v');
    h.run('WATCH', 'k');
    h.run('MULTI');
    h.runExpectingError('GET'); // poisons the transaction
    other.run('SET', 'k', 'changed'); // …and breaks the watch

    expect(h.runExpectingError('EXEC')).toBe(
      'EXECABORT Transaction discarded because of previous errors.',
    );
  });
});

describe('the watch registry', () => {
  it('is empty until something watches, and empty again afterwards', () => {
    const registry = h.transactions.watchRegistry;
    expect(registry.isEmpty).toBe(true);

    h.run('WATCH', 'a', 'b');
    expect(registry.isEmpty).toBe(false);
    expect(registry.size).toBe(2);

    h.run('UNWATCH');
    // Pruned, not merely emptied: a stale container would keep the write-path
    // short-circuit switched off forever.
    expect(registry.isEmpty).toBe(true);
    expect(registry.size).toBe(0);
  });

  it('counts a repeated key once', () => {
    h.run('WATCH', 'k', 'k', 'k');
    expect(h.transactions.watchRegistry.size).toBe(1);
  });

  it('releases everything when a client disconnects', () => {
    other.run('WATCH', 'a', 'b', 'c');
    expect(h.transactions.watchRegistry.size).toBe(3);

    h.transactions.onDisconnect(other.client);
    expect(h.transactions.watchRegistry.isEmpty).toBe(true);
    expect(other.client.watchedKeys.size).toBe(0);
  });

  it('keeps two clients watching one key apart', () => {
    h.run('SET', 'k', 'v');
    h.run('WATCH', 'k');
    other.run('WATCH', 'k');
    expect(h.transactions.watchRegistry.size).toBe(2);

    // One client releasing its watch must not release the other's.
    h.run('UNWATCH');
    expect(h.transactions.watchRegistry.size).toBe(1);

    h.run('SET', 'k', 'changed');
    other.run('MULTI');
    other.run('PING');
    expect(other.run('EXEC')).toBe('*-1\r\n');
  });
});
