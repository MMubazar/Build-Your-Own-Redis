import { createIdGenerator } from '@myredis/shared/util';

/**
 * The authoritative set of live connections.
 *
 * A `Map` keyed by the monotonic client id gives O(1) add/remove/lookup, which
 * matters because `CLIENT KILL ID` and the dashboard's client drawer both address
 * connections by id, and because removal happens on every disconnect — a linear
 * scan there would degrade as concurrency rises.
 *
 * The registry owns *counting* (including the lifetime counters `INFO stats`
 * needs) but not *policy*: deciding what to tell a rejected client is the
 * connection manager's job.
 */
export class ClientRegistry {
  /** @type {Map<number, import('./client.js').ClientConnection>} */
  #clients = new Map();
  #nextId;
  #capacity;

  /** Lifetime counters. Never reset while the process lives. */
  #totalConnectionsReceived = 0;
  #totalConnectionsRejected = 0;
  #peakConnections = 0;

  /**
   * @param {{ capacity: number, startId?: number }} options
   */
  constructor({ capacity, startId = 1 }) {
    this.#capacity = capacity;
    this.#nextId = createIdGenerator(startId);
  }

  /** Number of live connections. */
  get size() {
    return this.#clients.size;
  }

  get capacity() {
    return this.#capacity;
  }

  /**
   * True when accepting another connection would exceed `maxclients`.
   * Checked *before* an id is issued, so rejected peers do not consume ids.
   */
  get isFull() {
    return this.#clients.size >= this.#capacity;
  }

  get stats() {
    return {
      connectedClients: this.#clients.size,
      peakConnections: this.#peakConnections,
      totalConnectionsReceived: this.#totalConnectionsReceived,
      totalConnectionsRejected: this.#totalConnectionsRejected,
      maxClients: this.#capacity,
    };
  }

  /** Issues the next connection id. */
  nextId() {
    return this.#nextId();
  }

  /** @param {import('./client.js').ClientConnection} client */
  add(client) {
    this.#clients.set(client.id, client);
    this.#totalConnectionsReceived += 1;
    if (this.#clients.size > this.#peakConnections) this.#peakConnections = this.#clients.size;
    return client;
  }

  recordRejection() {
    this.#totalConnectionsRejected += 1;
  }

  /** @param {number} id @returns {boolean} whether a client was removed */
  remove(id) {
    return this.#clients.delete(id);
  }

  /** @param {number} id */
  get(id) {
    return this.#clients.get(id);
  }

  /** @param {number} id */
  has(id) {
    return this.#clients.has(id);
  }

  /** Live iterator — no array is allocated, so this is safe on the hot path. */
  values() {
    return this.#clients.values();
  }

  /**
   * Snapshot array. Use this (not {@link values}) when the body may disconnect
   * clients, since mutating the map while iterating it would skip entries.
   */
  toArray() {
    return [...this.#clients.values()];
  }

  /** Serialisable list for `CLIENT LIST` and the management API (§43). */
  list() {
    return this.toArray().map((client) => client.info());
  }

  clear() {
    this.#clients.clear();
  }
}
