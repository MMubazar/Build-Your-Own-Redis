import { describe, it, expect, beforeEach } from 'vitest';
import { createCommandHarness } from '../../helpers/command-harness.js';

/**
 * `SCAN`, `SSCAN`, `HSCAN`, `ZSCAN` on exact wire bytes.
 *
 * One thing this file deliberately does **not** assert: cursor values, or how a page
 * is split. Those are implementation details of the index, and Redis' own cursors are
 * reverse-binary bucket numbers that look nothing like MyRedis' slot indices. What is
 * asserted is what clients are actually promised — the reply *shape*, the errors, the
 * option handling, and the contents of a complete iteration.
 *
 * `pnpm verify:commands --only scan` compares complete iterations against a live
 * Redis; this file is the fast, named half.
 */

/** @type {ReturnType<typeof createCommandHarness>} */
let h;

beforeEach(() => {
  h = createCommandHarness();
});

/**
 * Drives a full iteration and returns every element it yielded, in reply order.
 *
 * The cursor is spliced in at the position that command expects it — argument 1 for
 * `SCAN`, argument 2 for the collection scans, which take a key first. Call it as
 * `iterate('SCAN', 'MATCH', 'user:*')` or `iterate('HSCAN', 'H', 'COUNT', '5')`.
 */
function iterate(name, ...rest) {
  const cursorAt = name === 'SCAN' ? 0 : 1;
  const before = rest.slice(0, cursorAt);
  const after = rest.slice(cursorAt);

  const found = [];
  let cursor = '0';
  let guard = 0;

  do {
    const parsed = parseScanReply(h.run(name, ...before, cursor, ...after));
    cursor = parsed.cursor;
    found.push(...parsed.items);
    expect((guard += 1)).toBeLessThan(10_000);
  } while (cursor !== '0');

  return found;
}

/** Parses `*2 <cursor bulk> <array of bulks>` back into JS. */
function parseScanReply(reply) {
  const match = /^\*2\r\n\$(\d+)\r\n([\s\S]*)$/.exec(reply);
  expect(match, `not a scan reply: ${JSON.stringify(reply)}`).not.toBeNull();

  const cursorLength = Number(match[1]);
  const cursor = match[2].slice(0, cursorLength);
  const rest = match[2].slice(cursorLength + 2);

  const arrayMatch = /^\*(-?\d+)\r\n([\s\S]*)$/.exec(rest);
  const count = Number(arrayMatch[1]);
  const items = [];
  let at = 0;
  for (let i = 0; i < count; i += 1) {
    const header = /^\$(-?\d+)\r\n/.exec(arrayMatch[2].slice(at));
    const length = Number(header[1]);
    at += header[0].length;
    items.push(arrayMatch[2].slice(at, at + length));
    at += length + 2;
  }
  return { cursor, items };
}

describe('reply shape', () => {
  it('answers cursor 0 and no elements on an empty database', () => {
    // The exact shared reply, byte for byte: a *bulk string* cursor, not an integer.
    expect(h.run('SCAN', '0')).toBe('*2\r\n$1\r\n0\r\n*0\r\n');
  });

  it('returns a bulk-string cursor and a nested array', () => {
    h.run('SET', 'only', 'v');
    expect(h.run('SCAN', '0')).toBe('*2\r\n$1\r\n0\r\n*1\r\n$4\r\nonly\r\n');
  });

  it('answers the empty scan for a collection key that does not exist', () => {
    for (const command of ['SSCAN', 'HSCAN', 'ZSCAN']) {
      expect(h.run(command, 'missing', '0')).toBe('*2\r\n$1\r\n0\r\n*0\r\n');
    }
  });

  it('flattens HSCAN into field, value, field, value', () => {
    h.run('HSET', 'H', 'f1', 'v1', 'f2', 'v2');
    expect(h.run('HSCAN', 'H', '0')).toBe(
      '*2\r\n$1\r\n0\r\n*4\r\n$2\r\nf1\r\n$2\r\nv1\r\n$2\r\nf2\r\n$2\r\nv2\r\n',
    );
  });

  it('flattens ZSCAN into member, score, member, score', () => {
    h.run('ZADD', 'Z', '1', 'a', '2.5', 'b');
    expect(h.run('ZSCAN', 'Z', '0')).toBe(
      '*2\r\n$1\r\n0\r\n*4\r\n$1\r\na\r\n$1\r\n1\r\n$1\r\nb\r\n$3\r\n2.5\r\n',
    );
  });

  it('renders a ZSCAN score the way ZSCORE does', () => {
    // `%.17g`, not INCRBYFLOAT's fixed notation — the two formatters differ and both
    // are reachable from a sorted set.
    h.run('ZADD', 'Z', 'inf', 'high', '3.0', 'round');
    const found = iterate('ZSCAN', 'Z');
    expect(found).toContain('inf');
    expect(found).toContain('3');
  });
});

