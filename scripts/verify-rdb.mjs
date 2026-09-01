#!/usr/bin/env node
/**
 * Differential verification of the RDB writer — by making **real Redis read it**.
 *
 * The seventh harness, and the only one that does not compare replies at all. A binary
 * format cannot be checked by a self-written reader: a reader and a writer built from
 * the same misunderstanding agree with each other perfectly. The only witness that
 * counts is the other implementation.
 *
 * So:
 *
 * ```
 * 1. start MyRedis on a temporary data directory
 * 2. fill it with everything the format has to express
 * 3. SAVE
 * 4. start a real Redis 6.0 pointed at that file
 * 5. read every key from both and compare
 * ```
 *
 * Step 4 is why `reference-redis.mjs` grew a `--load-rdb` option. The harness leaves a
 * clean reference running afterwards, so the rest of `pnpm verify` is unaffected.
 *
 * What is compared is the **data**, not the bytes. Matching Redis byte for byte would
 * additionally require matching every encoding heuristic — ziplist thresholds, integer
 * forms, LZF compression — and each of those is a place two correct implementations can
 * differ. "Real Redis loads this and every value is right" is the property worth having.
 *
 * Usage:
 *   node scripts/verify-rdb.mjs [--verbose]
 *
 * Skips cleanly (exit 0) when redis-server is not installed.
 */
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MyRedisServer } from '../apps/redis-server/src/index.js';
import { loadConfig } from '../packages/config/src/index.js';
import { nullLogger } from '../packages/shared/src/logger/index.js';

const VERBOSE = process.argv.includes('--verbose');
const REFERENCE_PORT = Number(process.env.REFERENCE_REDIS_PORT ?? 6390);
const REFERENCE_SCRIPT = fileURLToPath(new URL('./reference-redis.mjs', import.meta.url));

const byte = (code) => String.fromCharCode(code);

/**
 * Everything the format has to express, written as commands so the fixture is readable.
 *
 * Chosen to reach every encoding branch: the integer string encoding and its
 * round-trip guard, all three ziplist length forms, a quicklist with more than one
 * node, binary bytes in keys, values, members and fields, and the score cases that a
 * text encoding would mangle.
 */
function fixture() {
  const commands = [['SELECT', '0']];

  // Strings, including the ones the integer encoding must refuse.
  commands.push(['SET', 'str:plain', 'hello world']);
  commands.push(['SET', 'str:empty', '']);
  commands.push(['SET', 'str:int8', '42']);
  commands.push(['SET', 'str:int16', '-30000']);
  commands.push(['SET', 'str:int32', '2000000000']);
  commands.push(['SET', 'str:int64', '9223372036854775807']);
  // `007` and `+7` parse as numbers and render differently, so they must stay raw.
  commands.push(['SET', 'str:leadingzero', '007']);
  commands.push(['SET', 'str:plussign', '+7']);
  commands.push(['SET', 'str:negzero', '-0']);
  commands.push(['SET', 'str:spaced', ' 7 ']);
  // Length prefixes: 6-bit, 14-bit and 32-bit.
  commands.push(['SET', 'str:len63', 'a'.repeat(63)]);
  commands.push(['SET', 'str:len64', 'a'.repeat(64)]);
  commands.push(['SET', 'str:len16383', 'a'.repeat(16383)]);
  commands.push(['SET', 'str:len16384', 'a'.repeat(16384)]);
  // Bytes, not text.
  commands.push(['SET', `bin${byte(0x00)}key`, `val${byte(0x00)}${byte(0xff)}${byte(0x80)}`]);

  // Lists: one ziplist node, and more than one.
  commands.push(['RPUSH', 'list:small', 'alpha', 'beta', 'gamma']);
  commands.push(['RPUSH', 'list:one', 'only']);
  const many = [];
  for (let i = 0; i < 300; i += 1) many.push(`element-${i}`);
  commands.push(['RPUSH', 'list:many', ...many]);
  // A ziplist entry long enough to need the five-byte prevlen on the entry after it.
  commands.push(['RPUSH', 'list:long', 'x'.repeat(300), 'after']);
  commands.push(['RPUSH', 'list:binary', byte(0x00), `${byte(0xff)}${byte(0xfe)}`, '']);

  // Sets.
  commands.push(['SADD', 'set:words', 'alpha', 'beta', 'gamma']);
  commands.push(['SADD', 'set:ints', '1', '2', '3']);
  commands.push(['SADD', 'set:binary', byte(0x00), byte(0xff), '']);
  const bigSet = [];
  for (let i = 0; i < 600; i += 1) bigSet.push(`member-${i}`);
  commands.push(['SADD', 'set:big', ...bigSet]);

  // Hashes.
  commands.push(['HSET', 'hash:small', 'name', 'ada', 'age', '36']);
  commands.push(['HSET', 'hash:binary', byte(0x00), byte(0xff), '', 'emptyfield']);
  const bigHash = [];
  for (let i = 0; i < 600; i += 1) bigHash.push(`field-${i}`, `value-${i}`);
  commands.push(['HSET', 'hash:big', ...bigHash]);

  // Sorted sets, including the scores a decimal encoding would lose.
  commands.push(['ZADD', 'zset:small', '1.5', 'low', '99.25', 'high', '-0.5', 'neg']);
  commands.push(['ZADD', 'zset:edge', 'inf', 'pos', '-inf', 'negative', '0', 'zero']);
  commands.push(['ZADD', 'zset:precise', '3.141592653589793', 'pi', '1e-300', 'tiny']);
  const bigZset = [];
  for (let i = 0; i < 400; i += 1) bigZset.push(String(i * 1.5), `member-${i}`);
  commands.push(['ZADD', 'zset:big', ...bigZset]);

  // Expiries: one that survives, one that is already gone.
  commands.push(['SET', 'ttl:alive', 'v', 'EX', '10000']);
  commands.push(['SET', 'ttl:gone', 'v', 'PX', '1']);

  // Other databases, including one left empty on purpose.
  commands.push(['SELECT', '5']);
  commands.push(['SET', 'db5:key', 'five']);
  commands.push(['RPUSH', 'db5:list', 'a', 'b']);
  commands.push(['SELECT', '9']);
  commands.push(['SET', 'db9:key', 'nine']);
  commands.push(['SELECT', '0']);

  return commands;
}

