import {
  CommandSyntaxError,
  IncrementNotFiniteError,
  InvalidExpireTimeError,
  WrongPairCountError,
} from '@myredis/shared/errors';
import {
  parseRedisInteger64,
  addInt64,
  parseRedisDouble,
  formatRedisFloat,
} from '@myredis/shared/util';
import { SHARED } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * String commands.
 *
 * Two pieces of arithmetic here are easy to get subtly wrong, and both were pinned
 * down against the reference server:
 *
 * **Counters are 64-bit.** `INCR` on 2^63-2 succeeds and on 2^63-1 fails with
 * `increment or decrement would overflow`. A JavaScript `number` loses precision
 * above 2^53, so the arithmetic runs in `BigInt`.
 *
 * **Float replies use fixed notation.** `INCRBYFLOAT` never goes exponential —
 * `1e-7` answers `0.0000001` — which is a *different* rendering from `ZSCORE`'s
 * `%.17g`. See `formatRedisFloat` for both, and for the one precision difference
 * MyRedis cannot close.
 */

/** Parsed form of `SET`'s optional arguments. */
function parseSetOptions(command) {
  const options = { nx: false, xx: false, keepTtl: false, expireMs: null };

  for (let i = 3; i < command.argc; i += 1) {
    const token = command.argAsLatin1(i).toUpperCase();

    switch (token) {
      case 'NX':
        if (options.xx) throw new CommandSyntaxError();
        options.nx = true;
        break;
      case 'XX':
        if (options.nx) throw new CommandSyntaxError();
        options.xx = true;
        break;
      case 'KEEPTTL':
        if (options.expireMs !== null) throw new CommandSyntaxError();
        options.keepTtl = true;
        break;
      case 'EX':
      case 'PX': {
        if (options.expireMs !== null || options.keepTtl) throw new CommandSyntaxError();
        // A missing value is a syntax error, but a *present but non-numeric* value
        // is `value is not an integer or out of range`. Two different errors for
        // two different mistakes — verified.
        if (i + 1 >= command.argc) throw new CommandSyntaxError();

        const amount = parseRedisInteger64(command.argAsLatin1(i + 1));
        // Zero and negatives are refused, and the message names the command
        // without quotes: `ERR invalid expire time in set`.
        if (amount <= 0n) throw new InvalidExpireTimeError('set');

        options.expireMs = token === 'EX' ? Number(amount) * 1000 : Number(amount);
        i += 1;
        break;
      }
      default:
        throw new CommandSyntaxError();
    }
  }

  return options;
}

const set = {
  name: 'SET',
  syntax: 'SET key value [NX | XX] [EX seconds | PX milliseconds | KEEPTTL]',
  arity: -3,
  flags: [CommandFlag.WRITE, CommandFlag.DENYOOM],
  categories: [CommandCategory.WRITE, CommandCategory.STRING, CommandCategory.SLOW],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Sets a key to a string value, replacing any existing value of any type.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const key = command.arg(1);
    const options = parseSetOptions(command);

    const exists = ctx.db.exists(key);
    // NX and XX answer with a *null bulk*, not an error and not +OK.
    if (options.nx && exists) return SHARED.nilBulk;
    if (options.xx && !exists) return SHARED.nilBulk;

    if (options.keepTtl) {
      // KEEPTTL is the exception: every other form of SET clears the expiry.
      ctx.db.replaceStringKeepingTtl(key, command.arg(2));
    } else {
      ctx.db.setString(key, command.arg(2));
    }

    if (options.expireMs !== null) ctx.db.expireAt(key, ctx.clock.now() + options.expireMs);
    return SHARED.ok;
  },
};

const get = {
  name: 'GET',
  syntax: 'GET key',
  arity: 2,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.STRING, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns the string value of a key, or nil when it does not exist.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const value = ctx.db.lookupString(command.arg(1));
    // Three distinct outcomes: missing key is `$-1`, an empty value is `$0`, and
    // conflating them is a classic bug.
    return value === undefined ? SHARED.nilBulk : ctx.encoder.bulk(value);
  },
};

const getset = {
  name: 'GETSET',
  syntax: 'GETSET key value',
  arity: 3,
  flags: [CommandFlag.WRITE, CommandFlag.DENYOOM, CommandFlag.FAST],
  categories: [CommandCategory.WRITE, CommandCategory.STRING, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Sets a key and returns its previous value.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const key = command.arg(1);
    const previous = ctx.db.lookupString(key);
    // GETSET clears any TTL, exactly like a plain SET. Verified.
    ctx.db.setString(key, command.arg(2));
    return previous === undefined ? SHARED.nilBulk : ctx.encoder.bulk(previous);
  },
};

