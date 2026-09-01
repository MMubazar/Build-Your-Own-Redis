import {
  HashValueNotIntegerError,
  HashValueNotFloatError,
  WrongArityError,
} from '@myredis/shared/errors';
import {
  parseRedisInteger64,
  addInt64,
  parseRedisDouble,
  formatRedisFloat,
} from '@myredis/shared/util';
import { RedisType, encodeKey, decodeKey } from '@myredis/core';
import { SHARED } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * Hash commands.
 *
 * `HINCRBY` and `HINCRBYFLOAT` have their **own** error messages, distinct from the
 * string equivalents:
 *
 *     INCR s          ->  ERR value is not an integer or out of range
 *     HINCRBY H s 1   ->  ERR hash value is not an integer
 *     HINCRBYFLOAT H s 1  ->  ERR hash value is not a float
 *
 * Three near-identical strings for the same class of mistake. Reproduced rather
 * than unified, because a client matching on the text would see the difference.
 */

const hset = {
  name: 'HSET',
  syntax: 'HSET key field value [field value ...]',
  arity: -4,
  flags: [CommandFlag.WRITE, CommandFlag.DENYOOM, CommandFlag.FAST],
  categories: [CommandCategory.WRITE, CommandCategory.HASH, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Sets hash fields and returns how many were new.',
  complexity: 'O(N) where N is the number of field/value pairs',
  execute(ctx, command) {
    // Note the *quoted, lower-case* form here — `MSET` uses the other shape. Both
    // were verified: `HSET H f v f2` answers "for 'hset' command".
    if ((command.argc - 2) % 2 !== 0) throw new WrongArityError('hset');

    const key = command.arg(1);
    const { data: hash, created } = ctx.db.getOrCreateTyped(key, RedisType.HASH);

    let addedFields = 0;
    for (let i = 2; i < command.argc; i += 2) {
      if (hash.set(encodeKey(command.arg(i)), command.arg(i + 1))) addedFields += 1;
    }

    // `true` unconditionally, and deliberately: `HSET k f v` with an identical field
    // and value answers 0 yet still breaks a `WATCH`. `HDEL` below is the opposite.
    ctx.db.commitCollection(key, created, true);
    return ctx.encoder.integer(addedFields);
  },
};

const hget = {
  name: 'HGET',
  syntax: 'HGET key field',
  arity: 3,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.HASH, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns the value of a hash field, or nil when absent.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const hash = ctx.db.lookupHash(command.arg(1));
    if (hash === undefined) return SHARED.nilBulk;

    const value = hash.get(encodeKey(command.arg(2)));
    return value === undefined ? SHARED.nilBulk : ctx.encoder.bulk(value);
  },
};

const hdel = {
  name: 'HDEL',
  syntax: 'HDEL key field [field ...]',
  arity: -3,
  flags: [CommandFlag.WRITE, CommandFlag.FAST],
  categories: [CommandCategory.WRITE, CommandCategory.HASH, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Removes hash fields, deleting the key when none remain.',
  complexity: 'O(N) where N is the number of fields given',
  execute(ctx, command) {
    const key = command.arg(1);
    const hash = ctx.db.lookupHash(key);
    if (hash === undefined) return SHARED.zero;

    let removed = 0;
    for (let i = 2; i < command.argc; i += 1) {
      if (hash.delete(encodeKey(command.arg(i)))) removed += 1;
    }

    ctx.db.commitCollection(key, false, removed > 0);
    return ctx.encoder.integer(removed);
  },
};

const hexists = {
  name: 'HEXISTS',
  syntax: 'HEXISTS key field',
  arity: 3,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.HASH, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Reports whether a hash field exists.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const hash = ctx.db.lookupHash(command.arg(1));
    if (hash === undefined) return SHARED.zero;
    return hash.has(encodeKey(command.arg(2))) ? SHARED.one : SHARED.zero;
  },
};

const hlen = {
  name: 'HLEN',
  syntax: 'HLEN key',
  arity: 2,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.HASH, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns the number of fields in a hash.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const hash = ctx.db.lookupHash(command.arg(1));
    return ctx.encoder.integer(hash === undefined ? 0 : hash.size);
  },
};

