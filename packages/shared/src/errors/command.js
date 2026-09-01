import { MyRedisError } from './base.js';
import { ErrorCode, ErrorKind } from './error-codes.js';

/** Base class for anything a command rejects. Always operational. */
export class CommandError extends MyRedisError {
  constructor(detail, options = {}) {
    super(detail, { ...options, kind: ErrorKind.COMMAND });
  }
}

/**
 * Redis reports the offending command plus a preview of its arguments, which is
 * what clients surface to developers.
 *
 * Reproduced byte-for-byte against the reference server, verified as:
 *
 *   ERR unknown command `FOO`, with args beginning with: `bar`, `baz`,
 *
 * Two details are easy to get wrong and both were confirmed against the reference
 * rather than assumed: the identifiers are wrapped in **backticks** (not single
 * quotes, which this error used before Redis 6.0), and the list keeps a trailing
 * `, ` after the final argument. Tests assert the exact bytes.
 */
export class UnknownCommandError extends CommandError {
  constructor(commandName, args = []) {
    const preview = args.map((a) => `\`${a}\`, `).join('');
    super(`unknown command \`${commandName}\`, with args beginning with: ${preview}`, {
      context: { command: commandName, argc: args.length },
    });
    this.commandName = commandName;
  }
}

/** `ERR wrong number of arguments for 'get' command` — command name is lowercased. */
export class WrongArityError extends CommandError {
  constructor(commandName) {
    const name = String(commandName).toLowerCase();
    super(`wrong number of arguments for '${name}' command`, { context: { command: name } });
    this.commandName = name;
  }
}

/** The canonical type-mismatch error. Note the non-`ERR` code word. */
export class WrongTypeError extends CommandError {
  constructor(options = {}) {
    super('Operation against a key holding the wrong kind of value', {
      ...options,
      code: ErrorCode.WRONGTYPE,
    });
  }
}

/** Redis' catch-all for unparseable option combinations. */
export class CommandSyntaxError extends CommandError {
  constructor(options = {}) {
    super('syntax error', options);
  }
}

/** Emitted by INCR/DECR/EXPIRE and friends when an argument is not an integer. */
export class NotAnIntegerError extends CommandError {
  constructor(options = {}) {
    super('value is not an integer or out of range', options);
  }
}

/** Emitted by INCRBYFLOAT / ZADD when an argument is not a valid double. */
export class NotAFloatError extends CommandError {
  constructor(options = {}) {
    super('value is not a valid float', options);
  }
}

/**
 * `ERR invalid expire time in set`
 *
 * **Correction.** Phase 1 shipped this as `invalid expire time in 'set' command`
 * and listed it among the reference-verified strings. It was not verified — that
 * form is Redis 7's wording. The reference server (6.0.16) has no quotes and no
 * trailing "command":
 *
 *     127.0.0.1:6390> SET k v EX 0
 *     (error) ERR invalid expire time in set
 *
 * Corrected in Phase 4 when `SET`'s options were implemented and the string was
 * finally exercised against a live server. The lesson is the obvious one: a string
 * is verified when a server has produced it, not when it looks right.
 */
export class InvalidExpireTimeError extends CommandError {
  constructor(commandName) {
    const name = String(commandName).toLowerCase();
    super(`invalid expire time in ${name}`, { context: { command: name } });
  }
}

/**
 * `ERR increment or decrement would overflow`
 *
 * Raised when `INCR`/`INCRBY`/`DECRBY`/`HINCRBY` would take a counter outside the
 * signed 64-bit range. Redis stores these as `long long`, which is wider than a
 * JavaScript safe integer, so MyRedis does the arithmetic in `BigInt` and checks
 * this bound explicitly — see `parseRedisInteger64`.
 */
export class IncrementOverflowError extends CommandError {
  constructor(options = {}) {
    super('increment or decrement would overflow', options);
  }
}

/**
 * `ERR hash value is not an integer`
 *
 * `HINCRBY` has its *own* message, distinct from the `value is not an integer or
 * out of range` that `INCR` uses. Verified; the two are easy to conflate.
 */
/**
 * `ERR increment would produce NaN or Infinity`
 *
 * `INCRBYFLOAT` refuses to store a non-finite result. Redis works in long double,
 * whose range is far wider than a JS double's, so MyRedis reaches this bound
 * earlier — recorded in `docs/protocol.md`.
 */
export class IncrementNotFiniteError extends CommandError {
  constructor(options = {}) {
    super('increment would produce NaN or Infinity', options);
  }
}

export class HashValueNotIntegerError extends CommandError {
  constructor(options = {}) {
    super('hash value is not an integer', options);
  }
}

/** `ERR hash value is not a float` — likewise distinct from `NotAFloatError`. */
export class HashValueNotFloatError extends CommandError {
  constructor(options = {}) {
    super('hash value is not a float', options);
  }
}

/** `ERR index out of range` — `LSET` past the end, and `SPOP` with a negative count. */
export class IndexOutOfRangeError extends CommandError {
  constructor(options = {}) {
    super('index out of range', options);
  }
}

/** `ERR no such key` — `LSET` on a key that does not exist. */
export class NoSuchKeyError extends CommandError {
  constructor(options = {}) {
    super('no such key', options);
  }
}

