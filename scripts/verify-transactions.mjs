#!/usr/bin/env node
/**
 * Differential verification of transactions: MyRedis vs a reference Redis.
 *
 * A third harness, because `WATCH` cannot be tested on one connection. Its entire
 * purpose is what *another* client's write does to your transaction, so every
 * interesting case needs at least two, interleaved in a fixed order. `verify-commands`
 * drives a single connection and had no way to express that.
 *
 * A scenario is a list of `[connection, argv]` steps run in order against both
 * servers, with replies compared byte for byte. Transaction replies are fully
 * deterministic — no ordering freedom, no randomness — so unlike `verify-scan` this
 * one really can compare the bytes.
 *
 * Usage:
 *   pnpm reference:start
 *   node scripts/verify-transactions.mjs [--reference-port N] [--only watch] [--verbose]
 *
 * Skips cleanly (exit 0) when no reference server is reachable. It is never pointed at
 * 6379 — see the header of `scripts/reference-redis.mjs`.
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

/** A pause, for the cases that depend on a TTL actually passing. */
const SLEEP = Symbol('sleep');
const sleep = (ms) => [SLEEP, ms];

/**
 * Scenario groups. Each step is `[connection, argv]`; `A` and `B` are two independent
 * connections to the same server.
 *
 * Every group starts with a `FLUSHALL` on `A` so it is self-contained, and ends with
 * both connections back in database 0 — `SELECT` inside `MULTI` really does leak, so
 * a group that changes database has to put it back.
 */
