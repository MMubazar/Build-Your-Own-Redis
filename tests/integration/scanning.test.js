import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startTestServer } from '../helpers/test-server.js';

const run = promisify(execFile);

/**
 * Scanning against a running server, over a real socket.
 *
 * The unit suite covers cursor mechanics and wire bytes; the differential harnesses
 * compare complete iterations against real Redis. What is left for this file is what
 * only a live server shows:
 *
 *  - that **`redis-cli --scan`** — a real client driving the cursor loop with its own
 *    idea of how `SCAN` works — retrieves the whole keyspace;
 *  - that a scan in progress does not stop other clients being served, which is §16's
 *    actual requirement and not something a unit test can observe;
 *  - that a large iteration comes back complete across thousands of round trips.
 */

const multibulk = (...args) =>
  `*${args.length}\r\n${args
    .map((arg) => `$${Buffer.byteLength(arg, 'latin1')}\r\n${arg}\r\n`)
    .join('')}`;

/**
 * Reads one `*2 <cursor> <array>` reply out of a raw latin1 buffer.
 *
 * Returns `null` rather than throwing whenever the reply is not yet complete, because
 * it doubles as the `readUntil` predicate — a reply arrives across however many TCP
 * segments the kernel chooses, and "not finished yet" is the normal case, not an error.
 */
function tryParseScanReply(text) {
  const match = /^\*2\r\n\$(\d+)\r\n([\s\S]*)$/.exec(text);
  if (match === null) return null;

  const cursorLength = Number(match[1]);
  if (match[2].length < cursorLength + 2) return null;
  const cursor = match[2].slice(0, cursorLength);
  const rest = match[2].slice(cursorLength + 2);

  const array = /^\*(\d+)\r\n([\s\S]*)$/.exec(rest);
  if (array === null) return null;

  const count = Number(array[1]);
  const items = [];
  let at = 0;
  for (let i = 0; i < count; i += 1) {
    const header = /^\$(\d+)\r\n/.exec(array[2].slice(at));
    if (header === null) return null;
    const length = Number(header[1]);
    at += header[0].length;
    if (array[2].length < at + length + 2) return null;
    items.push(array[2].slice(at, at + length));
    at += length + 2;
  }
  return { cursor, items };
}

/** The same, but for a buffer that is known to hold a whole reply. */
function parseScanReply(text) {
  const page = tryParseScanReply(text);
  expect(page, `not a complete scan reply: ${JSON.stringify(text.slice(0, 80))}`).not.toBeNull();
  return page;
}

/** @type {Awaited<ReturnType<typeof startTestServer>>} */
let harness;

beforeAll(async () => {
  harness = await startTestServer();
});

afterAll(async () => {
  await harness?.stop();
});

/**
 * Empties the database, then loads `count` keys in one pipelined batch.
 *
 * The flush is what makes each test self-contained: these tests share one server, and
 * a keyspace count is only meaningful if the keyspace holds nothing else. Without it
 * this file passed or failed depending on the order the tests happened to run in.
 *
 * `clear()` first and `>=` rather than `===`: an earlier command's `+OK` still in the
 * buffer would put the running count permanently one past the target, and the wait
 * would then time out having actually succeeded.
 */
async function loadKeys(client, count, prefix = 'key:') {
  client.clear();
  client.send(multibulk('FLUSHDB'));
  await client.readUntil('+OK');
  client.clear();

  let payload = '';
  for (let i = 0; i < count; i += 1) payload += multibulk('SET', `${prefix}${i}`, 'v');
  client.send(payload);
  await client.readUntil((text) => (text.match(/\+OK/g) ?? []).length >= count, {
    timeoutMs: 10_000,
  });
  client.clear();
}

/** Drives a complete iteration over a raw socket. */
async function iterate(client, options = []) {
  const found = [];
  let cursor = '0';
  let roundTrips = 0;

  do {
    client.clear();
    client.send(multibulk('SCAN', cursor, ...options));
    const raw = await client.readUntil((text) => tryParseScanReply(text) !== null);
    const page = parseScanReply(raw);
    cursor = page.cursor;
    found.push(...page.items);
    roundTrips += 1;
    expect(roundTrips).toBeLessThan(20_000);
  } while (cursor !== '0');

  return { found, roundTrips };
}