/** `ERR min or max is not a float` — `ZCOUNT` and the other score-range commands. */
export class MinOrMaxNotFloatError extends CommandError {
  constructor(options = {}) {
    super('min or max is not a float', options);
  }
}

/**
 * `ERR wrong number of arguments for MSET`
 *
 * A second arity message shape, and the reference server really does use both:
 *
 *     MSET a 1 b        -> ERR wrong number of arguments for MSET
 *     HSET H f v f2     -> ERR wrong number of arguments for 'hset' command
 *
 * Upper case and unquoted here, lower case and quoted in {@link WrongArityError}.
 * Reproduced rather than normalised, because a client matching on the text would
 * see the difference.
 */
export class WrongPairCountError extends CommandError {
  constructor(commandName) {
    const name = String(commandName).toUpperCase();
    super(`wrong number of arguments for ${name}`, { context: { command: name } });
  }
}

/** SELECT with an index outside `0..databases-1`. */
export class DatabaseIndexError extends CommandError {
  constructor(options = {}) {
    super('DB index is out of range', options);
  }
}

/**
 * SELECT with an argument that is not an integer at all.
 *
 * Distinct from both {@link DatabaseIndexError} and {@link NotAnIntegerError}:
 * `SELECT abc` answers `ERR invalid DB index` on the reference server, not
 * `ERR value is not an integer or out of range`. Three plausible messages, and only
 * one is right — verified rather than guessed.
 */
export class InvalidDatabaseIndexError extends CommandError {
  constructor(options = {}) {
    super('invalid DB index', options);
  }
}

/** A blocking command whose timeout argument is not a number at all. */
export class TimeoutNotFloatError extends CommandError {
  constructor(options = {}) {
    super('timeout is not a float or out of range', options);
  }
}

/**
 * A blocking command whose timeout is negative — including several that do not look
 * negative.
 *
 * Redis parses the timeout as a `long double`, multiplies by 1000 and casts to
 * `long long`; anything that overflows that cast lands on a negative value and is
 * reported here. So `BLPOP k inf` and `BLPOP k 1e300` both say *negative*, and the
 * boundary sits between `9223372036854775` and `9223372036854776` seconds. All
 * verified rather than reasoned about.
 */
export class TimeoutNegativeError extends CommandError {
  constructor(options = {}) {
    super('timeout is negative', options);
  }
}

/**
 * A command sent on a connection that is in subscriber mode.
 *
 * Redis allows exactly five commands there — `SUBSCRIBE`, `UNSUBSCRIBE`, `PSUBSCRIBE`,
 * `PUNSUBSCRIBE`, `PING` — plus `QUIT`, which never reaches the command table at all.
 * Notably **`PUBLISH` and `PUBSUB` are refused**, despite both carrying the `pubsub`
 * flag: the check is an explicit list of five function pointers, not a flag test, so
 * copying it as "allow anything tagged pubsub" would be wrong. Verified.
 *
 * The name is echoed lower-cased, as the command table spells it.
 */
export class SubscriberModeError extends CommandError {
  constructor(commandName, options = {}) {
    const name = String(commandName).toLowerCase();
    super(
      `Can't execute '${name}': only (P)SUBSCRIBE / (P)UNSUBSCRIBE / PING / QUIT are allowed in this context`,
      { ...options, context: { command: name } },
    );
  }
}

/**
 * A container command given a subcommand it does not have, or the wrong number of
 * arguments for one it does.
 *
 * One message covers both cases, which is why a valid subcommand with a bad argument
 * count reports "unknown subcommand" rather than an arity error: `PUBSUB NUMPAT extra`
 * and `PUBSUB BOGUS` produce the same shape. The subcommand is echoed **exactly as the
 * client typed it**, so `PUBSUB bogus` says `'bogus'`. Both verified.
 *
 * `CLIENT`, `CONFIG` and `OBJECT` use the same wording in later phases, which is why
 * the container name is a parameter.
 */
export class UnknownSubcommandError extends CommandError {
  constructor(subcommand, container, options = {}) {
    super(
      `Unknown subcommand or wrong number of arguments for '${subcommand}'. ` +
        `Try ${String(container).toUpperCase()} HELP.`,
      { ...options, context: { subcommand, container } },
    );
  }
}

/**
 * A `SCAN`-family cursor that is not an unsigned integer.
 *
 * `SCAN abc` answers `ERR invalid cursor` — its own message, not the general
 * `value is not an integer or out of range`. Verified on the reference server, which
 * parses the cursor with `strtoul` and reports this on failure.
 *
 * Note what is *not* an error: a numeric cursor the server never issued. `SCAN 999999`
 * on a five-key database is accepted and simply produces whatever that position maps
 * to, because a stateless cursor carries no way to validate itself.
 */
export class InvalidCursorError extends CommandError {
  constructor(options = {}) {
    super('invalid cursor', options);
  }
}

/** A write was refused because memory is capped and eviction cannot free space (§25). */
export class OutOfMemoryError extends CommandError {
  constructor(options = {}) {
    super("command not allowed when used memory > 'maxmemory'.", {
      ...options,
      code: ErrorCode.OOM,
    });
  }
}
