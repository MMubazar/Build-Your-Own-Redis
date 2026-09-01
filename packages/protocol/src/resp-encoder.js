import { MyRedisError, InternalError } from '@myredis/shared/errors';
import { CRLF, RespType, RESP2 } from './constants.js';
import { ValueKind, isReplyValue } from './resp-value.js';

const CRLF_LENGTH = 2;

/** Highest integer kept in the pre-encoded cache. Redis caches 0..9999. */
const INTEGER_CACHE_MAX = 1023;

/**
 * Pre-encoded replies, the equivalent of Redis' `shared` struct.
 *
 * Every one of these is written many times per second and never varies, so
 * encoding them once at module load removes an allocation and a `Buffer.from`
 * from the hot path. They are handed straight to `socket.write()`, which does not
 * mutate them.
 *
 * **Never mutate these.** `Buffer` cannot be frozen, so the contract is by
 * convention: treat every value here as immutable.
 */
export const SHARED = Object.freeze({
  ok: encodeSimpleString('OK'),
  pong: encodeSimpleString('PONG'),
  queued: encodeSimpleString('QUEUED'),
  nilBulk: Buffer.from(`$-1${CRLF}`, 'latin1'),
  nilArray: Buffer.from(`*-1${CRLF}`, 'latin1'),
  emptyBulk: Buffer.from(`$0${CRLF}${CRLF}`, 'latin1'),
  emptyArray: Buffer.from(`*0${CRLF}`, 'latin1'),
  /**
   * The `SCAN`-family reply for a key that does not exist: cursor `0` and no
   * elements. Redis keeps the same constant as `shared.emptyscan`, and replies with
   * it *before* validating `MATCH`/`COUNT` — so `HSCAN missing 0 BOGUS` succeeds.
   */
  emptyScan: Buffer.from(`*2${CRLF}$1${CRLF}0${CRLF}*0${CRLF}`, 'latin1'),
  zero: Buffer.from(`:0${CRLF}`, 'latin1'),
  one: Buffer.from(`:1${CRLF}`, 'latin1'),
  negativeOne: Buffer.from(`:-1${CRLF}`, 'latin1'),
});

/** Cache of `:n\r\n` for small non-negative integers, which dominate real traffic. */
const INTEGER_CACHE = (() => {
  const cache = new Array(INTEGER_CACHE_MAX + 1);
  for (let i = 0; i <= INTEGER_CACHE_MAX; i += 1) {
    cache[i] = Buffer.from(`:${i}${CRLF}`, 'latin1');
  }
  return cache;
})();

/**
 * `+<text>\r\n`
 *
 * Simple strings have no length prefix, so a CR or LF in `text` would end the
 * frame early and desynchronise everything after it. That is a server bug, not
 * client input, so it raises an internal error rather than being silently escaped.
 *
 * @param {string} text
 * @returns {Buffer}
 */
export function encodeSimpleString(text) {
  if (text.includes('\r') || text.includes('\n')) {
    throw new InternalError('simple string replies cannot contain CR or LF', {
      context: { text },
    });
  }
  return Buffer.from(`${RespType.SIMPLE_STRING}${text}${CRLF}`, 'utf8');
}

/**
 * `-<CODE> <detail>\r\n`
 *
 * Accepts a {@link MyRedisError}, whose class owns its Redis-compatible wording,
 * or a raw payload string for the rare case where no error class fits.
 *
 * @param {MyRedisError | string} error
 * @returns {Buffer}
 */
export function encodeError(error) {
  const payload = error instanceof MyRedisError ? error.respMessage : String(error);
  if (payload.includes('\r') || payload.includes('\n')) {
    throw new InternalError('error replies cannot contain CR or LF', { context: { payload } });
  }
  return Buffer.from(`${RespType.ERROR}${payload}${CRLF}`, 'utf8');
}

/** Signed 64-bit bounds. A RESP integer is an int64, not a JS safe integer. */
const RESP_INT_MIN = -(2n ** 63n);
const RESP_INT_MAX = 2n ** 63n - 1n;