describe('a complete iteration over a real socket', () => {
  it('returns every key across many round trips', async () => {
    const client = await harness.connect();
    await loadKeys(client, 2000);

    const { found, roundTrips } = await iterate(client);

    expect(new Set(found).size).toBe(2000);
    // Default COUNT is 10, so this must genuinely have paginated. If the server
    // returned everything at once, `SCAN` would be `KEYS` with extra steps.
    expect(roundTrips).toBeGreaterThan(150);
  });

  it('honours MATCH and TYPE end to end', async () => {
    const client = await harness.connect();
    client.clear();
    client.send(
      multibulk('FLUSHDB') +
        multibulk('SET', 'user:1', 'v') +
        multibulk('SET', 'user:2', 'v') +
        multibulk('RPUSH', 'user:list', 'v') +
        multibulk('SET', 'other', 'v'),
    );
    await client.readUntil((text) => (text.match(/\+OK|:1/g) ?? []).length >= 5);

    expect((await iterate(client, ['MATCH', 'user:*'])).found.sort()).toEqual([
      'user:1',
      'user:2',
      'user:list',
    ]);
    expect((await iterate(client, ['MATCH', 'user:*', 'TYPE', 'string'])).found.sort()).toEqual([
      'user:1',
      'user:2',
    ]);
  });
});

describe('other clients keep being served during a scan', () => {
  it('answers PING on a second connection between every page', async () => {
    // §16's actual requirement. A unit test cannot show this: it needs two sockets and
    // a server that is genuinely interleaving them.
    const scanner = await harness.connect();
    const pinger = await harness.connect();
    await loadKeys(scanner, 3000);

    let cursor = '0';
    let pages = 0;
    let pongs = 0;
    const found = new Set();

    do {
      scanner.clear();
      scanner.send(multibulk('SCAN', cursor, 'COUNT', '20'));
      const raw = await scanner.readUntil((text) => tryParseScanReply(text) !== null);
      const page = parseScanReply(raw);
      cursor = page.cursor;
      for (const key of page.items) found.add(key);
      pages += 1;

      // Interleaved on a different connection, mid-iteration.
      pinger.clear();
      pinger.send(multibulk('PING'));
      expect(await pinger.readUntil('+PONG')).toBe('+PONG\r\n');
      pongs += 1;
    } while (cursor !== '0');

    expect(found.size).toBe(3000);
    expect(pongs).toBe(pages);
    expect(pages).toBeGreaterThan(100);
  });

  it('lets another client write to the keyspace mid-iteration', async () => {
    const scanner = await harness.connect();
    const writer = await harness.connect();
    await loadKeys(scanner, 1000, 'stable:');

    let cursor = '0';
    let added = 0;
    const found = new Set();

    do {
      scanner.clear();
      scanner.send(multibulk('SCAN', cursor, 'COUNT', '20'));
      const raw = await scanner.readUntil((text) => tryParseScanReply(text) !== null);
      const page = parseScanReply(raw);
      cursor = page.cursor;
      for (const key of page.items) found.add(key);

      // Keys created during the iteration are owed nothing, and must not break it.
      writer.clear();
      writer.send(multibulk('SET', `added:${added}`, 'v'));
      await writer.readUntil('+OK');
      added += 1;
    } while (cursor !== '0');

    const stable = [...found].filter((key) => key.startsWith('stable:'));
    // Every key present for the whole iteration comes back. That is the guarantee.
    expect(stable).toHaveLength(1000);
    expect(added).toBeGreaterThan(40);
  });
});

/**
 * The real client. Every other test here asserts on bytes MyRedis produced, which
 * proves self-consistency and not interoperability — `redis-cli --scan` runs the
 * cursor loop its own way and would reject a reply shape it did not recognise.
 *
 * Skipped when `redis-cli` is absent, which is a real gap when it happens rather than
 * a pass.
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

describe.skipIf(!available)('redis-cli --scan', () => {
  beforeAll(async () => {
    // Loaded once for the block: the second case must not depend on the first having
    // run, or on the order vitest chooses.
    const client = await harness.connect();
    await loadKeys(client, 1500, 'cli:');
  });

  it('retrieves the whole keyspace', async () => {
    const { stdout } = await run('redis-cli', ['-p', String(harness.port), '--scan']);
    const keys = stdout.split('\n').filter((line) => line.length > 0);

    expect(new Set(keys).size).toBe(1500);
  });

  it('filters with --pattern', async () => {
    const { stdout } = await run('redis-cli', [
      '-p',
      String(harness.port),
      '--scan',
      '--pattern',
      'cli:12?',
    ]);
    const keys = stdout.split('\n').filter((line) => line.length > 0);

    // cli:120 through cli:129.
    expect(keys.sort()).toEqual([
      'cli:120',
      'cli:121',
      'cli:122',
      'cli:123',
      'cli:124',
      'cli:125',
      'cli:126',
      'cli:127',
      'cli:128',
      'cli:129',
    ]);
  });
});
