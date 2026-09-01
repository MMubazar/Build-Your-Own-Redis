import { MyRedisError } from './base.js';
import { ErrorCode, ErrorKind } from './error-codes.js';

export class AuthError extends MyRedisError {
  constructor(detail, options = {}) {
    super(detail, { ...options, kind: ErrorKind.AUTH });
  }
}

/**
 * Sent for any protected command on an unauthenticated connection (§21).
 * Verified against the reference server: the trailing period is part of the text.
 */
export class AuthenticationRequiredError extends AuthError {
  constructor() {
    super('Authentication required.', { code: ErrorCode.NOAUTH });
  }
}

/**
 * Wrong password. Deliberately does not reveal whether a user exists.
 *
 * Matches the reference server (Redis 6.0.16) exactly. Note that Redis 6.2 later
 * extended this text to "…pair or user is disabled."; MyRedis follows the
 * reference version it is validated against — see `docs/protocol.md`.
 */
export class InvalidPasswordError extends AuthError {
  constructor() {
    super('invalid username-password pair', { code: ErrorCode.WRONGPASS });
  }
}

/**
 * AUTH issued against a server that has no password configured.
 *
 * The wording is unusually long, and unusually specific, because it is the exact
 * reference text — an operator who greps for this string must find the same
 * message they would get from real Redis.
 */
export class AuthNotEnabledError extends AuthError {
  constructor() {
    super(
      'AUTH <password> called without any password configured for the default user. Are you sure your configuration is correct?',
      { code: ErrorCode.ERR },
    );
  }
}
