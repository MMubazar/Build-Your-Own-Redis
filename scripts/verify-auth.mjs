#!/usr/bin/env node
/**
 * Differential verification of authentication: MyRedis vs a reference Redis.
 *
 * The sixth harness, and the only one that has to **reconfigure** the reference. Every
 * other harness compares behaviour on a server as it stands; authentication only exists
 * when a password is configured, and half the interesting cases are what happens when
 * one is *not*. So this runs two passes:
 *
 * 1. **no password** — the reference untouched, MyRedis with `auth.password` empty
 * 2. **password set** — `CONFIG SET requirepass` on the reference, and a second MyRedis
 *    started with the same one
 *
 * The reference's password is cleared again in a `finally`, so a crash mid-run cannot
 * leave the disposable instance locked for the next harness. It is disposable anyway —
 * `pnpm reference:stop` would take it with it — but a confusing failure in the harness
 * that runs next is worth one line to avoid.
 *
 * Replies here pair one-to-one with commands, so unlike pub/sub and blocking this one
 * compares bytes directly.
 *
 * Usage:
 *   pnpm reference:start
 *   node scripts/verify-auth.mjs [--reference-port N] [--only locked] [--verbose]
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

const PASSWORD = 'correct horse battery staple';

const SCENARIOS = {
  // ── pass 1: no password configured ────────────────────────────────────────
  open: {
    password: '',
    steps: [
      ['A', ['PING']],
      ['A', ['SET', 'k', 'v']],
      ['A', ['GET', 'k']],
      // The one-argument form can only have meant `requirepass`, and there is none.
      ['A', ['AUTH', 'anything']],
      // The two-argument form is `nopass` for the default user: any password works.
      ['A', ['AUTH', 'default', 'anything']],
      ['A', ['AUTH', 'default', '']],
      // …but only for that user.
      ['A', ['AUTH', 'other', 'anything']],
      ['A', ['AUTH', 'DEFAULT', 'anything']],
      // Argument counts.
      ['A', ['AUTH']],
      ['A', ['AUTH', 'a', 'b', 'c']],
      ['A', ['AUTH', 'a', 'b', 'c', 'd']],
      // Still usable afterwards.
      ['A', ['PING']],
    ],
  },

  // ── pass 2: a password is configured ──────────────────────────────────────
  locked: {
    password: PASSWORD,
    steps: [
      // Everything is refused, whatever it is.
      ['A', ['PING']],
      ['A', ['GET', 'k']],
      ['A', ['SET', 'k', 'v']],
      ['A', ['DBSIZE']],
      ['A', ['MULTI']],
      ['A', ['EXEC']],
      ['A', ['SUBSCRIBE', 'ch']],
      ['A', ['PUBLISH', 'ch', 'x']],
      ['A', ['SCAN', '0']],
      ['A', ['BLPOP', 'q', '0']],
      ['A', ['WATCH', 'k']],
      ['A', ['ECHO', 'hi']],
      // …but lookup and arity are checked first, so these never reach the auth gate.
      ['A', ['NOSUCHCOMMAND', 'x']],
      ['A', ['GET']],
      ['A', ['SET', 'only-one']],
      ['A', ['ECHO']],
      ['A', ['AUTH']],
      // Wrong credentials, all reported identically so users cannot be enumerated.
      ['A', ['AUTH', 'wrong']],
      ['A', ['AUTH', '']],
      ['A', ['AUTH', 'default', 'wrong']],
      ['A', ['AUTH', 'other', PASSWORD]],
      ['A', ['AUTH', 'DEFAULT', PASSWORD]],
      ['A', ['AUTH', 'a', 'b', 'c']],
      // Still locked after all that.
      ['A', ['PING']],
      // The real thing.
      ['A', ['AUTH', PASSWORD]],
      ['A', ['PING']],
      ['A', ['SET', 'k', 'v']],
      ['A', ['GET', 'k']],
      // A later failure does not undo it.
      ['A', ['AUTH', 'wrong']],
      ['A', ['GET', 'k']],
      // The two-argument form works too.
      ['A', ['AUTH', 'default', PASSWORD]],
      ['A', ['GET', 'k']],
    ],
  },

  'locked-transactions': {
    password: PASSWORD,
    steps: [
      // Unauthenticated, `MULTI` itself is refused, so nothing can be queued.
      ['A', ['MULTI']],
      ['A', ['PING']],
      ['A', ['EXEC']],
      // Authenticated, `AUTH` is an ordinary queueable command.
      ['A', ['AUTH', PASSWORD]],
      ['A', ['MULTI']],
      ['A', ['AUTH', PASSWORD]],
      ['A', ['PING']],
      ['A', ['EXEC']],
      // A *failing* AUTH inside a transaction is a runtime error, not a queue error,
      // so the rest of the transaction still runs.
      ['A', ['MULTI']],
      ['A', ['AUTH', 'wrong']],
      ['A', ['PING']],
      ['A', ['EXEC']],
      ['A', ['PING']],
    ],
  },

  'locked-subscriber': {
    password: PASSWORD,
    steps: [
      ['A', ['AUTH', PASSWORD]],
      ['A', ['SUBSCRIBE', 'ch']],
      // `AUTH` is exempt from the auth check and still refused here: the subscriber
      // allow-list is a separate gate, checked after it.
      ['A', ['AUTH', PASSWORD]],
      ['A', ['PING']],
      ['A', ['UNSUBSCRIBE', 'ch']],
      ['A', ['AUTH', PASSWORD]],
    ],
  },

  'locked-binary': {
    password: PASSWORD,
    steps: [
      // A password is bytes, not text.
      ['A', ['AUTH', `pre${String.fromCharCode(0)}fix`]],
      ['A', ['AUTH', PASSWORD.toUpperCase()]],
      ['A', ['AUTH', `${PASSWORD} `]],
      ['A', ['AUTH', PASSWORD.slice(0, -1)]],
      ['A', ['AUTH', `${PASSWORD}x`]],
      ['A', ['AUTH', PASSWORD]],
      ['A', ['PING']],
    ],
  },
};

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

async function isReachable(port) {
  try {
    (await connect(port)).close();
    return true;
  } catch {
    return false;
  }
}

/** Runs one group's steps against one server. */
async function runGroup(port, name, steps) {
  const results = [];
  const connections = new Map();

  for (const [who, argv] of steps) {
    if (!connections.has(who)) connections.set(who, await connect(port));
    const reply = await connections.get(who).send(argv);
    // The password is redacted from the label so a failure report cannot print it.
    const shown = argv.map((a) => (a === PASSWORD ? '<password>' : a)).join(' ');
    results.push({ group: name, who, command: shown, reply });
  }

  for (const connection of connections.values()) connection.close();
  return results;
}

