#!/usr/bin/env node
/**
 * Differential wire-protocol test: MyRedis vs a reference Redis.
 *
 * Sends byte-identical input to both servers and compares the raw replies. This
 * catches a whole class of bug that unit tests structurally cannot: an assertion
 * written from memory can be confidently wrong, and a tolerant client library
 * will happily parse a malformed reply. Only a real server disagrees.
 *
 * Defects it has already found:
 *   - the unknown-command error uses backticks, not single quotes   (Phase 1)
 *   - a quote is a state switch mid-token, so `ECHO a"b` errors     (Phase 1)
 *   - three distinct "too big" messages, one per parser state       (Phase 2)
 *   - the size limit applies only to *unterminated* input           (Phase 2)
 *   - the terminator after a bulk body is not validated             (Phase 2)
 *
 * Usage:
 *   node scripts/reference-redis.mjs start      # disposable instance on 6390
 *   node scripts/verify-against-reference.mjs [--reference-port N] [--verbose]
 *
 * Skips cleanly (exit 0) when no reference server is reachable, so it is safe to
 * run in CI where Redis may not be present.
 *
 * Every case here is read-only — `PING`, `ECHO`, unknown commands and malformed
 * frames. Capturing fixtures that *write* must always target the disposable
 * instance; see the warning in `scripts/reference-redis.mjs`.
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
// Defaults to a non-default port on purpose. Pointing verification at whatever
// Redis happens to be on 6379 is how a developer's real data gets written to;
// `scripts/reference-redis.mjs start` provides a disposable instance here instead.
const REFERENCE_PORT = Number(flag('reference-port', process.env.REFERENCE_REDIS_PORT ?? 6390));
const VERBOSE = args.includes('--verbose');

/** RESP bulk string. */
const bulk = (text) => `$${Buffer.byteLength(text, 'latin1')}\r\n${text}\r\n`;
/** RESP array request — what every real client sends. */
const array = (...parts) => `*${parts.length}\r\n${parts.map(bulk).join('')}`;

/**
 * Several commands on one connection.
 *
 * Keyspace cases start with `FLUSHALL` so each one is self-contained. Both servers
 * see the identical byte sequence, so an accumulated state would in fact still
 * compare equal — but a case whose result depends on which cases ran before it is
 * a case nobody can debug.
 */
const seq = (...payloads) => payloads.join('');
const flushed = (...payloads) => seq(array('FLUSHALL'), ...payloads);

/**
 * Each case is `{ raw, why }`, and `raw` is written to the socket verbatim. That
 * lets a case be a valid command, a malformed frame, or a deliberately truncated
 * one — the truncated cases are the interesting ones, since that is where a
 * hand-written parser and the real thing diverge.
 */
