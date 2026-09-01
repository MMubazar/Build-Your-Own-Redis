import { describe, it, expect, beforeEach } from 'vitest';
import { createCommandHarness } from '../../helpers/command-harness.js';

/**
 * Collection command semantics, asserted on exact wire bytes.
 *
 * Every expected reply was checked against a live reference Redis. The cases worth
 * reading are the ones where the obvious guess is wrong — noted inline.
 */

/** @type {ReturnType<typeof createCommandHarness>} */
let h;

beforeEach(() => {
  h = createCommandHarness();
});

const WRONGTYPE = 'WRONGTYPE Operation against a key holding the wrong kind of value';

describe('TYPE', () => {
  it('names every type, and none for a missing key', () => {
    h.run('SET', 'str', 'v');
    h.run('RPUSH', 'lst', 'a');
    h.run('SADD', 'st', 'a');
    h.run('HSET', 'hsh', 'f', 'v');
    h.run('ZADD', 'zst', '1', 'm');

    // A *simple string*, not a bulk — and `+none` rather than a nil for a miss.
    expect(h.run('TYPE', 'str')).toBe('+string\r\n');
    expect(h.run('TYPE', 'lst')).toBe('+list\r\n');
    expect(h.run('TYPE', 'st')).toBe('+set\r\n');
    expect(h.run('TYPE', 'hsh')).toBe('+hash\r\n');
    expect(h.run('TYPE', 'zst')).toBe('+zset\r\n');
    expect(h.run('TYPE', 'gone')).toBe('+none\r\n');
  });
});

