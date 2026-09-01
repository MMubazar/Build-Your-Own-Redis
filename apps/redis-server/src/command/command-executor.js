import {
  UnknownCommandError,
  InternalError,
  SubscriberModeError,
  AuthenticationRequiredError,
} from '@myredis/shared/errors';
import { SHARED, isReplyValue } from '@myredis/protocol';
import { BLOCKED } from '@myredis/commands';
import { TransactionManager } from '../transactions/transaction-manager.js';
import { BlockingRegistry } from '../blocking/blocking-registry.js';
import { PubSubRegistry } from '../pubsub/pubsub-registry.js';

/**
 * Runs one command against the server, and owns every policy that applies to *all*
 * commands so no individual command has to remember it.
 *
 * The sequence, in order:
 *
 *   1. `QUIT` — intercepted before lookup, exactly as the reference server does.
 *      It is not in the command table, which is why `QUIT extra` is accepted.
 *   2. lookup → `unknown command` when absent
 *   3. arity, from the command's declared value
 *   4. authentication          (Phase 11 — see `#assertAllowed`)
 *   5. loading state           (Phase 14)
 *   6. memory ceiling          (Phase 15)
 *   7. **queue instead of run**, when the client is inside `MULTI`
 *   8. execute
 *   9. encode the reply
 *  10. record statistics       (Phase 17 extends these)
 *
 * Steps 4–6 have named insertion points rather than being scattered later: each one
 * is a check that must run for every command, and the flags they read
 * (`no-auth`, `loading`, `denyoom`) are already declared on every command.
 *
 * Step 7 sits exactly where Redis puts it, and its position is observable: steps 2–6
 * run *before* queueing, so a command with an unknown name or a wrong argument count
 * is rejected the moment it is sent rather than at `EXEC` — and poisons the
 * transaction on the way out.
 */
/**
 * The only commands a subscriber connection may run.
 *
 * `QUIT` is absent because it never reaches the command table — it is intercepted
 * before lookup, which is also why the reference lists it in the error text yet has no
 * entry for it here.
 */
const SUBSCRIBER_MODE_COMMANDS = new Set([
  'SUBSCRIBE',
  'UNSUBSCRIBE',
  'PSUBSCRIBE',
  'PUNSUBSCRIBE',
  'PING',
]);

export class CommandExecutor {
  #registry;
  #keyspace;
  #config;
  #logger;
  #clock;
  #encoder;
  #serverFacts;
  #transactions;
  #pubsub;
  #pubsubFacade;
  #blocking;
  #persistence;

