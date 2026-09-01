#!/usr/bin/env node
/**
 * Differential **command** test: MyRedis vs a reference Redis.
 *
 * Companion to `verify-against-reference.mjs`, which compares protocol *framing*.
 * This one compares *semantics*: it runs identical command sequences against both
 * servers on one connection each and compares every reply byte for byte.
 *
 * Separate file, separate concern. A framing case is a single raw payload; a
 * semantic case is an ordered sequence where each command depends on the state the
 * previous ones left behind. Mixing them would make both harder to read.
 *
 * Each scenario begins with `FLUSHALL` so it is self-contained and reorderable.
 *
 * Usage:
 *   node scripts/reference-redis.mjs start
 *   node scripts/verify-commands.mjs [--reference-port N] [--only strings] [--verbose]
 *
 * Skips cleanly (exit 0) when no reference server is reachable.
 *
 * **Only include cases MyRedis claims to implement.** A case covering an
 * unimplemented option is not a failing test, it is a wrong test — the honest place
 * to record a gap is `docs/protocol.md`.
 */
import net from 'node:net';
import { MyRedisServer } from '../apps/redis-server/src/index.js';
import { loadConfig } from '../packages/config/src/index.js';
import { nullLogger } from '../packages/shared/src/logger/index.js';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : args[at + 1];
};
const REFERENCE_PORT = Number(flag('reference-port', process.env.REFERENCE_REDIS_PORT ?? 6390));
const ONLY = flag('only', null);
const VERBOSE = args.includes('--verbose');

/** Commands whose reply is legitimately non-deterministic. */
const NON_DETERMINISTIC = new Set(['SPOP', 'SRANDMEMBER']);

/**
 * Commands whose reply *order* is explicitly unspecified.
 *
 * Redis marks these `sort_for_script` precisely because the order falls out of the
 * internal encoding — a small set is an intset or a ziplist, a large one a hash
 * table — and is not part of the contract. `SADD S a` then `SADD S a b c` gives
 * `b a c` on the reference and `a b c` here, and neither is more correct.
 *
 * Comparing them byte for byte would be asserting something neither server
 * promises, so they are compared as multisets instead.
 */
const ORDER_INSENSITIVE = new Set([
  'SMEMBERS',
  'SUNION',
  'SINTER',
  'SDIFF',
  'HKEYS',
  'HVALS',
  'HGETALL',
]);

/**
 * Splits a RESP array reply into its element payloads. Returns null when the reply
 * is not an array (an error, for instance), so the caller falls back to an exact
 * comparison.
 *
 * @param {string} reply latin1
 * @returns {string[] | null}
 */
function parseArrayElements(reply) {
  if (!reply.startsWith('*')) return null;

  let at = reply.indexOf('\r\n');
  const count = Number(reply.slice(1, at));
  if (!Number.isInteger(count) || count < 0) return null;
  at += 2;

  const elements = [];
  for (let i = 0; i < count; i += 1) {
    if (reply[at] !== '$') return null;
    const headerEnd = reply.indexOf('\r\n', at);
    const length = Number(reply.slice(at + 1, headerEnd));
    if (!Number.isInteger(length)) return null;
    const start = headerEnd + 2;
    elements.push(reply.slice(start, start + length));
    at = start + length + 2;
  }
  return elements;
}

/** True when two array replies hold the same elements, order aside. */
function sameElements(command, expected, actual) {
  const a = parseArrayElements(expected);
  const b = parseArrayElements(actual);
  if (a === null || b === null) return false;
  if (a.length !== b.length) return false;

  // HGETALL is a flattened field/value sequence, so pairs must stay together.
  if (command.startsWith('HGETALL')) {
    const pair = (list) => {
      const pairs = [];
      for (let i = 0; i < list.length; i += 2) pairs.push(`${list[i]}\u0000${list[i + 1]}`);
      return pairs.sort();
    };
    return JSON.stringify(pair(a)) === JSON.stringify(pair(b));
  }

  return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
}

/**
 * Scenario groups. Each entry is an ordered list of commands run on one connection.
 */
