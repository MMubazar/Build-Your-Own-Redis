/**
 * Ordered, timeout-bounded graceful shutdown (§30).
 *
 * Shutdown order is not cosmetic — it is the difference between a clean restart
 * and data loss. Hooks run in ascending `order`, so later phases slot their work
 * into the right position without touching this file:
 *
 *   10  stop accepting new connections
 *   20  notify connected clients
 *   30  finish in-flight commands / unblock BLPOP waiters   (Phase 10)
 *   40  flush + fsync the AOF                               (Phase 13)
 *   50  write a final RDB snapshot if configured            (Phase 12)
 *   60  close client sockets
 *   70  close open files
 *   80  close management API / WebSocket servers             (Phase 18/19)
 *
 * Two properties matter most: hooks are *awaited in order* (a snapshot must not
 * race the socket close), and the whole sequence is bounded by a timer, because a
 * process that hangs forever in shutdown is what turns a rolling restart into an
 * outage.
 */
export const ShutdownOrder = Object.freeze({
  STOP_ACCEPTING: 10,
  NOTIFY_CLIENTS: 20,
  DRAIN_COMMANDS: 30,
  FLUSH_AOF: 40,
  SNAPSHOT: 50,
  CLOSE_SOCKETS: 60,
  CLOSE_FILES: 70,
  CLOSE_API: 80,
});

const DEFAULT_SIGNALS = ['SIGINT', 'SIGTERM'];

export class ShutdownManager {
  /** @type {Array<{ name: string, order: number, seq: number, run: () => unknown }>} */
  #hooks = [];
  #logger;
  #timeoutMs;
  #exit;
  #signals;
  /** @type {Promise<number> | null} */
  #inFlight = null;
  /** @type {Array<() => void>} */
  #detachers = [];
  #seq = 0;
  #forceRequested = false;

  /**
   * @param {object} deps
   * @param {import('@myredis/shared/logger').Logger} deps.logger
   * @param {number} [deps.timeoutMs=10000] Hard ceiling for the whole sequence.
   * @param {(code: number) => void} [deps.exit] Injected so tests never kill the runner.
   * @param {string[]} [deps.signals]
   */
  constructor({
    logger,
    timeoutMs = 10_000,
    exit = (code) => process.exit(code),
    signals = DEFAULT_SIGNALS,
  }) {
    this.#logger = logger.child('shutdown');
    this.#timeoutMs = timeoutMs;
    this.#exit = exit;
    this.#signals = signals;
  }

  get isShuttingDown() {
    return this.#inFlight !== null;
  }

  /**
   * @param {string} name Shown in logs; keep it short and imperative.
   * @param {() => unknown} run May be sync or async.
   * @param {{ order?: number }} [options]
   */
  register(name, run, { order = ShutdownOrder.CLOSE_SOCKETS } = {}) {
    this.#hooks.push({ name, order, seq: this.#seq++, run });
    return this;
  }

  /**
   * Attaches process listeners. Returns a detach function so tests (and nested
   * servers) do not leak listeners across runs.
   *
   * @param {NodeJS.Process} [proc=process]
   * @returns {() => void}
   */
  install(proc = process) {
    for (const signal of this.#signals) {
      const onSignal = () => {
        if (this.#inFlight) {
          // A second Ctrl-C means "stop waiting". Honour it: an operator jabbing
          // the key twice wants the process gone, not a longer grace period.
          this.#forceRequested = true;
          this.#logger.warn('second signal received, forcing immediate exit', { signal });
          this.#exit(130);
          return;
        }
        this.#logger.info('received shutdown signal', { signal });
        void this.shutdown(`signal:${signal}`);
      };
      proc.on(signal, onSignal);
      this.#detachers.push(() => proc.removeListener(signal, onSignal));
    }

    const onUncaught = (err) => {
      this.#logger.fatal('uncaught exception, shutting down', { err });
      void this.shutdown('uncaughtException', 1);
    };
    const onUnhandled = (reason) => {
      this.#logger.fatal('unhandled rejection, shutting down', {
        err: reason instanceof Error ? reason : new Error(String(reason)),
      });
      void this.shutdown('unhandledRejection', 1);
    };

    proc.on('uncaughtException', onUncaught);
    proc.on('unhandledRejection', onUnhandled);
    this.#detachers.push(() => proc.removeListener('uncaughtException', onUncaught));
    this.#detachers.push(() => proc.removeListener('unhandledRejection', onUnhandled));

    return () => this.detach();
  }

  detach() {
    for (const detach of this.#detachers) detach();
    this.#detachers = [];
  }

  /**
   * Runs every hook in order. Idempotent: concurrent callers await the same run.
   *
   * @param {string} reason
   * @param {number} [exitCode=0]
   * @returns {Promise<number>} the exit code that was (or would be) used
   */
  shutdown(reason, exitCode = 0) {
    if (this.#inFlight) return this.#inFlight;
    this.#inFlight = this.#run(reason, exitCode);
    return this.#inFlight;
  }

  async #run(reason, exitCode) {
    const startedAt = Date.now();
    this.#logger.info('shutdown started', { reason, hooks: this.#hooks.length });

    // Stable sort: equal `order` keeps registration order, which makes the
    // sequence deterministic and therefore testable.
    const ordered = [...this.#hooks].sort((a, b) => a.order - b.order || a.seq - b.seq);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      this.#logger.error('shutdown timed out, forcing exit', { timeoutMs: this.#timeoutMs });
      this.detach();
      this.#exit(1);
    }, this.#timeoutMs);
    timer.unref?.();

    let failures = 0;
    for (const hook of ordered) {
      if (timedOut || this.#forceRequested) break;
      const hookStart = Date.now();
      try {
        await hook.run();
        this.#logger.debug('shutdown hook completed', {
          hook: hook.name,
          order: hook.order,
          durationMs: Date.now() - hookStart,
        });
      } catch (err) {
        failures += 1;
        // One failing hook must not strand the remaining ones — the AOF still
        // needs flushing even if notifying clients threw.
        this.#logger.error('shutdown hook failed', { hook: hook.name, order: hook.order, err });
      }
    }

    clearTimeout(timer);

    const finalCode = failures > 0 && exitCode === 0 ? 1 : exitCode;
    this.#logger.info('shutdown complete', {
      reason,
      durationMs: Date.now() - startedAt,
      failures,
      exitCode: finalCode,
    });

    this.detach();
    if (!timedOut) this.#exit(finalCode);
    return finalCode;
  }
}
