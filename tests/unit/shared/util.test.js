import { describe, it, expect } from 'vitest';
import {
  SystemClock,
  ManualClock,
  createIdGenerator,
  randomHexId,
  createDeferred,
  sleep,
  waitFor,
  parseByteSize,
  formatBytes,
  parseRedisInteger,
  invariant,
  unreachable,
} from '@myredis/shared/util';
import { NotAnIntegerError, InternalError } from '@myredis/shared/errors';

describe('SystemClock', () => {
  it('reports wall-clock milliseconds', () => {
    const clock = new SystemClock();
    expect(Math.abs(clock.now() - Date.now())).toBeLessThan(50);
  });

  it('advances monotonically even across repeated reads', () => {
    const clock = new SystemClock();
    const first = clock.monotonic();
    for (let i = 0; i < 10_000; i += 1) Math.sqrt(i);
    expect(clock.monotonic()).toBeGreaterThanOrEqual(first);
  });

  it('exposes nanosecond precision for latency measurement', () => {
    const clock = new SystemClock();
    expect(typeof clock.monotonicNs()).toBe('bigint');
    expect(clock.monotonicNs()).toBeGreaterThan(0n);
  });
});

describe('ManualClock', () => {
  it('advances both clocks together', () => {
    const clock = new ManualClock(1000);
    clock.advance(50);
    expect(clock.now()).toBe(1050);
    expect(clock.monotonic()).toBe(50);
  });

  it('models an NTP correction: wall time jumps, monotonic time does not', () => {
    const clock = new ManualClock(1000);
    clock.advance(10).jumpWallClock(-5000);

    expect(clock.now()).toBe(-3990);
    // This is exactly why uptime and latency must never use wall time.
    expect(clock.monotonic()).toBe(10);
  });
});

describe('createIdGenerator', () => {
  it('issues strictly increasing ids starting at 1, like Redis CLIENT ID', () => {
    const nextId = createIdGenerator();
    expect([nextId(), nextId(), nextId()]).toEqual([1, 2, 3]);
  });

  it('honours a custom start', () => {
    expect(createIdGenerator(100)()).toBe(100);
  });

  it('never repeats an id across many calls', () => {
    const nextId = createIdGenerator();
    const seen = new Set();
    for (let i = 0; i < 1000; i += 1) seen.add(nextId());
    expect(seen.size).toBe(1000);
  });
});

describe('randomHexId', () => {
  it('produces 40 hex characters by default, matching the Redis run_id shape', () => {
    expect(randomHexId()).toMatch(/^[0-9a-f]{40}$/);
  });

  it('does not repeat', () => {
    expect(randomHexId()).not.toBe(randomHexId());
  });
});

describe('createDeferred', () => {
  it('settles from the outside', async () => {
    const deferred = createDeferred();
    deferred.resolve('value');
    await expect(deferred.promise).resolves.toBe('value');
    expect(deferred.settled).toBe(true);
  });

  it('ignores a second settle, so a resolved BLPOP cannot be resolved twice', async () => {
    const deferred = createDeferred();
    deferred.resolve('first');
    deferred.resolve('second');
    deferred.reject(new Error('too late'));
    await expect(deferred.promise).resolves.toBe('first');
  });

  it('rejects', async () => {
    const deferred = createDeferred();
    deferred.reject(new Error('timeout'));
    await expect(deferred.promise).rejects.toThrow('timeout');
  });
});

describe('sleep and waitFor', () => {
  it('sleeps for at least the requested duration', async () => {
    const started = Date.now();
    await sleep(30);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });

  it('resolves once the predicate becomes true', async () => {
    let flag = false;
    setTimeout(() => {
      flag = true;
    }, 20);
    await expect(waitFor(() => flag, { timeoutMs: 500 })).resolves.toBeUndefined();
  });

  it('rejects with the supplied message on timeout', async () => {
    await expect(
      waitFor(() => false, { timeoutMs: 40, message: 'never happened' }),
    ).rejects.toThrow(/never happened/);
  });
});

describe('parseByteSize', () => {
  it('distinguishes decimal from binary units, as Redis does', () => {
    expect(parseByteSize('1k')).toBe(1000);
    expect(parseByteSize('1kb')).toBe(1024);
    expect(parseByteSize('1m')).toBe(1_000_000);
    expect(parseByteSize('1mb')).toBe(1_048_576);
    expect(parseByteSize('1g')).toBe(1_000_000_000);
    expect(parseByteSize('1gb')).toBe(1_073_741_824);
  });

  it('accepts a bare byte count, whitespace and mixed case', () => {
    expect(parseByteSize('2048')).toBe(2048);
    expect(parseByteSize('  256 MB ')).toBe(268_435_456);
    expect(parseByteSize('1.5kb')).toBe(1536);
  });

  it('accepts a number and floors it', () => {
    expect(parseByteSize(4096)).toBe(4096);
    expect(parseByteSize(4096.9)).toBe(4096);
  });

  it('rejects nonsense rather than silently yielding NaN', () => {
    for (const bad of ['', 'abc', '10tb', '-5', '1..2', Number.NaN, -1, Infinity]) {
      expect(() => parseByteSize(bad)).toThrow(TypeError);
    }
  });
});

describe('formatBytes', () => {
  it('matches the used_memory_human style of INFO memory', () => {
    expect(formatBytes(512)).toBe('512B');
    expect(formatBytes(2_001_408)).toBe('1.91M');
    expect(formatBytes(1024)).toBe('1.00K');
    expect(formatBytes(1_073_741_824)).toBe('1.00G');
  });

  it('reports unknown rather than NaN', () => {
    expect(formatBytes(Number.NaN)).toBe('unknown');
  });
});

describe('parseRedisInteger', () => {
  it('accepts plain integers including negatives and zero', () => {
    expect(parseRedisInteger('42')).toBe(42);
    expect(parseRedisInteger('-42')).toBe(-42);
    expect(parseRedisInteger('0')).toBe(0);
  });

  it('rejects everything Redis rejects', () => {
    // Notably `+5`, exponents and whitespace are all invalid to Redis, even though
    // JavaScript's Number() would happily accept them.
    for (const bad of ['4.2', '+5', '1e3', ' 7', '7 ', '', 'abc', '0x10', '9'.repeat(25)]) {
      expect(() => parseRedisInteger(bad)).toThrow(NotAnIntegerError);
    }
  });

  it('produces the reference error message', () => {
    expect(() => parseRedisInteger('x')).toThrow('ERR value is not an integer or out of range');
  });
});

describe('invariant', () => {
  it('passes silently when the condition holds', () => {
    expect(() => invariant(true, 'fine')).not.toThrow();
  });

  it('throws a non-operational InternalError carrying context', () => {
    try {
      invariant(false, 'db must exist', { db: 99 });
      expect.unreachable('invariant should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(InternalError);
      expect(err.operational).toBe(false);
      expect(err.detail).toBe('invariant violated: db must exist');
      expect(err.context).toEqual({ db: 99 });
    }
  });

  it('unreachable always throws and names the offending value', () => {
    expect(() => unreachable('sorted-set', 'type')).toThrow(/unreachable type: sorted-set/);
  });
});
