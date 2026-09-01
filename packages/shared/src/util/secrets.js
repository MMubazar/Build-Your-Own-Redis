import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Compares two secrets without leaking their contents through timing.
 *
 * A plain `===` on a password is a real, exploitable weakness: JavaScript's string
 * comparison returns as soon as two bytes differ, so an attacker who can measure the
 * reply latency learns how many leading bytes they guessed correctly, and recovers the
 * password one byte at a time instead of by brute force. Length is leaked the same way.
 *
 * Both sides are hashed first and the **digests** are compared, which fixes both
 * problems at once: SHA-256 output is always 32 bytes, so `timingSafeEqual` — which
 * refuses inputs of differing length — always applies, and the digest of a near-miss
 * shares no prefix with the digest of the real secret.
 *
 * Redis solves the same problem with `time_independent_strcmp`, which pads both strings
 * into fixed buffers and XORs every byte. The hashing approach is equivalent and has no
 * maximum length.
 *
 * @param {string} a latin1
 * @param {string} b latin1
 * @returns {boolean}
 */
export function secretsMatch(a, b) {
  const left = createHash('sha256').update(a, 'latin1').digest();
  const right = createHash('sha256').update(b, 'latin1').digest();
  return timingSafeEqual(left, right);
}
