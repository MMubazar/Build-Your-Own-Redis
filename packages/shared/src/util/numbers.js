import {
  NotAnIntegerError,
  NotAFloatError,
  IncrementOverflowError,
  TimeoutNotFloatError,
  TimeoutNegativeError,
} from '../errors/command.js';

/** Signed 64-bit bounds. Redis counters are `long long`, wider than a JS safe integer. */
export const INT64_MIN = -(2n ** 63n);
/**
 * Where a double stops fitting in a signed 64-bit integer.
 *
 * `2 ** 63` exactly, which is representable; writing `9223372036854775807` as a literal
 * is not, and silently rounds up to this same value. Since `INT64_MAX` is `2**63 - 1`,
 * "past the maximum" and "at least `2**63`" mean the same thing for an integer, and
 * `INT64_MIN` is `-(2**63)` on the nose.
 */
const INT64_OVERFLOW_AT = 2 ** 63;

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

/**
 * The timeout argument of a blocking command, in milliseconds.
 *
 * A transliteration of `getTimeoutFromObjectOrReply`, whose three steps produce
 * behaviour no one would guess from the outside:
 *
 * ```c
 * getLongDoubleFromObjectOrReply(c, object, &ftval, "timeout is not a float or out of range");
 * tval = (long long) (ftval * 1000.0);
 * if (tval < 0) { addReplyError(c, "timeout is negative"); }
 * ```
 *
 * The consequences, all read off the reference:
 *
 * | Input | Result | Why |
 * | --- | --- | --- |
 * | `0` | block forever | zero is the sentinel, not "expire immediately" |
 * | `1.5`, `1e3`, `0x10` | accepted | `strtold` takes exponents and hex floats |
 * | `-1` | `timeout is negative` | the obvious case |
 * | `inf`, `1e300` | **`timeout is negative`** | the cast overflows and lands negative |
 * | `9223372036854775` | accepted | x1000 still fits in `long long` |
 * | `9223372036854776` | `timeout is negative` | x1000 does not |
 * | `nan`, `abc`, `""`, `" 1"` | `timeout is not a float or out of range` | rejected by the parse |
 *
 * The overflow row is undefined behaviour in C. On x86-64 it produces `INT64_MIN`,
 * which is negative, and that is what the reference reports — so reproducing the
 * *observable* result means treating any out-of-range product as negative.
 *
 * @param {string} text latin1
 * @returns {number} milliseconds; `0` means "no timeout"
 * @throws {TimeoutNotFloatError | TimeoutNegativeError}
 */
export function parseTimeoutMs(text) {
  // Validates the syntax and rejects `nan`; the value it returns is only used for the
  // forms exact arithmetic cannot handle.
  const seconds = parseRedisDouble(text, () => new TimeoutNotFloatError());

  const exact = millisecondsFromPlainDecimal(text);
  if (exact !== null) {
    // Out of `long long` range is the same failure as a negative timeout, because the
    // cast is what makes it negative.
    if (exact < 0n || exact > INT64_MAX) throw new TimeoutNegativeError();
    return Number(exact);
  }

  const truncated = truncateToInt64(seconds * 1000);
  if (truncated === null || truncated < 0n) throw new TimeoutNegativeError();
  return Number(truncated);
}

/**
 * `x1000` and truncate, done on the decimal string so no precision is lost.
 *
 * A double cannot tell `9223372036854775` from `9223372036854776`, yet the reference
 * accepts the first and rejects the second — it multiplies in an 80-bit `long double`.
 * Shifting the decimal point three places instead of multiplying sidesteps the
 * question entirely, and makes the truncation toward zero obvious rather than implied.
 *
 * Range is **not** checked here: `null` means only "not a plain decimal", so that the
 * caller can tell that apart from "too large". Conflating the two let a value past the
 * boundary fall back to the double path and be accepted.
 *
 * @returns {bigint | null} `null` when the text is not a plain decimal — an exponent,
 *   a hex float or an infinity — in which case the double is precise enough.
 */
function millisecondsFromPlainDecimal(text) {
  const parts = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (parts === null) return null;

  const whole = parts[2];
  const fraction = parts[3] ?? '';
  if (whole === '' && fraction === '') return null;

  // Three digits of the fraction survive; the rest are truncated, which is what the
  // cast to `long long` does. `0.0009` therefore becomes 0 — and 0 means *no timeout*,
  // so a sub-millisecond wait blocks forever. Verified, and true of `-0.0009` too:
  // it truncates to zero before the sign is ever examined.
  const scaled = BigInt((whole === '' ? '0' : whole) + fraction.padEnd(3, '0').slice(0, 3));
  return parts[1] === '-' ? -scaled : scaled;
}

/**
 * The C cast, reproduced as observed rather than as specified: out-of-range is
 * undefined behaviour there, and on x86-64 it lands on `INT64_MIN`, which the caller
 * then reports as a negative timeout. That is why `inf` and `1e300` say *negative*.
 *
 * @returns {bigint | null} `null` for anything the cast could not represent
 */
function truncateToInt64(milliseconds) {
  if (!Number.isFinite(milliseconds)) return null;
  if (milliseconds >= INT64_OVERFLOW_AT || milliseconds < -INT64_OVERFLOW_AT) return null;
  return BigInt(Math.trunc(milliseconds));
}
