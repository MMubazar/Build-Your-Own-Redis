import { NO_TYPE } from './redis-value.js';
import { keyByteLength } from './key-codec.js';

/**
 * Per-key overhead estimate, in bytes.
 *
 * A `Map` entry plus a `RedisValue` object plus the UTF-16 key string is on the
 * order of a hundred bytes in V8, and there is no API that will tell us the real
 * figure. Phase 15 accounts for payload bytes plus this constant and says so,
 * rather than reporting a precise-looking number that is invented.
 */
export const PER_KEY_OVERHEAD_BYTES = 96;

/**
 * A computed description of one key.
 *
 * ## Why this is a function and not a stored object
 *
 * The obvious reading of "create `KeyMetadata`" is a second object hanging off every
 * key. That would be the wrong trade: it costs an allocation and roughly a hundred
 * bytes *per key* to serve `TYPE`, `OBJECT`, `MEMORY USAGE` and the dashboard's key
 * inspector — all of which are occasional, human-driven reads. Every field here is
 * already available from the value and the expiry map, so the metadata is assembled
 * when someone asks and thrown away afterwards.
 *
 * Consumers: `TYPE` and `OBJECT` (Phase 4), `MEMORY USAGE` (Phase 15), the key
 * browser and inspector (Phase 23), `INFO keyspace` (Phase 17).
 *
 * @param {object} params
 * @param {string} params.key Internal (latin1) key.
 * @param {import('./redis-value.js').RedisValue | undefined} params.value
 * @param {number | undefined} params.expiresAt Absolute ms, or undefined.
 * @param {number} params.nowMs
 * @returns {object}
 */
export function describeKey({ key, value, expiresAt, nowMs }) {
  if (value === undefined) {
    return {
      key,
      exists: false,
      type: NO_TYPE,
      keyBytes: keyByteLength(key),
      payloadBytes: 0,
      estimatedBytes: 0,
      expiresAt: null,
      ttlMs: -2, // Redis reports -2 for a key that does not exist.
      createdAt: null,
      lastAccessAt: null,
      idleMs: null,
      accessCount: 0,
    };
  }

  const keyBytes = keyByteLength(key);
  const payloadBytes = value.payloadBytes;

  return {
    key,
    exists: true,
    type: value.type,
    keyBytes,
    payloadBytes,
    estimatedBytes: keyBytes + payloadBytes + PER_KEY_OVERHEAD_BYTES,
    expiresAt: expiresAt ?? null,
    // -1 means "exists, never expires", matching Redis' TTL reply.
    ttlMs: expiresAt === undefined ? -1 : Math.max(0, expiresAt - nowMs),
    createdAt: value.createdAt,
    lastAccessAt: value.lastAccessAt,
    idleMs: nowMs - value.lastAccessAt,
    accessCount: value.accessCount,
  };
}