const setnx = {
  name: 'SETNX',
  syntax: 'SETNX key value',
  arity: 3,
  flags: [CommandFlag.WRITE, CommandFlag.DENYOOM, CommandFlag.FAST],
  categories: [CommandCategory.WRITE, CommandCategory.STRING, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Sets a key only if it does not already exist.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const key = command.arg(1);
    // No type check: `SETNX` on a key holding a list answers 0, not WRONGTYPE,
    // because it only asks whether the key exists. Verified.
    if (ctx.db.exists(key)) return SHARED.zero;

    ctx.db.setString(key, command.arg(2));
    return SHARED.one;
  },
};

/** `SETEX`/`PSETEX` differ only in the unit, so they share an implementation. */
function makeSetExpire(name, unitMs) {
  return {
    name,
    syntax: `${name} key ${unitMs === 1000 ? 'seconds' : 'milliseconds'} value`,
    arity: 4,
    flags: [CommandFlag.WRITE, CommandFlag.DENYOOM],
    categories: [CommandCategory.WRITE, CommandCategory.STRING, CommandCategory.SLOW],
    firstKey: 1,
    lastKey: 1,
    keyStep: 1,
    summary: `Sets a key with a ${unitMs === 1000 ? 'second' : 'millisecond'} expiry.`,
    complexity: 'O(1)',
    execute(ctx, command) {
      const amount = parseRedisInteger64(command.argAsLatin1(2));
      if (amount <= 0n) throw new InvalidExpireTimeError(name);

      const key = command.arg(1);
      ctx.db.setString(key, command.arg(3));
      ctx.db.expireAt(key, ctx.clock.now() + Number(amount) * unitMs);
      return SHARED.ok;
    },
  };
}

const mset = {
  name: 'MSET',
  syntax: 'MSET key value [key value ...]',
  arity: -3,
  flags: [CommandFlag.WRITE, CommandFlag.DENYOOM],
  categories: [CommandCategory.WRITE, CommandCategory.STRING, CommandCategory.SLOW],
  firstKey: 1,
  lastKey: -1,
  keyStep: 2,
  summary: 'Sets several keys at once.',
  complexity: 'O(N) where N is the number of key/value pairs',
  execute(ctx, command) {
    // Note the message shape: `ERR wrong number of arguments for MSET` — upper
    // case and unquoted, unlike the `'hset'` form. The reference server really does
    // use both, so both are reproduced.
    if ((command.argc - 1) % 2 !== 0) throw new WrongPairCountError('MSET');

    for (let i = 1; i < command.argc; i += 2) {
      ctx.db.setString(command.arg(i), command.arg(i + 1));
    }
    return SHARED.ok;
  },
};

const mget = {
  name: 'MGET',
  syntax: 'MGET key [key ...]',
  arity: -2,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.STRING, CommandCategory.FAST],
  firstKey: 1,
  lastKey: -1,
  keyStep: 1,
  summary: 'Returns the values of several keys, with nil for each missing one.',
  complexity: 'O(N) where N is the number of keys',
  execute(ctx, command) {
    const values = [];
    for (let i = 1; i < command.argc; i += 1) {
      // A wrong-typed key yields nil rather than an error: MGET never fails
      // part-way through, it just reports what it could not read as missing.
      let value;
      try {
        value = ctx.db.lookupString(command.arg(i));
      } catch {
        value = undefined;
      }
      values.push(value ?? null);
    }
    return ctx.encoder.bulkArray(values);
  },
};

const append = {
  name: 'APPEND',
  syntax: 'APPEND key value',
  arity: 3,
  flags: [CommandFlag.WRITE, CommandFlag.DENYOOM, CommandFlag.FAST],
  categories: [CommandCategory.WRITE, CommandCategory.STRING, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Appends to a string, creating it when absent, and returns the new length.',
  complexity: 'O(1) amortised, though each append copies the value',
  execute(ctx, command) {
    const key = command.arg(1);
    const suffix = command.arg(2);
    const existing = ctx.db.lookupString(key);

    const combined = existing === undefined ? suffix : Buffer.concat([existing, suffix]);
    // APPEND keeps any TTL — unlike SET, which clears it.
    ctx.db.replaceStringKeepingTtl(key, combined);
    return ctx.encoder.integer(combined.length);
  },
};

const strlen = {
  name: 'STRLEN',
  syntax: 'STRLEN key',
  arity: 2,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.STRING, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns the byte length of a string value, or 0 when the key is absent.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const value = ctx.db.lookupString(command.arg(1));
    return ctx.encoder.integer(value === undefined ? 0 : value.length);
  },
};

