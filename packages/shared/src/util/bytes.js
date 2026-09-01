import { NotAnIntegerError } from '../errors/command.js';

const SIZE_UNITS = {
  b: 1,
  k: 1000,
  kb: 1024,
  m: 1000 ** 2,
  mb: 1024 ** 2,
  g: 1000 ** 3,
  gb: 1024 ** 3,
};

/**
 * Parses a Redis-style memory size.
 *
 * Redis distinguishes decimal from binary units exactly this way — `1k` is 1000
 * bytes while `1kb` is 1024 — and `maxmemory 100mb` in a config file must mean
 * the same thing here as it does there.
 *
 * @param {string | number} input
 * @returns {number} bytes
 * @throws {TypeError} on unparseable input
 */
export function parseByteSize(input) {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) throw new TypeError(`invalid byte size: ${input}`);
    return Math.floor(input);
  }

  const text = String(input).trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|k|mb|m|gb|g)?$/.exec(text);
  if (!match) throw new TypeError(`invalid byte size: ${input}`);

  const amount = Number(match[1]);
  const unit = match[2] ?? 'b';
  return Math.floor(amount * SIZE_UNITS[unit]);
}

/**
 * Formats bytes the way `INFO memory` does (`used_memory_human`), e.g. `1.91M`.
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'unknown';
  const abs = Math.abs(bytes);
  if (abs < 1024) return `${bytes}B`;
  if (abs < 1024 ** 2) return `${(bytes / 1024).toFixed(2)}K`;
  if (abs < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(2)}M`;
  return `${(bytes / 1024 ** 3).toFixed(2)}G`;
}

/**
 * Strict integer parse with Redis semantics: no leading `+`, no exponent, no
 * decimal point, must fit a signed 64-bit range.
 *
 * Used by INCR/EXPIRE/SELECT from Phase 3 onwards, so it lives here rather than
 * being reimplemented per command.
 *
 * @param {string | number} input
 * @returns {number}
 * @throws {NotAnIntegerError}
 */
export function parseRedisInteger(input) {
  const text = typeof input === 'string' ? input : String(input);
  if (!/^-?\d+$/.test(text)) throw new NotAnIntegerError();

  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new NotAnIntegerError();
  return value;
}