describe('a complete iteration', () => {
  it('returns every key exactly once when nothing changes', () => {
    for (let i = 0; i < 500; i += 1) h.run('SET', `k${i}`, 'v');

    const found = iterate('SCAN');
    expect(found).toHaveLength(500);
    expect(new Set(found).size).toBe(500);
  });

  it('needs several calls at the default COUNT', () => {
    for (let i = 0; i < 100; i += 1) h.run('SET', `k${i}`, 'v');

    // Default COUNT is 10, so the first page must not be the whole database — that
    // is the entire difference between SCAN and KEYS.
    const first = parseScanReply(h.run('SCAN', '0'));
    expect(first.items.length).toBeLessThanOrEqual(10);
    expect(first.cursor).not.toBe('0');
  });

  it('iterates set members, hash fields and sorted-set members in full', () => {
    for (let i = 0; i < 300; i += 1) {
      h.run('SADD', 'S', `m${i}`);
      h.run('HSET', 'H', `f${i}`, `v${i}`);
      h.run('ZADD', 'Z', String(i), `z${i}`);
    }

    expect(new Set(iterate('SSCAN', 'S')).size).toBe(300);
    // Fields and values both come back, so 600 elements for 300 fields.
    const hashItems = iterate('HSCAN', 'H');
    expect(hashItems).toHaveLength(600);
    expect(iterate('ZSCAN', 'Z')).toHaveLength(600);
  });

  it('keeps every key that survives deletions made mid-iteration', () => {
    for (let i = 0; i < 200; i += 1) h.run('SET', `k${i}`, 'v');

    const survivors = new Set();
    for (let i = 0; i < 200; i += 1) if (i % 2 === 0) survivors.add(`k${i}`);

    const found = new Set();
    let cursor = '0';
    let deleted = 0;
    do {
      const page = parseScanReply(h.run('SCAN', cursor));
      cursor = page.cursor;
      for (const key of page.items) found.add(key);

      // Delete an odd-numbered key between pages. Every even key was present for the
      // whole iteration and so must appear.
      if (deleted < 100) h.run('DEL', `k${deleted * 2 + 1}`);
      deleted += 1;
    } while (cursor !== '0');

    const missed = [...survivors].filter((key) => !found.has(key));
    expect(missed).toEqual([]);
  });
});

describe('MATCH', () => {
  beforeEach(() => {
    h.run('MSET', 'user:1', 'a', 'user:2', 'b', 'session:1', 'c', '', 'empty');
  });

  it('filters by glob', () => {
    expect(iterate('SCAN', 'MATCH', 'user:*').sort()).toEqual(['user:1', 'user:2']);
    expect(iterate('SCAN', 'MATCH', 'user:?').sort()).toEqual(['user:1', 'user:2']);
    expect(iterate('SCAN', 'MATCH', 'nothing*')).toEqual([]);
  });

  it('includes a zero-length key under MATCH * but not under MATCH **', () => {
    // The single-star shortcut, which is semantics rather than an optimisation:
    // `stringmatchlen("*", "")` is false, so only the bypass lets the empty key
    // through. Both halves verified against the reference.
    expect(iterate('SCAN', 'MATCH', '*')).toContain('');
    expect(iterate('SCAN', 'MATCH', '**')).not.toContain('');
    expect(iterate('SCAN', 'MATCH', '**')).toHaveLength(3);
  });

  it('may return a page with no elements and a live cursor', () => {
    // MATCH filters *after* COUNT has chosen what to look at, so a page can be empty
    // while the iteration continues. A client that stops at the first empty page has
    // misread the contract.
    for (let i = 0; i < 200; i += 1) h.run('SET', `bulk${i}`, 'v');

    const page = parseScanReply(h.run('SCAN', '0', 'MATCH', 'nothing-matches-this'));
    expect(page.items).toEqual([]);
    expect(page.cursor).not.toBe('0');
  });

  it('tests the member or field name, never the value', () => {
    h.run('HSET', 'H', 'field', 'value');
    expect(parseScanReply(h.run('HSCAN', 'H', '0', 'MATCH', 'field')).items).toEqual([
      'field',
      'value',
    ]);
    // `value` matches the *value*, and so matches nothing.
    expect(parseScanReply(h.run('HSCAN', 'H', '0', 'MATCH', 'value')).items).toEqual([]);
  });

  it('is binary safe', () => {
    const key = Buffer.from([0x6b, 0x00, 0xff]);
    h.run('SET', key, 'v');
    const pattern = Buffer.from([0x6b, 0x3f, 0xff]); // k?\xff
    expect(iterate('SCAN', 'MATCH', pattern)).toContain(key.toString('latin1'));
  });
});

