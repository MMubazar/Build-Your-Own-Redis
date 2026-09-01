import { parseTimeoutMs } from '@myredis/shared/util';
import { SHARED, encodeArrayOf } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';
import { BLOCKED } from '../command.js';

/**
 * `BLPOP` and `BRPOP`.
 *
 * The first commands that may finish **after** they return. Everything else in the
 * registry computes a reply; these two may instead hand back {@link BLOCKED}, which
 * tells the executor "no reply yet — this connection has been parked". The waiting
 * itself lives in `BlockingRegistry` in the server app, reached through `ctx.blocking`,
 * for the same reason `WATCH` and pub/sub reach out through a seam: parking a client
 * means knowing what a client is.
 *
 * ## The order the checks happen in
 *
 * The timeout is parsed **first**, before any key is examined — so
 * `BLPOP nosuchkey -1` reports a negative timeout rather than blocking. Then every key
 * is tried in turn, and only if all of them are missing does the client block.
 *
 * That "in turn" is stricter than it sounds: `BLPOP missing str 0`, where `str` holds a
 * string, answers `WRONGTYPE` even though the first key was absent. The scan does not
 * stop at the first miss. Verified.
 *
 * ## Three ways it does not block
 *
 * | Situation | Reply |
 * | --- | --- |
 * | a named key holds a non-empty list | `*2` key, element — immediately |
 * | a named key holds the wrong type | `WRONGTYPE` |
 * | the connection may not block (inside `EXEC`) | `*-1`, immediately |
 *
 * The last is why `client.denyBlocking` exists rather than testing for an open
 * transaction: by the time `EXEC` runs its queued commands the transaction is already
 * being torn down, and Redis distinguishes the two with a separate flag
 * (`CLIENT_DENY_BLOCKING`) for exactly the same reason. Scripting will set it too.
 */

/** `BLPOP`/`BRPOP` differ only in which end they take from. */
function makeBlockingPop(name, fromLeft) {
  return {
    name,
    syntax: `${name} key [key ...] timeout`,
    arity: -3,
    // No `denyoom`: the reference does not mark these, because popping frees memory.
    flags: [CommandFlag.WRITE, CommandFlag.NOSCRIPT, CommandFlag.BLOCKING],
    categories: [
      CommandCategory.WRITE,
      CommandCategory.LIST,
      CommandCategory.SLOW,
      CommandCategory.BLOCKING,
    ],
    firstKey: 1,
    // -2, not -1: the final argument is the timeout, not a key.
    lastKey: -2,
    keyStep: 1,
    summary: `Removes the ${fromLeft ? 'first' : 'last'} element of the first non-empty list, waiting if none has one.`,
    complexity: 'O(N) where N is the number of keys named',
    execute(ctx, command) {
      // Parsed before anything else is looked at, so a bad timeout is reported even
      // when a key would have satisfied the request.
      const timeoutMs = parseTimeoutMs(command.argAsLatin1(command.argc - 1));

      const keyBuffers = [];
      for (let i = 1; i < command.argc - 1; i += 1) keyBuffers.push(command.arg(i));

      for (const keyBuffer of keyBuffers) {
        // `lookupList` raises WRONGTYPE, which is what makes a wrong-typed key later in
        // the list still an error.
        const list = ctx.db.lookupList(keyBuffer);
        if (list === undefined || list.isEmpty) continue;

        const element = fromLeft ? list.popFront() : list.popBack();
        ctx.db.commitCollection(keyBuffer, false);
        return encodeArrayOf([ctx.encoder.bulk(keyBuffer), ctx.encoder.bulk(element)]);
      }

      // Nothing to take. Inside `EXEC` there is nobody to wait for — the transaction
      // holds the server for its whole duration — so the reference answers nil rather
      // than deadlocking. Verified.
      if (ctx.client.denyBlocking === true) return SHARED.nilArray;

      ctx.blocking.block(ctx.client, keyBuffers, { fromLeft, timeoutMs });
      return BLOCKED;
    },
  };
}

export const blockingCommands = [makeBlockingPop('BLPOP', true), makeBlockingPop('BRPOP', false)];
