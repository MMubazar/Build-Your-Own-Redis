import {
  CommandSyntaxError,
  MinOrMaxNotFloatError,
  NotAnIntegerError,
} from '@myredis/shared/errors';
import {
  parseRedisInteger64,
  parseRedisDouble,
  formatRedisDouble,
  parseScoreBound,
} from '@myredis/shared/util';
import { RedisType, encodeKey, decodeKey } from '@myredis/core';
import { SHARED } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * Sorted-set commands.
 *
 * All of these are backed by a skip list plus a score map, so none of them sorts
 * anything — §14's requirement. The costs are in each command's `complexity` field
 * and in `docs/data-structures.md`.
 *
 * `ZADD`'s options (`NX`, `XX`, `GT`, `LT`, `CH`, `INCR`) are **not** implemented;
 * `ZADD key 1 a 2` answers `ERR syntax error`, which is what the reference server
 * does for an odd number of score/member arguments anyway. The options are recorded
 * as a known difference in `docs/protocol.md`.
 */

/** Parses an index argument for the rank-based ranges. */
function indexArg(command, position) {
  const value = parseRedisInteger64(command.argAsLatin1(position));
  if (value < -(2n ** 53n) || value > 2n ** 53n) throw new NotAnIntegerError();
  return Number(value);
}