describe('COUNT', () => {
  it('caps how many elements one call returns', () => {
    for (let i = 0; i < 100; i += 1) h.run('SET', `k${i}`, 'v');

    expect(parseScanReply(h.run('SCAN', '0', 'COUNT', '1')).items).toHaveLength(1);
    expect(parseScanReply(h.run('SCAN', '0', 'COUNT', '25')).items).toHaveLength(25);
    // A COUNT beyond the keyspace finishes in one call.
    const all = parseScanReply(h.run('SCAN', '0', 'COUNT', '1000'));
    expect(all.items).toHaveLength(100);
    expect(all.cursor).toBe('0');
  });

  it('rejects a non-integer with the integer error and a low value with a syntax error', () => {
    // Two different messages for one argument. Both verified: the value is parsed
    // with the ordinary long parser, then range-checked separately.
    expect(h.runExpectingError('SCAN', '0', 'COUNT', 'abc')).toBe(
      'ERR value is not an integer or out of range',
    );
    expect(h.runExpectingError('SCAN', '0', 'COUNT', '0')).toBe('ERR syntax error');
    expect(h.runExpectingError('SCAN', '0', 'COUNT', '-1')).toBe('ERR syntax error');
    // Leading zeros are rejected here, unlike in the cursor — a different C function.
    expect(h.runExpectingError('SCAN', '0', 'COUNT', '010')).toBe(
      'ERR value is not an integer or out of range',
    );
    expect(h.runExpectingError('SCAN', '0', 'COUNT', '9223372036854775808')).toBe(
      'ERR value is not an integer or out of range',
    );
  });

  it('accepts LONG_MAX', () => {
    h.run('SET', 'k', 'v');
    expect(h.run('SCAN', '0', 'COUNT', '9223372036854775807')).toBe(
      '*2\r\n$1\r\n0\r\n*1\r\n$1\r\nk\r\n',
    );
  });
});

describe('TYPE, on SCAN only', () => {
  beforeEach(() => {
    h.run('SET', 'a-string', 'v');
    h.run('RPUSH', 'a-list', 'v');
    h.run('SADD', 'a-set', 'v');
    h.run('HSET', 'a-hash', 'f', 'v');
    h.run('ZADD', 'a-zset', '1', 'v');
  });

  it('filters to one type', () => {
    expect(iterate('SCAN', 'TYPE', 'string')).toEqual(['a-string']);
    expect(iterate('SCAN', 'TYPE', 'list')).toEqual(['a-list']);
    expect(iterate('SCAN', 'TYPE', 'set')).toEqual(['a-set']);
    expect(iterate('SCAN', 'TYPE', 'hash')).toEqual(['a-hash']);
    expect(iterate('SCAN', 'TYPE', 'zset')).toEqual(['a-zset']);
  });

  it('matches the type name case-insensitively', () => {
    expect(iterate('SCAN', 'TYPE', 'STRING')).toEqual(['a-string']);
    expect(iterate('SCAN', 'TYPE', 'ZSet')).toEqual(['a-zset']);
  });

  it('treats an unknown type name as matching nothing, not as an error', () => {
    expect(iterate('SCAN', 'TYPE', 'nosuchtype')).toEqual([]);
    // `none` is what the reference reports for a missing key, so it matches nothing
    // that a scan can actually reach.
    expect(iterate('SCAN', 'TYPE', 'none')).toEqual([]);
  });

  it('combines with MATCH', () => {
    h.run('SET', 'a-second-string', 'v');
    expect(iterate('SCAN', 'MATCH', 'a-s*', 'TYPE', 'string').sort()).toEqual([
      'a-second-string',
      'a-string',
    ]);
  });

  it('is a syntax error on the collection scans', () => {
    // Not a special case in the code: Redis gates the option on there being no key
    // argument, so for SSCAN it simply matches no known option and falls through.
    expect(h.runExpectingError('SSCAN', 'a-set', '0', 'TYPE', 'set')).toBe('ERR syntax error');
    expect(h.runExpectingError('HSCAN', 'a-hash', '0', 'TYPE', 'hash')).toBe('ERR syntax error');
    expect(h.runExpectingError('ZSCAN', 'a-zset', '0', 'TYPE', 'zset')).toBe('ERR syntax error');
  });
});

