import { RESP_VERSION } from '../version.js';

/**
 * Everything the server knows about one TCP connection (§29).
 *
 * Deliberately a *state holder plus socket writer*, not a command processor. The
 * fields for transactions, subscriptions and watched keys exist from Phase 1
 * because they are part of the connection's identity, and because later phases
 * must not need to reshape this class — Phase 7 fills `transaction`, Phase 9
 * fills `subscriptions`, Phase 18 reads `info()` for the dashboard.
 *
 * Backpressure (§7, §55) is handled here and nowhere else: writes go through one
 * method, so the "socket buffer is full" case has exactly one implementation.
 */
export class ClientConnection {
  /** @type {import('node:net').Socket} */
  #socket;
  #clock;
  #logger;
  #limits;
  /** Bytes queued in the kernel/Node buffer at the last write. */
  #paused = false;
  #closeReason = null;

  /**
   * @param {object} deps
   * @param {number} deps.id Monotonic connection id, matching Redis `CLIENT ID`.
   * @param {import('node:net').Socket} deps.socket
   * @param {{ now(): number, monotonic(): number }} deps.clock
   * @param {import('@myredis/shared/logger').Logger} deps.logger
   * @param {{ clientOutputBufferBytes: number }} deps.limits
   * @param {boolean} [deps.authenticated] Pre-authenticated when the server has no password.
   */
  constructor({ id, socket, clock, logger, limits, authenticated = true }) {
    this.id = id;
    this.#socket = socket;
    this.#clock = clock;
    this.#limits = limits;
    this.#logger = logger.child('client', { clientId: id });

    /** Client-supplied label from `CLIENT SETNAME`. Empty until set. */
    this.name = '';
    /** Peer address as `host:port`, the form `CLIENT LIST` uses. */
    this.remoteAddress = socket.remoteAddress ?? 'unknown';
    this.remotePort = socket.remotePort ?? 0;
    this.localAddress = socket.localAddress ?? 'unknown';
    this.localPort = socket.localPort ?? 0;

    /** Selected logical database index (§9). */
    this.db = 0;
    /** §21: false until AUTH succeeds on a password-protected server. */
    this.authenticated = authenticated;
    /** Negotiated RESP version. HELLO can raise this to 3 in a later phase. */
    this.respVersion = RESP_VERSION;

    /** @type {Set<string>} Channels from SUBSCRIBE (Phase 9). */
    this.subscriptions = new Set();
    /** @type {Set<string>} Glob patterns from PSUBSCRIBE (Phase 9). */
    this.patternSubscriptions = new Set();
    /**
     * @type {{ queue: import('@myredis/protocol').RespCommand[], dirty: boolean } | null}
     * Non-null between `MULTI` and `EXEC`/`DISCARD`. `dirty` means a command failed to
     * queue, so `EXEC` must abort rather than run a transaction the client never got.
     */
    this.transaction = null;
    /**
     * @type {Map<number, Set<string>>} database index -> watched keys, latin1.
     *
     * Nested by database because watches are per-database: watching `k` in db 0 is
     * unaffected by a write to `k` in db 1. This is the client's own copy, so
     * `UNWATCH` and disconnection can find its entries in the server-wide
     * `WatchRegistry` without scanning it.
     */
    this.watchedKeys = new Map();
    /**
     * Set when a watched key is written; cleared by `UNWATCH`, `EXEC` or `DISCARD`.
     * Redis calls this `CLIENT_DIRTY_CAS`.
     */
    this.watchBroken = false;
    /**
     * @type {object | null} The waiter record while this connection is parked on a
     * blocking command, otherwise `null`. Owned by `BlockingRegistry`.
     */
    this.blocked = null;
    /**
     * Set while the connection is executing a transaction, so a blocking command
     * answers immediately instead of parking.
     *
     * Redis calls this `CLIENT_DENY_BLOCKING`. It is a separate flag from "inside
     * MULTI" because by the time `EXEC` runs its queued commands the transaction is
     * already being torn down — and scripting will need the same flag for a case that
     * has no transaction at all.
     */
    this.denyBlocking = false;

    this.createdAt = clock.now();
    this.createdAtMonotonic = clock.monotonic();
    this.lastActivityAt = this.createdAt;
    this.lastActivityMonotonic = this.createdAtMonotonic;

    this.commandsProcessed = 0;
    this.bytesRead = 0;
    this.bytesWritten = 0;

    /** Set once a close has been requested, so no further writes are attempted. */
    this.closing = false;

    /**
     * "Answer this command, then hang up."
     *
     * `QUIT` must reply `+OK` *before* the socket closes, and `close()` sets
     * `closing`, which blocks further writes — so a command cannot close the
     * connection itself without losing its own reply. It raises this flag instead
     * and the connection layer closes after the write. Redis carries the same flag
     * on its client struct (`CLIENT_CLOSE_AFTER_REPLY`) for exactly this reason.
     *
     * Phase 11's authentication failures and Phase 18's `CLIENT KILL` need the same
     * ordering.
     */
    this.closeAfterReply = false;
  }

  get socket() {
    return this.#socket;
  }

  get logger() {
    return this.#logger;
  }

  /** `127.0.0.1:52140`, the `addr` field of `CLIENT LIST`. */
  get addr() {
    return `${this.remoteAddress}:${this.remotePort}`;
  }