const SCENARIOS = {
  strings: [
    ['SET', 'k', 'v'],
    ['GET', 'k'],
    ['SET', 'k', 'v2'],
    ['GET', 'k'],
    ['STRLEN', 'k'],
    ['APPEND', 'k', '!'],
    ['GET', 'k'],
    ['STRLEN', 'k'],
    ['APPEND', 'fresh', 'abc'],
    ['GET', 'fresh'],
    ['SETNX', 'k', 'x'],
    ['SETNX', 'new', 'y'],
    ['GET', 'new'],
    ['GETSET', 'k', 'z'],
    ['GET', 'k'],
    ['GETSET', 'absent', 'q'],
    ['MSET', 'a', '1', 'b', '2'],
    ['MGET', 'a', 'b', 'zzz'],
    ['MSET', 'a', '1', 'b'],
    ['MGET'],
    ['SET', 'e', ''],
    ['GET', 'e'],
    ['STRLEN', 'e'],
    ['SET', 'k'],
    ['GET'],
    ['GET', 'a', 'b'],
    ['APPEND', 'k'],
    ['STRLEN'],
    ['TYPE', 'k'],
    ['TYPE', 'nothing'],
  ],

  counters: [
    ['SET', 'n', '10'],
    ['INCR', 'n'],
    ['INCRBY', 'n', '5'],
    ['DECR', 'n'],
    ['DECRBY', 'n', '3'],
    ['GET', 'n'],
    ['INCR', 'brandnew'],
    ['SET', 's', 'abc'],
    ['INCR', 's'],
    ['INCRBY', 'n', 'bad'],
    ['INCRBY', 'n', '+3'],
    ['INCRBY', 'n', '03'],
    ['SET', 'sp', ' 1'],
    ['INCR', 'sp'],
    ['SET', 'big', '9223372036854775806'],
    ['INCR', 'big'],
    ['INCR', 'big'],
    ['SET', 'f', '10.5'],
    ['INCR', 'f'],
    ['INCRBYFLOAT', 'fl', '1.5'],
    ['INCRBYFLOAT', 'fl', '1.5'],
    ['INCRBYFLOAT', 'fl', '0.5'],
    ['INCRBYFLOAT', 'fl', 'bad'],
    ['INCRBYFLOAT', 'fl2', '0.1'],
    // `INCRBYFLOAT fl2 0.2` is deliberately absent. Redis accumulates in 80-bit
    // long double, where 0.1 + 0.2 == 0.3 exactly; a JS double cannot, so it
    // answers 0.30000000000000004. That is a property of the number type, not a
    // bug, and testing it here would be asserting something MyRedis does not
    // claim. Recorded in docs/protocol.md instead.
    ['SET', 'fl3', '5.0e3'],
    ['INCRBYFLOAT', 'fl3', '200'],
  ],

  'set-options': [
    ['SET', 'k', 'v', 'NX'],
    ['SET', 'k', 'v2', 'NX'],
    ['GET', 'k'],
    ['SET', 'k', 'v3', 'XX'],
    ['GET', 'k'],
    ['SET', 'gone', 'v', 'XX'],
    ['SET', 'k', 'v', 'NX', 'XX'],
    ['SET', 'k', 'v', 'EX', '100'],
    ['TTL', 'k'],
    ['SET', 'k', 'v', 'EX', '0'],
    ['SET', 'k', 'v', 'PX', '0'],
    ['SET', 'k', 'v', 'EX', '-1'],
    ['SET', 'k', 'v', 'EX', 'abc'],
    ['SET', 'k', 'v', 'EX'],
    ['SET', 'k', 'v', 'EX', '10', 'PX', '10'],
    ['SET', 'k2', 'v', 'EX', '100'],
    ['SET', 'k2', 'v2', 'KEEPTTL'],
    ['TTL', 'k2'],
    ['SET', 'k2', 'v3'],
    ['TTL', 'k2'],
    ['SET', 'k3', 'v', 'EX', '100'],
    ['GETSET', 'k3', 'x'],
    ['TTL', 'k3'],
    ['SETEX', 'se', '100', 'v'],
    ['TTL', 'se'],
    ['SETEX', 'se', '0', 'v'],
    ['SETEX', 'se', '-1', 'v'],
    ['SETEX', 'se', 'abc', 'v'],
    ['SETEX', 'se', '100'],
    ['PSETEX', 'pse', '100000', 'v'],
    ['PSETEX', 'pse', '0', 'v'],
    ['SET', 'ap', 'a', 'EX', '100'],
    ['APPEND', 'ap', 'b'],
    ['TTL', 'ap'],
    ['SET', 'ct', '5', 'EX', '100'],
    ['INCR', 'ct'],
    ['TTL', 'ct'],
  ],

  expiry: [
    ['SET', 'k', 'v'],
    ['TTL', 'k'],
    ['PTTL', 'k'],
    ['TTL', 'missing'],
    ['PTTL', 'missing'],
    ['EXPIRE', 'k', '100'],
    ['TTL', 'k'],
    ['EXPIRE', 'missing', '100'],
    ['PERSIST', 'k'],
    ['TTL', 'k'],
    ['PERSIST', 'k'],
    ['PERSIST', 'missing'],
    ['SET', 'z', 'v'],
    ['EXPIRE', 'z', '0'],
    ['EXISTS', 'z'],
    ['SET', 'n', 'v'],
    ['EXPIRE', 'n', '-1'],
    ['EXISTS', 'n'],
    ['SET', 'pn', 'v'],
    ['PEXPIRE', 'pn', '-1'],
    ['EXISTS', 'pn'],
    ['SET', 'e', 'v'],
    ['EXPIRE', 'e', 'abc'],
    ['EXPIRE', 'e', '1.5'],
    ['EXPIRE', 'e', '99999999999999999999'],
    ['EXPIRE', 'e'],
    ['EXPIRE', 'e', '1', 'NX'],
    // Int64 overflow: the reference wraps the deadline negative and deletes the key.
    // Reproduced rather than "fixed"; see docs/protocol.md.
    ['SET', 'ovf', 'v'],
    ['EXPIRE', 'ovf', '9999999999999999'],
    ['EXISTS', 'ovf'],
    ['SET', 'ovf2', 'v'],
    ['EXPIRE', 'ovf2', '9223372036854775807'],
    ['EXISTS', 'ovf2'],
    ['SET', 'ovf3', 'v'],
    ['PEXPIRE', 'ovf3', '9223372036854775807'],
    ['EXISTS', 'ovf3'],
    ['SET', 'big', 'v'],
    ['EXPIRE', 'big', '999999999'],
    ['TTL', 'big'],
    ['SET', 'p', 'v'],
    ['PEXPIRE', 'p', '100000'],
    ['TTL', 'p'],
    // Rounds to the nearest second: 1400ms -> 1, 1600ms -> 2.
    ['SET', 'r', 'v'],
    ['PEXPIRE', 'r', '1400'],
    ['TTL', 'r'],
    ['SET', 'r2', 'v'],
    ['PEXPIRE', 'r2', '1600'],
    ['TTL', 'r2'],
    ['SET', 'ea3', 'v'],
    ['EXPIREAT', 'ea3', '0'],
    ['EXISTS', 'ea3'],
    ['SET', 'pea2', 'v'],
    ['PEXPIREAT', 'pea2', '1'],
    ['EXISTS', 'pea2'],
    ['EXPIREAT', 'missing', '99999999'],
    ['TTL'],
    ['PERSIST'],
    // TTL survives a collection mutation but not a SET.
    ['RPUSH', 'L', 'a'],
    ['EXPIRE', 'L', '100'],
    ['TTL', 'L'],
    ['LPUSH', 'L', 'b'],
    ['TTL', 'L'],
    ['SET', 'L', 'str'],
    ['TTL', 'L'],
    ['SADD', 'S', 'a'],
    ['EXPIRE', 'S', '100'],
    ['SADD', 'S', 'b'],
    ['TTL', 'S'],
    ['HSET', 'H', 'f', 'v'],
    ['EXPIRE', 'H', '100'],
    ['TTL', 'H'],
    ['ZADD', 'Z', '1', 'm'],
    ['EXPIRE', 'Z', '100'],
    ['TTL', 'Z'],
    ['SET', 'inc', '1'],
    ['EXPIRE', 'inc', '100'],
    ['INCR', 'inc'],
    ['TTL', 'inc'],
    ['SET', 'gs', 'a'],
    ['EXPIRE', 'gs', '100'],
    ['GETSET', 'gs', 'b'],
    ['TTL', 'gs'],
  ],

  lists: [
    ['LPUSH', 'L', 'a'],
    ['LPUSH', 'L', 'b', 'c'],
    ['LRANGE', 'L', '0', '-1'],
    ['RPUSH', 'L', 'x', 'y'],
    ['LRANGE', 'L', '0', '-1'],
    ['LLEN', 'L'],
    ['LLEN', 'missing'],
    ['LPOP', 'L'],
    ['RPOP', 'L'],
    ['LRANGE', 'L', '0', '-1'],
    ['LPOP', 'missing'],
    ['RPOP', 'missing'],
    ['LINDEX', 'L', '0'],
    ['LINDEX', 'L', '-1'],
    ['LINDEX', 'L', '99'],
    ['LINDEX', 'L', '-99'],
    ['LINDEX', 'missing', '0'],
    ['LRANGE', 'L', '0', '0'],
    ['LRANGE', 'L', '-2', '-1'],
    ['LRANGE', 'L', '5', '10'],
    ['LRANGE', 'L', '-100', '100'],
    ['LRANGE', 'L', '2', '1'],
    ['LRANGE', 'missing', '0', '-1'],
    ['LSET', 'L', '0', 'ZZ'],
    ['LRANGE', 'L', '0', '-1'],
    ['LSET', 'L', '99', 'x'],
    ['LSET', 'missing', '0', 'x'],
    ['RPUSH', 'T', '1', '2', '3', '4', '5'],
    ['LTRIM', 'T', '1', '3'],
    ['LRANGE', 'T', '0', '-1'],
    ['LTRIM', 'T', '5', '10'],
    ['EXISTS', 'T'],
    ['LTRIM', 'missing', '0', '1'],
    ['RPUSH', 'R', 'a', 'b', 'a', 'c', 'a'],
    ['LREM', 'R', '2', 'a'],
    ['LRANGE', 'R', '0', '-1'],
    ['RPUSH', 'R2', 'a', 'b', 'a', 'c', 'a'],
    ['LREM', 'R2', '-2', 'a'],
    ['LRANGE', 'R2', '0', '-1'],
    ['RPUSH', 'R3', 'a', 'b', 'a'],
    ['LREM', 'R3', '0', 'a'],
    ['LRANGE', 'R3', '0', '-1'],
    ['LREM', 'missing', '0', 'a'],
    ['RPUSH', 'I', 'a', 'c'],
    ['LINSERT', 'I', 'BEFORE', 'c', 'b'],
    ['LRANGE', 'I', '0', '-1'],
    ['LINSERT', 'I', 'AFTER', 'c', 'd'],
    ['LRANGE', 'I', '0', '-1'],
    ['LINSERT', 'I', 'BEFORE', 'nope', 'x'],
    ['LINSERT', 'missing', 'BEFORE', 'a', 'b'],
    ['LINSERT', 'I', 'SIDEWAYS', 'a', 'b'],
    ['RPUSH', 'E', 'only'],
    ['LPOP', 'E'],
    ['EXISTS', 'E'],
    ['TYPE', 'I'],
    ['SET', 'str', 'v'],
    ['LPUSH', 'str', 'x'],
    ['LRANGE', 'str', '0', '-1'],
    ['LLEN', 'str'],
    ['LPOP', 'str'],
    ['LSET', 'str', '0', 'x'],
  ],

  sets: [
    ['SADD', 'S', 'a'],
    ['SADD', 'S', 'a', 'b', 'c'],
    ['SCARD', 'S'],
    ['SCARD', 'missing'],
    ['SMEMBERS', 'S'],
    ['SMEMBERS', 'missing'],
    ['SISMEMBER', 'S', 'a'],
    ['SISMEMBER', 'S', 'zz'],
    ['SISMEMBER', 'missing', 'a'],
    ['SREM', 'S', 'a', 'zz'],
    ['SCARD', 'S'],
    ['SMEMBERS', 'S'],
    ['SREM', 'missing', 'a'],
    ['SADD', 'E', 'only'],
    ['SREM', 'E', 'only'],
    ['EXISTS', 'E'],
    ['SADD', 'A', 'a', 'b', 'c'],
    ['SADD', 'B', 'b', 'c', 'd'],
    ['SUNION', 'A', 'B'],
    ['SINTER', 'A', 'B'],
    ['SDIFF', 'A', 'B'],
    ['SDIFF', 'B', 'A'],
    ['SUNION', 'A', 'missing'],
    ['SINTER', 'A', 'missing'],
    ['SDIFF', 'A', 'missing'],
    ['SINTER', 'missing', 'A'],
    ['SUNION', 'A'],
    ['TYPE', 'A'],
    ['SET', 'str', 'v'],
    ['SADD', 'str', 'x'],
    ['SUNION', 'A', 'str'],
    ['SMEMBERS', 'str'],
    ['SCARD', 'str'],
    ['SPOP', 'missing'],
    ['SPOP', 'missing', '2'],
    ['SRANDMEMBER', 'missing'],
    ['SRANDMEMBER', 'missing', '3'],
    ['SADD', 'P', 'only'],
    ['SPOP', 'P', '0'],
    ['SPOP', 'P', '-1'],
    ['SPOP', 'P'],
    ['EXISTS', 'P'],
  ],

  hashes: [
    ['HSET', 'H', 'f1', 'v1'],
    ['HSET', 'H', 'f1', 'v1b', 'f2', 'v2'],
    ['HLEN', 'H'],
    ['HGET', 'H', 'f1'],
    ['HGET', 'H', 'nope'],
    ['HGET', 'missing', 'f'],
    ['HEXISTS', 'H', 'f1'],
    ['HEXISTS', 'H', 'nope'],
    ['HEXISTS', 'missing', 'f'],
    ['HGETALL', 'H'],
    ['HGETALL', 'missing'],
    ['HKEYS', 'H'],
    ['HVALS', 'H'],
    ['HKEYS', 'missing'],
    ['HDEL', 'H', 'f1', 'nope'],
    ['HLEN', 'H'],
    ['HGETALL', 'H'],
    ['HDEL', 'missing', 'f'],
    ['HSET', 'H', 'odd'],
    ['HSET', 'H', 'f', 'v', 'f2'],
    ['HSET', 'HE', 'f', 'v'],
    ['HDEL', 'HE', 'f'],
    ['EXISTS', 'HE'],
    ['HINCRBY', 'HI', 'n', '5'],
    ['HINCRBY', 'HI', 'n', '-2'],
    ['HGET', 'HI', 'n'],
    ['HSET', 'HI', 's', 'abc'],
    ['HINCRBY', 'HI', 's', '1'],
    ['HINCRBY', 'HI', 'n', 'bad'],
    ['HSET', 'HI', 'ovf', '9223372036854775807'],
    ['HINCRBY', 'HI', 'ovf', '1'],
    ['HINCRBYFLOAT', 'HF', 'f', '1.5'],
    ['HINCRBYFLOAT', 'HF', 'f', '1.5'],
    ['HINCRBYFLOAT', 'HF', 'g', '0.1'],
    ['HSET', 'HF', 's', 'abc'],
    ['HINCRBYFLOAT', 'HF', 's', '1'],
    ['HLEN', 'missing'],
    ['TYPE', 'H'],
    ['SET', 'str', 'v'],
    ['HSET', 'str', 'f', 'v'],
    ['HGET', 'str', 'f'],
    ['HGETALL', 'str'],
  ],

  zsets: [
    ['ZADD', 'Z', '1', 'a'],
    ['ZADD', 'Z', '2', 'b', '3', 'c'],
    ['ZADD', 'Z', '9', 'a'],
    ['ZCARD', 'Z'],
    ['ZCARD', 'missing'],
    ['ZSCORE', 'Z', 'a'],
    ['ZSCORE', 'Z', 'nope'],
    ['ZSCORE', 'missing', 'a'],
    ['ZRANGE', 'Z', '0', '-1'],
    ['ZRANGE', 'Z', '0', '-1', 'WITHSCORES'],
    ['ZREVRANGE', 'Z', '0', '-1'],
    ['ZREVRANGE', 'Z', '0', '-1', 'WITHSCORES'],
    ['ZRANGE', 'Z', '0', '0'],
    ['ZRANGE', 'Z', '-2', '-1'],
    ['ZRANGE', 'Z', '5', '10'],
    ['ZRANGE', 'Z', '2', '1'],
    ['ZRANGE', 'Z', '-100', '100'],
    ['ZRANGE', 'missing', '0', '-1'],
    ['ZRANGE', 'Z', '0', '-1', 'BOGUS'],
    ['ZRANGE', 'Z', '0', 'bad'],
    ['ZRANK', 'Z', 'b'],
    ['ZRANK', 'Z', 'nope'],
    ['ZRANK', 'missing', 'b'],
    ['ZREVRANK', 'Z', 'b'],
    ['ZREVRANK', 'Z', 'nope'],
    ['ZCOUNT', 'Z', '-inf', '+inf'],
    ['ZCOUNT', 'Z', '2', '3'],
    ['ZCOUNT', 'Z', '(2', '3'],
    ['ZCOUNT', 'Z', '(2', '(9'],
    ['ZCOUNT', 'Z', 'bad', '3'],
    ['ZCOUNT', 'Z', '2', 'bad'],
    ['ZCOUNT', 'missing', '-inf', '+inf'],
    ['ZREM', 'Z', 'a', 'nope'],
    ['ZCARD', 'Z'],
    ['ZREM', 'missing', 'a'],
    ['ZADD', 'ZE', '1', 'm'],
    ['ZREM', 'ZE', 'm'],
    ['EXISTS', 'ZE'],
    ['ZADD', 'TIE', '1', 'bbb', '1', 'aaa', '1', 'ccc'],
    ['ZRANGE', 'TIE', '0', '-1'],
    ['ZADD', 'TIE', '1', 'a10', '1', 'a2'],
    ['ZRANGE', 'TIE', '0', '-1'],
    ['ZRANK', 'TIE', 'a2'],
    ['ZADD', 'SC', '1.5', 'a'],
    ['ZSCORE', 'SC', 'a'],
    ['ZADD', 'SC', '1.0', 'b'],
    ['ZSCORE', 'SC', 'b'],
    ['ZADD', 'SC', 'inf', 'c'],
    ['ZSCORE', 'SC', 'c'],
    ['ZADD', 'SC', '-inf', 'd'],
    ['ZSCORE', 'SC', 'd'],
    ['ZADD', 'SC', '1e3', 'e'],
    ['ZSCORE', 'SC', 'e'],
    ['ZADD', 'SC', '0.1', 'f'],
    ['ZSCORE', 'SC', 'f'],
    ['ZADD', 'SC', '.5', 'g'],
    ['ZADD', 'SC', '5.', 'h'],
    ['ZADD', 'SC', '0x10', 'i'],
    ['ZRANGE', 'SC', '0', '-1', 'WITHSCORES'],
    ['ZADD', 'SC', 'nan', 'x'],
    ['ZADD', 'SC', ' 1', 'x'],
    ['ZADD', 'Z', '1'],
    ['ZADD', 'Z', '1', 'a', '2'],
    ['TYPE', 'Z'],
    ['SET', 'str', 'v'],
    ['ZADD', 'str', '1', 'a'],
    ['ZRANGE', 'str', '0', '-1'],
    ['ZCARD', 'str'],
    ['ZSCORE', 'str', 'a'],
  ],

  binary: [
    ['SET', Buffer.from([0x00, 0xff, 0xfe]), Buffer.from([0x0d, 0x0a, 0x00])],
    ['GET', Buffer.from([0x00, 0xff, 0xfe])],
    ['STRLEN', Buffer.from([0x00, 0xff, 0xfe])],
    ['RPUSH', 'BL', Buffer.from([0xff, 0x00])],
    ['LRANGE', 'BL', '0', '-1'],
    ['SADD', 'BS', Buffer.from([0x80, 0x00, 0xff])],
    ['SMEMBERS', 'BS'],
    ['SISMEMBER', 'BS', Buffer.from([0x80, 0x00, 0xff])],
    ['HSET', 'BH', Buffer.from([0x00, 0x01]), Buffer.from([0xfe])],
    ['HGETALL', 'BH'],
    ['ZADD', 'BZ', '1', Buffer.from([0x00, 0xff])],
    ['ZRANGE', 'BZ', '0', '-1'],
    ['ZSCORE', 'BZ', Buffer.from([0x00, 0xff])],
    ['SET', '', 'emptykey'],
    ['GET', ''],
    ['EXISTS', ''],
    ['SET', 'utf8', Buffer.from('héllo → 世界', 'utf8')],
    ['GET', 'utf8'],
    ['STRLEN', 'utf8'],
  ],

  /**
   * `SCAN` family — only the byte-comparable half.
   *
   * A scan reply carries a cursor and a page of elements, and **both differ between
   * two correct servers**: Redis' cursors are reverse-binary hash-bucket indices,
   * MyRedis' are slot numbers, and the element order falls out of whichever structure
   * each one walks. Comparing those bytes would be asserting an implementation detail.
   *
   * So this group covers what genuinely must match — every error, every empty reply,
   * and single-element pages where a large `COUNT` finishes the iteration in one call
   * and leaves no room for an ordering difference. Complete iterations are compared as
   * multisets by `scripts/verify-scan.mjs`, which is where that belongs.
   */
  scan: [
    // ── errors: the cursor, parsed with strtoul rather than the usual parser ──────
    ['SCAN', 'abc'],
    ['SCAN', '0x10'],
    ['SCAN', ' 0'],
    ['SCAN', '0 '],
    ['SCAN', '1.0'],
    ['SCAN', '1e3'],
    ['SCAN', '-'],
    ['SCAN', '+'],
    ['SCAN', '18446744073709551616'],
    ['SCAN', '99999999999999999999999999'],
    ['SCAN'],
    // …and the values strtoul quietly accepts, on an empty database so the page is
    // empty and the reply is fully determined.
    ['SCAN', '0'],
    ['SCAN', '00'],
    ['SCAN', '000000'],
    ['SCAN', '+1'],
    ['SCAN', ''],
    ['SCAN', '18446744073709551615'],

    // ── errors: options ──────────────────────────────────────────────────────────
    ['SCAN', '0', 'BOGUS'],
    ['SCAN', '0', 'COUNT'],
    ['SCAN', '0', 'MATCH'],
    ['SCAN', '0', 'TYPE'],
    ['SCAN', '0', 'COUNT', 'abc'],
    ['SCAN', '0', 'COUNT', '010'],
    ['SCAN', '0', 'COUNT', '1.5'],
    ['SCAN', '0', 'COUNT', '0'],
    ['SCAN', '0', 'COUNT', '-1'],
    ['SCAN', '0', 'COUNT', '9223372036854775808'],
    ['SCAN', '0', 'MATCH', '*', 'COUNT', 'abc'],

    // ── arity ────────────────────────────────────────────────────────────────────
    ['SSCAN', 'S'],
    ['HSCAN', 'H'],
    ['ZSCAN', 'Z'],
    ['SSCAN'],

    // ── a missing key: the shared empty-scan reply, before options are validated ──
    ['SSCAN', 'missing', '0'],
    ['HSCAN', 'missing', '0'],
    ['ZSCAN', 'missing', '0'],
    ['HSCAN', 'missing', '0', 'COUNT', 'abc'],
    ['HSCAN', 'missing', '0', 'BOGUS'],
    ['SSCAN', 'missing', '0', 'MATCH'],
    // …but the cursor is still parsed first, so this one is an error.
    ['HSCAN', 'missing', 'notanumber'],

    // ── the wrong type, which also wins over a bad option ────────────────────────
    ['SET', 'str', 'v'],
    ['SSCAN', 'str', '0'],
    ['HSCAN', 'str', '0'],
    ['ZSCAN', 'str', '0'],
    ['HSCAN', 'str', '0', 'COUNT', 'abc'],
    ['SSCAN', 'str', '0', 'BOGUS'],
    // …and the cursor still wins over the type.
    ['HSCAN', 'str', 'notanumber'],

    // ── TYPE belongs to SCAN alone; on a collection scan it is a syntax error ─────
    ['SADD', 'S', 'a'],
    ['SSCAN', 'S', '0', 'TYPE', 'set'],
    ['HSET', 'H', 'f', 'v'],
    ['HSCAN', 'H', '0', 'TYPE', 'hash'],
    ['ZADD', 'Z', '1', 'm'],
    ['ZSCAN', 'Z', '0', 'TYPE', 'zset'],

    // ── single-element pages: one element, so no ordering to differ on ────────────
    ['SSCAN', 'S', '0', 'COUNT', '1000'],
    ['HSCAN', 'H', '0', 'COUNT', '1000'],
    ['ZSCAN', 'Z', '0', 'COUNT', '1000'],
    ['SSCAN', 'S', '0', 'MATCH', 'a', 'COUNT', '1000'],
    ['SSCAN', 'S', '0', 'MATCH', 'zzz', 'COUNT', '1000'],
    ['HSCAN', 'H', '0', 'MATCH', 'f', 'COUNT', '1000'],
    // MATCH tests the field name, never the value, so this page is empty.
    ['HSCAN', 'H', '0', 'MATCH', 'v', 'COUNT', '1000'],
    ['ZSCAN', 'Z', '0', 'MATCH', 'm', 'COUNT', '1000'],
    ['SCAN', '0', 'MATCH', 'str', 'COUNT', '1000'],
    ['SCAN', '0', 'MATCH', 'nothing-matches', 'COUNT', '1000'],
    ['SCAN', '0', 'TYPE', 'list', 'COUNT', '1000'],
    ['SCAN', '0', 'TYPE', 'nosuchtype', 'COUNT', '1000'],
    ['SCAN', '0', 'TYPE', 'none', 'COUNT', '1000'],
    ['SCAN', '0', 'MATCH', 'str', 'TYPE', 'string', 'COUNT', '1000'],
    ['SCAN', '0', 'MATCH', 'str', 'TYPE', 'hash', 'COUNT', '1000'],

    // ── a repeated option: last one wins, and it is not an error ──────────────────
    ['SCAN', '0', 'MATCH', 'str', 'MATCH', 'nothing', 'COUNT', '1000'],
    ['SCAN', '0', 'COUNT', '1', 'COUNT', '1000', 'MATCH', 'str'],
    ['SCAN', '0', 'TYPE', 'hash', 'TYPE', 'string', 'MATCH', 'str', 'COUNT', '1000'],

    // ── zero-length names, where the single-star bypass is load-bearing ───────────
    ['FLUSHALL'],
    ['SET', '', 'empty-key'],
    ['SCAN', '0', 'MATCH', '*', 'COUNT', '1000'],
    ['SCAN', '0', 'MATCH', '**', 'COUNT', '1000'],
    ['SCAN', '0', 'MATCH', '?', 'COUNT', '1000'],
    ['SCAN', '0', 'MATCH', '', 'COUNT', '1000'],
    ['DEL', ''],
    ['SADD', 'E', ''],
    ['SSCAN', 'E', '0', 'MATCH', '*', 'COUNT', '1000'],
    ['SSCAN', 'E', '0', 'MATCH', '**', 'COUNT', '1000'],

    // ── glob edge cases through the real command path ────────────────────────────
    ['FLUSHALL'],
    ['SADD', 'G', 'a'],
    ['SSCAN', 'G', '0', 'MATCH', '[a-]', 'COUNT', '1000'],
    ['SSCAN', 'G', '0', 'MATCH', '[c-a]', 'COUNT', '1000'],
    ['SSCAN', 'G', '0', 'MATCH', '[!ab]', 'COUNT', '1000'],
    ['SSCAN', 'G', '0', 'MATCH', '[a', 'COUNT', '1000'],
    ['SSCAN', 'G', '0', 'MATCH', '[]', 'COUNT', '1000'],
    ['SSCAN', 'G', '0', 'MATCH', 'a]', 'COUNT', '1000'],
    ['SSCAN', 'G', '0', 'MATCH', '\\a', 'COUNT', '1000'],

    // Deliberately absent: the expired-key filter. Showing it needs `DEBUG
    // SET-ACTIVE-EXPIRE 0` and `DEBUG SLEEP` to stop the reference's own cycle from
    // doing the collecting, and MyRedis implements neither — so a case here would be
    // testing `DEBUG`, not `SCAN`. It was verified by hand against the reference
    // (DBSIZE 2 before the scan, 1 after) and is covered by the unit test
    // "are filtered out of SCAN, and collected on the way past".
  ],
  'cross-type': [
    ['RPUSH', 'L', 'a'],
    ['SADD', 'S', 'a'],
    ['HSET', 'H', 'f', 'v'],
    ['ZADD', 'Z', '1', 'm'],
    ['SET', 'STR', 'v'],
    ['GET', 'L'],
    ['GET', 'S'],
    ['GET', 'H'],
    ['GET', 'Z'],
    ['LPUSH', 'S', 'x'],
    ['SADD', 'H', 'x'],
    ['HSET', 'Z', 'f', 'v'],
    ['ZADD', 'L', '1', 'm'],
    ['INCR', 'L'],
    ['APPEND', 'S', 'x'],
    ['STRLEN', 'H'],
    ['SET', 'L', 'now-a-string'],
    ['TYPE', 'L'],
    ['GET', 'L'],
    ['SETNX', 'S', 'v'],
    ['DEL', 'S', 'H', 'Z'],
    ['DBSIZE'],
  ],
};

