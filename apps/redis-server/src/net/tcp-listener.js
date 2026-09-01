import net from 'node:net';
import { EventEmitter } from 'node:events';
import { MyRedisError } from '@myredis/shared/errors';

/**
 * Thin, testable wrapper around `net.Server`.
 *
 * Its only job is binding, unbinding and forwarding `connection`. It deliberately
 * knows nothing about clients, protocols or limits — that separation is what lets
 * the connection manager be unit-tested against a fake listener, and lets this
 * class be reasoned about purely as "socket plumbing".
 *
 * Emits: `connection` (net.Socket), `error` (Error), `close`.
 */
export class TcpListener extends EventEmitter {
  /** @type {net.Server | null} */
  #server = null;
  #host;
  #port;
  #backlog;
  #logger;
  #listening = false;

  /**
   * @param {object} options
   * @param {string} options.host
   * @param {number} options.port Port 0 binds an ephemeral port; read {@link address} afterwards.
   * @param {number} options.backlog
   * @param {import('@myredis/shared/logger').Logger} options.logger
   */
  constructor({ host, port, backlog, logger }) {
    super();
    this.#host = host;
    this.#port = port;
    this.#backlog = backlog;
    this.#logger = logger.child('tcp-listener');
  }

  get isListening() {
    return this.#listening;
  }

  /** `{ address, family, port }` once listening, otherwise null. */
  get address() {
    return this.#server?.address() ?? null;
  }

  /** Live socket count as tracked by Node itself. Useful as a cross-check in tests. */
  connectionCount() {
    return new Promise((resolve, reject) => {
      if (!this.#server) {
        resolve(0);
        return;
      }
      this.#server.getConnections((err, count) => (err ? reject(err) : resolve(count)));
    });
  }

  /**
   * Binds the socket.
   *
   * `pauseOnConnect: false` is intentional: MyRedis attaches its `data` handler
   * synchronously inside the `connection` event, so no inbound bytes can be
   * missed, and paused sockets would add a needless resume step per connection.
   *
   * @returns {Promise<{ address: string, port: number, family: string }>}
   */
  start() {
    if (this.#server) {
      return Promise.reject(new MyRedisError('listener already started'));
    }

    return new Promise((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: false, pauseOnConnect: false });
      this.#server = server;

      const onListenError = (err) => {
        server.removeListener('listening', onListening);
        this.#server = null;
        reject(decorateListenError(err, this.#host, this.#port));
      };

      const onListening = () => {
        server.removeListener('error', onListenError);
        this.#listening = true;

        // Runtime errors after a successful bind (e.g. EMFILE on accept) must not
        // be treated as a failed startup; they are forwarded for the server to log.
        server.on('error', (err) => {
          this.#logger.error('listener error', { err });
          this.emit('error', err);
        });
        server.on('close', () => {
          this.#listening = false;
          this.emit('close');
        });

        const addr = server.address();
        this.#logger.debug('listening', addr);
        resolve(addr);
      };

      server.once('error', onListenError);
      server.once('listening', onListening);
      server.on('connection', (socket) => this.emit('connection', socket));

      server.listen({ host: this.#host, port: this.#port, backlog: this.#backlog });
    });
  }

  /**
   * Stops accepting new connections while leaving established ones untouched
   * (§30 step 1).
   *
   * `net.Server#close()` unbinds the listening handle synchronously but only
   * invokes its callback once every connection has ended. Shutdown therefore
   * calls this first and closes sockets in a later hook, rather than waiting here
   * — otherwise a single idle client would stall the entire shutdown.
   */
  stopAccepting() {
    if (!this.#server || !this.#listening) return;
    this.#listening = false;
    this.#server.close();
    this.#logger.debug('stopped accepting new connections');
  }

  /** Resolves once the server handle is fully closed and all sockets have ended. */
  waitForClose() {
    return new Promise((resolve) => {
      const server = this.#server;
      if (!server || !server.listening) {
        // `close` may already have fired; resolve on the next tick either way.
        setImmediate(resolve);
        return;
      }
      server.close(() => resolve());
    });
  }

  /** Unbinds and forgets the handle. Safe to call more than once. */
  async close() {
    if (!this.#server) return;
    this.stopAccepting();
    this.#server.unref();
    this.#server = null;
  }
}

/**
 * Turns terse errno codes into messages an operator can act on.
 *
 * `EADDRINUSE` on port 6379 almost always means a real Redis is already running,
 * which is a confusing failure to debug from `Error: listen EADDRINUSE` alone.
 */
function decorateListenError(err, host, port) {
  const target = `${host}:${port}`;
  switch (err?.code) {
    case 'EADDRINUSE':
      return new MyRedisError(
        `cannot bind ${target}: address already in use. Another process (possibly a real Redis) holds this port. Set REDIS_PORT to a free port.`,
        { operational: false, cause: err, context: { host, port, code: err.code } },
      );
    case 'EACCES':
      return new MyRedisError(
        `cannot bind ${target}: permission denied. Ports below 1024 require elevated privileges.`,
        { operational: false, cause: err, context: { host, port, code: err.code } },
      );
    case 'EADDRNOTAVAIL':
      return new MyRedisError(
        `cannot bind ${target}: address not available on this machine. Check REDIS_HOST.`,
        { operational: false, cause: err, context: { host, port, code: err.code } },
      );
    default:
      return new MyRedisError(`cannot bind ${target}: ${err?.message ?? String(err)}`, {
        operational: false,
        cause: err,
        context: { host, port, code: err?.code },
      });
  }
}
