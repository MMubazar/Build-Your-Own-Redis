/**
 * RESP error *codes* — the first, uppercase word of a Redis error reply.
 *
 * On the wire an error frame is `-<CODE> <detail>\r\n`. Clients (redis-cli,
 * ioredis, redis-py) branch on this word, so the exact spelling is part of the
 * protocol contract, not cosmetic text.
 *
 * @see https://redis.io/docs/latest/develop/reference/protocol-spec/#errors
 */
export const ErrorCode = Object.freeze({
  /** Generic error. The overwhelming majority of Redis errors use this. */
  ERR: 'ERR',
  /** Operation applied to a key holding a different data type. */
  WRONGTYPE: 'WRONGTYPE',
  /** A command was sent before a successful AUTH on a password-protected server. */
  NOAUTH: 'NOAUTH',
  /** AUTH was sent with credentials that do not match. */
  WRONGPASS: 'WRONGPASS',
  /** Write refused because `maxmemory` is exceeded and nothing can be evicted. */
  OOM: 'OOM',
  /** EXEC aborted because a queued command failed to queue. */
  EXECABORT: 'EXECABORT',
  /** Server is still replaying RDB/AOF and is not ready to serve. */
  LOADING: 'LOADING',
  /** Command is not permitted in the current connection context. */
  NOPERM: 'NOPERM',
});

/**
 * Internal, machine-readable identifiers. Unlike {@link ErrorCode} these never
 * travel over the wire — they are for logs, metrics labels and tests, so they
 * can be renamed freely without breaking client compatibility.
 */
export const ErrorKind = Object.freeze({
  PROTOCOL: 'protocol',
  COMMAND: 'command',
  AUTH: 'auth',
  TRANSACTION: 'transaction',
  PERSISTENCE: 'persistence',
  CONFIG: 'config',
  CLIENT: 'client',
  INTERNAL: 'internal',
});