describe('lists', () => {
  it('pushes so the last LPUSH argument ends up at the head', () => {
    expect(h.run('LPUSH', 'L', 'a')).toBe(':1\r\n');
    expect(h.run('LPUSH', 'L', 'b', 'c')).toBe(':3\r\n');
    expect(h.run('LRANGE', 'L', '0', '-1')).toBe('*3\r\n$1\r\nc\r\n$1\r\nb\r\n$1\r\na\r\n');
  });

  it('appends with RPUSH', () => {
    h.run('RPUSH', 'L', 'a', 'b');
    expect(h.run('LRANGE', 'L', '0', '-1')).toBe('*2\r\n$1\r\na\r\n$1\r\nb\r\n');
  });

  it('treats a missing key as an empty list for reads', () => {
    expect(h.run('LLEN', 'gone')).toBe(':0\r\n');
    expect(h.run('LRANGE', 'gone', '0', '-1')).toBe('*0\r\n');
    expect(h.run('LPOP', 'gone')).toBe('$-1\r\n');
    expect(h.run('RPOP', 'gone')).toBe('$-1\r\n');
    expect(h.run('LINDEX', 'gone', '0')).toBe('$-1\r\n');
    expect(h.run('LREM', 'gone', '0', 'a')).toBe(':0\r\n');
    expect(h.run('LINSERT', 'gone', 'BEFORE', 'a', 'b')).toBe(':0\r\n');
    // LTRIM is the odd one out: it answers +OK, not an integer or an error.
    expect(h.run('LTRIM', 'gone', '0', '1')).toBe('+OK\r\n');
  });

  it('deletes the key once the list becomes empty', () => {
    h.run('RPUSH', 'E', 'only');
    expect(h.run('LPOP', 'E')).toBe('$4\r\nonly\r\n');
    expect(h.run('EXISTS', 'E')).toBe(':0\r\n');
    expect(h.run('DBSIZE')).toBe(':0\r\n');
  });

  it('deletes the key when LTRIM leaves nothing', () => {
    h.run('RPUSH', 'T', '1', '2', '3');
    expect(h.run('LTRIM', 'T', '5', '10')).toBe('+OK\r\n');
    expect(h.run('EXISTS', 'T')).toBe(':0\r\n');
  });

  it('indexes and ranges with negatives', () => {
    h.run('RPUSH', 'L', 'a', 'b', 'c');
    expect(h.run('LINDEX', 'L', '-1')).toBe('$1\r\nc\r\n');
    expect(h.run('LINDEX', 'L', '99')).toBe('$-1\r\n');
    expect(h.run('LRANGE', 'L', '-2', '-1')).toBe('*2\r\n$1\r\nb\r\n$1\r\nc\r\n');
    expect(h.run('LRANGE', 'L', '-100', '100')).toBe('*3\r\n$1\r\na\r\n$1\r\nb\r\n$1\r\nc\r\n');
    expect(h.run('LRANGE', 'L', '2', '1')).toBe('*0\r\n');
  });

  it('raises LSET-specific errors', () => {
    // Two messages nothing else in Redis uses.
    expect(h.runExpectingError('LSET', 'gone', '0', 'x')).toBe('ERR no such key');

    h.run('RPUSH', 'L', 'a');
    expect(h.runExpectingError('LSET', 'L', '99', 'x')).toBe('ERR index out of range');
    expect(h.run('LSET', 'L', '0', 'z')).toBe('+OK\r\n');
    expect(h.run('LRANGE', 'L', '0', '-1')).toBe('*1\r\n$1\r\nz\r\n');
  });

  it('removes by count in both directions', () => {
    h.run('RPUSH', 'R', 'a', 'b', 'a', 'c', 'a');
    expect(h.run('LREM', 'R', '2', 'a')).toBe(':2\r\n');
    expect(h.run('LRANGE', 'R', '0', '-1')).toBe('*3\r\n$1\r\nb\r\n$1\r\nc\r\n$1\r\na\r\n');

    h.run('RPUSH', 'R2', 'a', 'b', 'a', 'c', 'a');
    expect(h.run('LREM', 'R2', '-2', 'a')).toBe(':2\r\n');
    expect(h.run('LRANGE', 'R2', '0', '-1')).toBe('*3\r\n$1\r\na\r\n$1\r\nb\r\n$1\r\nc\r\n');

    h.run('RPUSH', 'R3', 'a', 'b', 'a');
    expect(h.run('LREM', 'R3', '0', 'a')).toBe(':2\r\n');
  });

  it('inserts around a pivot, answering -1 when the pivot is absent', () => {
    h.run('RPUSH', 'I', 'a', 'c');
    expect(h.run('LINSERT', 'I', 'BEFORE', 'c', 'b')).toBe(':3\r\n');
    expect(h.run('LINSERT', 'I', 'AFTER', 'c', 'd')).toBe(':4\r\n');
    expect(h.run('LRANGE', 'I', '0', '-1')).toBe(
      '*4\r\n$1\r\na\r\n$1\r\nb\r\n$1\r\nc\r\n$1\r\nd\r\n',
    );
    expect(h.run('LINSERT', 'I', 'BEFORE', 'nope', 'x')).toBe(':-1\r\n');
    expect(h.runExpectingError('LINSERT', 'I', 'SIDEWAYS', 'a', 'b')).toBe('ERR syntax error');
  });

  it('rejects LPOP with a count, which is a Redis 6.2 addition', () => {
    h.run('RPUSH', 'L', 'a', 'b');
    expect(h.runExpectingError('LPOP', 'L', '2')).toBe(
      "ERR wrong number of arguments for 'lpop' command",
    );
  });

  it('raises WRONGTYPE on a string key', () => {
    h.run('SET', 'str', 'v');
    for (const argv of [
      ['LPUSH', 'str', 'x'],
      ['LRANGE', 'str', '0', '-1'],
      ['LLEN', 'str'],
      ['LPOP', 'str'],
      ['LSET', 'str', '0', 'x'],
      ['LTRIM', 'str', '0', '1'],
    ]) {
      expect(h.runExpectingError(...argv), argv.join(' ')).toBe(WRONGTYPE);
    }
  });
});

