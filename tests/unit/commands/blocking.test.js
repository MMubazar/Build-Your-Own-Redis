import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createCommandHarness } from '../../helpers/command-harness.js';

/**
 * `BLPOP` and `BRPOP` on exact wire bytes.
 *
 * These read differently from every other command file, because a blocking command may
 * have **no reply at all** when it returns. `run()` answers `null` for a parked
 * connection, and the real reply turns up later in `client.pushed` — the same place a
 * pub/sub message lands, which is not a coincidence: both are the server writing to a
 * socket that asked for nothing.
 *
 * `pnpm verify:blocking` re-checks 115 of these against a live Redis; this file is the
 * fast, named half.
 */

/** @type {ReturnType<typeof createCommandHarness>} */
let h;
/** @type {ReturnType<ReturnType<typeof createCommandHarness>['newClient']>} */
let waiter;

beforeEach(() => {
  h = createCommandHarness();
  waiter = h.newClient();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Everything written to a client unprompted since the last read. */
const pushed = (target) => {
  const out = target.client.pushed.join('');
  target.client.pushed.length = 0;
  return out;
};

describe('when it does not need to block', () => {
  it('pops the head of the first non-empty list', () => {
    h.run('RPUSH', 'A', 'a1', 'a2');
    h.run('RPUSH', 'B', 'b1');

    expect(h.run('BLPOP', 'A', 'B', '0')).toBe('*2\r\n$1\r\nA\r\n$2\r\na1\r\n');
  });

  it('pops the tail for BRPOP', () => {
    h.run('RPUSH', 'A', 'a1', 'a2');
    expect(h.run('BRPOP', 'A', '0')).toBe('*2\r\n$1\r\nA\r\n$2\r\na2\r\n');
  });

  it('skips a missing key and takes the next', () => {
    h.run('RPUSH', 'B', 'b1');
    expect(h.run('BLPOP', 'missing', 'B', '0')).toBe('*2\r\n$1\r\nB\r\n$2\r\nb1\r\n');
    // The emptied list is deleted, as everywhere else.
    expect(h.run('EXISTS', 'B')).toBe(':0\r\n');
  });

  it('reports a wrong type even when it is behind a missing key', () => {
    // The scan does not stop at the first miss, so `S` is still examined. Verified.
    h.run('SET', 'S', 'notalist');
    expect(h.runExpectingError('BLPOP', 'missing', 'S', '0')).toBe(
      'WRONGTYPE Operation against a key holding the wrong kind of value',
    );
  });

  it('needs at least one key and a timeout', () => {
    expect(h.runExpectingError('BLPOP', '0')).toBe(
      "ERR wrong number of arguments for 'blpop' command",
    );
    expect(h.runExpectingError('BRPOP')).toBe("ERR wrong number of arguments for 'brpop' command");
  });
});

describe('the timeout argument', () => {
  beforeEach(() => {
    h.run('RPUSH', 'L', ...Array.from({ length: 20 }, (_unused, i) => `e${i}`));
  });

  const accepted = ['0', '1', '1.5', '0.5', '1e3', '0x10', '9223372036854775', '+1'];

  it.each(accepted)('accepts %s', (timeout) => {
    // The list has data, so the timeout is parsed and then irrelevant.
    expect(h.runExpectingError('BLPOP', 'L', timeout)).toBeNull();
  });

  const negative = ['-1', '-0.5', '9223372036854776', '1e300', 'inf', '+inf', '-inf', 'Infinity'];

  it.each(negative)('rejects %s as negative', (timeout) => {
    // The last four do not look negative. Redis parses a `long double`, multiplies by
    // 1000 and casts to `long long`; anything that overflows the cast lands negative.
    expect(h.runExpectingError('BLPOP', 'L', timeout)).toBe('ERR timeout is negative');
  });

  const notFloat = ['nan', 'abc', '', ' 1', '1 ', '1.0.0', '0b11'];

  it.each(notFloat)('rejects %j as not a float', (timeout) => {
    expect(h.runExpectingError('BLPOP', 'L', timeout)).toBe(
      'ERR timeout is not a float or out of range',
    );
  });

  it('is parsed before any key is looked at', () => {
    // `BLPOP L -1` could have been satisfied from `L`, and is still an error.
    expect(h.runExpectingError('BLPOP', 'L', '-1')).toBe('ERR timeout is negative');
  });

  it('treats a sub-millisecond timeout as no timeout at all', () => {
    // `0.0009 * 1000` truncates to 0, and 0 means "wait indefinitely". So does
    // `-0.0009`, because the truncation happens before the sign is examined. Verified.
    expect(h.runExpectingError('BLPOP', 'empty', '0.0009')).toBeNull();
    expect(h.runExpectingError('BLPOP', 'empty2', '-0.0009')).toBeNull();
    expect(h.blocking.blockedCount).toBe(2);
  });
});

describe('parking and waking', () => {
  it('returns no reply at all and records the client as blocked', () => {
    expect(waiter.run('BLPOP', 'q', '0')).toBeNull();
    expect(waiter.client.blocked).not.toBeNull();
    expect(h.blocking.blockedCount).toBe(1);
    expect(pushed(waiter)).toBe('');
  });

  it('answers when someone else pushes', () => {
    waiter.run('BLPOP', 'q', '0');
    expect(h.run('LPUSH', 'q', 'hello')).toBe(':1\r\n');

    expect(pushed(waiter)).toBe('*2\r\n$1\r\nq\r\n$5\r\nhello\r\n');
    expect(waiter.client.blocked).toBeNull();
    expect(h.blocking.blockedCount).toBe(0);
    // The waiter took the only element, so the list is gone.
    expect(h.run('EXISTS', 'q')).toBe(':0\r\n');
  });

  it('gives BRPOP the tail of a multi-element push', () => {
    waiter.run('BRPOP', 'tail', '0');
    h.run('RPUSH', 'tail', 'a', 'b', 'c');

    expect(pushed(waiter)).toBe('*2\r\n$4\r\ntail\r\n$1\r\nc\r\n');
    expect(h.run('LRANGE', 'tail', '0', '-1')).toBe('*2\r\n$1\r\na\r\n$1\r\nb\r\n');
  });

  it('serves whichever of its keys receives data', () => {
    waiter.run('BLPOP', 'k1', 'k2', 'k3', '0');
    h.run('RPUSH', 'k3', 'v3');
    expect(pushed(waiter)).toBe('*2\r\n$2\r\nk3\r\n$2\r\nv3\r\n');
  });

  it('is not woken by the wrong type appearing', () => {
    waiter.run('BLPOP', 'wt', '0');
    h.run('SET', 'wt', 'notalist');
    expect(pushed(waiter)).toBe('');
    expect(h.blocking.blockedCount).toBe(1);

    // …and is still there when a real list turns up.
    h.run('DEL', 'wt');
    h.run('RPUSH', 'wt', 'proper');
    expect(pushed(waiter)).toBe('*2\r\n$2\r\nwt\r\n$6\r\nproper\r\n');
  });

  it('is not woken by a push to a key it did not name', () => {
    waiter.run('BLPOP', 'mine', '0');
    h.run('RPUSH', 'other', 'x');
    expect(pushed(waiter)).toBe('');
  });

  it('keeps databases apart', () => {
    waiter.client.db = 4;
    waiter.run('BLPOP', 'dbq', '0');

    h.run('RPUSH', 'dbq', 'wrong-db'); // harness client is on database 0
    expect(pushed(waiter)).toBe('');

    h.run('SELECT', '4');
    h.run('RPUSH', 'dbq', 'right-db');
    expect(pushed(waiter)).toBe('*2\r\n$3\r\ndbq\r\n$8\r\nright-db\r\n');
  });
});

describe('order', () => {
  it('serves waiters first come, first served', () => {
    const first = h.newClient();
    const second = h.newClient();
    const third = h.newClient();
    for (const client of [first, second, third]) client.run('BLPOP', 'fifo', '0');

    h.run('RPUSH', 'fifo', 'one');
    expect(pushed(first)).toContain('one');
    expect(pushed(second)).toBe('');
    expect(pushed(third)).toBe('');

    // Two elements feed the next two waiters, in the same order.
    h.run('RPUSH', 'fifo', 'two', 'three');
    expect(pushed(second)).toBe('*2\r\n$4\r\nfifo\r\n$3\r\ntwo\r\n');
    expect(pushed(third)).toBe('*2\r\n$4\r\nfifo\r\n$5\r\nthree\r\n');
    expect(h.run('LRANGE', 'fifo', '0', '-1')).toBe('*0\r\n');
  });

  it('is by arrival, not by the order the keys were named', () => {
    const first = h.newClient();
    const second = h.newClient();
    first.run('BLPOP', 'x', 'y', '0');
    second.run('BLPOP', 'y', 'x', '0');

    // `y` is `second`'s *first* key and `first`'s second, and `first` still wins.
    h.run('RPUSH', 'y', 'one');
    expect(pushed(first)).toContain('one');
    expect(pushed(second)).toBe('');

    // Being served on one key removes the waiter from the others.
    h.run('RPUSH', 'x', 'two');
    expect(pushed(second)).toBe('*2\r\n$1\r\nx\r\n$3\r\ntwo\r\n');
    expect(h.blocking.blockedCount).toBe(0);
  });
});

describe('timeouts', () => {
  it('answers a nil array when it expires', () => {
    vi.useFakeTimers();
    waiter.run('BLPOP', 'never', '0.3');
    expect(pushed(waiter)).toBe('');

    vi.advanceTimersByTime(299);
    expect(pushed(waiter)).toBe('');

    vi.advanceTimersByTime(2);
    expect(pushed(waiter)).toBe('*-1\r\n');
    expect(h.blocking.blockedCount).toBe(0);
  });

  it('does not fire after the waiter was served', () => {
    vi.useFakeTimers();
    waiter.run('BLPOP', 'q', '0.3');
    h.run('RPUSH', 'q', 'v');
    expect(pushed(waiter)).toContain('v');

    vi.advanceTimersByTime(1000);
    // A second reply would desynchronise the connection permanently.
    expect(pushed(waiter)).toBe('');
  });

  it('never fires for a timeout of zero', () => {
    vi.useFakeTimers();
    waiter.run('BLPOP', 'never', '0');
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(pushed(waiter)).toBe('');
    expect(h.blocking.blockedCount).toBe(1);
  });
});

describe('inside a transaction', () => {
  it('answers nil instead of blocking', () => {
    // There is nobody who could wake it: the transaction holds the server for its whole
    // duration, so blocking would be a deadlock. Verified against the reference.
    h.run('MULTI');
    expect(h.run('BLPOP', 'nothing', '0')).toBe('+QUEUED\r\n');
    expect(h.run('EXEC')).toBe('*1\r\n*-1\r\n');
    expect(h.blocking.blockedCount).toBe(0);
  });

  it('still pops normally when it can', () => {
    h.run('RPUSH', 'have', 'v');
    h.run('MULTI');
    h.run('BLPOP', 'have', '0');
    expect(h.run('EXEC')).toBe('*1\r\n*2\r\n$4\r\nhave\r\n$1\r\nv\r\n');
  });

  it('serves waiters only after the whole transaction, not between its commands', () => {
    // The assertion that pins the deferral down: the `LRANGE` *inside* the transaction
    // must see both elements, because the waiter has not taken one yet.
    waiter.run('BLPOP', 'tx', '0');

    h.run('MULTI');
    h.run('RPUSH', 'tx', 'first');
    h.run('RPUSH', 'tx', 'second');
    h.run('LRANGE', 'tx', '0', '-1');

    expect(h.run('EXEC')).toBe(
      '*3\r\n:1\r\n:2\r\n*2\r\n$5\r\nfirst\r\n$6\r\nsecond\r\n', //  ← both, mid-transaction
    );
    expect(pushed(waiter)).toBe('*2\r\n$2\r\ntx\r\n$5\r\nfirst\r\n');
    expect(h.run('LRANGE', 'tx', '0', '-1')).toBe('*1\r\n$6\r\nsecond\r\n');
  });

  it('leaves a waiter parked when the key is pushed and deleted in one transaction', () => {
    // The key was announced ready and was empty by the time anyone looked.
    waiter.run('BLPOP', 'gone', '0');

    h.run('MULTI');
    h.run('RPUSH', 'gone', 'x');
    h.run('DEL', 'gone');
    expect(h.run('EXEC')).toBe('*2\r\n:1\r\n:1\r\n');

    expect(pushed(waiter)).toBe('');
    expect(h.blocking.blockedCount).toBe(1);
  });
});

describe('subscriber mode', () => {
  it('refuses both blocking commands', () => {
    waiter.run('SUBSCRIBE', 'ch');
    for (const name of ['BLPOP', 'BRPOP']) {
      expect(waiter.runExpectingError(name, 'q', '0')).toBe(
        `ERR Can't execute '${name.toLowerCase()}': only (P)SUBSCRIBE / (P)UNSUBSCRIBE / PING / QUIT are allowed in this context`,
      );
    }
  });
});

describe('statistics', () => {
  it('counts what happened to each waiter', () => {
    vi.useFakeTimers();
    const served = h.newClient();
    const timedOut = h.newClient();
    const dropped = h.newClient();

    served.run('BLPOP', 'a', '0');
    timedOut.run('BLPOP', 'b', '0.1');
    dropped.run('BLPOP', 'c', '0');

    h.run('RPUSH', 'a', 'v');
    vi.advanceTimersByTime(200);
    h.blocking.releaseClient(dropped.client);

    expect(h.blocking.stats).toMatchObject({
      blocked: 0,
      served: 1,
      timedOut: 1,
      released: 1,
    });
  });
});
