import { EventEmitter } from 'node:events';
import { systemClock } from '@myredis/shared/util';
import { resp2Encoder } from '@myredis/protocol';
import { Keyspace, ExpirationManager } from '@myredis/core';
import { createDefaultRegistry } from '@myredis/commands';
import { CommandExecutor } from './command/command-executor.js';
import { ExpirationScheduler } from './expiration/expiration-scheduler.js';
import { ServerLifecycle, ServerState } from './lifecycle/lifecycle.js';
import { ShutdownOrder } from './lifecycle/shutdown-manager.js';
import { RdbSnapshotter } from './persistence/rdb-snapshotter.js';
import { TcpListener } from './net/tcp-listener.js';
import { ClientRegistry } from './net/client-registry.js';
import { ConnectionManager } from './net/connection-manager.js';
import { createRespHandlerFactory } from './protocol/resp-connection-handler.js';
import { RUNTIME_INFO, MYREDIS_VERSION } from './version.js';

/**
 * Composition root for the MyRedis TCP server.
 *
 * This class wires collaborators together and sequences start/stop. It contains
 * no protocol logic, no storage and no command handling — every one of those is a
 * separate object it merely holds a reference to. That is what makes the phase
 * plan tractable: Phase 3 adds a `Database` field and passes it to the handler
 * factory; the startup sequence below does not change.
 *
 * Re-emits the §76 connection events so a single object can be handed to the
 * management API in Phase 18.
 */
export class MyRedisServer extends EventEmitter {
  #config;
  #logger;
  #lifecycle;
  #keyspace;
  #commands;
  #executor;
  #snapshotter;
  #expiration;
  #expirationScheduler;
  #registry;
  #listener;
  #connections;
  #boundAddress = null;

