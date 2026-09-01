#!/usr/bin/env node
/**
 * Differential verification of blocking commands: MyRedis vs a reference Redis.
 *
 * The fifth harness. It borrows pub/sub's step model — connections keep raw byte
 * buffers, a step either sends or **drains** — because a blocked client is in exactly
 * the same position as a subscriber: it is owed a reply that has not arrived, and the
 * only honest question to ask is "what has this socket received so far?"
 *
 * What blocking adds is *time*. A step can wait, and the interesting assertions are
 * often that a connection has received **nothing** yet.
 *
 * Two things are deliberately not compared:
 *
 * - **When a timeout fires.** Both servers are asked for the same timeout and both
 *   must eventually answer `*-1`; the reference checks blocked clients on its `hz`
 *   cron and overshoots by up to 100ms, MyRedis arms a timer per waiter and does not.
 *   Only the reply is compared, after a window long enough for both.
 * - **Sub-millisecond timeouts.** `BLPOP k 0.001` blocks forever on the reference and
 *   for one millisecond here; see `docs/blocking.md`. It is a documented long-double
 *   rounding difference, so it is left out rather than quietly tolerated.
 *
 * Usage:
 *   pnpm reference:start
 *   node scripts/verify-blocking.mjs [--reference-port N] [--only fifo] [--verbose]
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

/** Enough for a loopback round trip plus whatever it triggers. */
const SETTLE_MS = 70;
/** Comfortably longer than the reference's 100ms cron granularity. */
const TIMEOUT_WINDOW_MS = 700;

const send = (who, ...argv) => ({ kind: 'send', who, argv });
const drain = (who, label) => ({ kind: 'drain', who, label });
/** Drain after a longer pause, for a timeout that has to be given room to fire. */
const drainAfter = (who, label, waitMs) => ({ kind: 'drain', who, label, waitMs });
const pause = (waitMs) => ({ kind: 'pause', waitMs });
const close = (who) => ({ kind: 'close', who });

