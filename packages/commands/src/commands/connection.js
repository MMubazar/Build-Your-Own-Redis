import { WrongArityError } from '@myredis/shared/errors';
import { SHARED } from '@myredis/protocol';
import { subscriberPong } from './pubsub.js';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * Connection-level commands: no keyspace access, no database involvement.
 *
 * `QUIT` is absent on purpose. The reference server does not list it in
 * `COMMAND INFO` at all — it is intercepted before command lookup, which is why
 * `QUIT extra` is accepted rather than raising an arity error. The executor handles
 * it the same way.
 */

const ping = {
  name: 'PING',
  syntax: 'PING [message]',
  // -1, matching the reference server, because the reply shape differs in
  // subscriber mode (Phase 9). The argument count is therefore checked in the body.
  arity: -1,
  // No `no-auth`, despite the guess Phase 1 made: `COMMAND INFO ping` on the reference
  // lists only `stale fast`, and an unauthenticated `PING` really does answer
  // `NOAUTH Authentication required.` Only `AUTH` and `HELLO` are exempt.
  flags: [CommandFlag.READONLY, CommandFlag.FAST, CommandFlag.STALE],
  categories: [CommandCategory.FAST, CommandCategory.CONNECTION],
  summary: 'Returns PONG, or echoes the given message.',
  complexity: 'O(1)',
  execute(ctx, command) {
    // Arity is checked here rather than declared, because -1 has to admit both forms
    // and the reference rejects a third argument from inside the command body.
    if (command.argc > 2) throw new WrongArityError('ping');

    // On a subscriber connection the reply changes shape entirely: a two-element array
    // with a lower-case `pong`, not the `+PONG` simple string. `PING` is one of only
    // five commands allowed there, so this is the path a subscriber keeping its
    // connection alive actually takes. Verified.
    if (ctx.pubsub.isSubscriber(ctx.client)) {
      return subscriberPong(ctx, command.argc === 2 ? command.arg(1) : null);
    }

    if (command.argc === 1) return SHARED.pong;
    return ctx.encoder.bulk(command.arg(1));
  },
};

const echo = {
  name: 'ECHO',
  syntax: 'ECHO message',
  arity: 2,
  flags: [CommandFlag.READONLY, CommandFlag.FAST],
  categories: [CommandCategory.READ, CommandCategory.FAST, CommandCategory.CONNECTION],
  summary: 'Returns the given message.',
  complexity: 'O(1)',
  execute(ctx, command) {
    return ctx.encoder.bulk(command.arg(1));
  },
};

export const connectionCommands = [ping, echo];
