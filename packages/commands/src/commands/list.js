import {
  CommandSyntaxError,
  IndexOutOfRangeError,
  NoSuchKeyError,
  NotAnIntegerError,
} from '@myredis/shared/errors';
import { parseRedisInteger64 } from '@myredis/shared/util';
import { RedisType } from '@myredis/core';
import { SHARED } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * List commands.
 *
 * The blocking pair, `BLPOP` and `BRPOP`, is Phase 10 — parking a client without
 * blocking the event loop is a different problem from manipulating a list, and it
 * needs the deferred machinery that Phase 1 prepared.
 *
 * Every list command shares two behaviours, both centralised rather than repeated:
 *
 *  - a missing key behaves like an empty list for reads (`LLEN` → 0, `LRANGE` → an
 *    empty array, `LPOP` → nil) and creates the key for writes;
 *  - a list that becomes empty **deletes its key**. `RPUSH E only` then `LPOP E`
 *    leaves `EXISTS E` answering 0. `Database#commitCollection` handles it.
 */

/** Parses an index argument, which must be a plain integer. */
function indexArg(command, position) {
  const value = parseRedisInteger64(command.argAsLatin1(position));
  if (value < -(2n ** 53n) || value > 2n ** 53n) throw new NotAnIntegerError();
  return Number(value);
}

/** `LPUSH`/`RPUSH` differ only in which end they grow. */
function makePush(name, front) {
  return {
    name,
    syntax: `${name} key element [element ...]`,
    arity: -3,
    flags: [CommandFlag.WRITE, CommandFlag.DENYOOM, CommandFlag.FAST],
    categories: [CommandCategory.WRITE, CommandCategory.LIST, CommandCategory.FAST],
    firstKey: 1,
    lastKey: 1,
    keyStep: 1,
    summary: `Prepends elements to the ${front ? 'head' : 'tail'} of a list, creating it when absent.`,
    complexity: 'O(N) where N is the number of elements pushed; O(1) each',
    execute(ctx, command) {
      const key = command.arg(1);
      const { data: list, created } = ctx.db.getOrCreateTyped(key, RedisType.LIST);

      const elements = [];
      for (let i = 2; i < command.argc; i += 1) elements.push(command.arg(i));

      // LPUSH pushes in argument order, so the last argument ends up at the head:
      // `LPUSH L b c` on `[a]` gives `[c, b, a]`. Verified.
      const length = front ? list.pushFront(elements) : list.pushBack(elements);
      ctx.db.commitCollection(key, created);
      return ctx.encoder.integer(length);
    },
  };
}

/** `LPOP`/`RPOP`. Arity is 2 — the optional count is a Redis 6.2 addition. */
function makePop(name, front) {
  return {
    name,
    syntax: `${name} key`,
    arity: 2,
    flags: [CommandFlag.WRITE, CommandFlag.FAST],
    categories: [CommandCategory.WRITE, CommandCategory.LIST, CommandCategory.FAST],
    firstKey: 1,
    lastKey: 1,
    keyStep: 1,
    summary: `Removes and returns the ${front ? 'first' : 'last'} element of a list.`,
    complexity: 'O(1)',
    execute(ctx, command) {
      const key = command.arg(1);
      const list = ctx.db.lookupList(key);
      if (list === undefined) return SHARED.nilBulk;

      const element = front ? list.popFront() : list.popBack();
      ctx.db.commitCollection(key, false);
      return element === undefined ? SHARED.nilBulk : ctx.encoder.bulk(element);
    },
  };
}

const llen = {
  name: 'LLEN',
  syntax: 'LLEN key',
  arity: 2,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.LIST, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns the length of a list, or 0 when the key is absent.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const list = ctx.db.lookupList(command.arg(1));
    return ctx.encoder.integer(list === undefined ? 0 : list.length);
  },
};

const lrange = {
  name: 'LRANGE',
  syntax: 'LRANGE key start stop',
  arity: 4,
  flags: [CommandFlag.READONLY],
  categories: [CommandCategory.READ, CommandCategory.LIST, CommandCategory.SLOW],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns an inclusive range of elements, with negatives counting from the tail.',
  complexity: 'O(S+N) where S is the start offset and N the number of elements returned',
  execute(ctx, command) {
    const start = indexArg(command, 2);
    const stop = indexArg(command, 3);

    const list = ctx.db.lookupList(command.arg(1));
    if (list === undefined) return SHARED.emptyArray;
    return ctx.encoder.bulkArray(list.range(start, stop));
  },
};