describe('sets', () => {
  it('adds and counts, reporting only new members', () => {
    expect(h.run('SADD', 'S', 'a')).toBe(':1\r\n');
    expect(h.run('SADD', 'S', 'a', 'b', 'c')).toBe(':2\r\n');
    expect(h.run('SCARD', 'S')).toBe(':3\r\n');
  });

  it('treats a missing key as empty', () => {
    expect(h.run('SCARD', 'gone')).toBe(':0\r\n');
    expect(h.run('SMEMBERS', 'gone')).toBe('*0\r\n');
    expect(h.run('SISMEMBER', 'gone', 'a')).toBe(':0\r\n');
    expect(h.run('SREM', 'gone', 'a')).toBe(':0\r\n');
  });

  it('changes reply type with the presence of a count', () => {
    // `SPOP key` is a bulk reply; `SPOP key count` is an array. Same for
    // SRANDMEMBER. The argument changes the *type*, not just the contents.
    expect(h.run('SPOP', 'gone')).toBe('$-1\r\n');
    expect(h.run('SPOP', 'gone', '2')).toBe('*0\r\n');
    expect(h.run('SRANDMEMBER', 'gone')).toBe('$-1\r\n');
    expect(h.run('SRANDMEMBER', 'gone', '3')).toBe('*0\r\n');
  });

  it('deletes the key once the set becomes empty', () => {
    h.run('SADD', 'E', 'only');
    expect(h.run('SREM', 'E', 'only')).toBe(':1\r\n');
    expect(h.run('EXISTS', 'E')).toBe(':0\r\n');
  });

  it('SPOP empties and deletes the key', () => {
    h.run('SADD', 'P', 'a', 'b');
    expect(h.run('SPOP', 'P', '10')).toMatch(/^\*2\r\n/);
    expect(h.run('EXISTS', 'P')).toBe(':0\r\n');
  });

  it('rejects a negative SPOP count but allows one for SRANDMEMBER', () => {
    h.run('SADD', 'S', 'a');
    expect(h.runExpectingError('SPOP', 'S', '-1')).toBe('ERR index out of range');

    // A negative SRANDMEMBER count means "with duplicates", and always returns
    // exactly |count| members — three copies of the only member here.
    expect(h.run('SRANDMEMBER', 'S', '-3')).toBe('*3\r\n$1\r\na\r\n$1\r\na\r\n$1\r\na\r\n');
  });

  it('never duplicates for a positive SRANDMEMBER count', () => {
    h.run('SADD', 'S', 'a');
    expect(h.run('SRANDMEMBER', 'S', '3')).toBe('*1\r\n$1\r\na\r\n');
    expect(h.run('SRANDMEMBER', 'S', '0')).toBe('*0\r\n');
  });

  it('computes union, intersection and difference', () => {
    h.run('SADD', 'A', 'a', 'b', 'c');
    h.run('SADD', 'B', 'b', 'c', 'd');

    expect(h.run('SUNION', 'A', 'B')).toBe('*4\r\n$1\r\na\r\n$1\r\nb\r\n$1\r\nc\r\n$1\r\nd\r\n');
    expect(h.run('SINTER', 'A', 'B')).toBe('*2\r\n$1\r\nb\r\n$1\r\nc\r\n');
    expect(h.run('SDIFF', 'A', 'B')).toBe('*1\r\n$1\r\na\r\n');
    expect(h.run('SDIFF', 'B', 'A')).toBe('*1\r\n$1\r\nd\r\n');
  });

  it('treats a missing key as an empty set in the algebra', () => {
    h.run('SADD', 'A', 'a', 'b');
    expect(h.run('SUNION', 'A', 'gone')).toBe('*2\r\n$1\r\na\r\n$1\r\nb\r\n');
    expect(h.run('SINTER', 'A', 'gone')).toBe('*0\r\n');
    expect(h.run('SDIFF', 'A', 'gone')).toBe('*2\r\n$1\r\na\r\n$1\r\nb\r\n');
    expect(h.run('SINTER', 'gone', 'A')).toBe('*0\r\n');
  });

  it('still raises WRONGTYPE when any key in the algebra is the wrong type', () => {
    h.run('SADD', 'A', 'a');
    h.run('SET', 'str', 'v');
    expect(h.runExpectingError('SUNION', 'A', 'str')).toBe(WRONGTYPE);
    expect(h.runExpectingError('SADD', 'str', 'x')).toBe(WRONGTYPE);
  });

  it('is binary safe in members', () => {
    const member = Buffer.from([0x00, 0xff, 0x80]);
    h.run('SADD', 'B', member);
    expect(h.run('SISMEMBER', 'B', member)).toBe(':1\r\n');
    // Built from bytes rather than written as a literal: a NUL or high byte in
    // source is exactly the kind of thing that makes an "expected" string wrong.
    const expected = Buffer.concat([
      Buffer.from('*1\r\n$3\r\n', 'latin1'),
      member,
      Buffer.from('\r\n', 'latin1'),
    ]).toString('latin1');
    expect(h.run('SMEMBERS', 'B')).toBe(expected);
  });
});

