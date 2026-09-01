import { IndexOutOfRangeError, NotAnIntegerError } from '@myredis/shared/errors';
import { parseRedisInteger64 } from '@myredis/shared/util';
import { RedisType, RedisSet, encodeKey, decodeKey } from '@myredis/core';
import { SHARED } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * Set commands.
 *
 * Members are converted to `latin1` on the way in and back to `Buffer` on the way
 * out — the same discipline as keys, and for the same reason: a `Buffer` cannot be
 * a `Set` member without comparing by reference, and `latin1` is the only lossless
 * byte-to-primitive mapping.
 *
 * Two reply shapes here are unusual and were verified rather than assumed:
 *
 *  - `SPOP key` answers a **null bulk** on a missing key, while `SPOP key count`
 *    answers an **empty array**. Same for `SRANDMEMBER`. The presence of the count
 *    argument changes the reply *type*, not just its contents.
 *  - `SRANDMEMBER key -3` returns exactly three members **with duplicates**, even
 *    from a one-member set.
 */

/** Collects the member arguments from position 2 onwards, as latin1. */
function memberArgs(command, from = 2) {
  const members = [];
  for (let i = from; i < command.argc; i += 1) members.push(encodeKey(command.arg(i)));
  return members;
}

/** Wraps a list of latin1 members as bulk `Buffer`s for a reply. */
function membersReply(ctx, members) {
  return ctx.encoder.bulkArray(members.map(decodeKey));
}

const sadd = {
  name: 'SADD',
  syntax: 'SADD key member [member ...]',
  arity: -3,
  flags: [CommandFlag.WRITE, CommandFlag.DENYOOM, CommandFlag.FAST],
  categories: [CommandCategory.WRITE, CommandCategory.SET, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Adds members to a set and returns how many were new.',
  complexity: 'O(N) where N is the number of members added; O(1) each',
  execute(ctx, command) {
    const key = command.arg(1);
    const { data: set, created } = ctx.db.getOrCreateTyped(key, RedisType.SET);

    let added = 0;
    for (const member of memberArgs(command)) {
      if (set.add(member)) added += 1;
    }

    // `SADD k a` where `a` is already a member signals nothing on the reference, so
    // a watching transaction survives it.
    ctx.db.commitCollection(key, created, added > 0);
    return ctx.encoder.integer(added);
  },
};

const srem = {
  name: 'SREM',
  syntax: 'SREM key member [member ...]',
  arity: -3,
  flags: [CommandFlag.WRITE, CommandFlag.FAST],
  categories: [CommandCategory.WRITE, CommandCategory.SET, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Removes members from a set, deleting the key when nothing remains.',
  complexity: 'O(N) where N is the number of members given',
  execute(ctx, command) {
    const key = command.arg(1);
    const set = ctx.db.lookupSet(key);
    if (set === undefined) return SHARED.zero;

    let removed = 0;
    for (const member of memberArgs(command)) {
      if (set.remove(member)) removed += 1;
    }

    ctx.db.commitCollection(key, false, removed > 0);
    return ctx.encoder.integer(removed);
  },
};

const smembers = {
  name: 'SMEMBERS',
  syntax: 'SMEMBERS key',
  arity: 2,
  flags: [CommandFlag.READONLY, CommandFlag.SORT_FOR_SCRIPT],
  categories: [CommandCategory.READ, CommandCategory.SET, CommandCategory.SLOW],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns every member of a set.',
  complexity: 'O(N) where N is the set size',
  execute(ctx, command) {
    const set = ctx.db.lookupSet(command.arg(1));
    if (set === undefined) return SHARED.emptyArray;
    return membersReply(ctx, set.members());
  },
};

const sismember = {
  name: 'SISMEMBER',
  syntax: 'SISMEMBER key member',
  arity: 3,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.SET, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Reports whether a member belongs to a set.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const set = ctx.db.lookupSet(command.arg(1));
    if (set === undefined) return SHARED.zero;
    return set.has(encodeKey(command.arg(2))) ? SHARED.one : SHARED.zero;
  },
};

const scard = {
  name: 'SCARD',
  syntax: 'SCARD key',
  arity: 2,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.SET, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns the number of members in a set.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const set = ctx.db.lookupSet(command.arg(1));
    return ctx.encoder.integer(set === undefined ? 0 : set.size);
  },
};

