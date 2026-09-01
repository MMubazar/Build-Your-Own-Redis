/**
 * RESP wire constants.
 *
 * @see https://redis.io/docs/latest/develop/reference/protocol-spec/
 */

export const CR = 0x0d;
export const LF = 0x0a;
export const CRLF = '\r\n';
export const CRLF_BYTES = Buffer.from(CRLF, 'latin1');

/**
 * First byte of a RESP2 frame. These five are the whole of RESP2.
 */
export const RespType = Object.freeze({
  SIMPLE_STRING: '+',
  ERROR: '-',
  INTEGER: ':',
  BULK_STRING: '$',
  ARRAY: '*',
});

/** Byte values of the RESP2 type markers, for comparisons without decoding. */
export const TypeByte = Object.freeze({
  SIMPLE_STRING: 0x2b, // +
  ERROR: 0x2d, // -
  INTEGER: 0x3a, // :
  BULK_STRING: 0x24, // $
  ARRAY: 0x2a, // *
});

/**
 * RESP3 type markers, listed but **not implemented**.
 *
 * They are recorded here because the encoder threads a `protocolVersion` and
 * routes every version-dependent rendering through a named method; when `HELLO 3`
 * lands, this table is what those methods will switch on. Nothing in MyRedis
 * emits or accepts these bytes today.
 *
 * Requests are unaffected: a RESP3 client still *sends* multibulk arrays, so the
 * request parser needs no RESP3 work at all — only replies differ.
 */
export const Resp3TypeByte = Object.freeze({
  NULL: 0x5f, // _
  BOOLEAN: 0x23, // #
  DOUBLE: 0x2c, // ,
  BIG_NUMBER: 0x28, // (
  BULK_ERROR: 0x21, // !
  VERBATIM_STRING: 0x3d, // =
  MAP: 0x25, // %
  SET: 0x7e, // ~
  PUSH: 0x3e, // >
});

/** Protocol versions MyRedis can speak. */
export const RESP2 = 2;
export const RESP3 = 3;

/**
 * Reference limits, matching the constants compiled into Redis.
 *
 * `PROTO_INLINE_MAX_SIZE` (64 KiB) is a single constant in Redis that bounds
 * *three* different unterminated lines, each with its own error text. MyRedis
 * mirrors that with one config knob (`REDIS_MAX_INLINE_REQUEST`) rather than
 * three, so the two cannot drift apart.
 */
export const DEFAULT_LIMITS = Object.freeze({
  /** Bytes of unterminated input tolerated while waiting for a line ending. */
  maxInlineRequestBytes: 64 * 1024,
  /** Largest single bulk string. Redis: 512 MiB. */
  maxBulkBytes: 512 * 1024 * 1024,
  /** Largest element count in one request array. Redis: 1024 * 1024. */
  maxMultibulkCount: 1024 * 1024,
});