/**
 * `:<n>\r\n`
 *
 * Accepts a `bigint` as well as a `number`, because RESP integers are **int64** and
 * `INCR` legitimately reaches values a JavaScript `number` cannot represent:
 *
 *     SET big 9223372036854775806 ; INCR big  ->  :9223372036854775807
 *
 * Converting that through `Number` would emit `9223372036854775808` — off by one,
 * and silently. Counters therefore stay `BigInt` from parse to reply.
 *
 * @param {number | bigint} value
 * @returns {Buffer}
 */
export function encodeInteger(value) {
  if (typeof value === 'bigint') {
    if (value < RESP_INT_MIN || value > RESP_INT_MAX) {
      throw new InternalError('integer replies must fit in a signed 64-bit range', {
        context: { value: String(value) },
      });
    }
    if (value >= 0n && value <= BigInt(INTEGER_CACHE_MAX)) return INTEGER_CACHE[Number(value)];
    return Buffer.from(`${RespType.INTEGER}${value}${CRLF}`, 'latin1');
  }

  if (!Number.isSafeInteger(value)) {
    throw new InternalError('integer replies must be safe integers', { context: { value } });
  }
  if (value >= 0 && value <= INTEGER_CACHE_MAX) return INTEGER_CACHE[value];
  if (value === -1) return SHARED.negativeOne;
  return Buffer.from(`${RespType.INTEGER}${value}${CRLF}`, 'latin1');
}

/**
 * `$<byteLength>\r\n<bytes>\r\n`
 *
 * The prefix counts **bytes**. A string is encoded as UTF-8 first and its byte
 * length measured afterwards, because `'héllo'.length` is 5 while the payload is
 * 6 bytes — getting this wrong corrupts every reply that follows on the connection.
 *
 * @param {Buffer | string} value
 * @returns {Buffer}
 */
export function encodeBulkString(value) {
  const payload = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  if (payload.length === 0) return SHARED.emptyBulk;

  const header = Buffer.from(`${RespType.BULK_STRING}${payload.length}${CRLF}`, 'latin1');
  const out = Buffer.allocUnsafe(header.length + payload.length + CRLF_LENGTH);
  header.copy(out, 0);
  payload.copy(out, header.length);
  out[out.length - 2] = 0x0d;
  out[out.length - 1] = 0x0a;
  return out;
}

/**
 * `*<count>\r\n` followed by each already-encoded element.
 *
 * Takes encoded `Buffer`s rather than values so a caller can mix pre-encoded
 * constants into an array without a round trip through the value model.
 *
 * @param {Buffer[]} encodedItems
 * @returns {Buffer}
 */
export function encodeArrayOf(encodedItems) {
  if (encodedItems.length === 0) return SHARED.emptyArray;
  const header = Buffer.from(`${RespType.ARRAY}${encodedItems.length}${CRLF}`, 'latin1');
  return Buffer.concat([header, ...encodedItems]);
}

/**
 * `*<count>` followed by each payload as a bulk string.
 *
 * The single most common collection reply shape — `MGET`, `LRANGE`, `SMEMBERS`,
 * `HGETALL`, `ZRANGE` all produce it — so it is built once here rather than as
 * `encodeArrayOf(items.map(encodeBulkString))` in five command files.
 *
 * A `null` element becomes `$-1`, which is what `MGET` needs for a missing key.
 *
 * @param {Array<Buffer | string | null>} items
 * @returns {Buffer}
 */
export function encodeBulkArray(items) {
  if (items.length === 0) return SHARED.emptyArray;

  const parts = new Array(items.length + 1);
  parts[0] = Buffer.from(`${RespType.ARRAY}${items.length}${CRLF}`, 'latin1');
  for (let i = 0; i < items.length; i += 1) {
    parts[i + 1] = items[i] === null ? SHARED.nilBulk : encodeBulkString(items[i]);
  }
  return Buffer.concat(parts);
}

/**
 * RESP encoder.
 *
 * Carries a `protocolVersion` so that call sites already thread it and every
 * version-dependent rendering is funnelled through one named method. Only RESP2 is
 * implemented; `HELLO 3` and the RESP3 renderings are a later phase, and this
 * constructor refuses any other version rather than pretending to support it.
 *
 * The RESP2 shapes that would change under RESP3 are marked at their methods:
 * {@link nil}, {@link boolean}, {@link double}, `map` and `set`.
 */
