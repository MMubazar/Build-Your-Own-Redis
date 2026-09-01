import { parseRedisInteger64 } from '@myredis/shared/util';
import { SHARED } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * TTL commands.
 *
 * Four setters (`EXPIRE`, `PEXPIRE`, `EXPIREAT`, `PEXPIREAT`) that differ only in
 * unit and base, two readers (`TTL`, `PTTL`) that differ only in unit, and `PERSIST`.
 * Shared implementations, because the interesting behaviour is identical across them
 * and duplicating it four times is how the variants drift apart.
 *
 * `EXPIRE` has no `NX`/`XX`/`GT`/`LT` options here: those are Redis 7, and the
 * reference server's arity for `EXPIRE` is exactly 3.
 */

/**
 * Computes the absolute deadline the way the reference server does, **including its
 * integer overflow**.
 *
 * Redis 6.0 does:
 *
 *     if (unit == UNIT_SECONDS) when *= 1000;
 *     when += basetime;
 *     if (when <= mstime()) { delete the key; return 1; }
 *
 * with `when` a `long long`. There is no overflow check, so an absurd argument wraps
 * negative and the key is **deleted immediately**:
 *
 *     SET k v ; EXPIRE k 9999999999999999   ->  :1
 *     EXISTS k                              ->  :0
 *
 * That is verified behaviour, not a guess, and MyRedis reproduces it rather than
 * "fixing" it. Redis 7 added a check that rejects the argument instead; deviating
 * would make MyRedis disagree with the server it is validated against, and the
 * project's rule is to match the reference and document the difference.
 *
 * `BigInt.asIntN(64, …)` gives exactly the C wraparound.
 *
 * @param {bigint} amount Raw argument value.
 * @param {boolean} inSeconds
 * @param {number} basetimeMs `now` for the relative forms, 0 for the `*AT` forms.
 * @returns {bigint} the deadline in milliseconds, wrapped to int64
 */
export function computeDeadlineMs(amount, inSeconds, basetimeMs) {
  let when = inSeconds ? BigInt.asIntN(64, amount * 1000n) : amount;
  when = BigInt.asIntN(64, when + BigInt(basetimeMs));
  return when;
}

/** Builds `EXPIRE`, `PEXPIRE`, `EXPIREAT` or `PEXPIREAT`. */
function makeExpireSetter({ name, syntax, summary, inSeconds, relative }) {
  return {
    name,
    syntax,
    arity: 3,
    flags: [CommandFlag.WRITE, CommandFlag.FAST],
    categories: [CommandCategory.KEYSPACE, CommandCategory.WRITE, CommandCategory.FAST],
    firstKey: 1,
    lastKey: 1,
    keyStep: 1,
    summary,
    complexity: 'O(1) amortised — O(log N) to index the expiry, N being keys with a TTL',
    execute(ctx, command) {
      // The argument itself must be a plain int64; `EXPIRE k 1.5` and
      // `EXPIRE k 99999999999999999999` both answer "not an integer or out of range".
      const amount = parseRedisInteger64(command.argAsLatin1(2));

      const key = command.arg(1);
      if (!ctx.db.exists(key)) return SHARED.zero;

      const now = ctx.clock.now();
      const when = computeDeadlineMs(amount, inSeconds, relative ? now : 0);

      // A deadline already in the past — including one that got there by wrapping —
      // deletes the key straight away and still answers 1.
      if (when <= BigInt(now)) {
        ctx.db.delete(key);
        return SHARED.one;
      }

      // Clamp for storage. Beyond 2^53 a JS number cannot hold milliseconds exactly,
      // but any such deadline is ~285,000 years out; treating it as "effectively
      // never" is indistinguishable in practice and keeps the stored form a number.
      const clamped =
        when > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(when);
      ctx.db.expireAt(key, clamped);
      return SHARED.one;
    },
  };
}

/** Builds `TTL` or `PTTL`. */
function makeTtlReader({ name, inSeconds, summary }) {
  return {
    name,
    syntax: `${name} key`,
    arity: 2,
    flags: [CommandFlag.READONLY, CommandFlag.RANDOM, CommandFlag.FAST],
    categories: [CommandCategory.KEYSPACE, CommandCategory.READ, CommandCategory.FAST],
    firstKey: 1,
    lastKey: 1,
    keyStep: 1,
    summary,
    complexity: 'O(1)',
    execute(ctx, command) {
      const remaining = ctx.db.ttlMs(command.arg(1));
      // -2 (no such key) and -1 (no expiry) pass through unchanged in both units.
      if (remaining < 0) return ctx.encoder.integer(remaining);

      if (!inSeconds) return ctx.encoder.integer(remaining);

      // Rounds to the *nearest* second, not down. Verified: a remaining 1400ms
      // answers 1 and 1600ms answers 2, which is `(ms + 500) / 1000` in C integer
      // division.
      return ctx.encoder.integer(Math.floor((remaining + 500) / 1000));
    },
  };
}

const persist = {
  name: 'PERSIST',
  syntax: 'PERSIST key',
  arity: 2,
  flags: [CommandFlag.WRITE, CommandFlag.FAST],
  categories: [CommandCategory.KEYSPACE, CommandCategory.WRITE, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Removes the expiry from a key, making it persistent.',
  complexity: 'O(1)',
  execute(ctx, command) {
    // 1 only when there *was* an expiry: a persistent key and a missing key both
    // answer 0.
    return ctx.db.persist(command.arg(1)) ? SHARED.one : SHARED.zero;
  },
};

export const expireCommands = [
  makeExpireSetter({
    name: 'EXPIRE',
    syntax: 'EXPIRE key seconds',
    summary: 'Sets a key to expire after a number of seconds.',
    inSeconds: true,
    relative: true,
  }),
  makeExpireSetter({
    name: 'PEXPIRE',
    syntax: 'PEXPIRE key milliseconds',
    summary: 'Sets a key to expire after a number of milliseconds.',
    inSeconds: false,
    relative: true,
  }),
  makeExpireSetter({
    name: 'EXPIREAT',
    syntax: 'EXPIREAT key unix-time-seconds',
    summary: 'Sets a key to expire at an absolute Unix time in seconds.',
    inSeconds: true,
    relative: false,
  }),
  makeExpireSetter({
    name: 'PEXPIREAT',
    syntax: 'PEXPIREAT key unix-time-milliseconds',
    summary: 'Sets a key to expire at an absolute Unix time in milliseconds.',
    inSeconds: false,
    relative: false,
  }),
  makeTtlReader({
    name: 'TTL',
    inSeconds: true,
    summary: 'Returns the remaining lifetime in seconds, -1 with no expiry, -2 when absent.',
  }),
  makeTtlReader({
    name: 'PTTL',
    inSeconds: false,
    summary: 'Returns the remaining lifetime in milliseconds, -1 with no expiry, -2 when absent.',
  }),
  persist,
];
