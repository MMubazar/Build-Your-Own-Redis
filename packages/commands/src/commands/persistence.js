import { CommandSyntaxError } from '@myredis/shared/errors';
import { SHARED, encodeSimpleString } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * Snapshot commands: `SAVE`, `BGSAVE`, `LASTSAVE`.
 *
 * Thin, like the other command families whose state lives in the server app — the
 * snapshotter is reached through `ctx.persistence`, the same seam `ctx.transactions`
 * and `ctx.pubsub` use, because writing a file means knowing where the data directory
 * is and that is a server concern.
 *
 * All three carry `admin`, which is Redis' marker for "an operator ran this, not an
 * application". Nothing enforces it yet; ACL categories are Phase 30.
 */

const BACKGROUND_STARTED = encodeSimpleString('Background saving started');

const save = {
  name: 'SAVE',
  syntax: 'SAVE',
  arity: 1,
  flags: [CommandFlag.READONLY, CommandFlag.ADMIN, CommandFlag.NOSCRIPT],
  categories: [CommandCategory.ADMIN, CommandCategory.SLOW, CommandCategory.DANGEROUS],
  summary: 'Writes a snapshot, blocking the server until it is on disk.',
  complexity: 'O(N) where N is the number of keys',
  execute(ctx) {
    // Blocks, and is meant to. See `RdbSnapshotter#save`.
    ctx.persistence.save();
    return SHARED.ok;
  },
};

const bgsave = {
  name: 'BGSAVE',
  syntax: 'BGSAVE [SCHEDULE]',
  arity: -1,
  flags: [CommandFlag.READONLY, CommandFlag.ADMIN, CommandFlag.NOSCRIPT],
  categories: [CommandCategory.ADMIN, CommandCategory.SLOW, CommandCategory.DANGEROUS],
  summary: 'Starts a snapshot in the background and answers immediately.',
  complexity: 'O(N) where N is the number of keys',
  execute(ctx, command) {
    // `SCHEDULE` asks Redis to defer the save when a fork is already in flight rather
    // than refuse it. MyRedis has no fork, so the two spellings do the same thing — but
    // the argument is still validated, because accepting `BGSAVE BOGUS` silently would
    // hide a typo that the reference rejects.
    if (command.argc === 2) {
      if (command.argAsLatin1(1).toUpperCase() !== 'SCHEDULE') throw new CommandSyntaxError();
    } else if (command.argc > 2) {
      throw new CommandSyntaxError();
    }

    ctx.persistence.backgroundSave();
    // The same reply whether one started or one was already running: the reference says
    // this either way, because from the client's side the outcome is the same — a
    // snapshot is being taken.
    return BACKGROUND_STARTED;
  },
};

const lastsave = {
  name: 'LASTSAVE',
  syntax: 'LASTSAVE',
  arity: 1,
  flags: [
    CommandFlag.READONLY,
    CommandFlag.RANDOM,
    CommandFlag.LOADING,
    CommandFlag.STALE,
    CommandFlag.FAST,
  ],
  categories: [CommandCategory.READ, CommandCategory.ADMIN, CommandCategory.FAST],
  summary: 'Unix time of the last successful save, in seconds.',
  complexity: 'O(1)',
  execute(ctx) {
    // Seconds, not milliseconds — the one place in the protocol where a timestamp is
    // not in milliseconds.
    return ctx.encoder.integer(ctx.persistence.lastSaveTime);
  },
};

export const persistenceCommands = [save, bgsave, lastsave];