const SCENARIOS = {
  immediate: [
    send('X', 'FLUSHALL'),
    drain('X', 'flush'),
    send('X', 'RPUSH', 'A', 'a1', 'a2'),
    drain('X', 'seed A'),
    send('X', 'RPUSH', 'B', 'b1'),
    drain('X', 'seed B'),
    send('X', 'SET', 'S', 'notalist'),
    drain('X', 'seed a string'),
    // Data present: no blocking at all.
    send('X', 'BLPOP', 'A', 'B', '0'),
    drain('X', 'BLPOP takes the head of the first non-empty list'),
    send('X', 'BRPOP', 'A', 'B', '0'),
    drain('X', 'BRPOP takes the tail'),
    // A missing key is skipped, not an error.
    send('X', 'BLPOP', 'missing', 'B', '0'),
    drain('X', 'falls through to the second key'),
    send('X', 'EXISTS', 'B'),
    drain('X', 'the emptied list is deleted'),
    // A wrong type anywhere in the list is an error, even behind a missing key.
    send('X', 'BLPOP', 'S', '0'),
    drain('X', 'wrong type'),
    send('X', 'BLPOP', 'missing', 'S', '0'),
    drain('X', 'wrong type is found even after a miss'),
    send('X', 'BRPOP', 'missing', 'S', '0'),
    drain('X', 'and by BRPOP too'),
  ],

  timeouts: [
    send('X', 'FLUSHALL'),
    drain('X', 'flush'),
    send('X', 'RPUSH', 'L', ...Array.from({ length: 12 }, (_unused, i) => `e${i}`)),
    drain('X', 'seed'),
    // Accepted forms. The list has data, so none of these actually block.
    ...['0', '1', '1.5', '0.5', '1e3', '0x10', '9223372036854775', '+1'].flatMap((timeout) => [
      send('X', 'BLPOP', 'L', timeout),
      drain('X', `timeout ${timeout} accepted`),
    ]),
    // Rejected forms, and the two different messages.
    ...[
      '-1',
      '-0.5',
      '9223372036854776',
      '1e300',
      'inf',
      '+inf',
      '-inf',
      'Infinity',
      'nan',
      'abc',
      '',
      ' 1',
      '1 ',
      '1.0.0',
      '0b11',
    ].flatMap((timeout) => [
      send('X', 'BLPOP', 'L', timeout),
      drain('X', `timeout ${JSON.stringify(timeout)} rejected`),
    ]),
    // Arity.
    send('X', 'BLPOP', '0'),
    drain('X', 'BLPOP needs at least one key'),
    send('X', 'BLPOP'),
    drain('X', 'and a timeout'),
    send('X', 'BRPOP', '0'),
    drain('X', 'BRPOP likewise'),
  ],

  blocking: [
    send('X', 'FLUSHALL'),
    drain('X', 'flush'),
    // Park, confirm silence, then push.
    send('B', 'BLPOP', 'q', '0'),
    drain('B', 'nothing yet'),
    send('X', 'LPUSH', 'q', 'hello'),
    drain('X', 'the pusher is told one element went in'),
    drain('B', 'and the waiter is answered'),
    send('X', 'EXISTS', 'q'),
    drain('X', 'the list is gone again'),
    // BRPOP takes the tail even when several arrive at once.
    send('R', 'BRPOP', 'tail', '0'),
    drain('R', 'parked'),
    send('X', 'RPUSH', 'tail', 'a', 'b', 'c'),
    drain('X', 'three at once'),
    drain('R', 'the waiter gets the tail'),
    send('X', 'LRANGE', 'tail', '0', '-1'),
    drain('X', 'and the rest stay'),
    // A timeout that actually fires.
    send('T', 'BLPOP', 'never', '0.3'),
    drain('T', 'still waiting'),
    drainAfter('T', 'timed out with a nil array', TIMEOUT_WINDOW_MS),
    // Deliberately absent: waking a waiter with a command *other* than a push. The
    // reference does it with `RENAME src renamed`, and MyRedis wakes on the keyspace
    // change hook rather than on `LPUSH` specifically — so it would behave the same —
    // but `RENAME` is not implemented yet, and a case here would be testing `RENAME`
    // rather than blocking. The property is covered instead by the unit test
    // "wakes a waiter for a list created by something other than a push", which
    // creates the list through the database directly.
  ],

  fifo: [
    send('X', 'FLUSHALL'),
    drain('X', 'flush'),
    send('F1', 'BLPOP', 'fifo', '0'),
    drain('F1', 'first to block'),
    send('F2', 'BLPOP', 'fifo', '0'),
    drain('F2', 'second'),
    send('F3', 'BLPOP', 'fifo', '0'),
    drain('F3', 'third'),
    send('X', 'RPUSH', 'fifo', 'one'),
    drain('X', 'one element'),
    drain('F1', 'goes to the first'),
    drain('F2', 'not the second'),
    drain('F3', 'nor the third'),
    send('X', 'RPUSH', 'fifo', 'two', 'three'),
    drain('X', 'two more'),
    drain('F2', 'second gets the first of them'),
    drain('F3', 'third gets the second'),
    send('X', 'LRANGE', 'fifo', '0', '-1'),
    drain('X', 'nothing left over'),
    // A waiter blocked on several keys leaves all of them when one serves it.
    send('O1', 'BLPOP', 'x', 'y', '0'),
    drain('O1', 'blocked on two'),
    send('O2', 'BLPOP', 'y', 'x', '0'),
    drain('O2', 'blocked on the same two, other order'),
    send('X', 'RPUSH', 'y', 'one'),
    drain('X', 'push to y'),
    drain('O1', 'the earlier waiter wins, regardless of key order'),
    drain('O2', 'the later one keeps waiting'),
    send('X', 'RPUSH', 'x', 'two'),
    drain('X', 'push to x'),
    drain('O2', 'and is served from the other key'),
  ],

  'wrong-type-while-blocked': [
    send('X', 'FLUSHALL'),
    drain('X', 'flush'),
    send('W', 'BLPOP', 'wt', '0'),
    drain('W', 'parked'),
    send('X', 'SET', 'wt', 'notalist'),
    drain('X', 'the key appears, holding a string'),
    drain('W', 'the waiter is not woken by the wrong type'),
    send('X', 'DEL', 'wt'),
    drain('X', 'remove it'),
    send('X', 'RPUSH', 'wt', 'proper'),
    drain('X', 'and make it a list'),
    drain('W', 'now the waiter is served'),
  ],

  transactions: [
    send('X', 'FLUSHALL'),
    drain('X', 'flush'),
    // Inside MULTI it never blocks.
    send('T', 'MULTI'),
    drain('T', 'MULTI'),
    send('T', 'BLPOP', 'nothing', '0'),
    drain('T', 'queued'),
    send('T', 'EXEC'),
    drain('T', 'answers nil rather than deadlocking'),
    send('X', 'RPUSH', 'have', 'v'),
    drain('X', 'seed'),
    send('T', 'MULTI'),
    drain('T', 'MULTI'),
    send('T', 'BLPOP', 'have', '0'),
    drain('T', 'queued'),
    send('T', 'EXEC'),
    drain('T', 'and pops normally when it can'),
    // Waiters are served after the whole transaction, not between its commands.
    send('B', 'BLPOP', 'tx', '0'),
    drain('B', 'parked'),
    send('W', 'MULTI'),
    drain('W', 'MULTI'),
    send('W', 'RPUSH', 'tx', 'first'),
    drain('W', 'queued'),
    send('W', 'RPUSH', 'tx', 'second'),
    drain('W', 'queued'),
    send('W', 'LRANGE', 'tx', '0', '-1'),
    drain('W', 'queued'),
    send('W', 'EXEC'),
    drain('W', 'the LRANGE inside sees BOTH elements'),
    drain('B', 'and only then is the waiter served'),
    send('X', 'LRANGE', 'tx', '0', '-1'),
    drain('X', 'leaving the second'),
    // Pushed and deleted in one transaction: the waiter stays parked.
    send('C', 'BLPOP', 'gone', '0'),
    drain('C', 'parked'),
    send('W', 'MULTI'),
    drain('W', 'MULTI'),
    send('W', 'RPUSH', 'gone', 'x'),
    drain('W', 'queued'),
    send('W', 'DEL', 'gone'),
    drain('W', 'queued'),
    send('W', 'EXEC'),
    drain('W', 'both ran'),
    drainAfter('C', 'the waiter saw nothing, because the key was empty by serve time', 200),
  ],

  databases: [
    send('X', 'FLUSHALL'),
    drain('X', 'flush'),
    send('E', 'SELECT', '4'),
    drain('E', 'a waiter in database 4'),
    send('E', 'BLPOP', 'dbq', '0'),
    drain('E', 'parked'),
    send('X', 'RPUSH', 'dbq', 'wrong-db'),
    drain('X', 'push the same key name in database 0'),
    drain('E', 'the waiter is untouched'),
    send('X', 'SELECT', '4'),
    drain('X', 'move the pusher'),
    send('X', 'RPUSH', 'dbq', 'right-db'),
    drain('X', 'and push there'),
    drain('E', 'now it is served'),
    send('X', 'SELECT', '0'),
    drain('X', 'back to database 0'),
    send('X', 'LRANGE', 'dbq', '0', '-1'),
    drain('X', 'the other database still holds its element'),
  ],

  'subscriber-mode': [
    send('S', 'SUBSCRIBE', 'ch'),
    drain('S', 'subscribed'),
    send('S', 'BLPOP', 'q', '0'),
    drain('S', 'blocking commands are refused in subscriber mode'),
    send('S', 'BRPOP', 'q', '0'),
    drain('S', 'both of them'),
  ],

  disconnect: [
    send('X', 'FLUSHALL'),
    drain('X', 'flush'),
    send('G', 'BLPOP', 'ghost', '0'),
    drain('G', 'parked'),
    close('G'),
    pause(SETTLE_MS),
    send('X', 'RPUSH', 'ghost', 'orphan'),
    drain('X', 'push after the waiter left'),
    send('X', 'LRANGE', 'ghost', '0', '-1'),
    drain('X', 'nobody took it'),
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

function connect(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const state = { buffer: '' };
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      state.buffer += chunk.toString('latin1');
    });
    socket.on('error', reject);
    socket.once('connect', () =>
      resolve({
        write: (argv) => socket.write(encode(argv)),
        take() {
          const out = state.buffer;
          state.buffer = '';
          return out;
        },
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

const wait = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function runAll(port, groups) {
  const results = [];

  for (const [group, steps] of groups) {
    const connections = new Map();
    const connectionFor = async (who) => {
      if (!connections.has(who)) connections.set(who, await connect(port));
      return connections.get(who);
    };

    for (const step of steps) {
      if (step.kind === 'pause') {
        await wait(step.waitMs);
        continue;
      }
      if (step.kind === 'send') {
        (await connectionFor(step.who)).write(step.argv);
        await wait(SETTLE_MS);
        continue;
      }
      if (step.kind === 'close') {
        (await connectionFor(step.who)).close();
        connections.delete(step.who);
        continue;
      }
      if (step.waitMs !== undefined) await wait(step.waitMs);
      const connection = await connectionFor(step.who);
      results.push({ group, who: step.who, label: step.label, seen: connection.take() });
    }

    for (const connection of connections.values()) connection.close();
    // Blocked connections have just been dropped; give the server a moment to notice
    // before the next group starts counting.
    await wait(SETTLE_MS);
  }

  return results;
}

const preview = (text) =>
  text.length > 130 ? `${JSON.stringify(text.slice(0, 130))}…` : JSON.stringify(text);

async function main() {
  if (!(await isReachable(REFERENCE_PORT))) {
    process.stdout.write(
      `no reference Redis on port ${REFERENCE_PORT}; skipping blocking verification\n` +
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
    const { group, who, label, seen: expected } = reference[i];
    const actual = myredis[i].seen;

    const stats = perGroup.get(group) ?? { total: 0, differ: 0 };
    stats.total += 1;

    if (expected !== actual) {
      stats.differ += 1;
      mismatches += 1;
      process.stdout.write(`DIFFER [${group}] (${who}) ${label}\n`);
      process.stdout.write(`   reference: ${preview(expected)}\n`);
      process.stdout.write(`   myredis  : ${preview(actual)}\n`);
    } else if (VERBOSE) {
      process.stdout.write(`  [${group}] (${who}) ${label.padEnd(56)} ${preview(actual)}\n`);
    }
    perGroup.set(group, stats);
  }

  process.stdout.write('\n');
  for (const [group, stats] of perGroup) {
    process.stdout.write(
      `  ${group.padEnd(26)} ${stats.total - stats.differ}/${stats.total}` +
        `${stats.differ > 0 ? '   <-- differs' : ''}\n`,
    );
  }

  const total = reference.length;
  process.stdout.write('\n');
  if (mismatches === 0) {
    process.stdout.write(
      `${total}/${total} blocking observations identical to reference Redis on port ${REFERENCE_PORT}\n\n`,
    );
    return 0;
  }
  process.stdout.write(`${mismatches} of ${total} observations differ\n\n`);
  return 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
