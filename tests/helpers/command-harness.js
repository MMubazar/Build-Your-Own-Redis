import { Keyspace } from '@myredis/core';
import { createDefaultRegistry } from '@myredis/commands';
import { RespCommand, resp2Encoder } from '@myredis/protocol';
import { nullLogger } from '@myredis/shared/logger';
import { ManualClock } from '@myredis/shared/util';
import { CommandExecutor } from '@myredis/redis-server';
import { buildTestConfig } from './config.js';

/**
 * Runs commands through the real executor without a socket in sight.
 *
 * Command behaviour and *transport* behaviour are separate concerns, and testing
 * them together makes both harder to pin down: a failed assertion on `SET` should
 * not require reasoning about packet boundaries. The integration suite covers the
 * wire; this harness covers semantics, and it is fast enough to be exhaustive.
 *
 * Time is a `ManualClock`, so expiry is deterministic rather than a `setTimeout`
 * race.
 */
export function createCommandHarness({ overrides = {}, startMs = 1_000_000 } = {}) {
  const config = buildTestConfig(overrides);
  const clock = new ManualClock(startMs);

  /** @type {Array<[string, string | null, number, object | undefined]>} */
  const keyEvents = [];
  /**
   * Filled in once the executor exists.
   *
   * The keyspace has to be built first — the executor needs it — but its change hook
   * has to reach the transaction manager, which lives on the executor. `server.js`
   * closes the same loop the same way.
   *
   * @type {{ transactions: import('@myredis/redis-server').TransactionManager | null }}
   */
  const wiring = { transactions: null };
  const keyspace = new Keyspace({
    count: config.server.databases,
    clock,
    onKeyChange: (event, key, db, detail) => {
      // The same wiring `server.js` does, and it has to be here too or `WATCH` sees
      // nothing: the keyspace is what knows a key changed, and the transaction manager
      // is what cares. A harness that skipped this passed every non-transaction test
      // while silently making every watch unbreakable.
      wiring.transactions?.onKeyChange(event, key, db);
      keyEvents.push([event, key, db, detail]);
    },
  });

  const registry = createDefaultRegistry();
  const executor = new CommandExecutor({
    registry,
    keyspace,
    config,
    logger: nullLogger,
    clock,
    encoder: resp2Encoder,
  });
  wiring.transactions = executor.transactions;

  /**
   * A stand-in for ClientConnection carrying only what commands actually read.
   *
   * Kept in step with `apps/redis-server/src/net/client.js` by hand, which is a real
   * hazard: Phase 7 added transaction state, this object silently satisfied
   * `client.transaction !== null`, and every command in the suite then tried to queue
   * itself into a transaction that did not exist. If a field is added there, add it
   * here.
   */
  let nextClientId = 1;
  function makeClient() {
    return {
      id: nextClientId++,
      db: 0,
      authenticated: true,
      closeAfterReply: false,
      closing: false,
      /** @type {{ queue: object[], dirty: boolean } | null} */
      transaction: null,
      /** @type {Map<number, Set<string>>} */
      watchedKeys: new Map(),
      watchBroken: false,
      /** @type {Set<string>} */
      subscriptions: new Set(),
      /** @type {Set<string>} */
      patternSubscriptions: new Set(),
      /** Mirrors the real `ClientConnection` getter: channels **or** patterns. */
      get inSubscriberMode() {
        return this.subscriptions.size > 0 || this.patternSubscriptions.size > 0;
      },
      /** Push frames the server sent unasked, in order. Pub/sub tests read this. */
      /** @type {string[]} */
      pushed: [],
      write(bytes) {
        this.pushed.push(bytes.toString('latin1'));
        return true;
      },
      close() {
        this.closing = true;
      },
    };
  }

  const client = makeClient();

  /**
   * Executes a command and returns the reply as a latin1 string, so assertions read
   * as the exact bytes on the wire.
   *
   * @param {...(string | Buffer)} args
   * @returns {string}
   */
  function runAs(target, ...args) {
    const buffers = args.map((arg) => (Buffer.isBuffer(arg) ? arg : Buffer.from(arg, 'latin1')));
    return executor.execute(target, new RespCommand(buffers)).toString('latin1');
  }

  function run(...args) {
    return runAs(client, ...args);
  }

  /** Executes a command expected to fail, returning the error's wire payload. */
  function runExpectingErrorAs(target, ...args) {
    try {
      runAs(target, ...args);
      return null;
    } catch (err) {
      return err.respMessage;
    }
  }

  function runExpectingError(...args) {
    return runExpectingErrorAs(client, ...args);
  }

  /**
   * A second (third, …) connection sharing the same executor and keyspace.
   *
   * `WATCH` cannot be tested with one client — its entire purpose is what *another*
   * connection's write does to your transaction — and spinning up a real socket for
   * that would drag the whole network stack into a semantics test.
   */
  function newClient() {
    const extra = makeClient();
    return {
      client: extra,
      run: (...args) => runAs(extra, ...args),
      runExpectingError: (...args) => runExpectingErrorAs(extra, ...args),
    };
  }

  return {
    config,
    clock,
    keyspace,
    registry,
    executor,
    client,
    keyEvents,
    run,
    runExpectingError,
    newClient,
    /** Transaction and WATCH state, for assertions about the registry itself. */
    transactions: executor.transactions,
    /** Channels, patterns and subscribers. */
    pubsub: executor.pubsub,
    /** The database the fake client currently has selected. */
    get db() {
      return keyspace.get(client.db);
    },
  };
}
