import { InternalError } from '../errors/base.js';

/**
 * Internal invariant check.
 *
 * Distinct from user-input validation: a failed invariant means MyRedis has a
 * bug, so it raises a *non-operational* {@link InternalError} that the connection
 * layer logs with a full stack instead of quietly answering the client.
 *
 * @param {unknown} condition
 * @param {string} message
 * @param {object} [context]
 * @returns {asserts condition}
 */
export function invariant(condition, message, context) {
  if (condition) return;
  throw new InternalError(`invariant violated: ${message}`, { context });
}

/**
 * Marks a branch that should be impossible, e.g. the `default` case of an
 * exhaustive switch.
 *
 * @param {unknown} value
 * @param {string} [what]
 * @returns {never}
 */
export function unreachable(value, what = 'value') {
  throw new InternalError(`unreachable ${what}: ${String(value)}`);
}