describe('the cursor, parsed as strtoul', () => {
  beforeEach(() => {
    h.run('SET', 'k', 'v');
  });

  const accepted = [
    ['0', 'the ordinary start'],
    ['00', 'leading zeros, which `EXPIRE k 00` would reject'],
    ['000000', 'more of them'],
    ['+1', 'a leading plus'],
    ['-1', 'a negative, which strtoul wraps to 2^64-1 rather than rejecting'],
    ['', 'an empty string: nothing is converted, and nothing is left over either'],
    ['18446744073709551615', 'ULONG_MAX exactly'],
  ];

  it.each(accepted)('accepts %j — %s', (cursor) => {
    // Only that it is accepted. What comes back depends on where the cursor lands,
    // which is an implementation detail on both servers.
    expect(h.runExpectingError('SCAN', cursor)).toBeNull();
  });

  const rejected = [
    ['abc', 'not a number'],
    ['0x10', 'base 10 only, so `x` is trailing garbage'],
    [' 0', 'leading whitespace, which Redis checks for explicitly'],
    ['0 ', 'trailing whitespace'],
    ['1.0', 'a decimal point'],
    ['1e3', 'exponent notation'],
    ['-', 'a sign with no digits'],
    ['+', 'the same'],
    ['18446744073709551616', 'ULONG_MAX + 1, which is ERANGE'],
    ['99999999999999999999999999', 'far past it'],
  ];

  it.each(rejected)('rejects %j — %s', (cursor) => {
    // Its own message. Not `value is not an integer or out of range`.
    expect(h.runExpectingError('SCAN', cursor)).toBe('ERR invalid cursor');
  });

  it('treats a cursor it never issued as a finished iteration', () => {
    // Redis masks an out-of-range cursor into its bucket space and returns whatever
    // lands there. Both answers are arbitrary — a cursor the server never handed out
    // has no defined meaning — and reporting completion is the safer one.
    expect(h.run('SCAN', '999999')).toBe('*2\r\n$1\r\n0\r\n*0\r\n');
  });
});

describe('the validation order, which is observable', () => {
  beforeEach(() => {
    h.run('SET', 'str', 'v');
    h.run('SADD', 'S', 'a');
  });

  it('1. checks arity first', () => {
    expect(h.runExpectingError('SSCAN', 'S')).toBe(
      "ERR wrong number of arguments for 'sscan' command",
    );
    expect(h.runExpectingError('SCAN')).toBe("ERR wrong number of arguments for 'scan' command");
  });

  it('2. parses the cursor before looking at the key', () => {
    // `invalid cursor`, not `WRONGTYPE`, even though `str` is the wrong type.
    expect(h.runExpectingError('HSCAN', 'str', 'notanumber')).toBe('ERR invalid cursor');
    expect(h.runExpectingError('HSCAN', 'missing', 'notanumber')).toBe('ERR invalid cursor');
  });

  it('3. short-circuits a missing key before validating options', () => {
    // The surprising pair. A bad COUNT on a key that does not exist is never
    // reported at all.
    expect(h.run('HSCAN', 'missing', '0', 'COUNT', 'abc')).toBe('*2\r\n$1\r\n0\r\n*0\r\n');
    expect(h.run('HSCAN', 'missing', '0', 'BOGUS')).toBe('*2\r\n$1\r\n0\r\n*0\r\n');
  });

  it('4. reports the wrong type before validating options', () => {
    expect(h.runExpectingError('SSCAN', 'str', '0')).toBe(
      'WRONGTYPE Operation against a key holding the wrong kind of value',
    );
    // …and the WRONGTYPE wins over the bad COUNT, which is the other half of step 3.
    expect(h.runExpectingError('HSCAN', 'str', '0', 'COUNT', 'abc')).toBe(
      'WRONGTYPE Operation against a key holding the wrong kind of value',
    );
  });

  it('5. validates options last', () => {
    expect(h.runExpectingError('SSCAN', 'S', '0', 'BOGUS')).toBe('ERR syntax error');
    expect(h.runExpectingError('SCAN', '0', 'BOGUS')).toBe('ERR syntax error');
    // An option missing its value is a syntax error, not an arity error.
    expect(h.runExpectingError('SCAN', '0', 'COUNT')).toBe('ERR syntax error');
    expect(h.runExpectingError('SCAN', '0', 'MATCH')).toBe('ERR syntax error');
    expect(h.runExpectingError('SCAN', '0', 'TYPE')).toBe('ERR syntax error');
  });

  it('lets the last of a repeated option win', () => {
    h.run('MSET', 'aa', '1', 'zz', '2');
    // Not an error — Redis just overwrites as it walks the arguments.
    expect(iterate('SCAN', 'MATCH', 'aa', 'MATCH', 'zz')).toEqual(['zz']);
    expect(parseScanReply(h.run('SCAN', '0', 'COUNT', '1', 'COUNT', '100')).cursor).toBe('0');
  });
});