const SCENARIOS = {
  basics: [
    ['A', ['FLUSHALL']],
    // Queue, then run.
    ['A', ['MULTI']],
    ['A', ['SET', 'k', '1']],
    ['A', ['INCR', 'k']],
    ['A', ['GET', 'k']],
    ['A', ['EXEC']],
    ['A', ['GET', 'k']],
    // An empty transaction is legal and answers an empty array.
    ['A', ['MULTI']],
    ['A', ['EXEC']],
    // Misuse.
    ['A', ['MULTI']],
    ['A', ['MULTI']],
    ['A', ['DISCARD']],
    ['A', ['EXEC']],
    ['A', ['DISCARD']],
    ['A', ['UNWATCH']],
    // Arity.
    ['A', ['MULTI', 'x']],
    ['A', ['EXEC', 'x']],
    ['A', ['DISCARD', 'x']],
    ['A', ['UNWATCH', 'x']],
    ['A', ['WATCH']],
    // A transaction sees its own writes, in order.
    ['A', ['MULTI']],
    ['A', ['SET', 'c', '10']],
    ['A', ['INCR', 'c']],
    ['A', ['GET', 'c']],
    ['A', ['DEL', 'c']],
    ['A', ['EXISTS', 'c']],
    ['A', ['EXEC']],
    // DISCARD really discards.
    ['A', ['MULTI']],
    ['A', ['SET', 'never', '1']],
    ['A', ['DISCARD']],
    ['A', ['EXISTS', 'never']],
  ],

  errors: [
    ['A', ['FLUSHALL']],
    // A command that fails to *queue* poisons the whole transaction.
    ['A', ['MULTI']],
    ['A', ['NOSUCHCOMMAND', 'x']],
    ['A', ['SET', 'ok', '1']],
    ['A', ['EXEC']],
    ['A', ['GET', 'ok']],
    // …and the connection is out of MULTI afterwards, so a fresh one works.
    ['A', ['MULTI']],
    ['A', ['SET', 'fresh', '1']],
    ['A', ['EXEC']],
    ['A', ['GET', 'fresh']],
    // A wrong argument count poisons it the same way.
    ['A', ['MULTI']],
    ['A', ['GET']],
    ['A', ['EXEC']],
    // A command that *runs* and fails does not: the error is one element of the
    // reply and the rest of the transaction still happens. No rollback.
    ['A', ['SET', 'str', 'v']],
    ['A', ['MULTI']],
    ['A', ['SET', 'before', '1']],
    ['A', ['INCR', 'str']],
    ['A', ['LPUSH', 'str', 'x']],
    ['A', ['SET', 'after', '1']],
    ['A', ['EXEC']],
    ['A', ['MGET', 'before', 'after']],
    // WATCH inside MULTI is an error, but the command *ran*, so it does not poison
    // anything: the transaction below still executes.
    ['A', ['MULTI']],
    ['A', ['WATCH', 'k']],
    ['A', ['PING']],
    ['A', ['EXEC']],
  ],

  watch: [
    ['A', ['FLUSHALL']],
    // Another client writes it.
    ['A', ['SET', 'k', '1']],
    ['A', ['WATCH', 'k']],
    ['A', ['MULTI']],
    ['A', ['SET', 'k', 'from-A']],
    ['B', ['SET', 'k', 'from-B']],
    ['A', ['EXEC']],
    ['A', ['GET', 'k']],
    // The watcher's *own* write breaks it too. WATCH asks "did this change", not
    // "did somebody else change it".
    ['A', ['FLUSHALL']],
    ['A', ['SET', 'k', '1']],
    ['A', ['WATCH', 'k']],
    ['A', ['SET', 'k', 'same-client']],
    ['A', ['MULTI']],
    ['A', ['GET', 'k']],
    ['A', ['EXEC']],
    // A write with an identical value still breaks it: the signal is on the write,
    // not on the value changing.
    ['A', ['FLUSHALL']],
    ['A', ['SET', 'k', 'v']],
    ['A', ['WATCH', 'k']],
    ['B', ['SET', 'k', 'v']],
    ['A', ['MULTI']],
    ['A', ['GET', 'k']],
    ['A', ['EXEC']],
    // Creating a watched key that did not exist.
    ['A', ['FLUSHALL']],
    ['A', ['WATCH', 'ghost']],
    ['B', ['SET', 'ghost', 'born']],
    ['A', ['MULTI']],
    ['A', ['GET', 'ghost']],
    ['A', ['EXEC']],
    // Deleting it.
    ['A', ['FLUSHALL']],
    ['A', ['SET', 'k', 'v']],
    ['A', ['WATCH', 'k']],
    ['B', ['DEL', 'k']],
    ['A', ['MULTI']],
    ['A', ['GET', 'k']],
    ['A', ['EXEC']],
    // Several keys at once, one repeated, and only the second one moves.
    ['A', ['FLUSHALL']],
    ['A', ['MSET', 'a', '1', 'b', '2']],
    ['A', ['WATCH', 'a', 'b', 'a']],
    ['B', ['SET', 'b', 'changed']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // A watched key nobody touched, with an unrelated key written beside it.
    ['A', ['FLUSHALL']],
    ['A', ['SET', 'k', 'v']],
    ['A', ['WATCH', 'k']],
    ['B', ['SET', 'unrelated', 'x']],
    ['A', ['MULTI']],
    ['A', ['GET', 'k']],
    ['A', ['EXEC']],
  ],

  'watch-noops': [
    // Writes that change nothing do not signal, so they do not break a watch. Each
    // block re-establishes the watch from scratch.
    ['A', ['FLUSHALL']],
    ['A', ['SET', 'k', 'v']],
    ['A', ['WATCH', 'k']],
    ['B', ['SETNX', 'k', 'other']],
    ['A', ['MULTI']],
    ['A', ['GET', 'k']],
    ['A', ['EXEC']],

    ['A', ['WATCH', 'k']],
    ['B', ['DEL', 'ghost']],
    ['A', ['MULTI']],
    ['A', ['GET', 'k']],
    ['A', ['EXEC']],

    ['A', ['WATCH', 'k']],
    ['B', ['SREM', 'someset', 'nope']],
    ['A', ['MULTI']],
    ['A', ['GET', 'k']],
    ['A', ['EXEC']],

    ['A', ['WATCH', 'k']],
    ['B', ['EXPIRE', 'ghost', '100']],
    ['A', ['MULTI']],
    ['A', ['GET', 'k']],
    ['A', ['EXEC']],

    ['A', ['WATCH', 'k']],
    ['B', ['GET', 'k']],
    ['B', ['EXISTS', 'k']],
    ['B', ['TTL', 'k']],
    ['A', ['MULTI']],
    ['A', ['GET', 'k']],
    ['A', ['EXEC']],

    // …but a write that *does* change something signals, even for a collection.
    ['A', ['WATCH', 'k']],
    ['B', ['SET', 'k', 'moved']],
    ['A', ['MULTI']],
    ['A', ['GET', 'k']],
    ['A', ['EXEC']],
  ],

  'watch-lifecycle': [
    ['A', ['FLUSHALL']],
    // UNWATCH clears it.
    ['A', ['SET', 'k', 'v']],
    ['A', ['WATCH', 'k']],
    ['A', ['UNWATCH']],
    ['B', ['SET', 'k', 'changed']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // A clean EXEC clears it.
    ['A', ['WATCH', 'k']],
    ['A', ['MULTI']],
    ['A', ['EXEC']],
    ['B', ['SET', 'k', 'changed-again']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // An *aborted* EXEC clears it too.
    ['A', ['WATCH', 'k']],
    ['B', ['SET', 'k', 'x']],
    ['A', ['MULTI']],
    ['A', ['EXEC']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // DISCARD clears it.
    ['A', ['WATCH', 'k']],
    ['A', ['MULTI']],
    ['A', ['DISCARD']],
    ['B', ['SET', 'k', 'changed-once-more']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // UNWATCH *inside* MULTI is queued, and so arrives too late to help: EXEC checks
    // the watch before it runs a single queued command.
    ['A', ['WATCH', 'k']],
    ['A', ['MULTI']],
    ['A', ['UNWATCH']],
    ['A', ['PING']],
    ['B', ['SET', 'k', 'too-late']],
    ['A', ['EXEC']],
    // A queue-time error and a broken watch at once: EXECABORT wins over the nil.
    ['A', ['WATCH', 'k']],
    ['A', ['MULTI']],
    ['A', ['GET']],
    ['B', ['SET', 'k', 'both']],
    ['A', ['EXEC']],
  ],

  'watch-flush': [
    ['A', ['FLUSHALL']],
    // Flushing a database with the watched key in it breaks the watch.
    ['A', ['SET', 'k', 'v']],
    ['A', ['WATCH', 'k']],
    ['B', ['FLUSHDB']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // FLUSHALL likewise.
    ['A', ['SET', 'k', 'v']],
    ['A', ['WATCH', 'k']],
    ['B', ['FLUSHALL']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // But flushing when the watched key does **not** exist leaves it intact: the
    // flush removed nothing the watcher was waiting on.
    ['A', ['FLUSHALL']],
    ['A', ['SET', 'other', 'v']],
    ['A', ['WATCH', 'ghost']],
    ['B', ['FLUSHDB']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
  ],

  'watch-databases': [
    ['A', ['FLUSHALL']],
    // Watches are per-database: the same key name elsewhere is a different key.
    ['A', ['SET', 'k', 'in-0']],
    ['A', ['WATCH', 'k']],
    ['B', ['SELECT', '1']],
    ['B', ['SET', 'k', 'in-1']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // …and the same name in the same database does break it.
    ['A', ['WATCH', 'k']],
    ['B', ['SELECT', '0']],
    ['B', ['SET', 'k', 'in-0-again']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // SELECT inside a transaction leaks: the connection stays on the new database
    // after EXEC. Surprising, and reproduced deliberately.
    ['A', ['MULTI']],
    ['A', ['SELECT', '3']],
    ['A', ['SET', 'in3', 'yes']],
    ['A', ['EXEC']],
    ['A', ['GET', 'in3']],
    ['A', ['DBSIZE']],
    ['A', ['SELECT', '0']],
    ['A', ['GET', 'in3']],
    ['A', ['FLUSHALL']],
  ],

  'watch-expiry': [
    ['A', ['FLUSHALL']],
    // A watched key that expires breaks the watch.
    ['A', ['SET', 'k', 'v', 'PX', '50']],
    ['A', ['WATCH', 'k']],
    sleep(400),
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // A watched key whose TTL has *not* passed does not.
    ['A', ['SET', 'alive', 'v', 'PX', '30000']],
    ['A', ['WATCH', 'alive']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // Setting a TTL on a watched key is itself a write, so it breaks the watch.
    ['A', ['FLUSHALL']],
    ['A', ['SET', 'k', 'v']],
    ['A', ['WATCH', 'k']],
    ['B', ['EXPIRE', 'k', '100']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    // And so is clearing one.
    ['A', ['WATCH', 'k']],
    ['B', ['PERSIST', 'k']],
    ['A', ['MULTI']],
    ['A', ['PING']],
    ['A', ['EXEC']],
    ['A', ['FLUSHALL']],
  ],

  'watch-collections': [
    ['A', ['FLUSHALL']],
    // Every collection type signals when it is genuinely modified.
    ['A', ['RPUSH', 'L', 'a']],
    ['A', ['WATCH', 'L']],
    ['B', ['RPUSH', 'L', 'b']],
    ['A', ['MULTI']],
    ['A', ['LRANGE', 'L', '0', '-1']],
    ['A', ['EXEC']],

    ['A', ['SADD', 'S', 'a']],
    ['A', ['WATCH', 'S']],
    ['B', ['SADD', 'S', 'b']],
    ['A', ['MULTI']],
    ['A', ['SCARD', 'S']],
    ['A', ['EXEC']],

    // Adding a member that is already there changes nothing, so no signal.
    ['A', ['WATCH', 'S']],
    ['B', ['SADD', 'S', 'a']],
    ['A', ['MULTI']],
    ['A', ['SCARD', 'S']],
    ['A', ['EXEC']],

    ['A', ['HSET', 'H', 'f', 'v']],
    ['A', ['WATCH', 'H']],
    ['B', ['HSET', 'H', 'f2', 'v2']],
    ['A', ['MULTI']],
    ['A', ['HLEN', 'H']],
    ['A', ['EXEC']],

    ['A', ['ZADD', 'Z', '1', 'm']],
    ['A', ['WATCH', 'Z']],
    ['B', ['ZADD', 'Z', '2', 'm2']],
    ['A', ['MULTI']],
    ['A', ['ZCARD', 'Z']],
    ['A', ['EXEC']],

    // Emptying a collection deletes the key, which is certainly a change.
    ['A', ['WATCH', 'Z']],
    ['B', ['ZREM', 'Z', 'm', 'm2']],
    ['A', ['MULTI']],
    ['A', ['EXISTS', 'Z']],
    ['A', ['EXEC']],
  ],
};

// ── the wire ──────────────────────────────────────────────────────────────────

function encode(argv) {
  return Buffer.from(
    `*${argv.length}\r\n` +
      argv.map((a) => `$${Buffer.byteLength(a, 'latin1')}\r\n${a}\r\n`).join(''),
    'latin1',
  );
}

/** Index just past one complete reply, or null when more bytes are needed. */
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

async function isReachable(port) {
  try {
    (await connect(port)).close();
    return true;
  } catch {
    return false;
  }
}

/** Runs every group against one server, returning a flat list of replies. */
async function runAll(port, groups) {
  const results = [];
  for (const [group, steps] of groups) {
    const clients = new Map();
    const client = async (name) => {
      if (!clients.has(name)) clients.set(name, await connect(port));
      return clients.get(name);
    };

    for (const step of steps) {
      if (step[0] === SLEEP) {
        await new Promise((resolve) => {
          setTimeout(resolve, step[1]);
        });
        continue;
      }
      const [name, argv] = step;
      const connection = await client(name);
      results.push({ group, name, command: argv.join(' '), reply: await connection.send(argv) });
    }

    for (const connection of clients.values()) connection.close();
  }
  return results;
}

const preview = (text) =>
  text.length > 110 ? `${JSON.stringify(text.slice(0, 110))}…` : JSON.stringify(text);

async function main() {
  if (!(await isReachable(REFERENCE_PORT))) {
    process.stdout.write(
      `no reference Redis on port ${REFERENCE_PORT}; skipping transaction verification\n` +
        `start a disposable one with:  pnpm reference:start\n`,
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

  for (let i = 0; i < reference.length; i += 1) {
    const { group, name, command, reply: expected } = reference[i];
    const actual = myredis[i].reply;

    const stats = perGroup.get(group) ?? { total: 0, differ: 0 };
    stats.total += 1;

    if (expected !== actual) {
      stats.differ += 1;
      mismatches += 1;
      process.stdout.write(`DIFFER [${group}] (${name}) ${command}\n`);
      process.stdout.write(`   reference: ${preview(expected)}\n`);
      process.stdout.write(`   myredis  : ${preview(actual)}\n`);
    } else if (VERBOSE) {
      process.stdout.write(`  [${group}] (${name}) ${command.padEnd(34)} ${preview(actual)}\n`);
    }
    perGroup.set(group, stats);
  }

  process.stdout.write('\n');
  for (const [group, stats] of perGroup) {
    process.stdout.write(
      `  ${group.padEnd(18)} ${stats.total - stats.differ}/${stats.total}` +
        `${stats.differ > 0 ? '   <-- differs' : ''}\n`,
    );
  }

  const total = reference.length;
  process.stdout.write('\n');
  if (mismatches === 0) {
    process.stdout.write(
      `${total}/${total} transaction replies identical to reference Redis on port ${REFERENCE_PORT}\n\n`,
    );
    return 0;
  }
  process.stdout.write(`${mismatches} of ${total} replies differ\n\n`);
  return 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
