import { MyRedisError } from './base.js';
import { ErrorCode, ErrorKind } from './error-codes.js';

/** MULTI/EXEC/DISCARD/WATCH misuse (§17, §18). */
export class TransactionError extends MyRedisError {
  constructor(detail, options = {}) {
    super(detail, { ...options, kind: ErrorKind.TRANSACTION });
  }

  static nestedMulti() {
    return new TransactionError('MULTI calls can not be nested');
  }

  static execWithoutMulti() {
    return new TransactionError('EXEC without MULTI');
  }

  static discardWithoutMulti() {
    return new TransactionError('DISCARD without MULTI');
  }

  static watchInsideMulti() {
    return new TransactionError('WATCH inside MULTI is not allowed');
  }

  /** EXEC refused because at least one queued command failed validation. */
  static aborted() {
    return new TransactionError('Transaction discarded because of previous errors.', {
      code: ErrorCode.EXECABORT,
    });
  }

  /**
   * `EXEC` itself was rejected — today only on arity, later also on auth or memory.
   *
   * Note the colon, which {@link aborted} does not have: these are two different
   * strings in the reference server. `discardTransaction` + `execCommandAbort` produce
   * `…because of: <reason>` for a rejected `EXEC`, while a transaction poisoned at
   * queue time gets `…because of previous errors.` Verified both.
   *
   * It fires whether or not a transaction is open: `EXEC x` on a connection that never
   * sent `MULTI` still answers `EXECABORT`, because Redis keys the behaviour on the
   * command being `EXEC`, not on the client's state.
   *
   * @param {string} detail the reason the command was rejected
   */
  static abortedBecause(detail) {
    return new TransactionError(`Transaction discarded because of: ${detail}`, {
      code: ErrorCode.EXECABORT,
    });
  }
}

/** RDB/AOF failures (§22, §23). */
export class PersistenceError extends MyRedisError {
  constructor(detail, options = {}) {
    super(detail, { ...options, kind: ErrorKind.PERSISTENCE, operational: false });
  }
}

/** Server is replaying its dataset and must not serve commands yet (§23). */
export class LoadingError extends MyRedisError {
  constructor() {
    super('MyRedis is loading the dataset in memory', {
      code: ErrorCode.LOADING,
      kind: ErrorKind.PERSISTENCE,
    });
  }
}

/**
 * Invalid configuration. Aggregates *every* problem found rather than failing on
 * the first: a boot that reports one bad env var per restart wastes real time.
 */
export class ConfigError extends MyRedisError {
  /**
   * @param {Array<{key: string, message: string, value?: unknown}>} issues
   */
  constructor(issues) {
    const list = issues.map((i) => `  - ${i.key}: ${i.message}`).join('\n');
    super(`invalid configuration:\n${list}`, {
      kind: ErrorKind.CONFIG,
      operational: false,
      context: { issues },
    });
    this.issues = issues;
  }
}

/** Connection-level policy rejections that are not protocol errors. */
export class ClientError extends MyRedisError {
  constructor(detail, options = {}) {
    super(detail, { ...options, kind: ErrorKind.CLIENT });
  }

  /** Returned when `maxclients` is reached; the socket is closed right after. */
  static maxClientsReached() {
    const err = new ClientError('max number of clients reached');
    err.fatalToConnection = true;
    return err;
  }
}