const lindex = {
  name: 'LINDEX',
  syntax: 'LINDEX key index',
  arity: 3,
  flags: [CommandFlag.READONLY],
  categories: [CommandCategory.READ, CommandCategory.LIST, CommandCategory.SLOW],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns the element at an index, with negatives counting from the tail.',
  complexity: 'O(1) — the ring buffer indexes directly, unlike a linked list',
  execute(ctx, command) {
    const index = indexArg(command, 2);
    const list = ctx.db.lookupList(command.arg(1));
    if (list === undefined) return SHARED.nilBulk;

    const element = list.index(index);
    return element === undefined ? SHARED.nilBulk : ctx.encoder.bulk(element);
  },
};

const lset = {
  name: 'LSET',
  syntax: 'LSET key index element',
  arity: 4,
  flags: [CommandFlag.WRITE, CommandFlag.DENYOOM],
  categories: [CommandCategory.WRITE, CommandCategory.LIST, CommandCategory.SLOW],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Replaces the element at an index.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const index = indexArg(command, 2);
    const key = command.arg(1);
    const list = ctx.db.lookupList(key);

    // Two distinct errors, both unique to LSET and both verified:
    //   LSET missing 0 x  ->  ERR no such key
    //   LSET key 99 x     ->  ERR index out of range
    if (list === undefined) throw new NoSuchKeyError();
    if (!list.set(index, command.arg(3))) throw new IndexOutOfRangeError();

    ctx.db.signalModified(key);
    return SHARED.ok;
  },
};

const ltrim = {
  name: 'LTRIM',
  syntax: 'LTRIM key start stop',
  arity: 4,
  flags: [CommandFlag.WRITE],
  categories: [CommandCategory.WRITE, CommandCategory.LIST, CommandCategory.SLOW],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Keeps only an inclusive range of elements, deleting the key when nothing remains.',
  complexity: 'O(N) where N is the number of elements removed',
  execute(ctx, command) {
    const start = indexArg(command, 2);
    const stop = indexArg(command, 3);
    const key = command.arg(1);

    const list = ctx.db.lookupList(key);
    // LTRIM on a missing key answers +OK rather than an error. Verified.
    if (list === undefined) return SHARED.ok;

    list.trim(start, stop);
    // Unconditional: `LTRIM k 0 -1` removes nothing and still breaks a `WATCH` on the
    // reference, because `ltrimCommand` signals whatever the range turned out to be.
    ctx.db.commitCollection(key, false, true);
    return SHARED.ok;
  },
};

const lrem = {
  name: 'LREM',
  syntax: 'LREM key count element',
  arity: 4,
  flags: [CommandFlag.WRITE],
  categories: [CommandCategory.WRITE, CommandCategory.LIST, CommandCategory.SLOW],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Removes matching elements; a negative count scans from the tail, zero removes all.',
  complexity: 'O(N+M) where N is the list length and M the number removed',
  execute(ctx, command) {
    const count = indexArg(command, 2);
    const key = command.arg(1);

    const list = ctx.db.lookupList(key);
    if (list === undefined) return SHARED.zero;

    const removed = list.remove(count, command.arg(3));
    ctx.db.commitCollection(key, false, removed > 0);
    return ctx.encoder.integer(removed);
  },
};

const linsert = {
  name: 'LINSERT',
  syntax: 'LINSERT key BEFORE|AFTER pivot element',
  arity: 5,
  flags: [CommandFlag.WRITE, CommandFlag.DENYOOM],
  categories: [CommandCategory.WRITE, CommandCategory.LIST, CommandCategory.SLOW],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Inserts an element before or after a pivot element.',
  complexity: 'O(N) — finding the pivot is a scan',
  execute(ctx, command) {
    const where = command.argAsLatin1(2).toUpperCase();
    if (where !== 'BEFORE' && where !== 'AFTER') throw new CommandSyntaxError();

    const key = command.arg(1);
    const list = ctx.db.lookupList(key);
    // Three distinct integer replies, all verified:
    //   missing key      -> 0
    //   pivot not found  -> -1
    //   inserted         -> the new length
    if (list === undefined) return SHARED.zero;

    const length = list.insert(where === 'BEFORE', command.arg(3), command.arg(4));
    if (length === -1) return SHARED.negativeOne;

    ctx.db.signalModified(key);
    return ctx.encoder.integer(length);
  },
};

export const listCommands = [
  makePush('LPUSH', true),
  makePush('RPUSH', false),
  makePop('LPOP', true),
  makePop('RPOP', false),
  llen,
  lrange,
  lindex,
  lset,
  ltrim,
  lrem,
  linsert,
];