describe('hashes', () => {
  it('sets fields and counts only new ones', () => {
    expect(h.run('HSET', 'H', 'f1', 'v1')).toBe(':1\r\n');
    expect(h.run('HSET', 'H', 'f1', 'v1b', 'f2', 'v2')).toBe(':1\r\n');
    expect(h.run('HLEN', 'H')).toBe(':2\r\n');
    expect(h.run('HGET', 'H', 'f1')).toBe('$3\r\nv1b\r\n');
  });

  it('treats a missing key and a missing field alike for reads', () => {
    expect(h.run('HGET', 'gone', 'f')).toBe('$-1\r\n');
    h.run('HSET', 'H', 'f', 'v');
    expect(h.run('HGET', 'H', 'nope')).toBe('$-1\r\n');
    expect(h.run('HEXISTS', 'H', 'nope')).toBe(':0\r\n');
    expect(h.run('HGETALL', 'gone')).toBe('*0\r\n');
    expect(h.run('HKEYS', 'gone')).toBe('*0\r\n');
    expect(h.run('HLEN', 'gone')).toBe(':0\r\n');
    expect(h.run('HDEL', 'gone', 'f')).toBe(':0\r\n');
  });

  it('flattens HGETALL into field/value pairs, since RESP2 has no map', () => {
    h.run('HSET', 'H', 'f1', 'v1', 'f2', 'v2');
    expect(h.run('HGETALL', 'H')).toBe('*4\r\n$2\r\nf1\r\n$2\r\nv1\r\n$2\r\nf2\r\n$2\r\nv2\r\n');
    expect(h.run('HKEYS', 'H')).toBe('*2\r\n$2\r\nf1\r\n$2\r\nf2\r\n');
    expect(h.run('HVALS', 'H')).toBe('*2\r\n$2\r\nv1\r\n$2\r\nv2\r\n');
  });

  it('deletes the key once the hash becomes empty', () => {
    h.run('HSET', 'E', 'f', 'v');
    expect(h.run('HDEL', 'E', 'f')).toBe(':1\r\n');
    expect(h.run('EXISTS', 'E')).toBe(':0\r\n');
  });

  it('uses the quoted arity form for an odd field/value list', () => {
    // MSET uses `for MSET`; HSET uses `for 'hset' command`. Both verified.
    expect(h.runExpectingError('HSET', 'H', 'f', 'v', 'f2')).toBe(
      "ERR wrong number of arguments for 'hset' command",
    );
  });

  it('increments integer fields with hash-specific errors', () => {
    expect(h.run('HINCRBY', 'HI', 'n', '5')).toBe(':5\r\n');
    expect(h.run('HINCRBY', 'HI', 'n', '-2')).toBe(':3\r\n');
    expect(h.run('HGET', 'HI', 'n')).toBe('$1\r\n3\r\n');

    h.run('HSET', 'HI', 's', 'abc');
    // Its own message, not `value is not an integer or out of range`.
    expect(h.runExpectingError('HINCRBY', 'HI', 's', '1')).toBe('ERR hash value is not an integer');
    // …but a bad *increment argument* uses the ordinary message.
    expect(h.runExpectingError('HINCRBY', 'HI', 'n', 'bad')).toBe(
      'ERR value is not an integer or out of range',
    );
  });

  it('detects 64-bit overflow on a hash field', () => {
    h.run('HSET', 'H', 'ovf', '9223372036854775807');
    expect(h.runExpectingError('HINCRBY', 'H', 'ovf', '1')).toBe(
      'ERR increment or decrement would overflow',
    );
  });

  it('increments float fields, trimming trailing zeros', () => {
    expect(h.run('HINCRBYFLOAT', 'HF', 'f', '1.5')).toBe('$3\r\n1.5\r\n');
    expect(h.run('HINCRBYFLOAT', 'HF', 'f', '1.5')).toBe('$1\r\n3\r\n');

    h.run('HSET', 'HF', 's', 'abc');
    expect(h.runExpectingError('HINCRBYFLOAT', 'HF', 's', '1')).toBe(
      'ERR hash value is not a float',
    );
  });

  it('raises WRONGTYPE on a string key', () => {
    h.run('SET', 'str', 'v');
    expect(h.runExpectingError('HSET', 'str', 'f', 'v')).toBe(WRONGTYPE);
    expect(h.runExpectingError('HGET', 'str', 'f')).toBe(WRONGTYPE);
    expect(h.runExpectingError('HGETALL', 'str')).toBe(WRONGTYPE);
  });
});