/** `HGETALL`, `HKEYS` and `HVALS` differ only in what they project. */
function makeHashProjection({ name, summary, flags, project }) {
  return {
    name,
    syntax: `${name} key`,
    arity: 2,
    flags: [CommandFlag.READONLY, ...flags],
    categories: [CommandCategory.READ, CommandCategory.HASH, CommandCategory.SLOW],
    firstKey: 1,
    lastKey: 1,
    keyStep: 1,
    summary,
    complexity: 'O(N) where N is the hash size',
    execute(ctx, command) {
      const hash = ctx.db.lookupHash(command.arg(1));
      if (hash === undefined) return SHARED.emptyArray;
      return ctx.encoder.bulkArray(project(hash));
    },
  };
}

/**
 * `HINCRBY`/`HINCRBYFLOAT`. Shared because the only differences are the arithmetic
 * and which of the two hash-specific error messages applies.
 */
function makeHashIncrement({ name, summary, isFloat }) {
  return {
    name,
    syntax: `${name} key field increment`,
    arity: 4,
    flags: [CommandFlag.WRITE, CommandFlag.DENYOOM, CommandFlag.FAST],
    categories: [CommandCategory.WRITE, CommandCategory.HASH, CommandCategory.FAST],
    firstKey: 1,
    lastKey: 1,
    keyStep: 1,
    summary,
    complexity: 'O(1)',
    execute(ctx, command) {
      const key = command.arg(1);
      const field = encodeKey(command.arg(2));
      const rawIncrement = command.argAsLatin1(3);

      // The *increment argument* uses the ordinary messages; only the *stored
      // field value* gets the hash-specific ones.
      const increment = isFloat
        ? parseRedisDouble(rawIncrement)
        : parseRedisInteger64(rawIncrement);

      const { data: hash, created } = ctx.db.getOrCreateTyped(key, RedisType.HASH);
      const existing = hash.get(field);

      let text;
      if (isFloat) {
        const current =
          existing === undefined
            ? 0
            : parseRedisDouble(existing.toString('latin1'), () => new HashValueNotFloatError());
        const next = current + increment;
        if (!Number.isFinite(next)) throw new HashValueNotFloatError();
        text = formatRedisFloat(next);
      } else {
        let current = 0n;
        if (existing !== undefined) {
          try {
            current = parseRedisInteger64(existing.toString('latin1'));
          } catch {
            throw new HashValueNotIntegerError();
          }
        }
        text = String(addInt64(current, increment));
      }

      hash.set(field, Buffer.from(text, 'latin1'));
      ctx.db.commitCollection(key, created);

      // HINCRBY replies with an integer, HINCRBYFLOAT with a bulk string.
      return isFloat ? ctx.encoder.bulk(text) : ctx.encoder.integer(BigInt(text));
    },
  };
}

export const hashCommands = [
  hset,
  hget,
  hdel,
  hexists,
  hlen,
  makeHashProjection({
    name: 'HGETALL',
    summary: 'Returns every field and value, flattened into one array.',
    flags: [CommandFlag.RANDOM],
    // RESP2 has no map type, so field/value pairs arrive flat. Verified.
    project: (hash) => hash.entries().flatMap(([field, value]) => [decodeKey(field), value]),
  }),
  makeHashProjection({
    name: 'HKEYS',
    summary: 'Returns every field name in a hash.',
    flags: [CommandFlag.SORT_FOR_SCRIPT],
    project: (hash) => hash.fields().map(decodeKey),
  }),
  makeHashProjection({
    name: 'HVALS',
    summary: 'Returns every value in a hash.',
    flags: [CommandFlag.SORT_FOR_SCRIPT],
    project: (hash) => hash.values(),
  }),
  makeHashIncrement({
    name: 'HINCRBY',
    summary: 'Adds an integer amount to a hash field.',
    isFloat: false,
  }),
  makeHashIncrement({
    name: 'HINCRBYFLOAT',
    summary: 'Adds a floating-point amount to a hash field.',
    isFloat: true,
  }),
];
