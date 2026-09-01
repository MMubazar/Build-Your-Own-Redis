import { UnknownSubcommandError } from '@myredis/shared/errors';
import { SHARED, encodeArrayOf, encodeSimpleString, encodeInteger } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * Pub/sub: `SUBSCRIBE`, `UNSUBSCRIBE`, `PSUBSCRIBE`, `PUNSUBSCRIBE`, `PUBLISH`,
 * `PUBSUB`.
 *
 * The first commands in MyRedis whose effect is felt on a **different connection**.
 * Everything before this answered the client that asked; a `message` frame arrives
 * unsolicited, on a connection sitting idle.
 *
 * State lives in `PubSubRegistry` in the server app, reached through `ctx.pubsub` —
 * the same seam `ctx.transactions` uses, and for the same reason: delivering to a
 * client means knowing what a client is, which `packages/commands` must not.
 *
 * ## Subscriber mode is a connection state, not a flag on these commands
 *
 * Once a connection holds any subscription, the server refuses almost everything else
 * on it. The gate lives in the executor because it applies to *every* command; see
 * `CommandExecutor#assertAllowed`. Two things about it are easy to get wrong:
 *
 * - **`PUBLISH` and `PUBSUB` are refused too**, despite carrying the `pubsub` flag.
 *   Redis checks an explicit list of five commands, not the flag.
 * - **Leaving subscriber mode needs channels *and* patterns empty.** Unsubscribing
 *   from the last channel while still holding a pattern keeps the connection locked.
 *
 * Both verified.
 *
 * ## No key specs
 *
 * A channel is not a key. `COMMAND INFO subscribe` reports `0 0 0` on the reference,
 * and channels live in no database — a subscriber on database 0 receives a message
 * published from database 7. So none of these declare `firstKey`, and `PubSubRegistry`
 * is not nested by database the way `WatchRegistry` is.
 */

const PUBSUB_HELP = encodeArrayOf(
  [
    'PUBSUB <subcommand> arg arg ... arg. Subcommands are:',
    'CHANNELS [<pattern>] -- Return the currently active channels matching a pattern (default: all).',
    'NUMPAT -- Return number of subscriptions to patterns.',
    'NUMSUB [channel-1 .. channel-N] -- Returns the number of subscribers for the specified channels (excluding patterns, default: none).',
  ].map((line) => encodeSimpleString(line)),
);

/** The shared shape of the four subscribe/unsubscribe commands. */
function makeSubscribe(name, apply) {
  const isUnsubscribe = name.includes('UNSUBSCRIBE');
  return {
    name,
    syntax: isUnsubscribe ? `${name} [channel ...]` : `${name} channel [channel ...]`,
    // Unsubscribing with no arguments means "everything", so those two accept one
    // argument; subscribing to nothing would be meaningless, so those need two.
    arity: isUnsubscribe ? -1 : -2,
    flags: [
      CommandFlag.READONLY,
      CommandFlag.PUBSUB,
      CommandFlag.LOADING,
      CommandFlag.STALE,
      CommandFlag.FAST,
    ],
    categories: [CommandCategory.PUBSUB, CommandCategory.SLOW],
    summary: `${isUnsubscribe ? 'Stops' : 'Starts'} listening to the given ${
      name.startsWith('P') ? 'patterns' : 'channels'
    }.`,
    complexity: 'O(N) where N is the number of arguments',
    execute(ctx, command) {
      const frames = [];
      if (command.argc === 1) {
        // Only reachable for the unsubscribe pair, whose arity allows it.
        frames.push(...apply(ctx, ctx.client, null));
      } else {
        for (let i = 1; i < command.argc; i += 1) {
          frames.push(...apply(ctx, ctx.client, command.arg(i)));
        }
      }
      // One frame per channel, concatenated: `SUBSCRIBE a b c` is three replies to one
      // command, which is why this returns raw bytes rather than a reply value.
      return frames.length === 1 ? frames[0] : Buffer.concat(frames);
    },
  };
}

const subscribe = makeSubscribe('SUBSCRIBE', (ctx, client, channel) => [
  ctx.pubsub.subscribe(client, channel),
]);