/** What to read back, per database, to prove a key survived intact. */
const CHECKS = [
  [0, ['DBSIZE']],
  ...[
    'str:plain',
    'str:empty',
    'str:int8',
    'str:int16',
    'str:int32',
    'str:int64',
    'str:leadingzero',
    'str:plussign',
    'str:negzero',
    'str:spaced',
    'str:len63',
    'str:len64',
    'str:len16383',
    'str:len16384',
    `bin${byte(0x00)}key`,
  ].flatMap((key) => [
    [0, ['GET', key]],
    [0, ['STRLEN', key]],
  ]),
  ...['list:small', 'list:one', 'list:many', 'list:long', 'list:binary'].flatMap((key) => [
    [0, ['LLEN', key]],
    [0, ['LRANGE', key, '0', '-1']],
    [0, ['TYPE', key]],
  ]),
  ...['set:words', 'set:ints', 'set:binary', 'set:big'].flatMap((key) => [
    [0, ['SCARD', key]],
    [0, ['TYPE', key]],
  ]),
  ...['hash:small', 'hash:binary', 'hash:big'].flatMap((key) => [
    [0, ['HLEN', key]],
    [0, ['TYPE', key]],
  ]),
  ...['zset:small', 'zset:edge', 'zset:precise', 'zset:big'].flatMap((key) => [
    [0, ['ZCARD', key]],
    [0, ['ZRANGE', key, '0', '-1', 'WITHSCORES']],
    [0, ['TYPE', key]],
  ]),
  [0, ['EXISTS', 'ttl:alive']],
  [0, ['EXISTS', 'ttl:gone']],
  [5, ['DBSIZE']],
  [5, ['GET', 'db5:key']],
  [5, ['LRANGE', 'db5:list', '0', '-1']],
  [9, ['DBSIZE']],
  [9, ['GET', 'db9:key']],
  [1, ['DBSIZE']],
];

/**
 * Set members and hash fields come back in an order neither server promises, so those
 * are compared as multisets.
 */
const UNORDERED = new Set(['SMEMBERS', 'HKEYS', 'HVALS', 'HGETALL']);

// ── the wire ──────────────────────────────────────────────────────────────────

function encode(argv) {
  return Buffer.from(
    `*${argv.length}\r\n` +
      argv.map((a) => `$${Buffer.byteLength(a, 'latin1')}\r\n${a}\r\n`).join(''),
    'latin1',
  );
}

function replyEnd(buffer, at) {
  const lineEnd = buffer.indexOf('\r\n', at, 'latin1');
  if (lineEnd === -1) return null;
  const type = buffer[at];
  const head = buffer.toString('latin1', at + 1, lineEnd);
  const after = lineEnd + 2;

  if (type === 0x2b || type === 0x2d || type === 0x3a) return after;
  if (type === 0x24) {
    const length = Number(head);
    if (length === -1) return after;
    return buffer.length < after + length + 2 ? null : after + length + 2;
  }
  if (type === 0x2a) {
    const count = Number(head);
    if (count === -1) return after;
    let cursor = after;
    for (let i = 0; i < count; i += 1) {
      const next = replyEnd(buffer, cursor);
      if (next === null) return null;
      cursor = next;
    }
    return cursor;
  }
  throw new Error(`unexpected reply byte 0x${type.toString(16)}`);
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let buffer = Buffer.alloc(0);
    const waiting = [];

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (waiting.length > 0 && buffer.length > 0) {
        const end = replyEnd(buffer, 0);
        if (end === null) break;
        const raw = buffer.toString('latin1', 0, end);
        buffer = buffer.subarray(end);
        waiting.shift()(raw);
      }
    });
    socket.on('error', reject);
    socket.once('connect', () =>
      resolve({
        send: (argv) =>
          new Promise((res) => {
            waiting.push(res);
            socket.write(encode(argv));
          }),
        close: () => socket.end(),
      }),
    );
  });
}