const zadd = {
  name: 'ZADD',
  syntax: 'ZADD key score member [score member ...]',
  arity: -4,
  flags: [CommandFlag.WRITE, CommandFlag.DENYOOM, CommandFlag.FAST],
  categories: [CommandCategory.WRITE, CommandCategory.SORTEDSET, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Adds members with scores, or updates the scores of existing members.',
  complexity: 'O(log(N)) per member, where N is the set size',
  execute(ctx, command) {
    // An odd number of score/member arguments is a *syntax* error, not an arity
    // error — verified: `ZADD Z 1 a 2` answers `ERR syntax error`.
    if ((command.argc - 2) % 2 !== 0) throw new CommandSyntaxError();

    // Every score is validated before anything is written, so a bad score late in
    // the argument list does not leave a half-applied command behind.
    const pairs = [];
    for (let i = 2; i < command.argc; i += 2) {
      pairs.push({
        score: parseRedisDouble(command.argAsLatin1(i)),
        member: encodeKey(command.arg(i + 1)),
      });
    }

    const key = command.arg(1);
    const { data: zset, created } = ctx.db.getOrCreateTyped(key, RedisType.ZSET);

    let added = 0;
    let changed = 0;
    for (const { member, score } of pairs) {
      const result = zset.add(member, score);
      if (result.added) added += 1;
      // A score that moved counts as a change even though `ZADD` does not report it
      // without `CH`: `ZADD k 2 m` over an existing `m` at score 1 answers 0 and still
      // breaks a `WATCH`. Verified.
      if (result.changed) changed += 1;
    }

    ctx.db.commitCollection(key, created, changed > 0);
    // The reply counts *new* members only: re-scoring an existing member answers 0.
    return ctx.encoder.integer(added);
  },
};

const zrem = {
  name: 'ZREM',
  syntax: 'ZREM key member [member ...]',
  arity: -3,
  flags: [CommandFlag.WRITE, CommandFlag.FAST],
  categories: [CommandCategory.WRITE, CommandCategory.SORTEDSET, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Removes members, deleting the key when none remain.',
  complexity: 'O(M*log(N)) where M is the number of members removed',
  execute(ctx, command) {
    const key = command.arg(1);
    const zset = ctx.db.lookupSortedSet(key);
    if (zset === undefined) return SHARED.zero;

    let removed = 0;
    for (let i = 2; i < command.argc; i += 1) {
      if (zset.remove(encodeKey(command.arg(i)))) removed += 1;
    }

    ctx.db.commitCollection(key, false, removed > 0);
    return ctx.encoder.integer(removed);
  },
};

const zscore = {
  name: 'ZSCORE',
  syntax: 'ZSCORE key member',
  arity: 3,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.SORTEDSET, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns the score of a member as a bulk string, or nil when absent.',
  complexity: 'O(1) — the score map answers directly, without touching the skip list',
  execute(ctx, command) {
    const zset = ctx.db.lookupSortedSet(command.arg(1));
    if (zset === undefined) return SHARED.nilBulk;

    const score = zset.score(encodeKey(command.arg(2)));
    if (score === undefined) return SHARED.nilBulk;
    // `%.17g`, not the shortest round-trip: a stored 0.1 comes back as
    // "0.10000000000000001". See `formatRedisDouble`.
    return ctx.encoder.bulk(formatRedisDouble(score));
  },
};

const zcard = {
  name: 'ZCARD',
  syntax: 'ZCARD key',
  arity: 2,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.SORTEDSET, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns the number of members in a sorted set.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const zset = ctx.db.lookupSortedSet(command.arg(1));
    return ctx.encoder.integer(zset === undefined ? 0 : zset.size);
  },
};

/** `ZRANGE`/`ZREVRANGE` differ only in direction. */
function makeRange(name, reverse) {
  return {
    name,
    syntax: `${name} key start stop [WITHSCORES]`,
    arity: -4,
    flags: [CommandFlag.READONLY],
    categories: [CommandCategory.READ, CommandCategory.SORTEDSET, CommandCategory.SLOW],
    firstKey: 1,
    lastKey: 1,
    keyStep: 1,
    summary: `Returns members by rank, ${reverse ? 'highest score first' : 'lowest score first'}.`,
    complexity: 'O(log(N)+M) where M is the number of members returned',
    execute(ctx, command) {
      const start = indexArg(command, 2);
      const stop = indexArg(command, 3);

      let withScores = false;
      if (command.argc === 5) {
        if (command.argAsLatin1(4).toUpperCase() !== 'WITHSCORES') throw new CommandSyntaxError();
        withScores = true;
      } else if (command.argc > 5) {
        throw new CommandSyntaxError();
      }

      const zset = ctx.db.lookupSortedSet(command.arg(1));
      if (zset === undefined) return SHARED.emptyArray;

      const entries = zset.rangeByRank(start, stop, reverse);
      const items = [];
      for (const entry of entries) {
        items.push(decodeKey(entry.member));
        // WITHSCORES flattens into the same array, member then score.
        if (withScores) items.push(Buffer.from(formatRedisDouble(entry.score), 'latin1'));
      }
      return ctx.encoder.bulkArray(items);
    },
  };
}

/** `ZRANK`/`ZREVRANK`. */
function makeRank(name, reverse) {
  return {
    name,
    syntax: `${name} key member`,
    arity: 3,
    flags: [CommandFlag.READONLY, CommandFlag.FAST],
    categories: [CommandCategory.READ, CommandCategory.SORTEDSET, CommandCategory.FAST],
    firstKey: 1,
    lastKey: 1,
    keyStep: 1,
    summary: `Returns the ${reverse ? 'reverse ' : ''}rank of a member, or nil when absent.`,
    complexity: 'O(log(N)) — the skip list sums spans along the search path',
    execute(ctx, command) {
      const zset = ctx.db.lookupSortedSet(command.arg(1));
      if (zset === undefined) return SHARED.nilBulk;

      const rank = zset.rank(encodeKey(command.arg(2)), reverse);
      // An absent member gives a *null bulk*, not -1 and not an error.
      return rank === undefined ? SHARED.nilBulk : ctx.encoder.integer(rank);
    },
  };
}

const zcount = {
  name: 'ZCOUNT',
  syntax: 'ZCOUNT key min max',
  arity: 4,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.SORTEDSET, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Counts members whose score falls in a range; ( makes a bound exclusive.',
  complexity: 'O(log(N)+M) where M is the number of members in the range',
  execute(ctx, command) {
    // Score bounds have their own error message: `ERR min or max is not a float`,
    // not the usual `value is not a valid float`. Verified.
    const makeError = () => new MinOrMaxNotFloatError();
    const min = parseScoreBound(command.argAsLatin1(2), makeError);
    const max = parseScoreBound(command.argAsLatin1(3), makeError);

    const zset = ctx.db.lookupSortedSet(command.arg(1));
    if (zset === undefined) return SHARED.zero;

    return ctx.encoder.integer(
      zset.countInScoreRange(min.value, max.value, min.exclusive, max.exclusive),
    );
  },
};

export const zsetCommands = [
  zadd,
  zrem,
  zscore,
  zcard,
  makeRange('ZRANGE', false),
  makeRange('ZREVRANGE', true),
  makeRank('ZRANK', false),
  makeRank('ZREVRANK', true),
  zcount,
];