  /** Aggregate counters. `INFO commandstats` (Phase 17) reads these. */
  #stats = {
    commandsProcessed: 0,
    errorsTotal: 0,
    unknownCommands: 0,
  };
  /** @type {Map<string, { calls: number, errors: number, totalNs: bigint }>} */
  #perCommand = new Map();

  /**
   * @param {object} deps
   * @param {import('@myredis/commands').CommandRegistry} deps.registry
   * @param {import('@myredis/core').Keyspace} deps.keyspace
   * @param {object} deps.config
   * @param {import('@myredis/shared/logger').Logger} deps.logger
   * @param {{ now(): number, monotonic(): number, monotonicNs(): bigint }} deps.clock
   * @param {import('@myredis/protocol').RespEncoder} deps.encoder
   * @param {object} [deps.serverFacts] Anything commands need about the server.
   */
  constructor({ registry, keyspace, config, logger, clock, encoder, serverFacts = {} }) {
    this.#registry = registry;
    this.#keyspace = keyspace;
    this.#config = config;
    this.#logger = logger.child('command');
    this.#clock = clock;
    this.#encoder = encoder;
    this.#serverFacts = serverFacts;
    this.#transactions = new TransactionManager({
      keyspace,
      // `EXEC` runs its queued commands through the same path as everything else —
      // flags, stats and all — minus the queueing decision, which would only queue
      // them again.
      runCommand: (client, command) =>
        this.#run(client, this.#registry.lookup(command.name), command),
    });
    this.#pubsub = new PubSubRegistry({
      // A push frame goes straight down the socket. `write` already owns backpressure
      // and the output-buffer limit, so a slow subscriber is that layer's problem, not
      // this one's.
      deliver: (client, bytes) => client.write(bytes),
    });

    // What commands see as `ctx.pubsub`: the registry's own surface plus the one
    // question `PING` asks, which is really about the client. Built once — the context
    // is rebuilt for every command, so this must not allocate there.
    const pubsub = this.#pubsub;
    this.#pubsubFacade = Object.freeze({
      subscribe: (client, channel) => pubsub.subscribe(client, channel),
      unsubscribe: (client, channel) => pubsub.unsubscribe(client, channel),
      psubscribe: (client, pattern) => pubsub.psubscribe(client, pattern),
      punsubscribe: (client, pattern) => pubsub.punsubscribe(client, pattern),
      publish: (channel, payload) => pubsub.publish(channel, payload),
      channels: (pattern) => pubsub.channels(pattern),
      subscriberCount: (channel) => pubsub.subscriberCount(channel),
      get patternCount() {
        return pubsub.patternCount;
      },
      isSubscriber: (client) => client.inSubscriberMode === true,
    });
    this.#blocking = new BlockingRegistry({
      keyspace,
      clock,
      deliver: (client, bytes) => client.write(bytes),
    });
  }

  /** Connections parked on a blocking command. The server wires disconnection to it. */
  get blocking() {
    return this.#blocking;
  }

  /**
   * The snapshotter. Injected after construction rather than built here, because it
   * needs the config's resolved data directory and a logger the server owns — and
   * because nothing in the request path needs it to exist until a command asks.
   */
  set persistence(snapshotter) {
    this.#persistence = snapshotter;
  }

  get persistence() {
    return this.#persistence;
  }

  /** Channels, patterns and subscribers. The server wires disconnection to it. */
  get pubsub() {
    return this.#pubsub;
  }

  /** Transaction and `WATCH` state. The server wires the keyspace hook into this. */
  get transactions() {
    return this.#transactions;
  }

  get registry() {
    return this.#registry;
  }

  get keyspace() {
    return this.#keyspace;
  }

  get stats() {
    return { ...this.#stats, commands: this.#commandStats() };
  }

  /**
   * Executes one command and returns the bytes to write back.
   *
   * Errors are **not** caught here. An operational error is answered by the caller,
   * which also decides whether the connection survives — that decision belongs to
   * the connection layer, which owns the socket.
   *
   * @param {object} client
   * @param {import('@myredis/protocol').RespCommand} command
   * @returns {Buffer}
   */
  execute(client, command) {
    // `QUIT` never reaches the command table. It closes the connection, so it has
    // to be handled where the client is, and the reference server excludes it from
    // `COMMAND INFO` for the same reason.
    if (command.name === 'QUIT') {
      // Raise the flag rather than closing here: `close()` blocks further writes,
      // so closing now would discard the `+OK` this command is returning.
      client.closeAfterReply = true;
      this.#stats.commandsProcessed += 1;
      return SHARED.ok;
    }

    let definition;
    try {
      definition = this.#registry.lookup(command.name);
      if (definition === undefined) {
        this.#stats.unknownCommands += 1;
        throw new UnknownCommandError(
          command.rawName,
          command.argv.map((arg) => arg.toString('latin1')),
        );
      }

      definition.assertArity(command.argc);
      this.#assertAllowed(client, definition);
    } catch (err) {
      // A rejected command counts as an error but **not** as a processed command, and
      // it gets no per-command entry: the reference server rejects it in
      // `processCommand`, before `call()`, so it never reaches `commandstats`.
      // Measured — two `GET` arity errors leave no `cmdstat_get` line at all.
      this.#stats.errorsTotal += 1;

      // A rejected `EXEC` is reported as `EXECABORT` carrying the reason, not as the
      // plain error every other command gets. Redis special-cases it in
      // `rejectCommandSds`, keyed on the command being `EXEC` rather than on the client
      // being inside `MULTI` — so `EXEC x` answers `EXECABORT` even with no
      // transaction open. Verified.
      if (command.name === 'EXEC') throw this.#transactions.abortForRejectedExec(client, err);

      // Redis calls `flagTransaction()` on exactly these failures — an unknown name, a
      // wrong argument count, a rejected precondition — and on nothing else. That is
      // why a typo inside `MULTI` makes `EXEC` answer `EXECABORT`, while an error from
      // a command that genuinely *ran* leaves the transaction executable.
      this.#transactions.flagDirty(client);
      throw err;
    }

    // Queued commands are not executed, timed or counted here. The reference does not
    // call them either, so they reach `INFO commandstats` once, at `EXEC`.
    if (this.#transactions.shouldQueue(client, definition)) {
      return this.#transactions.queue(client, command);
    }

    try {
      return this.#run(client, definition, command);
    } finally {
      // Blocked clients are woken **after** the top-level command, never from inside
      // the keyspace hook and never between a transaction's queued commands. Redis
      // defers to `handleClientsBlockedOnKeys()` in the same place and for the same
      // reason; the difference is visible to an `LRANGE` inside the transaction that
      // pushed. In `finally` because a command that threw may still have written
      // something before it failed.
      this.#blocking.serveReadyKeys();
    }
  }

  /**
   * Runs one command that has already cleared lookup, arity and policy.
   *
   * Split out because `EXEC` needs exactly this and none of the steps above it: its
   * queued commands were validated when they were queued, and re-entering `execute`
   * would simply queue them a second time.
   */
  #run(client, definition, command) {
    const startedAt = this.#clock.monotonicNs();
    try {
      const reply = definition.execute(this.#contextFor(client), command);

      // The connection was parked rather than answered. `null` travels out to the
      // handler, which knows to write nothing; the reply will be delivered later, on
      // its own, exactly like a pub/sub message.
      if (reply === BLOCKED) {
        this.#record(definition.name, startedAt, false);
        return null;
      }

      const encoded = this.#encodeReply(definition, reply);

      this.#record(definition.name, startedAt, false);
      return encoded;
    } catch (err) {
      this.#record(definition.name, startedAt, true);
      throw err;
    }
  }

  /**
   * Policy checks that apply to every command, driven by its flags.
   *
   * The order is the reference's, and every step of it is observable:
   *
   *   authentication → subscriber mode → loading (Phase 14) → memory (Phase 15)
   *
   * All of them sit *after* lookup and arity, which is why an unauthenticated
   * `NOSUCHCMD` answers `unknown command` and an unauthenticated `GET` with no
   * argument answers an arity error — neither reaches the auth check. Verified.
   */
  #assertAllowed(client, definition) {
    // Phase 11. The hook was written in Phase 1 and deliberately left inactive, with
    // the note that turning it on before `AUTH` existed would make a password-protected
    // server unusable rather than protected. `AUTH` exists now.
    //
    // `no-auth` is what lets `AUTH` itself through. `QUIT` needs no flag because it is
    // intercepted before the command table is consulted — and it does work
    // unauthenticated on the reference, which is the behaviour that check preserves.
    if (
      this.#config.auth.enabled &&
      client.authenticated !== true &&
      !definition.hasFlag('no-auth')
    ) {
      throw new AuthenticationRequiredError();
    }

    // Subscriber mode. Redis places this check here — after arity, before the `MULTI`
    // queueing decision — so a refused command inside a transaction is reported at
    // queue time and poisons `EXEC`, exactly like a bad argument count.
    //
    // An explicit list of five, not a flag test: `PUBLISH` and `PUBSUB` carry the
    // `pubsub` flag and are still refused. Verified.
    if (client.inSubscriberMode === true && !SUBSCRIBER_MODE_COMMANDS.has(definition.name)) {
      throw new SubscriberModeError(definition.name);
    }

    // Phase 14 — loading state:
    //   if (this.#loading && !definition.allowedWhileLoading) throw new LoadingError();
    //
    // Phase 15 — memory ceiling:
    //   if (definition.denyOom && this.#memory.isOverLimit()) throw new OutOfMemoryError();
  }

  /**
   * Builds the per-call context.
   *
   * `db` is resolved from `client.db` on **every** call, which is what makes
   * `SELECT` work: it changes the index, and the next command sees a context
   * pointing at the new database.
   *
   * @param {object} client
   * @returns {import('@myredis/commands').CommandContext}
   */
  #contextFor(client) {
    return {
      client,
      db: this.#keyspace.get(client.db),
      keyspace: this.#keyspace,
      config: this.#config,
      clock: this.#clock,
      encoder: this.#encoder,
      registry: this.#registry,
      transactions: this.#transactions,
      pubsub: this.#pubsubFacade,
      blocking: this.#blocking,
      persistence: this.#persistence,
      server: this.#serverFacts,
    };
  }

  /**
   * Accepts either a pre-encoded `Buffer` — how constant replies avoid any work —
   * or a `Reply` value tree, for structured output.
   */
  #encodeReply(definition, reply) {
    if (Buffer.isBuffer(reply)) return reply;
    if (isReplyValue(reply)) return this.#encoder.encode(reply);
    throw new InternalError(
      `command ${definition.name} returned neither a Buffer nor a reply value`,
      { context: { command: definition.name, returned: typeof reply } },
    );
  }

  #record(name, startedAt, failed) {
    this.#stats.commandsProcessed += 1;
    if (failed) this.#stats.errorsTotal += 1;

    let entry = this.#perCommand.get(name);
    if (entry === undefined) {
      entry = { calls: 0, errors: 0, totalNs: 0n };
      this.#perCommand.set(name, entry);
    }
    entry.calls += 1;
    if (failed) entry.errors += 1;
    entry.totalNs += this.#clock.monotonicNs() - startedAt;
  }

  /** Per-command call counts and mean latency, in the shape `INFO commandstats` uses. */
  #commandStats() {
    const out = {};
    for (const [name, entry] of this.#perCommand) {
      out[name] = {
        calls: entry.calls,
        errors: entry.errors,
        usecPerCall: entry.calls === 0 ? 0 : Number(entry.totalNs / BigInt(entry.calls)) / 1000,
      };
    }
    return out;
  }

  /** Emits a one-line summary at debug level. Used by the shutdown path. */
  logSummary() {
    if (!this.#logger.isLevelEnabled('debug')) return;
    this.#logger.debug('command statistics', this.stats);
  }
}
