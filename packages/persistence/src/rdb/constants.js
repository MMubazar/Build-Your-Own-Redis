/**
 * The on-disk vocabulary of an RDB file.
 *
 * Every value here is a byte that appears in the format, so none of it is a choice —
 * it is transcribed from `rdb.h` and confirmed against a hex dump of a real snapshot.
 */

/**
 * The version written into the header, as `REDIS<4 digits>`.
 *
 * 9 is what Redis 6.0 writes. It is deliberately **not** bumped to something MyRedis
 * invents: a loader refuses a version it does not know, so claiming 10 would make every
 * real Redis reject the file for no reason.
 */
export const RDB_VERSION = 9;

export const RDB_MAGIC = 'REDIS';

/** Opcodes, which occupy the top of the byte space so they cannot collide with a type. */
export const Opcode = Object.freeze({
  /** A `key value` pair of metadata: `redis-ver`, `redis-bits`, … */
  AUX: 0xfa,
  /** Hints at the size of the dictionary about to follow, so the loader can presize. */
  RESIZEDB: 0xfb,
  /** An absolute expiry in **milliseconds**, little-endian, before the type byte. */
  EXPIRETIME_MS: 0xfc,
  /** The older per-second form. Written by nobody modern; listed for completeness. */
  EXPIRETIME: 0xfd,
  /** Switches which database the following keys belong to. */
  SELECTDB: 0xfe,
  /** End of the keyspace; the eight checksum bytes follow. */
  EOF: 0xff,
});

/**
 * Value types.
 *
 * Only five of these are written by MyRedis. The rest are listed because the format is
 * shared with the loader Phase 14 will need, and because the numbers are otherwise
 * meaningless when they turn up in a hex dump.
 */
export const RdbType = Object.freeze({
  STRING: 0,
  /** The original linked-list encoding. **Redis 6.0 can no longer read it** — see below. */
  LIST: 1,
  SET: 2,
  /** Sorted set with the score as a decimal *string*. Superseded by `ZSET_2`. */
  ZSET: 3,
  HASH: 4,
  /** Sorted set with the score as a binary double. What Redis 6 writes. */
  ZSET_2: 5,
  HASH_ZIPMAP: 9,
  LIST_ZIPLIST: 10,
  SET_INTSET: 11,
  ZSET_ZIPLIST: 12,
  HASH_ZIPLIST: 13,
  /** A list of ziplists. The only list encoding Redis 6.0 will load. */
  LIST_QUICKLIST: 14,
  STREAM_LISTPACKS: 15,
});

/**
 * How a length prefix is encoded. The top two bits of the first byte say which.
 *
 * ```
 * 00xxxxxx                    6-bit length, 0..63
 * 01xxxxxx yyyyyyyy           14-bit length, big-endian
 * 10000000 <uint32 BE>        32-bit length
 * 10000001 <uint64 BE>        64-bit length
 * 11xxxxxx                    not a length at all — a special string encoding
 * ```
 */
export const LengthEncoding = Object.freeze({
  SIX_BIT: 0x00,
  FOURTEEN_BIT: 0x40,
  THIRTY_TWO_BIT: 0x80,
  SIXTY_FOUR_BIT: 0x81,
  SPECIAL: 0xc0,
});

/** The `11xxxxxx` special string encodings. */
export const StringEncoding = Object.freeze({
  INT8: 0xc0,
  INT16: 0xc1,
  INT32: 0xc2,
  /** LZF-compressed. MyRedis never writes one; compression is optional per string. */
  LZF: 0xc3,
});

/**
 * Entries per ziplist node inside a quicklist.
 *
 * Redis' `list-max-ziplist-size` default. One enormous node would be a valid file and a
 * poor one — the loader would hand the server a quicklist it immediately wants to split.
 */
export const ZIPLIST_ENTRIES_PER_NODE = 128;
