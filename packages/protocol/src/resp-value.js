/**
 * A structured reply, independent of wire format.
 *
 * ## Why this exists alongside the raw encoders
 *
 * Two ways to build a reply, for two different situations:
 *
 *  - **Hot path** — a command that always answers the same thing writes a
 *    pre-encoded constant (`SHARED.ok`, `SHARED.pong`). Zero work per request.
 *  - **Structured** — `INFO`, `CLIENT LIST`, `EXEC` and nested array replies are
 *    far easier to get right as a value tree that something else serialises, and
 *    the tree is what makes them testable without string surgery.
 *
 * It is also the seam for RESP3. A `map` reply renders as a flat array in RESP2 and
 * as `%` in RESP3; expressing the *intent* here rather than the bytes means the
 * decision lives in one place instead of in every command.
 */
export const ValueKind = Object.freeze({
  /** `+text` — short, non-binary status. */
  STATUS: 'status',
  /** `-CODE detail` */
  ERROR: 'error',
  /** `:n` */
  INTEGER: 'integer',
  /** `$n<bytes>` — binary safe. */
  BULK: 'bulk',
  /** `$-1` in RESP2, `_` in RESP3. */
  NIL: 'nil',
  /** `*n<elements>` */
  ARRAY: 'array',
  /** `*-1` in RESP2 — distinct from an empty array and from a null bulk. */
  NIL_ARRAY: 'nil-array',
  /** Flat `*2n` array in RESP2, `%n` in RESP3. */
  MAP: 'map',
  /** `*n` array in RESP2, `~n` in RESP3. */
  SET: 'set',
  /** `:0`/`:1` in RESP2, `#f`/`#t` in RESP3. */
  BOOLEAN: 'boolean',
  /** Bulk string in RESP2, `,` in RESP3. */
  DOUBLE: 'double',
});

/**
 * Constructors for reply values.
 *
 * Frozen plain objects rather than classes: they are created per reply, so the
 * cheapest possible shape wins, and freezing catches a command that tries to
 * mutate a shared value by accident.
 */
export const Reply = Object.freeze({
  /**
   * Simple string. Must not contain CR or LF — the format has no length prefix,
   * so an embedded newline would desynchronise the stream. Use {@link bulk} for
   * anything that might.
   * @param {string} text
   */
  status(text) {
    return Object.freeze({ kind: ValueKind.STATUS, value: text });
  },

  /** @param {import('@myredis/shared/errors').MyRedisError | string} error */
  error(error) {
    return Object.freeze({ kind: ValueKind.ERROR, value: error });
  },

  /** @param {number} value */
  integer(value) {
    return Object.freeze({ kind: ValueKind.INTEGER, value });
  },

  /**
   * Bulk string. Strings are encoded as UTF-8; pass a `Buffer` for binary data.
   * @param {Buffer | string} value
   */
  bulk(value) {
    return Object.freeze({ kind: ValueKind.BULK, value });
  },

  /** Missing value: `GET` on an absent key. */
  nil() {
    return NIL;
  },

  /** @param {Array<object>} items */
  array(items) {
    return Object.freeze({ kind: ValueKind.ARRAY, value: items });
  },

  /**
   * Null array. Semantically distinct from an empty array: `EXEC` after a failed
   * `WATCH` returns null, while `EXEC` of an empty transaction returns `*0`.
   */
  nilArray() {
    return NIL_ARRAY;
  },

  /**
   * Field/value pairs. Rendered flat in RESP2, as a real map in RESP3.
   * @param {Array<[object, object]>} entries
   */
  map(entries) {
    return Object.freeze({ kind: ValueKind.MAP, value: entries });
  },

  /** @param {Array<object>} items */
  set(items) {
    return Object.freeze({ kind: ValueKind.SET, value: items });
  },

  /** @param {boolean} value */
  boolean(value) {
    return Object.freeze({ kind: ValueKind.BOOLEAN, value });
  },

  /** @param {number} value */
  double(value) {
    return Object.freeze({ kind: ValueKind.DOUBLE, value });
  },
});

const NIL = Object.freeze({ kind: ValueKind.NIL, value: null });
const NIL_ARRAY = Object.freeze({ kind: ValueKind.NIL_ARRAY, value: null });

/** True for anything produced by {@link Reply}. */
export function isReplyValue(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof value.kind === 'string' &&
    Object.hasOwn(value, 'value')
  );
}
