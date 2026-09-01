import { describe, it, expect, beforeEach } from 'vitest';
import { createCommandHarness } from '../../helpers/command-harness.js';
import { computeDeadlineMs } from '@myredis/commands';

/**
 * TTL command semantics on exact wire bytes.
 *
 * Time is a `ManualClock`, so every expiry assertion is deterministic rather than a
 * `setTimeout` race — which is the whole reason the clock is injected.
 */

/** @type {ReturnType<typeof createCommandHarness>} */
let h;

beforeEach(() => {
  h = createCommandHarness();
});

describe('TTL and PTTL sentinels', () => {
  it('answers -2 for a missing key and -1 for one with no expiry', () => {
    expect(h.run('TTL', 'gone')).toBe(':-2\r\n');
    expect(h.run('PTTL', 'gone')).toBe(':-2\r\n');

    h.run('SET', 'k', 'v');
    expect(h.run('TTL', 'k')).toBe(':-1\r\n');
    expect(h.run('PTTL', 'k')).toBe(':-1\r\n');
  });

  it('reports the remaining lifetime in the right unit', () => {
    h.run('SET', 'k', 'v');
    h.run('EXPIRE', 'k', '100');

    expect(h.run('TTL', 'k')).toBe(':100\r\n');
    expect(h.run('PTTL', 'k')).toBe(':100000\r\n');

    h.clock.advance(40_000);
    expect(h.run('TTL', 'k')).toBe(':60\r\n');
    expect(h.run('PTTL', 'k')).toBe(':60000\r\n');
  });

  it('rounds TTL to the nearest second, not down', () => {
    // Verified: 1400ms remaining answers 1, 1600ms answers 2. That is C's
    // `(ms + 500) / 1000`, and truncation would answer 1 for both.
    for (const [ms, seconds] of [
      [1400, 1],
      [1500, 2],
      [1600, 2],
      [499, 0],
      [500, 1],
      [2499, 2],
      [2500, 3],
    ]) {
      const fresh = createCommandHarness();
      fresh.run('SET', 'k', 'v');
      fresh.run('PEXPIRE', 'k', String(ms));
      expect(fresh.run('TTL', 'k'), `${ms}ms`).toBe(`:${seconds}\r\n`);
    }
  });

  it('has exact arity 2', () => {
    expect(h.runExpectingError('TTL')).toBe("ERR wrong number of arguments for 'ttl' command");
    expect(h.runExpectingError('PTTL', 'a', 'b')).toBe(
      "ERR wrong number of arguments for 'pttl' command",
    );
  });
});

describe('EXPIRE and PEXPIRE', () => {
  it('returns 1 when the key exists and 0 when it does not', () => {
    h.run('SET', 'k', 'v');
    expect(h.run('EXPIRE', 'k', '100')).toBe(':1\r\n');
    expect(h.run('EXPIRE', 'gone', '100')).toBe(':0\r\n');
  });

  it('deletes the key immediately for a zero or negative timeout', () => {
    // Still answers 1 — the command succeeded, the key is simply gone.
    for (const [command, amount] of [
      ['EXPIRE', '0'],
      ['EXPIRE', '-1'],
      ['PEXPIRE', '-1'],
      ['PEXPIRE', '0'],
    ]) {
      const fresh = createCommandHarness();
      fresh.run('SET', 'k', 'v');
      expect(fresh.run(command, 'k', amount)).toBe(':1\r\n');
      expect(fresh.run('EXISTS', 'k')).toBe(':0\r\n');
    }
  });

  it('hides the key once the deadline passes', () => {
    h.run('SET', 'k', 'v');
    h.run('PEXPIRE', 'k', '1000');

    h.clock.advance(999);
    expect(h.run('GET', 'k')).toBe('$1\r\nv\r\n');

    h.clock.advance(1);
    expect(h.run('GET', 'k')).toBe('$-1\r\n');
    expect(h.run('TTL', 'k')).toBe(':-2\r\n');
  });

  it('replaces an existing expiry', () => {
    h.run('SET', 'k', 'v');
    h.run('EXPIRE', 'k', '100');
    h.run('EXPIRE', 'k', '10');

    expect(h.run('TTL', 'k')).toBe(':10\r\n');
  });

  it('rejects a non-integer timeout', () => {
    h.run('SET', 'k', 'v');
    for (const bad of ['abc', '1.5', '', '+3', '99999999999999999999']) {
      expect(h.runExpectingError('EXPIRE', 'k', bad), bad).toBe(
        'ERR value is not an integer or out of range',
      );
    }
  });

  it('has exact arity 3, so the Redis 7 options are refused', () => {
    h.run('SET', 'k', 'v');
    expect(h.runExpectingError('EXPIRE', 'k')).toBe(
      "ERR wrong number of arguments for 'expire' command",
    );
    expect(h.runExpectingError('EXPIRE', 'k', '1', 'NX')).toBe(
      "ERR wrong number of arguments for 'expire' command",
    );
  });

  it('reproduces the reference int64 overflow by deleting the key', () => {
    // `when *= 1000` wraps negative in Redis 6.0, so the deadline lands in the past
    // and the key is dropped. Faithfully reproduced, not "fixed" — see the note on
    // `computeDeadlineMs`.
    for (const [command, amount] of [
      ['EXPIRE', '9999999999999999'],
      ['EXPIRE', '9223372036854775807'],
      ['PEXPIRE', '9223372036854775807'],
    ]) {
      const fresh = createCommandHarness();
      fresh.run('SET', 'k', 'v');
      expect(fresh.run(command, 'k', amount), `${command} ${amount}`).toBe(':1\r\n');
      expect(fresh.run('EXISTS', 'k')).toBe(':0\r\n');
    }
  });

  it('accepts a large timeout that does not overflow', () => {
    h.run('SET', 'k', 'v');
    expect(h.run('EXPIRE', 'k', '999999999')).toBe(':1\r\n');
    expect(h.run('TTL', 'k')).toBe(':999999999\r\n');
  });
});