const CASES = [
  // ── inline framing ────────────────────────────────────────────────────────
  { raw: 'PING\r\n', why: 'inline simple status reply' },
  { raw: 'PING\n', why: 'inline with a bare LF, as nc sends' },
  { raw: 'PING hello\r\n', why: 'inline PING with a message' },
  { raw: 'PING a b\r\n', why: 'inline arity error' },
  { raw: 'ECHO hello\r\n', why: 'inline bulk reply' },
  { raw: 'ECHO "hello world"\r\n', why: 'quoted argument keeps its space' },
  { raw: 'ECHO ""\r\n', why: 'empty bulk string, not a null reply' },
  { raw: 'ECHO\r\n', why: 'inline arity error, too few' },
  { raw: 'ECHO a b\r\n', why: 'inline arity error, too many' },
  { raw: 'ECHO "a\\nb"\r\n', why: 'escape expansion inside double quotes' },
  { raw: 'ECHO "\\x41\\x42"\r\n', why: 'hex escapes' },
  { raw: "ECHO 'it\\'s'\r\n", why: 'single-quote escaping' },
  { raw: `ECHO 'say "hi"'\r\n`, why: 'double quotes inside single quotes' },
  { raw: 'ECHO   spaced   args\r\n', why: 'repeated whitespace collapses' },
  { raw: 'ping\r\n', why: 'command names are case-insensitive' },
  { raw: '\r\n\r\n\r\nPING\r\n', why: 'blank lines are ignored' },
  { raw: 'FOO bar baz\r\n', why: 'unknown command error formatting' },
  { raw: 'FOO\r\n', why: 'unknown command with no arguments' },
  { raw: 'ECHO "a"b\r\n', why: 'closing quote must be followed by whitespace' },
  { raw: 'ECHO a"b\r\n', why: 'quote is a state switch mid-token' },
  { raw: 'ECHO "unterminated\r\n', why: 'unbalanced quotes' },
  { raw: "ECHO 'unterminated\r\n", why: 'unbalanced single quote' },
  {
    raw: `ECHO ${'x'.repeat(70_000)}\r\n`,
    why: 'a complete oversized line is accepted; only unterminated input is capped',
  },
  { raw: 'x'.repeat(70_000), why: 'unterminated inline input is capped' },

  // ── RESP array framing ────────────────────────────────────────────────────
  { raw: array('PING'), why: 'multibulk PING, what every real client sends' },
  { raw: array('ping'), why: 'multibulk name is case-insensitive' },
  { raw: array('PING', 'hello'), why: 'multibulk PING with a message' },
  { raw: array('PING', 'a', 'b'), why: 'multibulk arity error' },
  { raw: array('ECHO', 'hello world'), why: 'multibulk ECHO' },
  { raw: array('ECHO', ''), why: 'empty bulk argument' },
  { raw: array('ECHO'), why: 'multibulk arity error, too few' },
  { raw: array('ECHO', 'a', 'b'), why: 'multibulk arity error, too many' },
  { raw: array('FOO', 'bar'), why: 'multibulk unknown command' },
  { raw: array('', 'x'), why: 'empty command name' },
  { raw: array('QUIT'), why: 'QUIT replies +OK then closes' },
  { raw: array('QUIT', 'extra'), why: 'QUIT ignores extra arguments' },
  { raw: array('PING') + array('PING'), why: 'two array commands in one packet' },
  { raw: `${array('PING')}PING\r\n`, why: 'array then inline in one packet' },
  { raw: `PING\r\n${array('PING')}`, why: 'inline then array in one packet' },
  { raw: '$4\r\nPING\r\n', why: 'a leading $ is an inline command, not a bulk string' },
  { raw: '+OK\r\n', why: 'a leading + is an inline command' },
  { raw: ':5\r\n', why: 'a leading : is an inline command' },

  // ── array framing errors ──────────────────────────────────────────────────
  { raw: '*abc\r\n', why: 'non-numeric array count' },
  { raw: '*\r\n', why: 'empty array count' },
  { raw: '*99999999999999\r\n', why: 'array count beyond representable range' },
  { raw: '*1048577\r\n', why: 'array count one past the limit' },
  { raw: '*1\r\n$abc\r\n', why: 'non-numeric bulk length' },
  { raw: '*1\r\n$\r\n', why: 'empty bulk length' },
  { raw: '*1\r\n$-1\r\n', why: 'a request cannot carry a null bulk string' },
  { raw: '*1\r\n$536870913\r\n', why: 'bulk length one past 512 MiB' },
  { raw: '*1\r\n+PING\r\n', why: 'wrong type marker where an argument header belongs' },
  { raw: '*1\r\n:5\r\n', why: 'integer marker where an argument header belongs' },
  { raw: '*1\r\n*1\r\n', why: 'array marker where an argument header belongs' },
  { raw: `*${'9'.repeat(70_000)}`, why: 'unterminated array count line, own message' },
  { raw: `*1\r\n$${'9'.repeat(70_000)}`, why: 'unterminated argument header, own message' },
  { raw: `*1\r\n${'x'.repeat(70_000)}`, why: 'line ending checked before the $ marker' },

  // ── strings ───────────────────────────────────────────────────────────────
  { raw: flushed(array('SET', 'k', 'v'), array('GET', 'k')), why: 'SET then GET' },
  { raw: flushed(array('GET', 'missing')), why: 'GET on a missing key is a null bulk' },
  {
    raw: flushed(array('SET', 'k', ''), array('GET', 'k')),
    why: 'an empty value is $0, not a null',
  },
  {
    raw: flushed(array('SET', 'k', 'a'), array('SET', 'k', 'b'), array('GET', 'k')),
    why: 'SET overwrites',
  },
  {
    raw: flushed(array('SET', 'k', 'h\xc3\xa9llo'), array('GET', 'k')),
    why: 'multi-byte value: the length prefix counts bytes',
  },
  {
    raw: flushed(array('SET', '\x00\xff\xfe', 'binary'), array('GET', '\x00\xff\xfe')),
    why: 'binary key round-trips',
  },
  { raw: array('SET', 'k'), why: 'SET arity' },
  { raw: array('GET'), why: 'GET arity, too few' },
  { raw: array('GET', 'a', 'b'), why: 'GET arity, too many' },
  { raw: array('SET', 'k', 'v', 'BOGUS'), why: 'SET rejects an unknown option' },

  // ── keyspace ──────────────────────────────────────────────────────────────
  {
    raw: flushed(array('SET', 'k', 'v'), array('EXISTS', 'k')),
    why: 'EXISTS on a present key',
  },
  {
    raw: flushed(array('SET', 'k', 'v'), array('EXISTS', 'k', 'k', 'k')),
    why: 'EXISTS counts duplicates separately',
  },
  { raw: flushed(array('EXISTS', 'nope')), why: 'EXISTS on a missing key' },
  {
    raw: flushed(array('SET', 'a', '1'), array('SET', 'b', '2'), array('DEL', 'a', 'b', 'nope')),
    why: 'DEL returns how many keys went',
  },
  { raw: flushed(array('DEL', 'nope')), why: 'DEL on a missing key' },
  { raw: array('DEL'), why: 'DEL arity' },
  { raw: array('EXISTS'), why: 'EXISTS arity' },
  {
    raw: flushed(array('DBSIZE'), array('SET', 'k', 'v'), array('DBSIZE')),
    why: 'DBSIZE tracks the selected database',
  },
  { raw: array('DBSIZE', 'extra'), why: 'DBSIZE arity' },

  // ── database selection ────────────────────────────────────────────────────
  {
    raw: flushed(array('SET', 'k', 'v'), array('SELECT', '3'), array('DBSIZE')),
    why: 'SELECT switches database; the key is not visible there',
  },
  {
    raw: flushed(
      array('SELECT', '3'),
      array('SET', 'k', 'v'),
      array('SELECT', '0'),
      array('GET', 'k'),
    ),
    why: 'databases are isolated',
  },
  { raw: array('SELECT', '15'), why: 'the highest default index' },
  { raw: array('SELECT', '16'), why: 'index past the count' },
  { raw: array('SELECT', '-1'), why: 'negative index' },
  { raw: array('SELECT', 'abc'), why: 'non-numeric index has its own message' },
  { raw: array('SELECT', '1.5'), why: 'fractional index' },
  { raw: array('SELECT', ''), why: 'empty index' },
  { raw: array('SELECT', '1', '2'), why: 'SELECT arity' },

  // ── flushing ──────────────────────────────────────────────────────────────
  {
    raw: flushed(array('SET', 'k', 'v'), array('FLUSHDB'), array('DBSIZE')),
    why: 'FLUSHDB empties the selected database',
  },
  { raw: array('FLUSHDB', 'ASYNC'), why: 'FLUSHDB accepts ASYNC' },
  { raw: array('FLUSHDB', 'SYNC'), why: 'FLUSHDB rejects SYNC before Redis 6.2' },
  { raw: array('FLUSHDB', 'BOGUS'), why: 'FLUSHDB rejects anything else' },
  { raw: array('FLUSHALL', 'ASYNC'), why: 'FLUSHALL accepts ASYNC' },
  { raw: array('FLUSHALL', 'SYNC'), why: 'FLUSHALL rejects SYNC' },
  { raw: array('FLUSHALL', 'BOGUS'), why: 'FLUSHALL rejects anything else' },

  // ── array framing quirks ──────────────────────────────────────────────────
  { raw: '*0\r\nPING\r\n', why: 'zero count is ignored, stream continues' },
  { raw: '*-1\r\nPING\r\n', why: 'negative count is ignored, stream continues' },
  { raw: '*-5\r\nPING\r\n', why: 'any negative count is ignored' },
  { raw: '*1\r\n$4\r\nPINGXX\r\n', why: 'the terminator after a body is not validated' },
  { raw: '*1\r\n$4\r\nPING\r\r\n', why: 'doubled CR after a body' },
  { raw: '*1\r\n$4\r\nPINGxx', why: 'body with no terminator at all' },
];