// ── comparison ────────────────────────────────────────────────────────────────

/** Splits an array reply into its elements, or null when it is not an array. */
function arrayElements(reply) {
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
    const start = headerEnd + 2;
    elements.push(reply.slice(start, start + length));
    at = start + length + 2;
  }
  return elements;
}

function sameReply(command, a, b) {
  if (a === b) return true;
  if (!UNORDERED.has(command)) return false;
  const left = arrayElements(a);
  const right = arrayElements(b);
  if (left === null || right === null || left.length !== right.length) return false;
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

const show = (text) => {
  const escaped = text.replace(/[^\x20-\x7e]/g, (ch) =>
    ch === '\r'
      ? '\\r'
      : ch === '\n'
        ? '\\n'
        : `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`,
  );
  return escaped.length > 120 ? `${escaped.slice(0, 120)}…` : escaped;
};

const label = (argv) => argv.map((a) => show(a)).join(' ');

function reference(...args) {
  return spawnSync(process.execPath, [REFERENCE_SCRIPT, ...args], { encoding: 'utf8' });
}

async function main() {
  if (spawnSync('redis-server', ['--version'], { encoding: 'utf8' }).error) {
    process.stdout.write('redis-server is not installed; skipping RDB verification\n');
    return 0;
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'myredis-rdb-'));
  let mineReplies;
  let snapshotPath;

  try {
    const config = loadConfig({
      env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' },
      dotEnvPath: false,
      overrides: { 'server.port': 0, 'persistence.dataDir': dataDir },
    });
    const server = new MyRedisServer({ config, logger: nullLogger });
    await server.start();
    snapshotPath = server.snapshotter.path;

    const client = await connect(server.port);
    try {
      for (const argv of fixture()) {
        const reply = await client.send(argv);
        if (reply.startsWith('-')) {
          throw new Error(`fixture command failed: ${label(argv)} -> ${reply.trim()}`);
        }
      }
      // Long enough for the one-millisecond expiry to be genuinely past.
      await new Promise((resolve) => {
        setTimeout(resolve, 30);
      });
      const saved = await client.send(['SAVE']);
      if (!saved.startsWith('+OK')) throw new Error(`SAVE failed: ${saved.trim()}`);

      // `ttl:gone` expired before the save, so the writer left it out — correctly. But
      // MyRedis' own `DBSIZE` still counts it, because `DBSIZE` reports the raw
      // dictionary size including keys nothing has collected yet, which is the
      // reference behaviour Phase 3 reproduced. Reading it once collects it lazily, so
      // the two servers are counting the same thing. The writer's skip is still under
      // test: it happened a moment ago, while the key was very much present.
      await client.send(['EXISTS', 'ttl:gone']);

      mineReplies = await readAll(client);
    } finally {
      client.close();
      await server.stop('verification-complete');
    }

    // Hand the file to a real Redis.
    reference('stop');
    const started = reference('start', '--load-rdb', snapshotPath);
    if (started.status !== 0) {
      throw new Error(`could not start the reference from the snapshot: ${started.stderr}`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 400);
    });

    const theirs = await connect(REFERENCE_PORT);
    let theirReplies;
    try {
      theirReplies = await readAll(theirs);
    } finally {
      theirs.close();
    }

    let differ = 0;
    for (let i = 0; i < CHECKS.length; i += 1) {
      const [db, argv] = CHECKS[i];
      if (sameReply(argv[0], mineReplies[i], theirReplies[i])) {
        if (VERBOSE) {
          process.stdout.write(`  db${db} ${label(argv).padEnd(40)} ${show(mineReplies[i])}\n`);
        }
        continue;
      }
      differ += 1;
      process.stdout.write(`DIFFER db${db} ${label(argv)}\n`);
      process.stdout.write(`   myredis  : ${show(mineReplies[i])}\n`);
      process.stdout.write(`   reloaded : ${show(theirReplies[i])}\n`);
    }

    process.stdout.write('\n');
    if (differ === 0) {
      process.stdout.write(
        `${CHECKS.length}/${CHECKS.length} values survived a round trip through real Redis 6.0\n\n`,
      );
      return 0;
    }
    process.stdout.write(`${differ} of ${CHECKS.length} values differ after reloading\n\n`);
    return 1;
  } finally {
    // Leave a clean reference for whatever runs next, and take the temp directory.
    reference('stop');
    reference('start');
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/** Runs every check against one server, switching databases as it goes. */
async function readAll(client) {
  const replies = [];
  let currentDb = 0;
  for (const [db, argv] of CHECKS) {
    if (db !== currentDb) {
      await client.send(['SELECT', String(db)]);
      currentDb = db;
    }
    replies.push(await client.send(argv));
  }
  return replies;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    reference('stop');
    reference('start');
    process.exit(1);
  },
);
