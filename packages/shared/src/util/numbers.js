import { NotAnIntegerError, NotAFloatError, IncrementOverflowError } from '../errors/command.js';

/** Signed 64-bit bounds. Redis counters are `long long`, wider than a JS safe integer. */
export const INT64_MIN = -(2n ** 63n);
export const INT64_MAX = 2n ** 63n - 1n;

/**
 * Parses a counter value with Redis' strictness, as a `BigInt`.
 *
 * `BigInt` rather than `number` because the range genuinely matters. Verified on
 * the reference server:
 *
 *     SET big 9223372036854775806        (2^63 - 2)
 *     INCR big  ->  9223372036854775807
 *     INCR big  ->  ERR increment or decrement would overflow
 *
 * A JavaScript `number` loses precision above 2^53, so `INCR` implemented with
 * `number` would silently return a wrong value for perfectly legal input roughly a
 * thousand times below the real limit.
 *
 * Rejects everything Redis rejects — verified, and several of these are accepted by
 * `Number()`: `+3`, `03`, `" 1"`, `1.0`, `1e3`, `0x10`, the empty string.
 *
 * @param {string} text
 * @returns {bigint}
 * @throws {NotAnIntegerError}
 */
export function parseRedisInteger64(text) {
  if (!/^-?\d+$/.test(text)) throw new NotAnIntegerError();
  // A leading zero is rejected, except for "0" itself, and "-0" is not accepted.
  if (/^-?0\d/.test(text) || text === '-0') throw new NotAnIntegerError();

  const value = BigInt(text);
  if (value < INT64_MIN || value > INT64_MAX) throw new NotAnIntegerError();
  return value;
}

/**
 * Adds two 64-bit counters, raising the reference overflow error rather than
 * wrapping or losing precision.
 *
 * @param {bigint} current
 * @param {bigint} delta
 * @returns {bigint}
 * @throws {IncrementOverflowError}
 */
export function addInt64(current, delta) {
  const result = current + delta;
  if (result < INT64_MIN || result > INT64_MAX) throw new IncrementOverflowError();
  return result;
}

/**
 * Parses a score or float argument the way `strtod` plus Redis' own checks do.
 *
 * Accepted, all verified against the reference server: `1`, `1.5`, `.5`, `5.`,
 * `1e-3`, `-0`, `inf`, `+inf`, `INF`, `Infinity`, and — surprisingly — `0x10`,
 * because `strtod` parses hexadecimal.
 *
 * Rejected: the empty string, `nan`, and anything with leading or trailing
 * whitespace. `Number(' 1')` is `1`, so the whitespace check has to be explicit.
 *
 * @param {string} text
 * @param {() => Error} [makeError] Which error to raise; `ZCOUNT` needs its own.
 * @returns {number}
 * @throws {NotAFloatError}
 */
export function parseRedisDouble(text, makeError = () => new NotAFloatError()) {
  if (typeof text !== 'string' || text.length === 0) throw makeError();
  if (/^\s|\s$/.test(text)) throw makeError();

  const lower = text.toLowerCase();
  // `Number('inf')` is NaN, so the infinity spellings are handled explicitly.
  if (lower === 'inf' || lower === '+inf' || lower === 'infinity' || lower === '+infinity') {
    return Number.POSITIVE_INFINITY;
  }
  if (lower === '-inf' || lower === '-infinity') return Number.NEGATIVE_INFINITY;

  // `strtod` would stop at the `b`/`o` and leave trailing characters, which Redis
  // treats as an error; `Number()` accepts these prefixes, so they are excluded.
  if (/^[+-]?0[bo]/i.test(text)) throw makeError();

  const value = Number(text);
  if (Number.isNaN(value)) throw makeError();
  return value;
}

/**
 * Formats a double exactly as the reference server's `addReplyDouble` does, which
 * is plain `%.17g` with the infinities special-cased.
 *
 * This is not cosmetic. `String(0.1)` gives `"0.1"` — the shortest representation
 * that round-trips — while `%.17g` gives `"0.10000000000000001"`, and that is what
 * a client sees from `ZSCORE`. Verified:
 *
 *     ZADD P 0.1 a ; ZSCORE P a  ->  "0.10000000000000001"
 *     ZADD P 1.0 b ; ZSCORE P b  ->  "1"
 *     ZADD P 1e18 c ; ZSCORE P c ->  "1e+18"
 *
 * `%g` chooses `%e` when the decimal exponent is below -4 or at least the
 * precision, uses `%f` otherwise, and strips trailing zeros either way.
 *
 * @param {number} value
 * @returns {string}
 */
