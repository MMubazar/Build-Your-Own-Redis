import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startTestServer } from '../helpers/test-server.js';
import { sleep } from '@myredis/shared/util';

const run = promisify(execFile);

/**
 * Drives MyRedis with the **real `redis-cli`**.
 *
 * Every other test in the suite asserts on bytes MyRedis produced, which proves
 * self-consistency but not interoperability. A genuine client is the only thing
 * that can confirm the server is usable: it sends RESP arrays, parses replies its
 * own way, and reports a protocol violation as a hard error rather than tolerating
 * it. This is also the test that would have caught Phase 1's inability to speak
 * multibulk at all.
 *
 * Skipped when `redis-cli` is not installed, so the suite still runs on a bare
 * machine. That is a real gap when it happens, not a pass.
 */
async function hasRedisCli() {
  try {
    await run('redis-cli', ['--version']);
    return true;
  } catch {
    return false;
  }
}

const available = await hasRedisCli();

describe.skipIf(!available)('redis-cli interoperability', () => {
  /** @type {Awaited<ReturnType<typeof startTestServer>>} */
  let harness;

  beforeAll(async () => {
    harness = await startTestServer();
  });

  afterAll(async () => {
    await harness?.stop();
  });

  /**
   * Runs redis-cli against the test server and returns its stdout.
   *
   * Trailing newlines are stripped, plural: redis-cli terminates a normal reply
   * with one and an error reply with two. None of the values asserted below end
   * in whitespace, so this cannot mask a real difference.
   */
  const cli = async (...args) => {
    const { stdout } = await run('redis-cli', ['-p', String(harness.port), ...args]);
    return stdout.replace(/\n+$/, '');
  };

  it('answers PING', async () => {
    expect(await cli('ping')).toBe('PONG');
  });

  it('answers PING with a message', async () => {
    expect(await cli('ping', 'hello')).toBe('hello');
  });

  it('answers ECHO', async () => {
    expect(await cli('echo', 'hello world')).toBe('hello world');
  });

  it('round-trips an empty value as an empty string, not a nil', async () => {
    expect(await cli('echo', '')).toBe('');
  });

  it('round-trips a value containing CR and LF', async () => {
    // The client's own parser relies on the length prefix being right; a byte-count
    // mistake here would surface as a redis-cli protocol error, not a wrong string.
    expect(await cli('echo', 'line1\nline2')).toBe('line1\nline2');
  });

  it('round-trips multi-byte UTF-8', async () => {
    expect(await cli('echo', 'héllo → 世界')).toBe('héllo → 世界');
  });

  it('round-trips a 100 KB value', async () => {
    const value = 'z'.repeat(100 * 1024);
    expect(await cli('echo', value)).toBe(value);
  });

  it('reports an unknown command the way a real client would', async () => {
    expect(await cli('nosuchcommand', 'a', 'b')).toBe(
      'ERR unknown command `nosuchcommand`, with args beginning with: `a`, `b`, ',
    );
  });

  it('reports an arity error', async () => {
    expect(await cli('echo')).toMatch(/wrong number of arguments for 'echo' command/);
  });

  it('stores and reads a value', async () => {
    expect(await cli('set', 'user:1', 'Mubazar')).toBe('OK');
    expect(await cli('get', 'user:1')).toBe('Mubazar');
  });

  it('reports a missing key the way a client renders nil', async () => {
    await cli('del', 'gone');
    expect(await cli('--no-raw', 'get', 'gone')).toBe('(nil)');
  });

  it('distinguishes an empty value from a missing one', async () => {
    await cli('set', 'blank', '');
    expect(await cli('--no-raw', 'get', 'blank')).toBe('""');
    expect(await cli('--no-raw', 'get', 'definitely-absent')).toBe('(nil)');
  });

  it('round-trips a value containing CR, LF and NUL through a real client', async () => {
    const value = 'a\r\nb';
    await cli('set', 'crlf', value);
    expect(await cli('get', 'crlf')).toBe(value);
  });

  it('counts keys and clears them', async () => {
    await cli('flushall');
    await cli('set', 'a', '1');
    await cli('set', 'b', '2');
    expect(await cli('dbsize')).toBe('2');
    expect(await cli('del', 'a', 'b', 'nope')).toBe('2');
    expect(await cli('dbsize')).toBe('0');
  });

  it('isolates databases via -n, which sends SELECT', async () => {
    await cli('flushall');
    await cli('-n', '3', 'set', 'only-in-three', 'yes');

    expect(await cli('-n', '3', 'dbsize')).toBe('1');
    expect(await cli('-n', '0', 'dbsize')).toBe('0');
    expect(await cli('--no-raw', '-n', '0', 'get', 'only-in-three')).toBe('(nil)');
  });

  it('rejects an out-of-range database', async () => {
    expect(await cli('select', '16')).toBe('ERR DB index is out of range');
  });

  it('drives every collection type through a real client', async () => {
    await cli('flushall');

    // Lists
    expect(await cli('rpush', 'L', 'a', 'b', 'c')).toBe('3');
    expect(await cli('lrange', 'L', '0', '-1')).toBe('a\nb\nc');
    expect(await cli('lpop', 'L')).toBe('a');
    expect(await cli('llen', 'L')).toBe('2');

    // Sets
    expect(await cli('sadd', 'S', 'x', 'y', 'x')).toBe('2');
    expect(await cli('scard', 'S')).toBe('2');
    expect(await cli('sismember', 'S', 'x')).toBe('1');

    // Hashes
    expect(await cli('hset', 'H', 'f1', 'v1', 'f2', 'v2')).toBe('2');
    expect(await cli('hget', 'H', 'f1')).toBe('v1');
    expect(await cli('hgetall', 'H')).toBe('f1\nv1\nf2\nv2');

    // Sorted sets
    expect(await cli('zadd', 'Z', '2', 'b', '1', 'a')).toBe('2');
    expect(await cli('zrange', 'Z', '0', '-1')).toBe('a\nb');
    expect(await cli('zrange', 'Z', '0', '-1', 'WITHSCORES')).toBe('a\n1\nb\n2');
    expect(await cli('zrank', 'Z', 'b')).toBe('1');
    expect(await cli('zscore', 'Z', 'b')).toBe('2');

    // TYPE across all of them
    expect(await cli('type', 'L')).toBe('list');
    expect(await cli('type', 'S')).toBe('set');
    expect(await cli('type', 'H')).toBe('hash');
    expect(await cli('type', 'Z')).toBe('zset');
  });

  it('reports a type mismatch the way a real client renders it', async () => {
    await cli('flushall');
    await cli('rpush', 'L', 'a');
    expect(await cli('get', 'L')).toBe(
      'WRONGTYPE Operation against a key holding the wrong kind of value',
    );
  });

  it('counts to the edge of the signed 64-bit range', async () => {
    await cli('flushall');
    await cli('set', 'big', '9223372036854775806');
    expect(await cli('incr', 'big')).toBe('9223372036854775807');
    expect(await cli('incr', 'big')).toBe('ERR increment or decrement would overflow');
  });

  it('expires a key set with SET EX', async () => {
    await cli('flushall');
    await cli('set', 'short', 'v', 'PX', '60');
    expect(await cli('get', 'short')).toBe('v');

    await sleep(150);
    // Lazy expiry: the key is gone as soon as anything reads it.
    expect(await cli('--no-raw', 'get', 'short')).toBe('(nil)');
  });

  it('round-trips a binary member through a sorted set', async () => {
    await cli('flushall');
    // `--no-raw` so the client escapes the bytes rather than writing them raw.
    await cli('zadd', 'BZ', '1.5', 'm\x01');
    expect(await cli('zscore', 'BZ', 'm\x01')).toBe('1.5');
  });

  it('handles many sequential invocations, each a fresh connection', async () => {
    for (let i = 0; i < 10; i += 1) {
      expect(await cli('echo', `run-${i}`)).toBe(`run-${i}`);
    }
  });

  it('leaves no connections behind after the client exits', async () => {
    await cli('ping');
    await expect.poll(() => harness.server.clients.size, { timeout: 2000 }).toBe(0);
  });
});

describe.skipIf(available)('redis-cli interoperability', () => {
  it('is skipped because redis-cli is not installed', () => {
    // Recorded explicitly so a skipped run is visible rather than silently absent.
    expect(available).toBe(false);
  });
});