describe('EXPIREAT and PEXPIREAT', () => {
  it('sets an absolute deadline', () => {
    h.run('SET', 'k', 'v');
    const atSeconds = Math.floor(h.clock.now() / 1000) + 100;
    expect(h.run('EXPIREAT', 'k', String(atSeconds))).toBe(':1\r\n');
    expect(h.run('TTL', 'k')).toBe(':100\r\n');
  });

  it('accepts milliseconds', () => {
    h.run('SET', 'k', 'v');
    expect(h.run('PEXPIREAT', 'k', String(h.clock.now() + 5000))).toBe(':1\r\n');
    expect(h.run('PTTL', 'k')).toBe(':5000\r\n');
  });

  it('deletes the key when the deadline is already past', () => {
    for (const [command, at] of [
      ['EXPIREAT', '0'],
      ['PEXPIREAT', '1'],
    ]) {
      const fresh = createCommandHarness();
      fresh.run('SET', 'k', 'v');
      expect(fresh.run(command, 'k', at)).toBe(':1\r\n');
      expect(fresh.run('EXISTS', 'k')).toBe(':0\r\n');
    }
  });

  it('returns 0 for a missing key', () => {
    expect(h.run('EXPIREAT', 'gone', '99999999999')).toBe(':0\r\n');
  });
});

describe('PERSIST', () => {
  it('returns 1 only when there was an expiry to remove', () => {
    h.run('SET', 'k', 'v');
    expect(h.run('PERSIST', 'k')).toBe(':0\r\n');

    h.run('EXPIRE', 'k', '100');
    expect(h.run('PERSIST', 'k')).toBe(':1\r\n');
    expect(h.run('TTL', 'k')).toBe(':-1\r\n');
    expect(h.run('PERSIST', 'k')).toBe(':0\r\n');
    expect(h.run('PERSIST', 'gone')).toBe(':0\r\n');
  });

  it('keeps the key alive past its former deadline', () => {
    h.run('SET', 'k', 'v');
    h.run('PEXPIRE', 'k', '100');
    h.run('PERSIST', 'k');

    h.clock.advance(10_000);
    expect(h.run('GET', 'k')).toBe('$1\r\nv\r\n');
  });
});

