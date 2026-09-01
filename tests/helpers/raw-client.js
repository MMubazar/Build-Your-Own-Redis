import net from 'node:net';

/**
 * A minimal raw TCP client for protocol-level assertions.
 *
 * Deliberately *not* a Redis client library. The point of these tests is to check
 * the bytes MyRedis puts on the wire; a client library would parse and normalise
 * exactly the thing under test, and would hide framing bugs — the RESP length
 * prefix could be wrong and a tolerant parser would still hand back "hello".
 *
 * Reads are assertion-driven rather than timed: {@link readUntil} resolves as soon
 * as the expected bytes arrive, so tests are fast when they pass and produce the
 * actual buffer contents when they fail.
 */
export class RawClient {
  /** @type {net.Socket} */
  #socket;
  /** @type {Buffer} */
  #buffer = Buffer.alloc(0);
  /** @type {Array<{ predicate: (text: string) => boolean, resolve: Function }>} */
  #waiters = [];
  #closed = false;
  #closeError = null;

  constructor(socket) {
    this.#socket = socket;
    socket.on('data', (chunk) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      this.#flushWaiters();
    });
    socket.on('close', () => {
      this.#closed = true;
      this.#flushWaiters();
    });
    socket.on('error', (err) => {
      // ECONNRESET is an expected outcome in tests that assert forced closes.
      this.#closeError = err;
      this.#closed = true;
      this.#flushWaiters();
    });
  }

  /**
   * @param {number} port
   * @param {string} [host]
   * @returns {Promise<RawClient>}
   */
  static connect(port, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ port, host });
      socket.once('connect', () => resolve(new RawClient(socket)));
      socket.once('error', reject);
    });
  }

  get isClosed() {
    return this.#closed;
  }

  get closeError() {
    return this.#closeError;
  }

  /** Everything received so far, decoded as latin1 so every byte round-trips. */
  get received() {
    return this.#buffer.toString('latin1');
  }

  get receivedBytes() {
    return Buffer.from(this.#buffer);
  }

  /** @param {string | Buffer} data */
  send(data) {
    this.#socket.write(data);
    return this;
  }

  /**
   * Resolves once the accumulated response satisfies `expected`.
   *
   * @param {string | ((text: string) => boolean)} expected Substring or predicate.
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<string>} everything received so far
   */
  readUntil(expected, { timeoutMs = 2000 } = {}) {
    const predicate = typeof expected === 'function' ? expected : (text) => text.includes(expected);

    if (predicate(this.received)) return Promise.resolve(this.received);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters = this.#waiters.filter((w) => w.resolve !== onSatisfied);
        reject(
          new Error(
            `timed out after ${timeoutMs}ms waiting for ${
              typeof expected === 'string' ? JSON.stringify(expected) : 'predicate'
            }. Received so far: ${JSON.stringify(this.received)}`,
          ),
        );
      }, timeoutMs);

      const onSatisfied = () => {
        clearTimeout(timer);
        resolve(this.received);
      };

      this.#waiters.push({ predicate, resolve: onSatisfied });
      this.#flushWaiters();
    });
  }

  /** Resolves once a given number of complete `\r\n`-terminated frames arrived. */
  readFrames(count, options) {
    return this.readUntil((text) => (text.match(/\r\n/g) ?? []).length >= count, options).then(
      () => this.received,
    );
  }

  /** Resolves when the server closes the connection. */
  waitForClose({ timeoutMs = 2000 } = {}) {
    if (this.#closed) return Promise.resolve(this.received);
    return this.readUntil(() => this.#closed, { timeoutMs });
  }

  clear() {
    this.#buffer = Buffer.alloc(0);
    return this;
  }

  close() {
    this.#socket.end();
    return this;
  }

  destroy() {
    this.#socket.destroy();
    return this;
  }

  #flushWaiters() {
    if (this.#waiters.length === 0) return;
    const text = this.received;
    const remaining = [];
    for (const waiter of this.#waiters) {
      // A closed connection settles every waiter: the bytes will never arrive, and
      // failing with the actual buffer beats hanging until the test timeout.
      if (waiter.predicate(text) || this.#closed) waiter.resolve();
      else remaining.push(waiter);
    }
    this.#waiters = remaining;
  }
}