function encode(argv) {
  return Buffer.concat([
    Buffer.from(`*${argv.length}\r\n`),
    ...argv.flatMap((arg) => {
      const buffer = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), 'latin1');
      return [Buffer.from(`$${buffer.length}\r\n`), buffer, Buffer.from('\r\n')];
    }),
  ]);
}

const label = (argv) =>
  argv.map((arg) => (Buffer.isBuffer(arg) ? `<${arg.toString('hex')}>` : String(arg))).join(' ');

/** Runs every scenario on one connection, one command at a time. */
async function runAll(port, groups) {
  const socket = net.connect(port, '127.0.0.1');
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });

  const chunks = [];
  socket.on('data', (chunk) => chunks.push(chunk));

  const replies = [];
  for (const [group, commands] of groups) {
    for (const argv of [['FLUSHALL'], ...commands]) {
      chunks.length = 0;
      socket.write(encode(argv));
      // One command at a time so a reply is unambiguously attributable. Slow, but
      // this harness runs on demand, not per test.
      await new Promise((resolve) => {
        setTimeout(resolve, 6);
      });
      replies.push({
        group,
        command: label(argv),
        reply: Buffer.concat(chunks).toString('latin1'),
      });
    }
  }

  socket.destroy();
  return replies;
}

async function isReachable(port) {
  try {
    const socket = net.connect(port, '127.0.0.1');
    const reply = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(500);
      socket.on('connect', () => socket.write('PING\r\n'));
      socket.on('data', (chunk) => finish(chunk.toString('latin1')));
      socket.on('error', () => finish(''));
      socket.on('timeout', () => finish(''));
    });
    return reply.startsWith('+PONG');
  } catch {
    return false;
  }
}