/** Sends one payload on a fresh connection and returns every byte written back. */
function exchange(port, payload, { timeoutMs = 400 } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    const socket = net.connect({ port, host: '127.0.0.1' });
    let settled = false;

    const finish = (suffix = '') => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(Buffer.concat(chunks).toString('latin1') + suffix);
    };

    socket.setTimeout(timeoutMs + 1000);
    socket.on('connect', () => {
      // latin1, explicitly. `socket.write(string)` encodes as UTF-8, so any byte
      // above 0x7f would be sent as two bytes and no longer match the length
      // prefix the case declared — silently invalidating every binary case. This
      // harness has to put exactly the bytes it names on the wire.
      socket.write(Buffer.from(payload, 'latin1'));
      setTimeout(finish, timeoutMs);
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', (err) => finish(`<socket:${err.code}>`));
    socket.on('timeout', () => finish('<socket:timeout>'));
  });
}

async function isReachable(port) {
  const reply = await exchange(port, 'PING\r\n', { timeoutMs: 200 });
  return reply.startsWith('+PONG');
}

/** Shortens a value for display without hiding what differs. */
function preview(text, limit = 88) {
  const escaped = JSON.stringify(text);
  return escaped.length > limit ? `${escaped.slice(0, limit)}…"` : escaped;
}

