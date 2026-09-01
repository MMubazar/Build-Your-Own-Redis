import { CommandSyntaxError, InvalidDatabaseIndexError } from '@myredis/shared/errors';
import { SHARED } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * Server and database administration.
 *
 * `INFO`, `CONFIG`, `CLIENT`, `COMMAND` and `MEMORY` join this module in Phases
 * 17–18, where there is something for them to report.
 */

/**
 * `FLUSHDB`/`FLUSHALL` accept an optional mode argument.
 *
 * Only `ASYNC` is valid on the reference server (6.0.16) — **`SYNC` is a syntax
 * error**, because it was not added until Redis 6.2. Verified rather than assumed;
 * accepting `SYNC` would have been a silent incompatibility in the other direction.
 *
 * MyRedis is single-threaded and has no lazy-free thread, so `ASYNC` is accepted and
 * performed synchronously. That is a behavioural difference only in latency, and it
 * is recorded in docs/protocol.md.
 *
 * @param {import('@myredis/protocol').RespCommand} command
 * @throws {CommandSyntaxError}
 */
function parseFlushMode(command) {
  if (command.argc === 1) return 'sync';
  if (command.argc > 2) throw new CommandSyntaxError();

  const mode = command.argAsLatin1(1).toUpperCase();
  if (mode !== 'ASYNC') throw new CommandSyntaxError();
  return 'async';
}

const select = {
  name: 'SELECT',
  syntax: 'SELECT index',
  arity: 2,
  flags: [CommandFlag.READONLY, CommandFlag.FAST, CommandFlag.LOADING, CommandFlag.STALE],
  categories: [CommandCategory.KEYSPACE, CommandCategory.FAST],
  summary: 'Switches the connection to another logical database.',
  complexity: 'O(1)',
  execute(ctx, command) {
    const raw = command.argAsLatin1(1);

    // Three plausible errors here and only one is right. The reference server
    // answers `ERR invalid DB index` for a non-numeric argument — not the usual
    // `value is not an integer or out of range` — and `ERR DB index is out of
    // range` for a number outside the configured count.
    if (!/^-?\d+$/.test(raw)) throw new InvalidDatabaseIndexError();

    const index = Number(raw);
    if (!Number.isSafeInteger(index)) throw new InvalidDatabaseIndexError();

    // `get` raises DatabaseIndexError when out of range, so the bound lives with
    // the keyspace rather than being re-derived here.
    ctx.keyspace.get(index);
    ctx.client.db = index;

    return SHARED.ok;
  },
};

const dbsize = {
  name: 'DBSIZE',
  syntax: 'DBSIZE',
  arity: 1,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.KEYSPACE, CommandCategory.READ, CommandCategory.FAST],
  summary: 'Returns the number of keys in the selected database.',
  complexity: 'O(1)',
  execute(ctx) {
    // The raw dictionary size, matching Redis. A key that has logically expired but
    // has not been collected yet is still counted, so DBSIZE can report 1 while GET
    // on that key answers nil. That is the reference behaviour, not an oversight.
    return ctx.encoder.integer(ctx.db.size);
  },
};

const flushdb = {
  name: 'FLUSHDB',
  syntax: 'FLUSHDB [ASYNC]',
  arity: -1,
  flags: [CommandFlag.WRITE],
  categories: [CommandCategory.KEYSPACE, CommandCategory.WRITE, CommandCategory.DANGEROUS],
  summary: 'Removes every key from the selected database.',
  complexity: 'O(N) where N is the number of keys in the database',
  execute(ctx, command) {
    parseFlushMode(command);
    ctx.db.clear();
    return SHARED.ok;
  },
};

const flushall = {
  name: 'FLUSHALL',
  syntax: 'FLUSHALL [ASYNC]',
  arity: -1,
  flags: [CommandFlag.WRITE],
  categories: [CommandCategory.KEYSPACE, CommandCategory.WRITE, CommandCategory.DANGEROUS],
  summary: 'Removes every key from every database.',
  complexity: 'O(N) where N is the total number of keys across all databases',
  execute(ctx, command) {
    parseFlushMode(command);
    ctx.keyspace.flushAll();
    return SHARED.ok;
  },
};

export const serverCommands = [select, dbsize, flushdb, flushall];