/** Parses the optional count shared by `SPOP` and `SRANDMEMBER`. */
function optionalCount(command) {
  if (command.argc === 2) return null;
  if (command.argc > 3) throw new NotAnIntegerError();

  const value = parseRedisInteger64(command.argAsLatin1(2));
  if (value < -(2n ** 31n) || value > 2n ** 31n) throw new NotAnIntegerError();
  return Number(value);
}

const spop = {
  name: 'SPOP',
  syntax: 'SPOP key [count]',
  arity: -2,
  flags: [CommandFlag.WRITE, CommandFlag.RANDOM, CommandFlag.FAST],
  categories: [CommandCategory.WRITE, CommandCategory.SET, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Removes and returns random members of a set.',
  complexity: 'O(N) where N is the set size — see docs/data-structures.md',
  execute(ctx, command) {
    const count = optionalCount(command);
    // A negative count is refused, unlike SRANDMEMBER where it means "with
    // duplicates". Verified: `SPOP key -1` answers `ERR index out of range`.
    if (count !== null && count < 0) throw new IndexOutOfRangeError();

    const key = command.arg(1);
    const set = ctx.db.lookupSet(key);

    if (set === undefined) return count === null ? SHARED.nilBulk : SHARED.emptyArray;

    const popped = set.popRandom(count === null ? 1 : count);
    // `SPOP k 0` removes nothing and leaves a watching transaction intact. Verified.
    ctx.db.commitCollection(key, false, popped.length > 0);

    if (count === null) {
      return popped.length === 0 ? SHARED.nilBulk : ctx.encoder.bulk(decodeKey(popped[0]));
    }
    return membersReply(ctx, popped);
  },
};

const srandmember = {
  name: 'SRANDMEMBER',
  syntax: 'SRANDMEMBER key [count]',
  arity: -2,
  flags: [CommandFlag.READONLY, CommandFlag.RANDOM],
  categories: [CommandCategory.READ, CommandCategory.SET, CommandCategory.SLOW],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns random members without removing them; a negative count allows duplicates.',
  complexity: 'O(N) where N is the set size — see docs/data-structures.md',
  execute(ctx, command) {
    const count = optionalCount(command);
    const set = ctx.db.lookupSet(command.arg(1));

    if (set === undefined) return count === null ? SHARED.nilBulk : SHARED.emptyArray;

    if (count === null) {
      const one = set.randomMembers(1);
      return one.length === 0 ? SHARED.nilBulk : ctx.encoder.bulk(decodeKey(one[0]));
    }
    return membersReply(ctx, set.randomMembers(count));
  },
};

/**
 * `SUNION`, `SINTER` and `SDIFF` differ only in the algebra.
 *
 * A missing key participates as an empty set — `SDIFF A missing` returns all of A —
 * but a *wrong-typed* key is still an error, and the type check happens for every
 * key before any work is done. Verified: `SUNION A str` answers WRONGTYPE.
 */
function makeSetOperation(name, summary, combine, complexity) {
  return {
    name,
    syntax: `${name} key [key ...]`,
    arity: -2,
    flags: [CommandFlag.READONLY, CommandFlag.SORT_FOR_SCRIPT],
    categories: [CommandCategory.READ, CommandCategory.SET, CommandCategory.SLOW],
    firstKey: 1,
    lastKey: -1,
    keyStep: 1,
    summary,
    complexity,
    execute(ctx, command) {
      const sets = [];
      for (let i = 1; i < command.argc; i += 1) {
        const set = ctx.db.lookupSet(command.arg(i));
        sets.push(set === undefined ? new Set() : set.raw);
      }
      return membersReply(ctx, combine(sets));
    },
  };
}

export const setCommands = [
  sadd,
  srem,
  smembers,
  sismember,
  scard,
  spop,
  srandmember,
  makeSetOperation(
    'SUNION',
    'Returns the union of several sets.',
    RedisSet.union,
    'O(N) where N is the total number of members across all sets',
  ),
  makeSetOperation(
    'SINTER',
    'Returns the intersection of several sets.',
    RedisSet.intersect,
    'O(N*M) where N is the size of the smallest set and M the number of sets',
  ),
  makeSetOperation(
    'SDIFF',
    'Returns members of the first set that appear in none of the others.',
    RedisSet.difference,
    'O(N*M) where N is the size of the first set and M the number of sets',
  ),
];