async function main() {
  if (!(await isReachable(REFERENCE_PORT))) {
    process.stdout.write(
      `no reference Redis on port ${REFERENCE_PORT}; skipping differential verification\n` +
        `start a disposable one with:  node scripts/reference-redis.mjs start\n`,
    );
    return 0;
  }

  const config = loadConfig({
    env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' },
    dotEnvPath: false,
    overrides: { 'server.port': 0 },
  });
  const server = new MyRedisServer({ config, logger: nullLogger });
  await server.start();

  const results = [];
  for (const testCase of CASES) {
    const [reference, myredis] = await Promise.all([
      exchange(REFERENCE_PORT, testCase.raw),
      exchange(server.port, testCase.raw),
    ]);
    results.push({ ...testCase, reference, myredis, match: reference === myredis });
  }

  await server.stop('verification-complete');

  const failures = results.filter((r) => !r.match);
  const width = Math.min(50, Math.max(...CASES.map((c) => preview(c.raw, 46).length)));

  for (const result of results) {
    if (result.match && !VERBOSE) continue;
    const status = result.match ? 'match ' : 'DIFFER';
    process.stdout.write(`${status} ${preview(result.raw, 46).padEnd(width)}  ${result.why}\n`);
    if (!result.match) {
      process.stdout.write(`         reference: ${preview(result.reference)}\n`);
      process.stdout.write(`         myredis  : ${preview(result.myredis)}\n`);
    }
  }

  process.stdout.write(
    `\n${results.length - failures.length}/${results.length} protocol cases match reference Redis on port ${REFERENCE_PORT}\n`,
  );
  return failures.length === 0 ? 0 : 1;
}

process.exit(await main());
