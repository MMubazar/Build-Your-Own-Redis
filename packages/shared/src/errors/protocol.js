import { MyRedisError } from './base.js';
import { ErrorCode, ErrorKind } from './error-codes.js';

/**
 * Malformed RESP input. Redis renders these as `ERR Protocol error: <reason>`
 * and then *closes the connection* — a desynchronised stream cannot be recovered,
 * because the parser no longer knows where the next command begins.
 */
export class ProtocolError extends MyRedisError {
  /**
   * @param {string} reason  Lowercase reason, e.g. `invalid multibulk length`.
   * @param {object} [options]
   */
  constructor(reason, options = {}) {
    super(`Protocol error: ${reason}`, {
      ...options,
      code: ErrorCode.ERR,
      kind: ErrorKind.PROTOCOL,
    });
    this.reason = reason;
    /** Protocol desync is unrecoverable: the connection layer must close the socket. */
    this.fatalToConnection = true;
  }

  static invalidMultibulkLength() {
    return new ProtocolError('invalid multibulk length');
  }

  static invalidBulkLength() {
    return new ProtocolError('invalid bulk length');
  }

  static expectedButGot(expected, got) {
    return new ProtocolError(`expected '${expected}', got '${got}'`);
  }

  /**
   * Redis has *three* distinct messages for an unterminated line, one per parser
   * state, all governed by the same 64 KiB constant. Each was captured from the
   * reference server; guessing would have produced one message for all three.
   */
  static tooBigInlineRequest() {
    return new ProtocolError('too big inline request');
  }

  /** The `*<count>` line exceeded the limit without a terminator. */
  static tooBigMbulkCountString() {
    return new ProtocolError('too big mbulk count string');
  }

  /**
   * The `$<length>` line exceeded the limit without a terminator. Also reported
   * when the parser is waiting for an argument header and the client sends
   * unterminated junk — the reference server checks for the line ending before it
   * checks the `$` marker.
   */
  static tooBigBulkCountString() {
    return new ProtocolError('too big bulk count string');
  }

  static unbalancedQuotes() {
    return new ProtocolError('unbalanced quotes in request');
  }
}

/**
 * A request exceeded a configured hard limit (§56). Distinct from
 * {@link ProtocolError} because the bytes were *well-formed*, just too large.
 */
export class RequestTooLargeError extends MyRedisError {
  constructor(detail = 'request is too large', options = {}) {
    super(detail, { ...options, code: ErrorCode.ERR, kind: ErrorKind.PROTOCOL });
    this.fatalToConnection = true;
  }
}
