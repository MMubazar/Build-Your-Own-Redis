import { EventEmitter } from 'node:events';
import { MyRedisError, ClientError, InternalError } from '@myredis/shared/errors';
import { createDeferred } from '@myredis/shared/util';
import { ClientConnection } from './client.js';

/**
 * Owns the lifecycle of every accepted connection: admission control, socket
 * options, idle timeouts, error containment, backpressure and cleanup.
 *
 * ## The Phase 2 seam
 *
 * Inbound bytes are handed to a handler produced by the injected
 * `handlerFactory({ client, logger })`, which returns `{ onData(chunk), onClose?() }`.
 *
 * Phase 1 injects a small inline-command handler so the networking layer is
 * genuinely exercisable today. Phase 2 injects the real RESP pipeline at the same
 * seam. Nothing in this file changes, because it never learns what a command is —
 * it only guarantees that bytes arrive in order, that a thrown error is answered
 * or the socket closed, and that resources are released exactly once.
 *
 * Emits the §76 event names so Phase 19 can forward them to the dashboard
 * verbatim: `client.connected`, `client.disconnected`.
 */
export class ConnectionManager extends EventEmitter {
  #listener;
  #registry;
  #handlerFactory;
  #config;
  #logger;
  #clock;

  /** @type {Map<number, { onData: (chunk: Buffer) => void, onClose?: () => void }>} */
  #handlers = new Map();
  /** Resolves when the last connection goes away during a drain. */
  #drainDeferred = null;
  #accepting = false;

  /**
   * @param {object} deps
   * @param {import('./tcp-listener.js').TcpListener} deps.listener
   * @param {import('./client-registry.js').ClientRegistry} deps.registry
   * @param {(ctx: { client: ClientConnection, logger: object }) => { onData: (chunk: Buffer) => void, onClose?: () => void }} deps.handlerFactory
   * @param {object} deps.config Frozen config from `@myredis/config`.
   * @param {import('@myredis/shared/logger').Logger} deps.logger
   * @param {{ now(): number, monotonic(): number }} deps.clock
   */
  constructor({ listener, registry, handlerFactory, config, logger, clock }) {
    super();
    this.#listener = listener;
    this.#registry = registry;
    this.#handlerFactory = handlerFactory;
    this.#config = config;
    this.#logger = logger.child('connections');
    this.#clock = clock;
  }

  get count() {
    return this.#registry.size;
  }

  get isAccepting() {
    return this.#accepting;
  }

