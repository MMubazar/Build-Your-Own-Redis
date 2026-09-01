import { ErrorCode, ErrorKind } from './error-codes.js';

/**
 * Root of the MyRedis error hierarchy.
 *
 * Every error knows how to render itself as a RESP error payload, so command
 * implementations never hand-build wire strings — they `throw new WrongTypeError()`
 * and the connection layer serialises it. That keeps Redis-compatible wording in
 * one place instead of scattered across a hundred command modules.
 *
 * `operational` distinguishes *expected* failures (bad user input, wrong type)
 * from *programmer bugs*. Operational errors are answered to the client and logged
 * at `debug`; non-operational errors are logged at `error` with a full stack.
 */
export class MyRedisError extends Error {
  /**
   * @param {string} detail    Human-readable text following the RESP code word.
   * @param {object} [options]
   * @param {string} [options.code]        RESP code word. Defaults to `ERR`.
   * @param {string} [options.kind]        Internal category, see {@link ErrorKind}.
   * @param {boolean} [options.operational] Expected failure vs. bug. Defaults to true.
   * @param {object} [options.context]     Structured metadata for logs. Never sent to clients.
   * @param {unknown} [options.cause]      Underlying error.
   */
  constructor(detail, options = {}) {
    const {
      code = ErrorCode.ERR,
      kind = ErrorKind.INTERNAL,
      operational = true,
      context = undefined,
      cause = undefined,
    } = options;

    // The JS message mirrors the wire payload so stack traces read like the
    // client-visible error, which makes production logs directly greppable.
    super(`${code} ${detail}`, cause !== undefined ? { cause } : undefined);

    this.name = new.target.name;
    this.code = code;
    this.kind = kind;
    this.detail = detail;
    this.operational = operational;
    this.context = context;

    Error.captureStackTrace?.(this, new.target);
  }

  /**
   * The RESP error payload: everything between the leading `-` and the CRLF.
   * @returns {string}
   */
  get respMessage() {
    return `${this.code} ${this.detail}`;
  }

  /**
   * Complete RESP error frame, ready to write to a socket.
   *
   * Phase 1 has no encoder yet, so the connection layer uses this directly.
   * From Phase 2 the RESP encoder owns framing and calls {@link respMessage}.
   * @returns {Buffer}
   */
  toWire() {
    return Buffer.from(`-${this.respMessage}\r\n`, 'utf8');
  }

  /** Structured representation for the logger. Excludes the stack by default. */
  toJSON() {
    return {
      name: this.name,
      code: this.code,
      kind: this.kind,
      detail: this.detail,
      operational: this.operational,
      ...(this.context ? { context: this.context } : {}),
    };
  }

  /** True when `value` is any MyRedis error (safe across module instances). */
  static is(value) {
    return value instanceof MyRedisError;
  }
}

/**
 * An unexpected failure inside the server. Non-operational by definition: if one
 * of these reaches a client it means MyRedis has a bug, not the caller.
 */
export class InternalError extends MyRedisError {
  constructor(detail = 'internal error', options = {}) {
    super(detail, { ...options, kind: ErrorKind.INTERNAL, operational: false });
  }
}
