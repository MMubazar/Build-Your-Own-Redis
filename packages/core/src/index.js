/**
 * `@myredis/core` — the storage engine.
 *
 * Three layers, deliberately separate:
 *
 *   Keyspace        the N logical databases; SELECT range, FLUSHALL, statistics
 *   Database        Redis semantics: lazy expiry, type enforcement, change events
 *   StorageEngine   the raw dictionary and the sparse expiry dictionary
 *
 * Commands talk to `Database`. Nothing outside this package touches a `Map`.
 */
export { Keyspace } from './keyspace.js';
export { Database, KeyEvent } from './database.js';
export { StorageEngine } from './storage-engine.js';
export { ExpirationManager } from './expiration-manager.js';
export { RedisValue, RedisType, NO_TYPE, isRedisType } from './redis-value.js';
// Re-exported so commands import their structures from one place.
export {
  RedisList,
  RedisSet,
  RedisHash,
  SortedSet,
  Deque,
  SkipList,
} from '@myredis/data-structures';
export { encodeKey, decodeKey, keyByteLength } from './key-codec.js';
export { describeKey, PER_KEY_OVERHEAD_BYTES } from './key-metadata.js';