describe('expired keys', () => {
  it('are filtered out of SCAN, and collected on the way past', () => {
    h.run('SET', 'live', 'v');
    h.run('SET', 'dying', 'v', 'PX', '100');
    h.clock.advance(200);

    // Still in the dictionary — nothing has read it and the active cycle is not
    // running in this harness.
    expect(h.keyspace.get(0).size).toBe(2);

    expect(iterate('SCAN')).toEqual(['live']);

    // The reference does both halves: it skips the key *and* deletes it, which is
    // visible as DBSIZE dropping across the scan. Verified there, reproduced here.
    expect(h.run('DBSIZE')).toBe(':1\r\n');
  });
});

describe('the index is built lazily', () => {
  it('is absent until something scans', () => {
    for (let i = 0; i < 10; i += 1) h.run('SET', `k${i}`, 'v');

    // A server that never issues SCAN carries no per-key index at all. That is the
    // whole reason the index is built on demand rather than maintained from the start.
    const engine = h.keyspace.get(0).engine;
    expect(engine.hasScanIndex).toBe(false);
    expect(engine.stats.scanIndexCapacity).toBeNull();

    h.run('SCAN', '0');

    expect(engine.hasScanIndex).toBe(true);
    expect(engine.stats.scanIndexCapacity).toBe(10);
  });

  it('stays correct for keys written after it was built', () => {
    h.run('SET', 'before', 'v');
    h.run('SCAN', '0');
    h.run('SET', 'after', 'v');
    h.run('DEL', 'before');
    h.run('SET', 'later', 'v');

    expect(iterate('SCAN').sort()).toEqual(['after', 'later']);
  });

  it('survives FLUSHDB', () => {
    h.run('SET', 'k', 'v');
    h.run('SCAN', '0');
    h.run('FLUSHDB');
    expect(h.run('SCAN', '0')).toBe('*2\r\n$1\r\n0\r\n*0\r\n');

    h.run('SET', 'fresh', 'v');
    expect(iterate('SCAN')).toEqual(['fresh']);
  });

  it('tracks a collection index through SPOP, which removes without SREM', () => {
    // `popRandom` used to delete straight out of the underlying Set, which would have
    // left the scan index holding members that no longer exist.
    for (let i = 0; i < 20; i += 1) h.run('SADD', 'S', `m${i}`);
    h.run('SSCAN', 'S', '0');
    h.run('SPOP', 'S', '15');

    const found = iterate('SSCAN', 'S');
    expect(found).toHaveLength(5);
    expect(h.run('SCARD', 'S')).toBe(':5\r\n');
    for (const member of found) expect(h.run('SISMEMBER', 'S', member)).toBe(':1\r\n');
  });
});

describe('per-database isolation', () => {
  it('scans only the selected database', () => {
    h.run('SET', 'in-zero', 'v');
    h.run('SELECT', '3');
    h.run('SET', 'in-three', 'v');

    expect(iterate('SCAN')).toEqual(['in-three']);
    h.run('SELECT', '0');
    expect(iterate('SCAN')).toEqual(['in-zero']);
  });
});