const preview = (text) =>
  text.length > 130 ? `${JSON.stringify(text.slice(0, 130))}…` : JSON.stringify(text);

/** Sets or clears `requirepass` on the reference, authenticating if it has to. */
async function setReferencePassword(port, from, to) {
  const client = await connect(port);
  try {
    if (from !== '') await client.send(['AUTH', from]);
    const reply = await client.send(['CONFIG', 'SET', 'requirepass', to]);
    if (!reply.startsWith('+OK')) {
      throw new Error(`could not set requirepass on the reference: ${reply.trim()}`);
    }
  } finally {
    client.close();
  }
}

async function main() {
  if (!(await isReachable(REFERENCE_PORT))) {
    process.stdout.write(
      `no reference Redis on port ${REFERENCE_PORT}; skipping auth verification\n` +
        `start a disposable one with:  pnpm reference:start\n`,
    );
    return 0;
  }

  const groups = Object.entries(SCENARIOS).filter(([name]) => ONLY === null || name === ONLY);
  if (groups.length === 0) {
    process.stderr.write(`unknown scenario group '${ONLY}'\n`);
    return 2;
  }

  const perGroup = new Map();
  let mismatches = 0;
  let total = 0;
  let referencePassword = '';

  try {
    for (const [name, { password, steps }] of groups) {
      if (password !== referencePassword) {
        await setReferencePassword(REFERENCE_PORT, referencePassword, password);
        referencePassword = password;
      }

      // A fresh MyRedis per group, because its password is fixed at construction —
      // which is itself faithful: `requirepass` is a startup option, and `CONFIG SET`
      // is a Phase 18 command MyRedis does not have yet.
      const config = loadConfig({
        env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' },
        dotEnvPath: false,
        overrides: { 'server.port': 0, 'auth.password': password },
      });
      const server = new MyRedisServer({ config, logger: nullLogger });
      await server.start();

      let mine;
      try {
        mine = await runGroup(server.port, name, steps);
      } finally {
        await server.stop('verification-complete');
      }
      const theirs = await runGroup(REFERENCE_PORT, name, steps);

      const stats = { total: 0, differ: 0 };
      for (let i = 0; i < theirs.length; i += 1) {
        stats.total += 1;
        total += 1;
        if (theirs[i].reply !== mine[i].reply) {
          stats.differ += 1;
          mismatches += 1;
          process.stdout.write(`DIFFER [${name}] (${theirs[i].who}) ${theirs[i].command}\n`);
          process.stdout.write(`   reference: ${preview(theirs[i].reply)}\n`);
          process.stdout.write(`   myredis  : ${preview(mine[i].reply)}\n`);
        } else if (VERBOSE) {
          process.stdout.write(
            `  [${name}] (${theirs[i].who}) ${theirs[i].command.padEnd(40)} ${preview(mine[i].reply)}\n`,
          );
        }
      }
      perGroup.set(name, stats);
    }
  } finally {
    // Leave the reference as it was found, even if something above threw.
    if (referencePassword !== '') {
      await setReferencePassword(REFERENCE_PORT, referencePassword, '').catch(() => {});
    }
  }

  process.stdout.write('\n');
  for (const [name, stats] of perGroup) {
    process.stdout.write(
      `  ${name.padEnd(22)} ${stats.total - stats.differ}/${stats.total}` +
        `${stats.differ > 0 ? '   <-- differs' : ''}\n`,
    );
  }

  process.stdout.write('\n');
  if (mismatches === 0) {
    process.stdout.write(
      `${total}/${total} authentication replies identical to reference Redis on port ${REFERENCE_PORT}\n\n`,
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