/**
 * The shared body of `INCR`, `INCRBY`, `DECR` and `DECRBY`.
 *
 * @param {import('@myredis/commands').CommandContext} ctx
 * @param {object} command
 * @param {bigint} delta
 */
function incrementBy(ctx, command, delta) {
  const key = command.arg(1);
  const existing = ctx.db.lookupString(key);

  // A missing key starts at zero, so `INCR newkey` answers 1.
  const current = existing === undefined ? 0n : parseRedisInteger64(existing.toString('latin1'));
  const next = addInt64(current, delta);

  ctx.db.replaceStringKeepingTtl(key, Buffer.from(String(next), 'latin1'));
  // The reply is an integer, and the value is stored as its decimal string —
  // Redis has no separate numeric type, only strings that happen to parse.
  //
  // The BigInt goes straight to the encoder: `Number(9223372036854775807n)` is
  // 9223372036854775808, so converting here would be off by one on a legal value.
  return ctx.encoder.integer(next);
}

/** Builds `INCR`/`DECR` (fixed step) and `INCRBY`/`DECRBY` (argument step). */
function makeCounter({ name, syntax, arity, summary, fixedDelta, negate }) {
  return {
    name,
    syntax,
    arity,
    flags: [CommandFlag.WRITE, CommandFlag.DENYOOM, CommandFlag.FAST],
    categories: [CommandCategory.WRITE, CommandCategory.STRING, CommandCategory.FAST],
    firstKey: 1,
    lastKey: 1,
    keyStep: 1,
    summary,
    complexity: 'O(1)',
    execute(ctx, command) {
      let delta = fixedDelta;
      if (delta === undefined) {
        delta = parseRedisInteger64(command.argAsLatin1(2));
        if (negate) delta = -delta;
      }
      return incrementBy(ctx, command, delta);
    },
  };
}

const incrbyfloat = {
  name: 'INCRBYFLOAT',
  syntax: 'INCRBYFLOAT key increment',
  arity: 3,
  flags: [CommandFlag.WRITE, CommandFlag.DENYOOM, CommandFlag.FAST],
  categories: [CommandCategory.WRITE, CommandCategory.STRING, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Adds a floating-point amount to a key and returns the new value.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const key = command.arg(1);
    const increment = parseRedisDouble(command.argAsLatin1(2));
    const existing = ctx.db.lookupString(key);
    const current = existing === undefined ? 0 : parseRedisDouble(existing.toString('latin1'));

    const next = current + increment;
    if (!Number.isFinite(next)) throw new IncrementNotFiniteError();

    // Fixed notation, unlike ZSCORE's `%.17g`. See `formatRedisFloat`.
    const text = formatRedisFloat(next);
    ctx.db.replaceStringKeepingTtl(key, Buffer.from(text, 'latin1'));
    return ctx.encoder.bulk(text);
  },
};

export const stringCommands = [
  set,
  get,
  getset,
  setnx,
  makeSetExpire('SETEX', 1000),
  makeSetExpire('PSETEX', 1),
  mset,
  mget,
  append,
  strlen,
  makeCounter({
    name: 'INCR',
    syntax: 'INCR key',
    arity: 2,
    summary: 'Increments the integer value of a key by one.',
    fixedDelta: 1n,
  }),
  makeCounter({
    name: 'DECR',
    syntax: 'DECR key',
    arity: 2,
    summary: 'Decrements the integer value of a key by one.',
    fixedDelta: -1n,
  }),
  makeCounter({
    name: 'INCRBY',
    syntax: 'INCRBY key increment',
    arity: 3,
    summary: 'Increments the integer value of a key by the given amount.',
  }),
  makeCounter({
    name: 'DECRBY',
    syntax: 'DECRBY key decrement',
    arity: 3,
    summary: 'Decrements the integer value of a key by the given amount.',
    negate: true,
  }),
  incrbyfloat,
];
