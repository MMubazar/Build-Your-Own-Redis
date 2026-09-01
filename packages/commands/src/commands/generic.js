import { NO_TYPE } from '@myredis/core';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * Type-agnostic keyspace commands.
 *
 * `KEYS`, `RENAME`, `RANDOMKEY` and the `EXPIRE` family join this module in later
 * phases; `SCAN` gets its own (Phase 6).
 */

const del = {
  name: 'DEL',
  syntax: 'DEL key [key ...]',
  arity: -2,
  flags: [CommandFlag.WRITE],
  categories: [CommandCategory.KEYSPACE, CommandCategory.WRITE, CommandCategory.SLOW],
  firstKey: 1,
  lastKey: -1,
  keyStep: 1,
  summary: 'Deletes one or more keys, returning how many existed.',
  complexity: 'O(N) where N is the number of keys, plus the cost of freeing each value',
  execute(ctx, command) {
    let removed = 0;
    for (let i = 1; i < command.argc; i += 1) {
      if (ctx.db.delete(command.arg(i))) removed += 1;
    }
    return ctx.encoder.integer(removed);
  },
};

const exists = {
  name: 'EXISTS',
  syntax: 'EXISTS key [key ...]',
  arity: -2,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.KEYSPACE, CommandCategory.READ, CommandCategory.FAST],
  firstKey: 1,
  lastKey: -1,
  keyStep: 1,
  summary: 'Counts how many of the given keys exist, counting duplicates separately.',
  complexity: 'O(N) where N is the number of keys',
  execute(ctx, command) {
    let found = 0;
    for (let i = 1; i < command.argc; i += 1) {
      // Duplicates count once each: `EXISTS x x x` on an existing key answers 3,
      // not 1. Verified against the reference server — the intuitive reading
      // (a set of keys) is wrong.
      if (ctx.db.exists(command.arg(i))) found += 1;
    }
    return ctx.encoder.integer(found);
  },
};

const type = {
  name: 'TYPE',
  syntax: 'TYPE key',
  arity: 2,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.KEYSPACE, CommandCategory.READ, CommandCategory.FAST],
  firstKey: 1,
  lastKey: 1,
  keyStep: 1,
  summary: 'Returns the type held at a key, or none when it does not exist.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const value = ctx.db.lookup(command.arg(1));
    // A *simple string*, not a bulk string — `+string`, `+list`, `+none`. And the
    // reply for a missing key is `+none` rather than a nil. Verified.
    return ctx.encoder.status(value === undefined ? NO_TYPE : value.type);
  },
};

export const genericCommands = [del, exists, type];