function preview(text) {
  const escaped = JSON.stringify(text);
  return escaped.length > 160 ? `${escaped.slice(0, 160)}…"` : escaped;
}

async function main() {
  if (!(await isReachable(REFERENCE_PORT))) {
    process.stdout.write(
      `no reference Redis on port ${REFERENCE_PORT}; skipping command verification\n` +
        `start a disposable one with:  node scripts/reference-redis.mjs start\n`,
    );
    return 0;
  }

  const groups = Object.entries(SCENARIOS).filter(([name]) => ONLY === null || name === ONLY);
  if (groups.length === 0) {
    process.stderr.write(`unknown scenario group '${ONLY}'\n`);
    return 2;
  }

  const config = loadConfig({
    env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' },
    dotEnvPath: false,
    overrides: { 'server.port': 0 },
  });
  const server = new MyRedisServer({ config, logger: nullLogger });
  await server.start();

  const reference = await runAll(REFERENCE_PORT, groups);
  const myredis = await runAll(server.port, groups);
  await server.stop('verification-complete');

  const perGroup = new Map();
  let mismatches = 0;
  let skipped = 0;

  for (let i = 0; i < reference.length; i += 1) {
    const { group, command, reply: expected } = reference[i];
    const actual = myredis[i].reply;

    const stats = perGroup.get(group) ?? { total: 0, differ: 0, skipped: 0 };
    stats.total += 1;

    if (NON_DETERMINISTIC.has(command.split(' ')[0])) {
      // A random reply cannot be compared byte for byte. Only the *shape* is
      // checked: both must be an array, or both a bulk, or both an error.
      stats.skipped += 1;
      skipped += 1;
      if (expected[0] !== actual[0]) {
        stats.differ += 1;
        mismatches += 1;
        process.stdout.write(`DIFFER (reply type) [${group}] ${command}\n`);
        process.stdout.write(`   reference: ${preview(expected)}\n`);
        process.stdout.write(`   myredis  : ${preview(actual)}\n`);
      }
      perGroup.set(group, stats);
      continue;
    }

    const verb = command.split(' ')[0];
    if (
      expected !== actual &&
      ORDER_INSENSITIVE.has(verb) &&
      sameElements(command, expected, actual)
    ) {
      // Same members, different order. Both are valid replies.
      stats.unordered = (stats.unordered ?? 0) + 1;
      perGroup.set(group, stats);
      continue;
    }

    if (expected !== actual) {
      stats.differ += 1;
      mismatches += 1;
      process.stdout.write(`DIFFER [${group}] ${command}\n`);
      process.stdout.write(`   reference: ${preview(expected)}\n`);
      process.stdout.write(`   myredis  : ${preview(actual)}\n`);
    } else if (VERBOSE) {
      process.stdout.write(`match  [${group}] ${command}  ${preview(actual)}\n`);
    }
    perGroup.set(group, stats);
  }

  process.stdout.write('\n');
  for (const [group, stats] of perGroup) {
    const passed = stats.total - stats.differ;
    const notes = [];
    if (stats.skipped > 0) notes.push(`${stats.skipped} random, reply type only`);
    if (stats.unordered > 0) notes.push(`${stats.unordered} order-insensitive`);
    const note = notes.length > 0 ? ` (${notes.join('; ')})` : '';
    process.stdout.write(`  ${group.padEnd(13)} ${passed}/${stats.total}${note}\n`);
  }

  const total = reference.length;
  process.stdout.write(
    `\n${total - mismatches}/${total} command replies identical to reference Redis on port ${REFERENCE_PORT}` +
      `${skipped > 0 ? ` (${skipped} non-deterministic, compared by reply type)` : ''}\n`,
  );
  return mismatches === 0 ? 0 : 1;
}

process.exit(await main());