  /** Seconds since the connection was established. */
  get ageSeconds() {
    return Math.floor((this.#clock.monotonic() - this.createdAtMonotonic) / 1000);
  }

  /** Seconds since the last byte was read from this client. */
  get idleSeconds() {
    return Math.floor((this.#clock.monotonic() - this.lastActivityMonotonic) / 1000);
  }

  /** True when the peer is subscribed to at least one channel or pattern. */
  get isSubscribed() {
    return this.subscriptions.size > 0 || this.patternSubscriptions.size > 0;
  }

  /** True when the socket has drained enough to accept more data. */
  get isWritable() {
    return !this.closing && this.#socket.writable && !this.#paused;
  }

  /** Bytes currently buffered by Node awaiting the kernel. */
  get outputBufferBytes() {
    return this.#socket.writableLength ?? 0;
  }

  /** Records inbound activity. Drives the idle timeout and `CLIENT LIST` idle field. */
  touch(byteCount = 0) {
    this.lastActivityAt = this.#clock.now();
    this.lastActivityMonotonic = this.#clock.monotonic();
    this.bytesRead += byteCount;
  }

  /** Called once per successfully dispatched command (§26 stats). */
  markCommandProcessed() {
    this.commandsProcessed += 1;
  }

  /**
   * Single write path for this connection.
   *
   * Returning `false` means the kernel buffer is full. The caller (the connection
   * manager) responds by pausing *reads*, which propagates backpressure to the
   * peer instead of letting an unbounded reply queue grow in memory. A client that
   * ignores this and keeps the buffer above the configured ceiling is dropped,
   * because one slow consumer must not be able to exhaust server memory (§56).
   *
   * @param {Buffer | string} chunk
   * @returns {boolean} false when the caller should stop writing until `drain`
   */
  write(chunk) {
    if (this.closing || this.#socket.destroyed || !this.#socket.writable) return false;

    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    this.bytesWritten += buffer.length;

    const flushed = this.#socket.write(buffer);
    if (!flushed) {
      this.#paused = true;
      if (this.outputBufferBytes > this.#limits.clientOutputBufferBytes) {
        this.#logger.warn('client output buffer limit exceeded, closing connection', {
          bufferedBytes: this.outputBufferBytes,
          limitBytes: this.#limits.clientOutputBufferBytes,
        });
        this.destroy('output-buffer-limit');
        return false;
      }
    }
    return flushed;
  }

  /** Marks the socket writable again after a `drain` event. */
  markDrained() {
    this.#paused = false;
  }

  /**
   * Writes a MyRedis error as a RESP error frame.
   *
   * From Phase 2 the encoder owns framing; until then `toWire()` on the error
   * class is the single place the `-CODE detail\r\n` shape is produced.
   *
   * @param {import('@myredis/shared/errors').MyRedisError} error
   */
  writeError(error) {
    return this.write(error.toWire());
  }

  /** Reason recorded for the most recent close, surfaced in disconnect logs. */
  get closeReason() {
    return this.#closeReason;
  }

  /**
   * Graceful close: sends FIN and lets the peer finish reading queued bytes.
   * Preferred for QUIT and for shutdown, so replies are not truncated.
   *
   * @param {string} reason
   */
  close(reason = 'server-close') {
    if (this.closing) return;
    this.closing = true;
    this.#closeReason = reason;
    this.#socket.end();
  }

  /**
   * Immediate close. Used for protocol desync, limit violations and the hard
   * deadline at the end of graceful shutdown, where correctness of the remaining
   * bytes no longer matters.
   *
   * @param {string} reason
   */
  destroy(reason = 'server-destroy') {
    this.closing = true;
    this.#closeReason ??= reason;
    this.#socket.destroy();
  }

  /**
   * Whether this connection is in subscriber mode.
   *
   * Channels **and** patterns: unsubscribing from the last channel while still holding
   * a pattern leaves the connection locked into subscriber mode, which is the half
   * people forget. Verified against the reference.
   */
  get inSubscriberMode() {
    return this.subscriptions.size > 0 || this.patternSubscriptions.size > 0;
  }

  /** Watched keys across every database. `CLIENT LIST` and `INFO` report this. */
  get watchedKeyCount() {
    let total = 0;
    for (const keys of this.watchedKeys.values()) total += keys.size;
    return total;
  }

  /**
   * Snapshot for `CLIENT LIST`, the management API and the dashboard's client
   * monitor (§43). Contains no socket handle, so it is safe to serialise.
   */
  info() {
    return {
      id: this.id,
      name: this.name,
      addr: this.addr,
      laddr: `${this.localAddress}:${this.localPort}`,
      db: this.db,
      authenticated: this.authenticated,
      resp: this.respVersion,
      subscriptions: this.subscriptions.size,
      patternSubscriptions: this.patternSubscriptions.size,
      inTransaction: this.transaction !== null,
      queuedCommands: this.transaction === null ? 0 : this.transaction.queue.length,
      watchedKeys: this.watchedKeyCount,
      watchBroken: this.watchBroken,
      blocked: this.blocked !== null,
      closeAfterReply: this.closeAfterReply,
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
      ageSeconds: this.ageSeconds,
      idleSeconds: this.idleSeconds,
      commandsProcessed: this.commandsProcessed,
      bytesRead: this.bytesRead,
      bytesWritten: this.bytesWritten,
      outputBufferBytes: this.outputBufferBytes,
      closing: this.closing,
    };
  }
}