describe('sorted sets', () => {
  it('adds members and reports only new ones', () => {
    expect(h.run('ZADD', 'Z', '1', 'a')).toBe(':1\r\n');
    expect(h.run('ZADD', 'Z', '2', 'b', '3', 'c')).toBe(':2\r\n');
    // Re-scoring an existing member answers 0, not 1.
    expect(h.run('ZADD', 'Z', '9', 'a')).toBe(':0\r\n');
    expect(h.run('ZCARD', 'Z')).toBe(':3\r\n');
  });

  it('orders by score, then by member bytes', () => {
    h.run('ZADD', 'T', '1', 'bbb', '1', 'aaa', '1', 'a10', '1', 'a2');
    // Byte order, so `a10` < `a2` because '1' < '2'. Verified.
    expect(h.run('ZRANGE', 'T', '0', '-1')).toBe(
      '*4\r\n$3\r\na10\r\n$2\r\na2\r\n$3\r\naaa\r\n$3\r\nbbb\r\n',
    );
  });

  it('returns scores as bulk strings in %.17g form', () => {
    h.run('ZADD', 'S', '1.5', 'a', '1.0', 'b', 'inf', 'c', '-inf', 'd', '1e3', 'e', '0.1', 'f');

    expect(h.run('ZSCORE', 'S', 'a')).toBe('$3\r\n1.5\r\n');
    expect(h.run('ZSCORE', 'S', 'b')).toBe('$1\r\n1\r\n');
    expect(h.run('ZSCORE', 'S', 'c')).toBe('$3\r\ninf\r\n');
    expect(h.run('ZSCORE', 'S', 'd')).toBe('$4\r\n-inf\r\n');
    expect(h.run('ZSCORE', 'S', 'e')).toBe('$4\r\n1000\r\n');
    // Not "0.1": ZSCORE uses %.17g, not the shortest round-trip.
    expect(h.run('ZSCORE', 'S', 'f')).toBe('$19\r\n0.10000000000000001\r\n');
  });

  it('answers nil for an absent member or key', () => {
    expect(h.run('ZSCORE', 'gone', 'a')).toBe('$-1\r\n');
    expect(h.run('ZRANK', 'gone', 'a')).toBe('$-1\r\n');
    h.run('ZADD', 'Z', '1', 'a');
    expect(h.run('ZSCORE', 'Z', 'nope')).toBe('$-1\r\n');
    // A null bulk, not -1 and not an error.
    expect(h.run('ZRANK', 'Z', 'nope')).toBe('$-1\r\n');
    expect(h.run('ZCARD', 'gone')).toBe(':0\r\n');
    expect(h.run('ZRANGE', 'gone', '0', '-1')).toBe('*0\r\n');
    expect(h.run('ZCOUNT', 'gone', '-inf', '+inf')).toBe(':0\r\n');
    expect(h.run('ZREM', 'gone', 'a')).toBe(':0\r\n');
  });

  it('ranks in both directions', () => {
    h.run('ZADD', 'Z', '1', 'a', '2', 'b', '3', 'c');
    expect(h.run('ZRANK', 'Z', 'a')).toBe(':0\r\n');
    expect(h.run('ZRANK', 'Z', 'c')).toBe(':2\r\n');
    expect(h.run('ZREVRANK', 'Z', 'a')).toBe(':2\r\n');
    expect(h.run('ZREVRANK', 'Z', 'c')).toBe(':0\r\n');
  });

  it('ranges with WITHSCORES and in reverse', () => {
    h.run('ZADD', 'Z', '1', 'a', '2', 'b');
    expect(h.run('ZRANGE', 'Z', '0', '-1', 'WITHSCORES')).toBe(
      '*4\r\n$1\r\na\r\n$1\r\n1\r\n$1\r\nb\r\n$1\r\n2\r\n',
    );
    expect(h.run('ZREVRANGE', 'Z', '0', '-1')).toBe('*2\r\n$1\r\nb\r\n$1\r\na\r\n');
    expect(h.run('ZREVRANGE', 'Z', '0', '-1', 'WITHSCORES')).toBe(
      '*4\r\n$1\r\nb\r\n$1\r\n2\r\n$1\r\na\r\n$1\r\n1\r\n',
    );
    expect(h.runExpectingError('ZRANGE', 'Z', '0', '-1', 'BOGUS')).toBe('ERR syntax error');
  });

  it('counts score ranges with exclusive bounds', () => {
    h.run('ZADD', 'Z', '1', 'a', '2', 'b', '3', 'c', '9', 'd');
    expect(h.run('ZCOUNT', 'Z', '-inf', '+inf')).toBe(':4\r\n');
    expect(h.run('ZCOUNT', 'Z', '2', '3')).toBe(':2\r\n');
    expect(h.run('ZCOUNT', 'Z', '(2', '3')).toBe(':1\r\n');
    expect(h.run('ZCOUNT', 'Z', '(2', '(9')).toBe(':1\r\n');
    // Score bounds have their own error message.
    expect(h.runExpectingError('ZCOUNT', 'Z', 'bad', '3')).toBe('ERR min or max is not a float');
    expect(h.runExpectingError('ZCOUNT', 'Z', '2', 'bad')).toBe('ERR min or max is not a float');
  });

  it('deletes the key once the sorted set becomes empty', () => {
    h.run('ZADD', 'E', '1', 'm');
    expect(h.run('ZREM', 'E', 'm')).toBe(':1\r\n');
    expect(h.run('EXISTS', 'E')).toBe(':0\r\n');
  });

  it('validates every score before writing anything', () => {
    // A bad score late in the argument list must not leave a half-applied command.
    expect(h.runExpectingError('ZADD', 'Z', '1', 'a', 'nan', 'b')).toBe(
      'ERR value is not a valid float',
    );
    expect(h.run('EXISTS', 'Z')).toBe(':0\r\n');
  });

  it('rejects an odd score/member list as a syntax error, not an arity error', () => {
    expect(h.runExpectingError('ZADD', 'Z', '1', 'a', '2')).toBe('ERR syntax error');
    expect(h.runExpectingError('ZADD', 'Z', '1')).toBe(
      "ERR wrong number of arguments for 'zadd' command",
    );
  });

  it('accepts the same float spellings the reference does', () => {
    expect(h.run('ZADD', 'Z', '.5', 'a')).toBe(':1\r\n');
    expect(h.run('ZADD', 'Z', '5.', 'b')).toBe(':1\r\n');
    // strtod parses hexadecimal, so this really is 16.
    expect(h.run('ZADD', 'Z', '0x10', 'c')).toBe(':1\r\n');
    expect(h.run('ZSCORE', 'Z', 'c')).toBe('$2\r\n16\r\n');
    expect(h.runExpectingError('ZADD', 'Z', ' 1', 'd')).toBe('ERR value is not a valid float');
  });

  it('raises WRONGTYPE on a string key', () => {
    h.run('SET', 'str', 'v');
    for (const argv of [
      ['ZADD', 'str', '1', 'a'],
      ['ZRANGE', 'str', '0', '-1'],
      ['ZCARD', 'str'],
      ['ZSCORE', 'str', 'a'],
      ['ZCOUNT', 'str', '-inf', '+inf'],
    ]) {
      expect(h.runExpectingError(...argv), argv.join(' ')).toBe(WRONGTYPE);
    }
  });

  it('keeps ranks correct across many mutations', () => {
    for (let i = 0; i < 500; i += 1) h.run('ZADD', 'Big', String(i), `m${i}`);
    expect(h.run('ZCARD', 'Big')).toBe(':500\r\n');
    expect(h.run('ZRANK', 'Big', 'm250')).toBe(':250\r\n');

    for (let i = 0; i < 250; i += 1) h.run('ZREM', 'Big', `m${i}`);
    expect(h.run('ZRANK', 'Big', 'm250')).toBe(':0\r\n');
    expect(h.run('ZRANK', 'Big', 'm499')).toBe(':249\r\n');
  });
});

