/**
 * Value types, as reported by `TYPE`.
 *
 * The strings are wire values, not internal labels — `TYPE k` answers `+string` —
 * so they are part of the protocol contract.
 */
export const RedisType = Object.freeze({
  STRING: 'string',
  LIST: 'list',
  SET: 'set',
  HASH: 'hash',
  ZSET: 'zset',
});

/** `TYPE` on a key that does not exist. Not a stored type. */
export const NO_TYPE = 'none';

const KNOWN_TYPES = new Set(Object.values(RedisType));

export function isRedisType(value) {
  return KNOWN_TYPES.has(value);
}

/**
 * A stored value: its type, its payload, and the access bookkeeping eviction needs.
 *
 * The equivalent of Redis' `robj`. Two decisions worth spelling out:
 *
 * **Type lives on the value, not in a parallel map.** Every read has to check the
 * type to raise `WRONGTYPE`, so the check must not cost a second lookup.
 *
 * **Expiry does *not* live here.** It sits in a separate sparse map on the storage
 * engine, mirroring Redis' `db->expires`. Most keys never get a TTL, so paying a
 * field per key for the minority is the wrong trade — and Phase 5's active expiry
 * cycle needs to sample *only* keys that can expire, which a separate map gives
 * for free and a per-value field does not.
 *
 * `lastAccessAt` and `accessCount` are populated on every read so Phase 16 can
 * implement LRU and LFU without revisiting the read path.
 */
export class RedisValue {
  /**
   * @param {string} type One of {@link RedisType}.
   * @param {unknown} data Payload; a `Buffer` for strings.
   * @param {number} [createdAt] Wall-clock ms.
   */
  constructor(type, data, createdAt = 0) {
    this.type = type;
    this.data = data;
    this.createdAt = createdAt;
    this.lastAccessAt = createdAt;
    /** Read counter, the raw input to an LFU policy. */
    this.accessCount = 0;
  }

  /**
   * @param {Buffer} buffer
   * @param {number} [createdAt]
   * @returns {RedisValue}
   */
  static string(buffer, createdAt = 0) {
    return new RedisValue(RedisType.STRING, buffer, createdAt);
  }

  /** @param {import('@myredis/data-structures').RedisList} list */
  static list(list, createdAt = 0) {
    return new RedisValue(RedisType.LIST, list, createdAt);
  }

  /** @param {import('@myredis/data-structures').RedisSet} set */
  static set(set, createdAt = 0) {
    return new RedisValue(RedisType.SET, set, createdAt);
  }

  /** @param {import('@myredis/data-structures').RedisHash} hash */
  static hash(hash, createdAt = 0) {
    return new RedisValue(RedisType.HASH, hash, createdAt);
  }

  /** @param {import('@myredis/data-structures').SortedSet} sortedSet */
  static zset(sortedSet, createdAt = 0) {
    return new RedisValue(RedisType.ZSET, sortedSet, createdAt);
  }

  /**
   * Number of elements, fields or members. 1 for a string, matching the way
   * `MEMORY USAGE` and the dashboard's key browser want to describe a key.
   */
  get elementCount() {
    if (this.type === RedisType.STRING) return 1;
    return this.data.size ?? this.data.length ?? 0;
  }

  /** True when a collection has become empty and its key should be dropped. */
  get isEmptyCollection() {
    if (this.type === RedisType.STRING) return false;
    return this.elementCount === 0;
  }

  /** Records a read. Called by the semantic layer, never by the raw store. */
  touch(nowMs) {
    this.lastAccessAt = nowMs;
    this.accessCount += 1;
  }

  /**
   * Approximate payload size in bytes.
   *
   * Deliberately approximate: JavaScript gives no way to measure an object's true
   * heap footprint, so Phase 15 accounts for *payload* bytes plus a per-key
   * constant rather than pretending to precision it cannot have.
   *
   * @returns {number}
   */
  get payloadBytes() {
    if (this.type === RedisType.STRING) return this.data.length;
    // Every collection wrapper exposes `payloadBytes`, so there is nothing to
    // special-case here — adding a type means implementing that one getter.
    return this.data.payloadBytes;
  }
}
