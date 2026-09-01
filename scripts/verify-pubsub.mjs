#!/usr/bin/env node
/**
 * Differential verification of pub/sub: MyRedis vs a reference Redis.
 *
 * The fourth harness, and it exists because pub/sub breaks the assumption every
 * earlier one rests on: **one command, one reply**. A subscriber receives frames it
 * never asked for, so anything that pairs replies to commands desynchronises the
 * instant a `PUBLISH` lands.
 *
 * So this one does not pair anything. Each connection keeps a raw byte buffer, a step
 * either sends a command or drains a connection, and the drained bytes are what get
 * compared. That also makes the *absence* of a message testable, which matters as much
 * as its presence — a pattern that should not have matched must deliver nothing.
 *
 * Two orderings are deliberately not compared, because neither server promises them:
 * `PUBSUB CHANNELS` (hash order) and the relative order of two `pmessage` frames when
 * one client holds two matching patterns (list order). Those steps are marked
 * `unordered`.
 *
 * Usage:
 *   pnpm reference:start
 *   node scripts/verify-pubsub.mjs [--reference-port N] [--only delivery] [--verbose]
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

/** Long enough for a loopback round trip and the push that follows it. */
const SETTLE_MS = 60;

const byte = (code) => String.fromCharCode(code);

/** Step kinds. A scenario is a list of these. */
const send = (who, ...argv) => ({ kind: 'send', who, argv });
/** Drain a connection and compare what had arrived. */
const drain = (who, label) => ({ kind: 'drain', who, label });
/** Drain, but compare as an unordered multiset of frames. */
const unordered = (who, label) => ({ kind: 'drain', who, label, unordered: true });
/**
 * Drain a run of subscribe/unsubscribe confirmations, comparing the **set of names**
 * and the **sequence of counts** separately.
 *
 * `UNSUBSCRIBE` with no argument walks the client's own channel collection, which is a
 * dict on the reference and an insertion-ordered `Set` here — so the channels come
 * back in a different order, and each carries the running count at the moment it was
 * dropped. Neither the whole-frame order nor the name-to-count pairing is promised;
 * what is promised is that every held channel is confirmed exactly once and the count
 * descends to zero. That is what this compares.
 */
const confirmations = (who, label) => ({ kind: 'drain', who, label, confirmations: true });
/** Close a connection, to test cleanup. */
const close = (who) => ({ kind: 'close', who });