const unsubscribe = makeSubscribe('UNSUBSCRIBE', (ctx, client, channel) =>
  ctx.pubsub.unsubscribe(client, channel),
);

const psubscribe = makeSubscribe('PSUBSCRIBE', (ctx, client, pattern) => [
  ctx.pubsub.psubscribe(client, pattern),
]);

const punsubscribe = makeSubscribe('PUNSUBSCRIBE', (ctx, client, pattern) =>
  ctx.pubsub.punsubscribe(client, pattern),
);

const publish = {
  name: 'PUBLISH',
  syntax: 'PUBLISH channel message',
  arity: 3,
  flags: [
    CommandFlag.READONLY,
    CommandFlag.PUBSUB,
    CommandFlag.LOADING,
    CommandFlag.STALE,
    CommandFlag.FAST,
  ],
  categories: [CommandCategory.PUBSUB, CommandCategory.FAST],
  summary: 'Sends a message to a channel and returns how many receivers got it.',
  complexity: 'O(N+M) where N is subscribers to the channel and M the number of patterns',
  execute(ctx, command) {
    // Deliveries, not distinct clients: one client holding both the channel and a
    // matching pattern is counted twice. Verified.
    return ctx.encoder.integer(ctx.pubsub.publish(command.arg(1), command.arg(2)));
  },
};

const pubsub = {
  name: 'PUBSUB',
  syntax: 'PUBSUB subcommand [argument ...]',
  arity: -2,
  flags: [
    CommandFlag.READONLY,
    CommandFlag.PUBSUB,
    CommandFlag.RANDOM,
    CommandFlag.LOADING,
    CommandFlag.STALE,
  ],
  categories: [CommandCategory.PUBSUB, CommandCategory.SLOW],
  summary: 'Introspects the pub/sub system: active channels, subscriber counts, patterns.',
  complexity: 'O(N) for CHANNELS and NUMSUB, O(1) for NUMPAT',
  execute(ctx, command) {
    const subcommand = command.argAsLatin1(1).toUpperCase();
    const extra = command.argc - 2;

    if (subcommand === 'CHANNELS' && extra <= 1) {
      const pattern = extra === 1 ? command.arg(2) : null;
      return ctx.encoder.bulkArray(ctx.pubsub.channels(pattern));
    }

    if (subcommand === 'NUMSUB') {
      // A flat array of name, count, name, count — not nested pairs. A channel nobody
      // is on is reported as 0 rather than omitted.
      const items = [];
      for (let i = 2; i < command.argc; i += 1) {
        const channel = command.arg(i);
        items.push(
          ctx.encoder.bulk(channel),
          ctx.encoder.integer(ctx.pubsub.subscriberCount(channel)),
        );
      }
      return encodeArrayOf(items);
    }

    if (subcommand === 'NUMPAT' && extra === 0) {
      return encodeInteger(ctx.pubsub.patternCount);
    }

    if (subcommand === 'HELP' && extra === 0) return PUBSUB_HELP;

    // One message for both "no such subcommand" and "wrong arity for this one", which
    // is why `PUBSUB NUMPAT extra` reports an unknown subcommand. The name is echoed
    // exactly as typed, not upper-cased. Both verified.
    throw new UnknownSubcommandError(command.argAsLatin1(1), 'PUBSUB');
  },
};

/**
 * The reply `PING` gives on a subscriber connection.
 *
 * Not `+PONG` but a two-element array — `pong` in lower case, then the argument or an
 * empty bulk string. Exported for `connection.js`, which owns `PING` itself; putting
 * the shape here keeps every pub/sub oddity in one file.
 *
 * @param {object} ctx
 * @param {Buffer | null} message
 */
export function subscriberPong(ctx, message) {
  return encodeArrayOf([
    ctx.encoder.bulk(Buffer.from('pong', 'latin1')),
    message === null ? SHARED.emptyBulk : ctx.encoder.bulk(message),
  ]);
}

export const pubsubCommands = [subscribe, unsubscribe, psubscribe, punsubscribe, publish, pubsub];