export class RespEncoder {
  #protocolVersion;

  /**
   * @param {{ protocolVersion?: number }} [options]
   */
  constructor({ protocolVersion = RESP2 } = {}) {
    if (protocolVersion !== RESP2) {
      throw new InternalError(
        `unsupported RESP protocol version ${protocolVersion}; only RESP2 is implemented`,
        { context: { protocolVersion } },
      );
    }
    this.#protocolVersion = protocolVersion;
  }

  get protocolVersion() {
    return this.#protocolVersion;
  }

  // These do not read instance state today; they are instance methods so that the
  // protocol version is available at every call site once RESP3 makes them differ.

  /** @param {string} text */
  status(text) {
    return encodeSimpleString(text);
  }

  /** @param {MyRedisError | string} error */
  error(error) {
    return encodeError(error);
  }

  /** @param {number | bigint} value */
  integer(value) {
    return encodeInteger(value);
  }

  /** @param {Buffer | string} value */
  bulk(value) {
    return encodeBulkString(value);
  }

  /** RESP2 `$-1`; RESP3 would emit `_`. */
  nil() {
    return SHARED.nilBulk;
  }

  /** RESP2 `*-1`; RESP3 would emit `_`. */
  nilArray() {
    return SHARED.nilArray;
  }

  /** @param {Buffer[]} encodedItems */
  arrayOf(encodedItems) {
    return encodeArrayOf(encodedItems);
  }

  /** @param {Array<Buffer | string | null>} items */
  bulkArray(items) {
    return encodeBulkArray(items);
  }

  /** RESP2 `:0`/`:1`; RESP3 would emit `#f`/`#t`. @param {boolean} value */
  boolean(value) {
    return value ? SHARED.one : SHARED.zero;
  }

  /**
   * RESP2 encodes a double as a bulk string; RESP3 has a dedicated `,` type.
   *
   * Redis formats these with `%.17Lg` and trims, so `1.0` comes back as `"1"`.
   * `Number.prototype.toString` already produces the shortest round-tripping
   * representation, which matches for every value MyRedis produces today, with
   * infinities special-cased as Redis spells them.
   *
   * @param {number} value
   */
  double(value) {
    if (value === Number.POSITIVE_INFINITY) return encodeBulkString('inf');
    if (value === Number.NEGATIVE_INFINITY) return encodeBulkString('-inf');
    return encodeBulkString(String(value));
  }

  /**
   * Serialises a {@link Reply} value tree.
   *
   * @param {object} value
   * @returns {Buffer}
   */
  encode(value) {
    if (!isReplyValue(value)) {
      throw new InternalError('not a reply value', { context: { value: typeof value } });
    }

    switch (value.kind) {
      case ValueKind.STATUS:
        return this.status(value.value);
      case ValueKind.ERROR:
        return this.error(value.value);
      case ValueKind.INTEGER:
        return this.integer(value.value);
      case ValueKind.BULK:
        return this.bulk(value.value);
      case ValueKind.NIL:
        return this.nil();
      case ValueKind.NIL_ARRAY:
        return this.nilArray();
      case ValueKind.BOOLEAN:
        return this.boolean(value.value);
      case ValueKind.DOUBLE:
        return this.double(value.value);
      case ValueKind.ARRAY:
      case ValueKind.SET:
        // RESP2 has no set type, so a set is an array on the wire. RESP3 would
        // emit `~` for the second case.
        return this.arrayOf(value.value.map((item) => this.encode(item)));
      case ValueKind.MAP: {
        // RESP2 flattens a map into a `2n`-element array. RESP3 would emit `%n`
        // with the same pairs.
        const encoded = [];
        for (const [key, entryValue] of value.value) {
          encoded.push(this.encode(key), this.encode(entryValue));
        }
        return this.arrayOf(encoded);
      }
      /* c8 ignore next 2 */
      default:
        throw new InternalError(`unknown reply kind '${value.kind}'`);
    }
  }
}

/** Shared RESP2 encoder. Stateless, so one instance serves every connection. */
export const resp2Encoder = new RespEncoder({ protocolVersion: RESP2 });
