import {
  AuthNotEnabledError,
  InvalidPasswordError,
  CommandSyntaxError,
} from '@myredis/shared/errors';
import { secretsMatch } from '@myredis/shared/util';
import { SHARED } from '@myredis/protocol';
import { CommandFlag, CommandCategory } from '../command-flags.js';

/**
 * `AUTH`.
 *
 * Small, and the one command that must be reachable *before* the check every other
 * command is subject to — which is what the `no-auth` flag means. The gate itself lives
 * in `CommandExecutor#assertAllowed`, because it applies to everything; this file only
 * decides whether a credential is right.
 *
 * ## The single user
 *
 * Redis 6 turned `AUTH` into an ACL front end and gave it a second form,
 * `AUTH username password`. MyRedis has no ACL, and pretending otherwise would be the
 * kind of false compatibility §79 rules out — so there is exactly one user, `default`,
 * whose password is `requirepass`. That is enough to reproduce every observable
 * behaviour of the two-argument form on a server with no ACL configured:
 *
 * | Command | No password set | Password set |
 * | --- | --- | --- |
 * | `AUTH pass` | the long "no password configured" error | `+OK` or `WRONGPASS` |
 * | `AUTH default pass` | **`+OK`**, whatever the password | `+OK` or `WRONGPASS` |
 * | `AUTH other pass` | `WRONGPASS` | `WRONGPASS` |
 *
 * The second row is the surprising one and it is not a shortcut: a `default` user with
 * no password carries the `nopass` flag, and `nopass` accepts anything. Verified.
 *
 * A user that does not exist and a wrong password give the **same** error, deliberately
 * — otherwise the reply enumerates valid usernames.
 *
 * ## Two things `AUTH` does not do
 *
 * - **A failed `AUTH` does not un-authenticate.** A connection that authenticated and
 *   then fumbles a second `AUTH` keeps working. Verified.
 * - **It is refused in subscriber mode**, because the five-command allow-list there
 *   does not include it. That falls out of Phase 9's gate rather than being handled
 *   here, and the ordering matters: `AUTH` clears the auth check by being `no-auth` and
 *   is then stopped by the subscriber check, exactly as the reference does it.
 */

/** The only user MyRedis knows. */
const DEFAULT_USER = 'default';

const auth = {
  name: 'AUTH',
  syntax: 'AUTH [username] password',
  arity: -2,
  flags: [
    CommandFlag.READONLY,
    CommandFlag.NO_AUTH,
    CommandFlag.FAST,
    CommandFlag.LOADING,
    CommandFlag.STALE,
  ],
  categories: [CommandCategory.CONNECTION, CommandCategory.FAST],
  summary: 'Authenticates the connection.',
  complexity: 'O(1)',
  execute(ctx, command) {
    if (command.argc > 3) throw new CommandSyntaxError();

    const twoArgForm = command.argc === 3;
    const username = twoArgForm ? command.argAsLatin1(1) : DEFAULT_USER;
    const password = command.argAsLatin1(twoArgForm ? 2 : 1);

    const configured = ctx.config.auth.password;

    if (configured.length === 0) {
      // The one-argument form is an error, because it can only have been meant as
      // `requirepass` and there is none. The two-argument form is `nopass`, and
      // succeeds for `default` with any password at all.
      if (!twoArgForm) throw new AuthNotEnabledError();
      if (username !== DEFAULT_USER) throw new InvalidPasswordError();

      ctx.client.authenticated = true;
      return SHARED.ok;
    }

    // Username first, but with the same error either way: revealing "no such user"
    // would let a client enumerate them.
    if (username !== DEFAULT_USER) throw new InvalidPasswordError();
    if (!secretsMatch(password, configured)) throw new InvalidPasswordError();

    ctx.client.authenticated = true;
    return SHARED.ok;
  },
};

export const authCommands = [auth];
