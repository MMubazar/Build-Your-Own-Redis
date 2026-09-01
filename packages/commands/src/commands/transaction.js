import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * Transactions: `MULTI`, `EXEC`, `DISCARD`, `WATCH`, `UNWATCH`.
 *
 * These five are the thinnest commands in the registry, and deliberately so. All the
 * state lives in `TransactionManager` in the server app, because `EXEC` has to *run
 * commands* — which needs the executor — and `WATCH` has to know about clients, which
 * `packages/commands` must not. `ctx.transactions` is the seam, the same dependency
 * inversion Phase 1 used for `handlerFactory`.
 *
 * They stay in the registry rather than being intercepted like `QUIT` because they are
 * real commands on the reference: they appear in `COMMAND INFO`, carry flags and key
 * specs, and belong in the generated reference.
 *
 * ## The one flag that matters here
 *
 * `no-multi` marks the four commands that **run immediately even inside `MULTI`**,
 * mirroring the exclusion list in Redis' `processCommand`. It is the difference
 * between `EXEC` ending a transaction and `EXEC` being queued into one.
 *
 * `UNWATCH` deliberately lacks it, so it queues like anything else — and is then
 * useless, because `EXEC` checks the watches before running a single queued command.
 * Verified on the reference rather than assumed.
 */

const multi = {
  name: 'MULTI',
  syntax: 'MULTI',
  arity: 1,
  flags: [
    CommandFlag.READONLY,
    CommandFlag.FAST,
    CommandFlag.LOADING,
    CommandFlag.STALE,
    CommandFlag.NO_MULTI,
  ],
  categories: [CommandCategory.TRANSACTION, CommandCategory.FAST],
  summary: 'Starts a transaction; following commands are queued until EXEC.',
  complexity: 'O(1)',
  execute(ctx) {
    return ctx.transactions.begin(ctx.client);
  },
};

const exec = {
  name: 'EXEC',
  syntax: 'EXEC',
  arity: 1,
  flags: [CommandFlag.READONLY, CommandFlag.LOADING, CommandFlag.STALE, CommandFlag.NO_MULTI],
  categories: [CommandCategory.TRANSACTION, CommandCategory.SLOW],
  summary: 'Runs every queued command, or answers nil when a watched key changed.',
  complexity: 'O(N) where N is the work of the queued commands',
  execute(ctx) {
    return ctx.transactions.exec(ctx.client);
  },
};

const discard = {
  name: 'DISCARD',
  syntax: 'DISCARD',
  arity: 1,
  flags: [
    CommandFlag.READONLY,
    CommandFlag.FAST,
    CommandFlag.LOADING,
    CommandFlag.STALE,
    CommandFlag.NO_MULTI,
  ],
  categories: [CommandCategory.TRANSACTION, CommandCategory.FAST],
  summary: 'Throws away a queued transaction and every watch.',
  complexity: 'O(N) where N is the number of queued commands',
  execute(ctx) {
    return ctx.transactions.discard(ctx.client);
  },
};

const watch = {
  name: 'WATCH',
  syntax: 'WATCH key [key ...]',
  arity: -2,
  flags: [
    CommandFlag.READONLY,
    CommandFlag.FAST,
    CommandFlag.LOADING,
    CommandFlag.STALE,
    CommandFlag.NO_MULTI,
  ],
  categories: [CommandCategory.TRANSACTION, CommandCategory.FAST],
  firstKey: 1,
  lastKey: -1,
  keyStep: 1,
  summary: 'Marks keys whose modification must abort the next EXEC.',
  complexity: 'O(1) per key',
  execute(ctx, command) {
    const keys = [];
    for (let i = 1; i < command.argc; i += 1) keys.push(command.arg(i));
    return ctx.transactions.watch(ctx.client, keys);
  },
};

const unwatch = {
  name: 'UNWATCH',
  syntax: 'UNWATCH',
  arity: 1,
  flags: [CommandFlag.READONLY, CommandFlag.FAST, CommandFlag.LOADING, CommandFlag.STALE],
  categories: [CommandCategory.TRANSACTION, CommandCategory.FAST],
  summary: 'Forgets every watched key, leaving any open MULTI alone.',
  complexity: 'O(1)',
  execute(ctx) {
    return ctx.transactions.unwatch(ctx.client);
  },
};

export const transactionCommands = [multi, exec, discard, watch, unwatch];