  /**
   * @param {object} deps
   * @param {object} deps.config Frozen config from `@myredis/config`.
   * @param {import('@myredis/shared/logger').Logger} deps.logger
   * @param {{ now(): number, monotonic(): number }} [deps.clock]
   * @param {Function} [deps.handlerFactory] Protocol handler factory. Defaults to
   *   the RESP pipeline; tests inject fakes to exercise the networking layer in
   *   isolation, and a future protocol (RESP3) enters here too.
   */
  constructor({ config, logger, clock = systemClock, handlerFactory }) {
    super();
    this.#config = config;
    this.#logger = logger.child('redis-server');

    this.#lifecycle = new ServerLifecycle({ clock });
    this.#registry = new ClientRegistry({ capacity: config.server.maxClients });

    // The storage engine. `onKeyChange` is the single hook `WATCH` and Phase 19's
    // dashboard events both consume; re-emitting here means neither has to reach into
    // the keyspace.
    //
    // `WATCH` is notified before the event is re-emitted, so any listener that reacts
    // to a key change already sees the transaction state that change caused.
    this.#keyspace = new Keyspace({
      count: config.server.databases,
      clock,
      onKeyChange: (event, key, dbIndex, detail) => {
        this.#executor.transactions.onKeyChange(event, key, dbIndex);
        // Records the key as ready; the waiters are served after the whole top-level
        // command, from the executor.
        this.#executor.blocking.onKeyChange(event, key, dbIndex);
        // Counts it, so `LASTSAVE` and `INFO` can say how much is unsaved.
        this.#snapshotter.onKeyChange();
        this.emit(event, { key, db: dbIndex, ...detail });
      },
    });

    // Active expiration. The manager is pure logic with an injected clock; the
    // scheduler owns the only timer, so core stays testable without fake timers.
    this.#expiration = new ExpirationManager({
      keyspace: this.#keyspace,
      clock,
      batchSize: config.expiration.batchSize,
      budgetMs: config.expiration.budgetMs,
    });
    this.#expirationScheduler = new ExpirationScheduler({
      manager: this.#expiration,
      logger: this.#logger,
      intervalMs: config.server.cronIntervalMs,
      budgetMs: config.expiration.budgetMs,
      batchSize: config.expiration.batchSize,
    });

    this.#commands = createDefaultRegistry();
    this.#executor = new CommandExecutor({
      registry: this.#commands,
      keyspace: this.#keyspace,
      config,
      logger: this.#logger,
      clock,
      encoder: resp2Encoder,
      serverFacts: { info: () => this.info(), lifecycle: this.#lifecycle },
    });
    this.#snapshotter = new RdbSnapshotter({
      keyspace: this.#keyspace,
      config,
      logger: this.#logger,
      clock,
    });
    this.#executor.persistence = this.#snapshotter;

    this.#listener = new TcpListener({
      host: config.server.host,
      port: config.server.port,
      backlog: config.server.backlog,
      logger: this.#logger,
    });
    this.#connections = new ConnectionManager({
      listener: this.#listener,
      registry: this.#registry,
      handlerFactory:
        handlerFactory ?? createRespHandlerFactory({ config, executor: this.#executor }),
      config,
      logger: this.#logger,
      clock,
    });

    // Releases everything keyed on the connection before anything else learns it is
    // gone: watched keys, and every channel and pattern it was subscribed to. Both are
    // leaks rather than wrong answers, so nothing a client can observe would catch it.
    this.#connections.on('client.released', (client) => {
      this.#executor.transactions.onDisconnect(client);
      this.#executor.pubsub.releaseClient(client);
      this.#executor.blocking.releaseClient(client);
    });

    this.#connections.on('client.connected', (info) => this.emit('client.connected', info));
    this.#connections.on('client.disconnected', (info) => this.emit('client.disconnected', info));
    this.#lifecycle.on('state', (event) => this.emit('server.state', event));

    // A post-bind listener error (EMFILE on accept, for instance) leaves the
    // process running but unable to serve. Surface it instead of swallowing it.
    this.#listener.on('error', (err) => {
      this.#logger.error('listener reported an error', { err });
      this.emit('server.error', err);
    });
  }

  get config() {
    return this.#config;
  }

  get lifecycle() {
    return this.#lifecycle;
  }

  get state() {
    return this.#lifecycle.state;
  }

  get clients() {
    return this.#registry;
  }

  /** The logical databases. */
  get keyspace() {
    return this.#keyspace;
  }

  /** The command table, for `COMMAND` and the docs generator. */
  get commands() {
    return this.#commands;
  }

  get executor() {
    return this.#executor;
  }

  /** Snapshots. Tests and the management API (Phase 18) read this. */
  get snapshotter() {
    return this.#snapshotter;
  }

  /** The active expiry cycle. Exposed for tests and for `INFO stats`. */
  get expiration() {
    return this.#expiration;
  }

  get connections() {
    return this.#connections;
  }

  /** `{ address, family, port }` once bound. Read this when `REDIS_PORT=0`. */
  get address() {
    return this.#boundAddress;
  }

  /** The port actually bound, which differs from the configured one when it was 0. */
  get port() {
    return this.#boundAddress?.port ?? this.#config.server.port;
  }

  /**
   * Startup sequence.
   *
   * Order is deliberate: the listener binds *before* the server is marked ready,
   * and connections are only accepted after that. Phase 14 inserts RDB/AOF replay
   * between the two, using the `RECOVERING` state so that a client connecting
   * mid-recovery is answered `-LOADING` rather than served stale emptiness (§23).
   *
   * @returns {Promise<this>}
   */
  async start() {
    this.#lifecycle.transitionTo(ServerState.STARTING);

    try {
      this.#boundAddress = await this.#listener.start();

      // Phase 14 will add:
      //   this.#lifecycle.transitionTo(ServerState.RECOVERING);
      //   await this.#recovery.run();
      // Recovery must complete before READY, hence the explicit state rather than
      // a boolean flag that a later refactor could forget to set.

      this.#connections.start();

      // Started only after the keyspace is built and before connections are served,
      // so it never runs against half-initialised state. Phase 14's recovery will
      // slot in just above this.
      if (this.#config.expiration.active) this.#expirationScheduler.start();

      this.#lifecycle.transitionTo(ServerState.READY);
    } catch (err) {
      this.#lifecycle.transitionTo(ServerState.FAILED, { reason: 'startup-failed' });
      throw err;
    }

    this.#logger.info('MyRedis is ready to accept connections', {
      version: MYREDIS_VERSION,
      addr: `${this.#boundAddress.address}:${this.#boundAddress.port}`,
      databases: this.#config.server.databases,
      maxClients: this.#config.server.maxClients,
      authEnabled: this.#config.auth.enabled,
      runId: RUNTIME_INFO.runId,
      pid: RUNTIME_INFO.pid,
    });

    return this;
  }

  /**
   * Graceful stop (§30). Safe to call from any state, and idempotent.
   *
   * @param {string} [reason]
   * @returns {Promise<void>}
   */
  async stop(reason = 'stop-requested') {
    if (this.#lifecycle.state === ServerState.STOPPED) return;

    if (this.#lifecycle.canTransitionTo(ServerState.DRAINING)) {
      this.#lifecycle.transitionTo(ServerState.DRAINING, { reason });
    }

    // 1. Stop accepting new work.
    this.#expirationScheduler.stop();
    this.#connections.stopAccepting();
    this.#listener.stopAccepting();

    // 2. Tell connected clients why they are about to be disconnected. Redis has
    //    no shutdown push message, so this is a RESP error rather than a new type:
    //    every existing client already knows how to display one.
    const notified = this.#connections.broadcast('-ERR server is shutting down\r\n');
    if (notified > 0) this.#logger.info('notified clients of shutdown', { clients: notified });

    if (this.#lifecycle.canTransitionTo(ServerState.STOPPING)) {
      this.#lifecycle.transitionTo(ServerState.STOPPING, { reason });
    }

    // 6/7. Close sockets, then the listening handle.
    const result = await this.#connections.closeAll({
      graceMs: this.#config.server.shutdownGraceMs,
      reason: 'server-shutdown',
    });
    await this.#listener.close();

    this.#lifecycle.transitionTo(ServerState.STOPPED, { reason });
    this.#logger.info('server stopped', { reason, ...result });
  }

  /**
   * Registers this server's shutdown steps with the process-level manager.
   *
   * Kept here rather than in `bootstrap.js` because the server owns the knowledge
   * of *what* must be closed; the manager only owns ordering and timeouts.
   *
   * @param {import('./lifecycle/shutdown-manager.js').ShutdownManager} manager
   */
  registerShutdownHooks(manager) {
    manager.register(
      'stop-accepting-connections',
      () => {
        // Timers stop first: leaving one running while sockets close would keep
        // mutating the keyspace during shutdown, and an unref'd timer that is never
        // cleared is still a leak across a test run.
        //
        // Blocked clients are dropped here rather than answered. There is nothing
        // honest to send them — the reply they are owed depends on a push that will
        // now never come — and the socket is about to be closed regardless.
        this.#expirationScheduler.stop();
        this.#executor.blocking.clear();
        this.#connections.stopAccepting();
        this.#listener.stopAccepting();
      },
      { order: ShutdownOrder.STOP_ACCEPTING },
    );

    manager.register(
      'notify-clients',
      () => {
        if (this.#lifecycle.canTransitionTo(ServerState.DRAINING)) {
          this.#lifecycle.transitionTo(ServerState.DRAINING, { reason: 'shutdown' });
        }
        this.#connections.broadcast('-ERR server is shutting down\r\n');
      },
      { order: ShutdownOrder.NOTIFY_CLIENTS },
    );

    manager.register(
      'close-client-sockets',
      async () => {
        if (this.#lifecycle.canTransitionTo(ServerState.STOPPING)) {
          this.#lifecycle.transitionTo(ServerState.STOPPING, { reason: 'shutdown' });
        }
        await this.#connections.closeAll({
          graceMs: this.#config.server.shutdownGraceMs,
          reason: 'server-shutdown',
        });
      },
      { order: ShutdownOrder.CLOSE_SOCKETS },
    );

    manager.register(
      'close-listener',
      async () => {
        await this.#listener.close();
        if (this.#lifecycle.canTransitionTo(ServerState.STOPPED)) {
          this.#lifecycle.transitionTo(ServerState.STOPPED, { reason: 'shutdown' });
        }
      },
      { order: ShutdownOrder.CLOSE_FILES },
    );
  }

  /**
   * Server facts for `INFO` (§26) and `GET /api/server` (§31).
   *
   * Phase 17 extends this with command counters, hit/miss ratios and latency
   * percentiles; the shape is stable from here so the dashboard can be built
   * against it without churn.
   */
  info() {
    return {
      server: {
        myredisVersion: RUNTIME_INFO.myredisVersion,
        respVersion: RUNTIME_INFO.respVersion,
        runId: RUNTIME_INFO.runId,
        nodeVersion: RUNTIME_INFO.nodeVersion,
        platform: `${RUNTIME_INFO.platform}-${RUNTIME_INFO.arch}`,
        pid: RUNTIME_INFO.pid,
        state: this.#lifecycle.state,
        ready: this.#lifecycle.isReady,
        uptimeSeconds: Math.floor(this.#lifecycle.uptimeSeconds),
        readyAt: this.#lifecycle.readyAt,
        tcpHost: this.#boundAddress?.address ?? this.#config.server.host,
        tcpPort: this.port,
        databases: this.#config.server.databases,
        authEnabled: this.#config.auth.enabled,
      },
      clients: this.#registry.stats,
      keyspace: this.#keyspace.stats(),
      commandStats: this.#executor.stats,
      // Watched (client, key) pairs across every database. A number that only ever
      // grows is the signature of a watch leak, so it is worth being visible.
      transactions: this.#executor.transactions.stats,
      pubsub: this.#executor.pubsub.stats,
      blocking: this.#executor.blocking.stats,
      persistence: this.#snapshotter.stats,
      expiration: {
        active: this.#config.expiration.active,
        running: this.#expirationScheduler.isStarted,
        cycleIntervalMs: this.#config.server.cronIntervalMs,
        budgetMs: this.#config.expiration.budgetMs,
        ...this.#expiration.stats,
      },
    };
  }

  /** Liveness/readiness payload for `GET /health` and `GET /ready` (§64). */
  health() {
    const { server, clients } = this.info();
    return {
      status: this.#lifecycle.isReady ? 'ok' : 'unavailable',
      state: server.state,
      version: server.myredisVersion,
      uptimeSeconds: server.uptimeSeconds,
      clients: clients.connectedClients,
      keys: this.#keyspace.totalKeys,
      // Populated from Phase 15/12 onwards; declared now so the contract is stable.
      memory: null,
      persistence: null,
    };
  }
}