  /** Begins consuming `connection` events. Call after the listener is bound. */
  start() {
    if (this.#accepting) return;
    this.#accepting = true;
    this.#listener.on('connection', this.#onConnection);
  }

  /** Detaches from the listener. Established connections are unaffected. */
  stopAccepting() {
    if (!this.#accepting) return;
    this.#accepting = false;
    this.#listener.removeListener('connection', this.#onConnection);
  }

  #onConnection = (socket) => {
    // Admission control first: a rejected peer must not allocate a client object,
    // consume a connection id, or install any listeners.
    if (this.#registry.isFull) {
      this.#rejectOverCapacity(socket);
      return;
    }

    const id = this.#registry.nextId();
    const client = new ClientConnection({
      id,
      socket,
      clock: this.#clock,
      logger: this.#logger,
      limits: this.#config.limits,
      // §21: connections start authenticated only when no password is configured.
      authenticated: !this.#config.auth.enabled,
    });

    this.#applySocketOptions(socket);
    this.#registry.add(client);

    let handler;
    try {
      handler = this.#handlerFactory({ client, logger: this.#logger });
    } catch (err) {
      this.#logger.error('failed to create protocol handler', { clientId: id, err });
      client.destroy('handler-init-failed');
      this.#registry.remove(id);
      return;
    }
    this.#handlers.set(id, handler);

    socket.on('data', (chunk) => this.#onData(client, handler, chunk));
    socket.on('drain', () => client.markDrained());
    socket.on('timeout', () => this.#onIdleTimeout(client));
    socket.on('error', (err) => this.#onSocketError(client, err));
    socket.once('close', (hadError) => this.#onClose(client, hadError));

    this.#logger.info('client connected', {
      clientId: id,
      addr: client.addr,
      connected: this.#registry.size,
    });
    this.emit('client.connected', client.info());
  };

  #applySocketOptions(socket) {
    const { tcpNoDelay, tcpKeepAliveMs, connectionTimeoutMs } = this.#config.server;

    // Without this, the OS may hold a small reply back waiting for more data to
    // coalesce — catastrophic for a request/response protocol where the reply is
    // often under 100 bytes.
    socket.setNoDelay(tcpNoDelay);

    if (tcpKeepAliveMs > 0) socket.setKeepAlive(true, tcpKeepAliveMs);

    // Node fires `timeout` on inactivity but does *not* close the socket; the
    // handler below decides the policy. 0 disables it, matching Redis.
    if (connectionTimeoutMs > 0) socket.setTimeout(connectionTimeoutMs);
  }

  #rejectOverCapacity(socket) {
    this.#registry.recordRejection();
    const error = ClientError.maxClientsReached();
    this.#logger.warn('rejected connection: max clients reached', {
      addr: `${socket.remoteAddress}:${socket.remotePort}`,
      maxClients: this.#registry.capacity,
    });
    // Tell the client why before hanging up — a silent RST is indistinguishable
    // from a network fault and sends operators hunting the wrong problem.
    socket.end(error.toWire());
  }

  /**
   * Inbound bytes. Every failure mode is contained here:
   *
   *  - A protocol desync (`fatalToConnection`) must close the socket. Once framing
   *    is lost the parser cannot know where the next command starts, so continuing
   *    would answer garbage.
   *  - An operational error is answered and the connection kept, exactly as Redis
   *    does for `WRONGTYPE` or a bad arity.
   *  - Anything else is a MyRedis bug: log it with a stack, answer a generic error,
   *    and close, because internal state may no longer be trustworthy.
   */
  #onData(client, handler, chunk) {
    client.touch(chunk.length);

    try {
      handler.onData(chunk);
    } catch (err) {
      this.#handleHandlerError(client, err);
      return;
    }

    // Backpressure: if the reply did not fit in the kernel buffer, stop reading
    // until `drain`. This pushes the slowdown back to the peer's TCP window
    // instead of letting an unbounded reply queue accumulate in server memory.
    if (!client.isWritable && !client.closing) {
      client.socket.pause();
      client.socket.once('drain', () => {
        client.markDrained();
        if (!client.closing) client.socket.resume();
      });
    }
  }

  #handleHandlerError(client, err) {
    if (err instanceof MyRedisError) {
      const fatal = err.fatalToConnection === true || err.operational === false;
      // A stack trace is only useful when the error indicates a defect. Attaching
      // one to every bad client request would bury genuine faults in noise.
      this.#logger.log(fatal ? 'warn' : 'debug', 'command handling failed', {
        clientId: client.id,
        addr: client.addr,
        code: err.code,
        detail: err.detail,
        ...(fatal ? { err } : {}),
      });
      client.writeError(err);
      if (fatal) client.close('protocol-error');
      return;
    }

    const wrapped = new InternalError('unhandled error while processing input', { cause: err });
    this.#logger.error('unhandled handler error', { clientId: client.id, err });
    client.writeError(wrapped);
    client.close('internal-error');
  }

  #onIdleTimeout(client) {
    this.#logger.info('closing idle connection', {
      clientId: client.id,
      addr: client.addr,
      idleSeconds: client.idleSeconds,
      timeoutMs: this.#config.server.connectionTimeoutMs,
    });
    client.close('idle-timeout');
  }

  #onSocketError(client, err) {
    // ECONNRESET/EPIPE are the normal way clients disappear (redis-cli exiting,
    // a killed process). Logging those at `error` would make real faults invisible.
    const expected = err.code === 'ECONNRESET' || err.code === 'EPIPE';
    this.#logger.log(expected ? 'debug' : 'warn', 'socket error', {
      clientId: client.id,
      addr: client.addr,
      code: err.code,
      err: expected ? undefined : err,
    });
    client.destroy(`socket-error:${err.code ?? 'unknown'}`);
  }

  /** Single cleanup path, guaranteed to run exactly once per connection. */
  #onClose(client, hadError) {
    const handler = this.#handlers.get(client.id);
    if (handler?.onClose) {
      try {
        handler.onClose();
      } catch (err) {
        this.#logger.error('protocol handler cleanup failed', { clientId: client.id, err });
      }
    }
    this.#handlers.delete(client.id);
    this.#registry.remove(client.id);

    // Carries the client *object*, unlike the public `client.disconnected` below,
    // which carries a serialisable snapshot. Server-side state keyed on the client —
    // watched keys, and later subscriptions and blocking waiters — has to be released
    // here or it leaks for the life of the process.
    this.emit('client.released', client);

    const info = client.info();
    this.#logger.info('client disconnected', {
      clientId: client.id,
      addr: client.addr,
      reason: client.closeReason ?? (hadError ? 'transport-error' : 'peer-closed'),
      commands: client.commandsProcessed,
      ageSeconds: client.ageSeconds,
      connected: this.#registry.size,
    });
    this.emit('client.disconnected', { ...info, reason: client.closeReason });

    // Unblocks a drain that was waiting for the last connection to go.
    if (this.#drainDeferred && this.#registry.size === 0) {
      this.#drainDeferred.resolve();
    }
  }

  /**
   * Writes the same bytes to every connection (§30 step 2).
   * Failures are ignored: a client that has already gone is not an error here.
   *
   * @param {Buffer | string} chunk
   * @returns {number} how many clients accepted the write
   */
  broadcast(chunk) {
    let delivered = 0;
    for (const client of this.#registry.values()) {
      if (client.write(chunk)) delivered += 1;
    }
    return delivered;
  }

  /**
   * Closes every connection, gracefully first (§30 step 6).
   *
   * Two-phase on purpose: `end()` lets a client read the reply it is waiting for,
   * while the deadline guarantees shutdown terminates even if a peer never reads
   * its socket. A shutdown that can hang forever is not a graceful shutdown.
   *
   * @param {{ graceMs?: number, reason?: string }} [options]
   * @returns {Promise<{ closed: number, forced: number }>}
   */
  async closeAll({ graceMs = 5000, reason = 'server-shutdown' } = {}) {
    const clients = this.#registry.toArray();
    if (clients.length === 0) return { closed: 0, forced: 0 };

    this.#drainDeferred = createDeferred();

    for (const client of clients) client.close(reason);

    if (graceMs > 0) {
      let timer;
      const deadline = new Promise((resolve) => {
        timer = setTimeout(resolve, graceMs);
        timer.unref?.();
      });
      await Promise.race([this.#drainDeferred.promise, deadline]);
      clearTimeout(timer);
    }

    const stragglers = this.#registry.toArray();
    for (const client of stragglers) {
      this.#logger.warn('forcing connection close after grace period', {
        clientId: client.id,
        addr: client.addr,
        graceMs,
      });
      client.destroy('shutdown-grace-expired');
    }

    this.#drainDeferred = null;
    return { closed: clients.length - stragglers.length, forced: stragglers.length };
  }
}