describe('cross-type behaviour', () => {
  it('lets SET overwrite any type', () => {
    h.run('RPUSH', 'L', 'a');
    expect(h.run('SET', 'L', 'now-a-string')).toBe('+OK\r\n');
    expect(h.run('TYPE', 'L')).toBe('+string\r\n');
  });

  it('lets DEL remove any type', () => {
    h.run('RPUSH', 'L', 'a');
    h.run('SADD', 'S', 'a');
    h.run('HSET', 'H', 'f', 'v');
    h.run('ZADD', 'Z', '1', 'm');
    expect(h.run('DEL', 'L', 'S', 'H', 'Z')).toBe(':4\r\n');
    expect(h.run('DBSIZE')).toBe(':0\r\n');
  });

  it('lets SETNX report 0 on a wrong-typed key rather than raising', () => {
    // SETNX only asks whether the key exists, so no type check applies.
    h.run('RPUSH', 'L', 'a');
    expect(h.run('SETNX', 'L', 'v')).toBe(':0\r\n');
  });

  it('makes MGET report a wrong-typed key as nil rather than failing', () => {
    h.run('SET', 'a', '1');
    h.run('RPUSH', 'L', 'x');
    expect(h.run('MGET', 'a', 'L')).toBe('*2\r\n$1\r\n1\r\n$-1\r\n');
  });
});

describe('keyspace events for collections', () => {
  it('emits created, updated and deleted exactly once per mutation', () => {
    h.run('RPUSH', 'L', 'a');
    h.run('RPUSH', 'L', 'b');
    h.run('LPOP', 'L');
    h.run('LPOP', 'L');

    expect(h.keyEvents.map(([event]) => event)).toEqual([
      'key.created',
      'key.updated',
      'key.updated',
      'key.deleted',
    ]);
  });

  it('emits deleted when a collection empties through any type', () => {
    for (const [create, empty] of [
      [
        ['SADD', 'S', 'x'],
        ['SREM', 'S', 'x'],
      ],
      [
        ['HSET', 'H', 'f', 'v'],
        ['HDEL', 'H', 'f'],
      ],
      [
        ['ZADD', 'Z', '1', 'm'],
        ['ZREM', 'Z', 'm'],
      ],
    ]) {
      h.keyEvents.length = 0;
      h.run(...create);
      h.run(...empty);
      expect(
        h.keyEvents.map(([event]) => event),
        create[0],
      ).toEqual(['key.created', 'key.deleted']);
    }
  });
});