describe('which commands preserve a TTL', () => {
  const withTtl = (...argv) => {
    h.run('SET', 'k', 'a');
    h.run('EXPIRE', 'k', '100');
    h.run(...argv);
    return h.run('TTL', 'k');
  };

  it('keeps the TTL for APPEND, INCR and collection mutations', () => {
    // All verified against the reference.
    expect(withTtl('APPEND', 'k', 'b')).toBe(':100\r\n');

    h = createCommandHarness();
    h.run('SET', 'k', '1');
    h.run('EXPIRE', 'k', '100');
    h.run('INCR', 'k');
    expect(h.run('TTL', 'k')).toBe(':100\r\n');

    h = createCommandHarness();
    h.run('RPUSH', 'L', 'a');
    h.run('EXPIRE', 'L', '100');
    h.run('RPUSH', 'L', 'b');
    expect(h.run('TTL', 'L')).toBe(':100\r\n');

    h = createCommandHarness();
    h.run('SADD', 'S', 'a');
    h.run('EXPIRE', 'S', '100');
    h.run('SADD', 'S', 'b');
    expect(h.run('TTL', 'S')).toBe(':100\r\n');
  });

  it('clears the TTL for SET and GETSET', () => {
    expect(withTtl('SET', 'k', 'new')).toBe(':-1\r\n');

    h = createCommandHarness();
    h.run('SET', 'k', 'a');
    h.run('EXPIRE', 'k', '100');
    h.run('GETSET', 'k', 'b');
    expect(h.run('TTL', 'k')).toBe(':-1\r\n');
  });

  it('keeps the TTL for SET with KEEPTTL', () => {
    expect(withTtl('SET', 'k', 'new', 'KEEPTTL')).toBe(':100\r\n');
  });

  it('drops the TTL when a collection empties and its key goes', () => {
    h.run('RPUSH', 'L', 'only');
    h.run('EXPIRE', 'L', '100');
    h.run('LPOP', 'L');

    expect(h.run('EXISTS', 'L')).toBe(':0\r\n');
    expect(h.run('TTL', 'L')).toBe(':-2\r\n');

    // The old index entry must not resurrect anything when a new key reuses the name.
    h.run('RPUSH', 'L', 'fresh');
    h.clock.advance(200_000);
    expect(h.run('LRANGE', 'L', '0', '-1')).toBe('*1\r\n$5\r\nfresh\r\n');
  });
});

describe('expiry across databases', () => {
  it('keeps TTLs independent per database', () => {
    h.run('SET', 'k', 'zero');
    h.run('PEXPIRE', 'k', '100');

    h.run('SELECT', '3');
    h.run('SET', 'k', 'three');
    expect(h.run('TTL', 'k')).toBe(':-1\r\n');

    h.clock.advance(200);
    expect(h.run('GET', 'k')).toBe('$5\r\nthree\r\n');

    h.run('SELECT', '0');
    expect(h.run('GET', 'k')).toBe('$-1\r\n');
  });
});

describe('keyspace events', () => {
  it('emits key.expired when a lazy read collects the key', () => {
    h.run('SET', 'k', 'v');
    h.run('PEXPIRE', 'k', '10');
    h.clock.advance(50);
    h.keyEvents.length = 0;

    h.run('GET', 'k');
    expect(h.keyEvents.map(([event]) => event)).toEqual(['key.expired']);
  });

  it('emits key.deleted, not key.expired, for an immediate EXPIRE 0', () => {
    // The key is deleted by the command, not collected by expiry, so the event has
    // to reflect what actually happened.
    h.run('SET', 'k', 'v');
    h.keyEvents.length = 0;

    h.run('EXPIRE', 'k', '0');
    expect(h.keyEvents.map(([event]) => event)).toEqual(['key.deleted']);
  });
});

describe('computeDeadlineMs', () => {
  it('scales seconds and adds the base', () => {
    expect(computeDeadlineMs(100n, true, 1000)).toBe(101_000n);
    expect(computeDeadlineMs(100n, false, 1000)).toBe(1100n);
    expect(computeDeadlineMs(100n, true, 0)).toBe(100_000n);
  });

  it('wraps at int64, exactly as the C multiplication does', () => {
    // 9999999999999999 * 1000 exceeds 2^63-1 and comes back negative, which is what
    // makes the reference delete the key.
    expect(computeDeadlineMs(9_999_999_999_999_999n, true, 0)).toBeLessThan(0n);
    expect(computeDeadlineMs(2n ** 62n, true, 0)).toBeLessThan(2n ** 63n);
  });

  it('leaves a value that does not overflow alone', () => {
    expect(computeDeadlineMs(999_999_999n, true, 0)).toBe(999_999_999_000n);
  });
});
