/**
 * One decoded request: a command name plus its arguments.
 *
 * `args[0]` is the command name, matching Redis' `c->argv[0]` and making `argc`
 * directly comparable to a command's declared arity — `GET key` is arity 2, not 1.
 *
 * Arguments stay as `Buffer`s. RESP is binary-safe, so a value may hold arbitrary
 * bytes; decoding to a JavaScript string on arrival would replace invalid UTF-8
 * with `U+FFFD` and corrupt data on the way into the database.
 */
export class RespCommand {
  /** @type {Buffer[]} */
  #args;
  /** @type {string | undefined} */
  #name;

  /**
   * @param {Buffer[]} args Non-empty; `args[0]` is the command name.
   * @param {boolean} [inline=false] True when it arrived as an inline command
   *   rather than a RESP array. Recorded for logging and metrics only.
   */
  constructor(args, inline = false) {
    this.#args = args;
    this.inline = inline;
  }

  /** Command name, upper-cased for case-insensitive lookup. Computed once. */
  get name() {
    // latin1 is a straight byte-to-code-point mapping, so it cannot throw or
    // lose information the way utf8 decoding can on arbitrary bytes.
    this.#name ??= this.#args[0].toString('latin1').toUpperCase();
    return this.#name;
  }

  /** The name exactly as the client sent it. Used in the unknown-command error. */
  get rawName() {
    return this.#args[0].toString('latin1');
  }

  /** Full argument vector, name included. */
  get args() {
    return this.#args;
  }

  /** Argument count including the command name, i.e. Redis' `argc`. */
  get argc() {
    return this.#args.length;
  }

  /**
   * Arguments after the command name. Allocates, so prefer {@link arg} on hot
   * paths; this exists for readability in command implementations.
   */
  get argv() {
    return this.#args.slice(1);
  }

  /**
   * Argument by absolute index, where 0 is the command name.
   * @param {number} index
   * @returns {Buffer | undefined}
   */
  arg(index) {
    return this.#args[index];
  }

  /**
   * Argument decoded as UTF-8. For keys and options — never for values that must
   * round-trip as bytes.
   * @param {number} index
   */
  argAsString(index) {
    return this.#args[index]?.toString('utf8');
  }

  /**
   * Argument decoded as latin1: lossless byte-to-code-point, safe for arbitrary
   * input. Used for option keywords and for error messages.
   * @param {number} index
   */
  argAsLatin1(index) {
    return this.#args[index]?.toString('latin1');
  }

  /** Total bytes of the argument vector. Feeds command-size metrics later. */
  get byteLength() {
    let total = 0;
    for (const arg of this.#args) total += arg.length;
    return total;
  }

  /**
   * Compact, log-safe rendering. Long arguments are truncated and non-printable
   * bytes escaped, so a binary value cannot corrupt a log line.
   *
   * @param {{ maxArgLength?: number, maxArgs?: number }} [options]
   */
  toDebugString({ maxArgLength = 32, maxArgs = 8 } = {}) {
    const shown = this.#args.slice(0, maxArgs).map((arg) => {
      const text = arg
        .subarray(0, maxArgLength)
        .toString('latin1')
        .replace(
          /[^\x20-\x7e]/g,
          (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`,
        );
      return arg.length > maxArgLength ? `${text}…` : text;
    });
    if (this.#args.length > maxArgs) shown.push(`…+${this.#args.length - maxArgs}`);
    return shown.join(' ');
  }
}