const SCENARIOS = {
  subscribing: [
    send('S', 'SUBSCRIBE', 'news'),
    drain('S', 'subscribe reply'),
    send('S', 'SUBSCRIBE', 'a', 'b', 'c'),
    drain('S', 'three channels, one reply each'),
    send('S', 'SUBSCRIBE', 'news'),
    drain('S', 'duplicate leaves the count alone'),
    send('S', 'PSUBSCRIBE', 'h.*'),
    drain('S', 'the count spans channels and patterns'),
    send('S', 'PSUBSCRIBE', 'h.*'),
    drain('S', 'duplicate pattern'),
    // Unsubscribing.
    send('S', 'UNSUBSCRIBE', 'b'),
    drain('S', 'named channel'),
    send('S', 'UNSUBSCRIBE', 'never-subscribed'),
    drain('S', 'a channel it never held still gets a confirmation'),
    send('S', 'UNSUBSCRIBE'),
    confirmations('S', 'no argument unsubscribes from each in turn'),
    send('S', 'UNSUBSCRIBE'),
    drain('S', 'nothing left: one frame with a nil channel name'),
    send('S', 'PUNSUBSCRIBE'),
    drain('S', 'the last pattern'),
    send('S', 'PUNSUBSCRIBE'),
    drain('S', 'no patterns left'),
    send('S', 'GET', 'k'),
    drain('S', 'and the connection is ordinary again'),
  ],

  'subscriber-mode': [
    send('M', 'SUBSCRIBE', 'ch'),
    drain('M', 'enter subscriber mode'),
    // The gate. `PUBLISH` and `PUBSUB` are refused despite being pub/sub commands.
    ...[
      ['GET', 'k'],
      ['SET', 'k', 'v'],
      ['DEL', 'k'],
      ['PUBLISH', 'ch', 'x'],
      ['PUBSUB', 'CHANNELS'],
      ['SELECT', '1'],
      ['MULTI'],
      ['EXEC'],
      ['DISCARD'],
      ['WATCH', 'k'],
      ['UNWATCH'],
      ['ECHO', 'hi'],
      ['DBSIZE'],
      ['SCAN', '0'],
      ['TTL', 'k'],
      ['NOSUCHCOMMAND'],
    ].flatMap((argv) => [send('M', ...argv), drain('M', `refused: ${argv.join(' ')}`)]),
    // The five that are allowed.
    send('M', 'PING'),
    drain('M', 'PING answers a two-element array here'),
    send('M', 'PING', 'hello'),
    drain('M', 'PING with a message'),
    send('M', 'PING', 'a', 'b'),
    drain('M', 'PING arity is still enforced'),
    send('M', 'PSUBSCRIBE', 'p*'),
    drain('M', 'PSUBSCRIBE allowed'),
    send('M', 'PUNSUBSCRIBE', 'p*'),
    drain('M', 'PUNSUBSCRIBE allowed'),
    // Leaving needs both empty.
    send('M', 'PSUBSCRIBE', 'still.*'),
    drain('M', 'take a pattern'),
    send('M', 'UNSUBSCRIBE', 'ch'),
    drain('M', 'drop the last channel'),
    send('M', 'GET', 'k'),
    drain('M', 'still locked, because a pattern remains'),
    send('M', 'PUNSUBSCRIBE', 'still.*'),
    drain('M', 'drop the pattern'),
    send('M', 'GET', 'k'),
    drain('M', 'now ordinary again'),
  ],

  delivery: [
    send('S', 'SUBSCRIBE', 'news'),
    drain('S', 'subscribed'),
    send('P', 'PUBLISH', 'news', 'hello'),
    drain('P', 'PUBLISH reports one receiver'),
    drain('S', 'the message frame'),
    // Nobody listening.
    send('P', 'PUBLISH', 'nobody', 'x'),
    drain('P', 'no receivers'),
    // An empty channel name and an empty payload are both legal.
    send('E', 'SUBSCRIBE', ''),
    drain('E', 'subscribe to the empty channel'),
    send('P', 'PUBLISH', '', ''),
    drain('P', 'publish nothing to it'),
    drain('E', 'and it arrives'),
    // Binary-safe throughout.
    send('B', 'SUBSCRIBE', `ch${byte(0x00)}${byte(0xff)}`),
    drain('B', 'binary channel name'),
    send('P', 'PUBLISH', `ch${byte(0x00)}${byte(0xff)}`, `payload${byte(0x00)}${byte(0x80)}`),
    drain('P', 'binary publish'),
    drain('B', 'binary delivery'),
    // Two subscribers on one channel.
    send('D1', 'SUBSCRIBE', 'order'),
    drain('D1', 'first'),
    send('D2', 'SUBSCRIBE', 'order'),
    drain('D2', 'second'),
    send('P', 'PUBLISH', 'order', 'm'),
    drain('P', 'two receivers'),
    drain('D1', 'first got it'),
    drain('D2', 'second got it'),
    // A subscriber to a different channel gets nothing at all.
    drain('S', 'the news subscriber received nothing from any of that'),
  ],

  patterns: [
    send('T', 'PSUBSCRIBE', 'news.*'),
    drain('T', 'pattern subscribed'),
    send('P', 'PUBLISH', 'news.sport', 'x'),
    drain('P', 'one receiver'),
    drain('T', 'a pmessage carries the pattern and the channel'),
    send('P', 'PUBLISH', 'news', 'x'),
    drain('P', 'news alone does not match news.*'),
    drain('T', 'so nothing arrived'),
    // The glob really is the same one.
    send('G', 'PSUBSCRIBE', 'a[b-d]c', 'x?z', 'lit*'),
    drain('G', 'three patterns'),
    ...['abc', 'acc', 'aec', 'xyz', 'xz', 'literal', 'a[b-d]c'].flatMap((channel) => [
      send('P', 'PUBLISH', channel, 'v'),
      drain('P', `PUBLISH ${channel}`),
    ]),
    unordered('G', 'everything the pattern subscriber received'),
    // One client subscribed both ways gets both frames, channel first.
    send('U', 'SUBSCRIBE', 'dual'),
    drain('U', 'channel'),
    send('U', 'PSUBSCRIBE', 'du*'),
    drain('U', 'and a pattern that matches it'),
    send('P', 'PUBLISH', 'dual', 'once'),
    drain('P', 'counted twice'),
    drain('U', 'message then pmessage, in that order'),
    // Two patterns on one client both matching: two frames, order unspecified.
    send('V', 'PSUBSCRIBE', 'a*', '*c'),
    drain('V', 'two patterns'),
    send('P', 'PUBLISH', 'abc', 'v'),
    drain('P', 'two deliveries to one client'),
    unordered('V', 'both pmessages, order not promised'),
  ],

  introspection: [
    send('A', 'SUBSCRIBE', 'news', 'sport'),
    drain('A', 'two channels'),
    send('B', 'SUBSCRIBE', 'news'),
    drain('B', 'one of them again'),
    send('C', 'PSUBSCRIBE', 'ne*', 'sp*'),
    drain('C', 'two patterns'),
    send('X', 'PUBSUB', 'CHANNELS'),
    unordered('X', 'CHANNELS, whose order is hash order on both servers'),
    send('X', 'PUBSUB', 'CHANNELS', 'ne*'),
    drain('X', 'CHANNELS filtered'),
    send('X', 'PUBSUB', 'CHANNELS', 'zzz*'),
    drain('X', 'CHANNELS matching nothing'),
    send('X', 'PUBSUB', 'NUMSUB', 'news', 'sport', 'zzz'),
    drain('X', 'NUMSUB reports 0 rather than omitting'),
    send('X', 'PUBSUB', 'NUMSUB'),
    drain('X', 'NUMSUB with no channels'),
    send('X', 'PUBSUB', 'NUMPAT'),
    drain('X', 'NUMPAT counts subscriptions, not distinct patterns'),
    send('D', 'PSUBSCRIBE', 'ne*'),
    drain('D', 'a second client on a pattern C already holds'),
    send('X', 'PUBSUB', 'NUMPAT'),
    drain('X', 'so NUMPAT goes up, not stays'),
    send('X', 'PUBSUB', 'channels'),
    unordered('X', 'the subcommand is case-insensitive'),
    send('X', 'PUBSUB', 'HELP'),
    drain('X', 'HELP'),
    // Errors.
    send('X', 'PUBSUB', 'BOGUS'),
    drain('X', 'unknown subcommand'),
    send('X', 'PUBSUB', 'bogus'),
    drain('X', 'echoed exactly as typed'),
    send('X', 'PUBSUB', 'NUMPAT', 'extra'),
    drain('X', 'a valid subcommand with a bad arity says the same thing'),
    send('X', 'PUBSUB', 'CHANNELS', 'a', 'b'),
    drain('X', 'and so does CHANNELS'),
    send('X', 'PUBSUB', 'HELP', 'extra'),
    drain('X', 'and HELP'),
    send('X', 'PUBSUB'),
    drain('X', 'no subcommand at all is an arity error'),
  ],

  arity: [
    send('X', 'SUBSCRIBE'),
    drain('X', 'SUBSCRIBE needs a channel'),
    send('X', 'PSUBSCRIBE'),
    drain('X', 'PSUBSCRIBE needs a pattern'),
    send('X', 'PUBLISH', 'ch'),
    drain('X', 'PUBLISH needs both'),
    send('X', 'PUBLISH', 'ch', 'a', 'b'),
    drain('X', 'and exactly both'),
    send('X', 'UNSUBSCRIBE'),
    drain('X', 'UNSUBSCRIBE with none held is fine'),
    send('X', 'PUNSUBSCRIBE'),
    drain('X', 'so is PUNSUBSCRIBE'),
  ],

  databases: [
    // Pub/sub ignores SELECT entirely.
    send('S', 'SELECT', '0'),
    drain('S', 'subscriber on database 0'),
    send('S', 'SUBSCRIBE', 'global'),
    drain('S', 'subscribed'),
    send('P', 'SELECT', '7'),
    drain('P', 'publisher on database 7'),
    send('P', 'PUBLISH', 'global', 'x'),
    drain('P', 'still one receiver'),
    drain('S', 'and it arrives across databases'),
  ],

  transactions: [
    // SUBSCRIBE queues inside MULTI and takes effect at EXEC. The queued GET beside it
    // still runs, because the gate is checked when a command is *queued*, and at that
    // moment the connection was not yet a subscriber.
    send('Q', 'MULTI'),
    drain('Q', 'MULTI'),
    send('Q', 'SUBSCRIBE', 'viamulti'),
    drain('Q', 'SUBSCRIBE is queued, not refused'),
    send('Q', 'GET', 'k'),
    drain('Q', 'and so is GET'),
    send('Q', 'EXEC'),
    drain('Q', 'both ran'),
    send('Q', 'GET', 'k'),
    drain('Q', 'but now the connection is a subscriber'),
    send('Q', 'MULTI'),
    drain('Q', 'and MULTI itself is refused'),
  ],

  cleanup: [
    send('L', 'SUBSCRIBE', 'leaving', 'shared'),
    drain('L', 'two channels'),
    send('L', 'PSUBSCRIBE', 'lea*'),
    drain('L', 'and a pattern'),
    send('K', 'SUBSCRIBE', 'shared'),
    drain('K', 'another client shares one of them'),
    send('X', 'PUBSUB', 'NUMSUB', 'shared'),
    drain('X', 'two subscribers on the shared channel'),
    close('L'),
    send('X', 'PUBSUB', 'CHANNELS'),
    unordered('X', 'the departed client left nothing behind'),
    send('X', 'PUBSUB', 'NUMSUB', 'shared', 'leaving'),
    drain('X', 'the survivor is still there, the other is gone'),
    send('X', 'PUBSUB', 'NUMPAT'),
    drain('X', 'and its pattern went with it'),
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

/** Runs every group against one server, returning what each drain saw. */
async function runAll(port, groups) {
  const results = [];

  for (const [group, steps] of groups) {
    // A group must not see keys another group left behind — `subscriber-mode` and
    // `transactions` both read `k`, and a stale value made this harness disagree with
    // itself on the first run. Its own connection, because a subscriber cannot flush.
    const admin = await connect(port);
    admin.write(['FLUSHALL']);
    await wait(SETTLE_MS);
    admin.close();

    const connections = new Map();
    const connectionFor = async (who) => {
      if (!connections.has(who)) connections.set(who, await connect(port));
      return connections.get(who);
    };

    for (const step of steps) {
      if (step.kind === 'send') {
        (await connectionFor(step.who)).write(step.argv);
        await wait(SETTLE_MS);
        continue;
      }
      if (step.kind === 'close') {
        (await connectionFor(step.who)).close();
        connections.delete(step.who);
        await wait(SETTLE_MS);
        continue;
      }
      const connection = await connectionFor(step.who);
      results.push({
        group,
        who: step.who,
        label: step.label,
        unordered: step.unordered === true,
        confirmations: step.confirmations === true,
        seen: connection.take(),
      });
    }

    for (const connection of connections.values()) connection.close();
  }

  return results;
}

/**
 * Splits a stream of concatenated RESP frames into individual ones, so a comparison
 * can ignore their order without ignoring their content.
 */
function splitFrames(text) {
  const frames = [];
  let at = 0;
  while (at < text.length) {
    const end = frameEnd(text, at);
    if (end === null) {
      frames.push(text.slice(at));
      break;
    }
    frames.push(text.slice(at, end));
    at = end;
  }
  return frames;
}

function frameEnd(text, at) {
  const lineEnd = text.indexOf('\r\n', at);
  if (lineEnd === -1) return null;
  const type = text[at];
  const head = text.slice(at + 1, lineEnd);
  const after = lineEnd + 2;

  if (type === '+' || type === '-' || type === ':') return after;
  if (type === '$') {
    const length = Number(head);
    if (length === -1) return after;
    return after + length + 2 > text.length ? null : after + length + 2;
  }
  if (type === '*') {
    const count = Number(head);
    if (count === -1) return after;
    let cursor = after;
    for (let i = 0; i < count; i += 1) {
      const next = frameEnd(text, cursor);
      if (next === null) return null;
      cursor = next;
    }
    return cursor;
  }
  return null;
}

/**
 * Compares a run of `*3 <verb> <name> :<count>` frames by name-set and count-sequence.
 * See {@link confirmations} for why the pairing between the two is not comparable.
 */
const sameConfirmations = (a, b) => {
  const parse = (text) =>
    splitFrames(text).map((frame) => {
      const parts = frame.split('\r\n');
      // *3, $len, verb, $len, name, :count  ->  parts[4] is the name, parts[5] the count
      return { name: parts[4], count: parts[5] };
    });
  const left = parse(a);
  const right = parse(b);
  if (left.length !== right.length) return false;

  const names = (list) => list.map((entry) => entry.name).sort();
  const counts = (list) => list.map((entry) => entry.count);
  return (
    JSON.stringify(names(left)) === JSON.stringify(names(right)) &&
    JSON.stringify(counts(left)) === JSON.stringify(counts(right))
  );
};

const sameFrames = (a, b) => {
  const left = splitFrames(a).sort();
  const right = splitFrames(b).sort();
  return left.length === right.length && left.every((frame, i) => frame === right[i]);
};

const preview = (text) =>
  text.length > 130 ? `${JSON.stringify(text.slice(0, 130))}…` : JSON.stringify(text);

async function main() {
  if (!(await isReachable(REFERENCE_PORT))) {
    process.stdout.write(
      `no reference Redis on port ${REFERENCE_PORT}; skipping pub/sub verification\n` +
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
    const {
      group,
      who,
      label,
      unordered: loose,
      confirmations: byName,
      seen: expected,
    } = reference[i];
    const actual = myredis[i].seen;

    const stats = perGroup.get(group) ?? { total: 0, differ: 0, loose: 0 };
    stats.total += 1;
    if (loose || byName) stats.loose += 1;

    let same;
    if (byName) same = sameConfirmations(expected, actual);
    else if (loose) same = sameFrames(expected, actual);
    else same = expected === actual;
    if (!same) {
      stats.differ += 1;
      mismatches += 1;
      process.stdout.write(`DIFFER [${group}] (${who}) ${label}\n`);
      process.stdout.write(`   reference: ${preview(expected)}\n`);
      process.stdout.write(`   myredis  : ${preview(actual)}\n`);
    } else if (VERBOSE) {
      process.stdout.write(
        `  [${group}] (${who}) ${label.padEnd(52)}${loose || byName ? '~' : ' '} ${preview(actual)}\n`,
      );
    }
    perGroup.set(group, stats);
  }

  process.stdout.write('\n');
  for (const [group, stats] of perGroup) {
    const loose = stats.loose > 0 ? ` (${stats.loose} compared unordered)` : '';
    process.stdout.write(
      `  ${group.padEnd(18)} ${stats.total - stats.differ}/${stats.total}${loose}` +
        `${stats.differ > 0 ? '   <-- differs' : ''}\n`,
    );
  }

  const total = reference.length;
  process.stdout.write('\n');
  if (mismatches === 0) {
    process.stdout.write(
      `${total}/${total} pub/sub observations identical to reference Redis on port ${REFERENCE_PORT}\n\n`,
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
