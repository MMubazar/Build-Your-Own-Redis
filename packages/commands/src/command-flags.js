/**
 * Command flags, matching the names the reference server reports from
 * `COMMAND INFO`. Every flag here was read off a live server, not invented.
 *
 * Flags are how cross-cutting policy stays out of individual commands: the
 * executor consults them, so no command implementation contains an auth check, an
 * OOM check or a "am I allowed during loading" check.
 */
export const CommandFlag = Object.freeze({
  /** Modifies the keyspace. Rejected on a replica, logged to the AOF (Phase 13). */
  WRITE: 'write',
  /** Never modifies the keyspace. */
  READONLY: 'readonly',
  /** Refuse when `maxmemory` is exceeded and nothing can be evicted (Phase 15). */
  DENYOOM: 'denyoom',
  /** Administrative; `FLUSHALL`-class danger. */
  ADMIN: 'admin',
  /** O(1) or O(log n). Reported by `COMMAND` and shown in the command explorer. */
  FAST: 'fast',
  /** Permitted while the dataset is still loading (Phase 14). */
  LOADING: 'loading',
  /** Permitted when serving stale data. */
  STALE: 'stale',
  /** Permitted before `AUTH` succeeds (Phase 11). */
  NO_AUTH: 'no-auth',
  /** Cannot be queued inside `MULTI` (Phase 7). */
  NO_MULTI: 'no-multi',
  /** Permitted while a connection is in subscriber mode (Phase 9). */
  PUBSUB: 'pubsub',
  /** Cannot be called from a script, because it may block or is non-deterministic. */
  NOSCRIPT: 'noscript',
  /** May park the connection and answer later — `BLPOP`, `BRPOP` (Phase 10). */
  BLOCKING: 'blocking',
  /** Reply depends on randomness — `SPOP`, `SRANDMEMBER`, `HGETALL`. */
  RANDOM: 'random',
  /** Reply order is unspecified, so scripts must sort it — `SMEMBERS`, `HKEYS`. */
  SORT_FOR_SCRIPT: 'sort_for_script',
});

const KNOWN_FLAGS = new Set(Object.values(CommandFlag));

export function isKnownFlag(flag) {
  return KNOWN_FLAGS.has(flag);
}

/**
 * Redis also groups commands into `@read`, `@write`, `@keyspace`, `@string`,
 * `@fast`, `@slow`, `@dangerous` and so on. Those are ACL categories rather than
 * execution policy; they are recorded per command as `categories` for the command
 * explorer page (§42) and for `ACL CAT` if it is ever implemented, and the executor
 * ignores them.
 */
export const CommandCategory = Object.freeze({
  READ: '@read',
  WRITE: '@write',
  KEYSPACE: '@keyspace',
  STRING: '@string',
  LIST: '@list',
  SET: '@set',
  HASH: '@hash',
  SORTEDSET: '@sortedset',
  CONNECTION: '@connection',
  FAST: '@fast',
  SLOW: '@slow',
  DANGEROUS: '@dangerous',
  BLOCKING: '@blocking',
  TRANSACTION: '@transaction',
  PUBSUB: '@pubsub',
});