export function formatRedisDouble(value) {
  if (value === Number.POSITIVE_INFINITY) return 'inf';
  if (value === Number.NEGATIVE_INFINITY) return '-inf';
  if (Number.isNaN(value)) return 'nan';

  // printf prints the sign of negative zero; `String(-0)` does not.
  if (value === 0) return Object.is(value, -0) ? '-0' : '0';

  const scientific = value.toExponential(16);
  const exponent = Number(scientific.slice(scientific.indexOf('e') + 1));

  if (exponent < -4 || exponent >= 17) {
    const mantissa = trimTrailingZeros(scientific.slice(0, scientific.indexOf('e')));
    const sign = exponent < 0 ? '-' : '+';
    // C pads the exponent to at least two digits: `1e+18`, `1e-05`.
    return `${mantissa}e${sign}${String(Math.abs(exponent)).padStart(2, '0')}`;
  }

  return trimTrailingZeros(value.toFixed(Math.max(0, 16 - exponent)));
}

/** Strips trailing fractional zeros, and a trailing point, as `%g` does. */
function trimTrailingZeros(text) {
  if (!text.includes('.')) return text;
  return text.replace(/\.?0+$/, '');
}

/**
 * Parses one end of a score range: a double, optionally prefixed with `(` for an
 * exclusive bound. Used by `ZCOUNT` and, later, `ZRANGEBYSCORE`.
 *
 * @param {string} text
 * @returns {{ value: number, exclusive: boolean }}
 * @throws {import('../errors/command.js').MinOrMaxNotFloatError}
 */
export function parseScoreBound(text, makeError) {
  const exclusive = text.startsWith('(');
  const body = exclusive ? text.slice(1) : text;
  return { value: parseRedisDouble(body, makeError), exclusive };
}

/**
 * Formats an `INCRBYFLOAT`/`HINCRBYFLOAT` result.
 *
 * **Different from {@link formatRedisDouble}**, and the difference is not an
 * oversight. Redis uses two float renderings:
 *
 * | Command | Redis C | Shape |
 * | --- | --- | --- |
 * | `ZSCORE`, `ZRANGE WITHSCORES` | `%.17g` on a `double` | may go exponential |
 * | `INCRBYFLOAT`, `HINCRBYFLOAT` | `%.17Lf` on a `long double`, trailing zeros trimmed | always fixed |
 *
 * Verified: `INCRBYFLOAT k 1e-7` answers `0.0000001`, not `1e-07`, and
 * `INCRBYFLOAT k 1e21` answers `1000000000000000000000`.
 *
 * ## The one difference MyRedis cannot close
 *
 * Redis does this arithmetic in **80-bit long double**; JavaScript has only the
 * 64-bit `double`. So:
 *
 *     INCRBYFLOAT k 0.1 ; INCRBYFLOAT k 0.2
 *     reference -> "0.3"                   (long double: 0.1 + 0.2 == 0.3)
 *     myredis   -> "0.30000000000000004"   (double: it does not)
 *
 * This is a property of the number type, not of the formatting, and no amount of
 * rounding fixes it without breaking the values that *do* need 17 digits. Rather
 * than tune the digit count to hide it, MyRedis prints the **shortest representation
 * that round-trips its own double** — the honest analogue of what Redis prints for
 * its own long double — and records the limitation in `docs/data-structures.md`.
 *
 * @param {number} value
 * @returns {string}
 */
export function formatRedisFloat(value) {
  if (Number.isInteger(value)) {
    // `String(1e21)` is "1e+21", but Redis prints fixed notation. BigInt expands it.
    return Math.abs(value) >= 1e21 ? BigInt(value).toString() : String(value);
  }

  const shortest = String(value);
  return shortest.includes('e') ? expandExponential(shortest) : shortest;
}

/**
 * Rewrites `1e-7` / `1.25e+21` as plain fixed notation.
 *
 * `Number#toFixed` cannot help: it returns exponential form at 1e21 and up, and
 * caps at 100 fraction digits. Doing it as string surgery keeps the *shortest*
 * round-tripping digits, which is what makes `0.1` print as `0.1` rather than as
 * `0.10000000000000001`.
 *
 * @param {string} text
 * @returns {string}
 */
function expandExponential(text) {
  const [mantissa, exponentText] = text.split('e');
  const exponent = Number(exponentText);
  const negative = mantissa.startsWith('-');
  const digitsOnly = (negative ? mantissa.slice(1) : mantissa).replace('.', '');
  const pointAt = (negative ? mantissa.slice(1) : mantissa).indexOf('.');
  const integerDigits = pointAt === -1 ? digitsOnly.length : pointAt;

  const newPointAt = integerDigits + exponent;
  let out;
  if (newPointAt <= 0) {
    out = `0.${'0'.repeat(-newPointAt)}${digitsOnly}`;
  } else if (newPointAt >= digitsOnly.length) {
    out = digitsOnly + '0'.repeat(newPointAt - digitsOnly.length);
  } else {
    out = `${digitsOnly.slice(0, newPointAt)}.${digitsOnly.slice(newPointAt)}`;
  }

  return negative ? `-${out}` : out;
}
