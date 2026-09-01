import { randomBytes } from 'node:crypto';

/**
 * Monotonic integer id generator.
 *
 * Redis assigns each connection a strictly increasing numeric id (`CLIENT ID`),
 * and `CLIENT KILL ID`/`CLIENT LIST` depend on that ordering, so a random uuid
 * would not be protocol-faithful. Starts at 1 because 0 reads as "unset".
 *
 * @param {number} [start=1]
 * @returns {() => number}
 */
export function createIdGenerator(start = 1) {
  let next = start;
  return function nextId() {
    return next++;
  };
}

/**
 * Random lowercase hex string, used for the server run id that `INFO SERVER`
 * exposes as `run_id` (Phase 17). Redis uses 40 hex characters.
 *
 * @param {number} [bytes=20]
 * @returns {string}
 */
export function randomHexId(bytes = 20) {
  return randomBytes(bytes).toString('hex');
}
