/**
 * Drives the active expiry cycle on a timer.
 *
 * Deliberately thin, and deliberately *here* rather than in `@myredis/core`. The
 * decision logic — what is due, how much work to do, when to stop — lives in
 * `ExpirationManager` with an injected clock, so it can be tested exhaustively
 * without fake timers. This class owns only the thing that cannot be tested that
 * way: the `setInterval`.
 *
 * Two details that matter more than they look:
 *
 * **The timer is unref'd.** A ref'd interval keeps the Node event loop alive, so the
 * process would refuse to exit after a graceful shutdown closed every socket. That
 * failure mode looks like a hung server and is genuinely confusing to debug.
 *
 * **Cycles never overlap.** `runCycle` is synchronous, so an interval cannot re-enter
 * it — but a re-entrancy guard is kept anyway, because the moment persistence (Phase
 * 12) makes any part of this asynchronous, overlapping cycles would double-collect.
 *
 * ## Why poll instead of one timer per expiry
 *
 * A `setTimeout` per key is tempting and scales badly: a million keys with TTLs means
 * a million timers, and Node's timer list is not free. Worse, keys often share a
 * deadline (a batch written together), so the timers fire in a thundering herd.
 * Polling at a fixed rate — Redis' `hz`, default 10 — bounds the work per tick and
 * costs one heap comparison when nothing is due.
 */
export class ExpirationScheduler {
  #manager;
  #logger;
  #intervalMs;
  #budgetMs;
  #batchSize;

  /** @type {NodeJS.Timeout | null} */
  #timer = null;
  #running = false;

  /**
   * @param {object} deps
   * @param {import('@myredis/core').ExpirationManager} deps.manager
   * @param {import('@myredis/shared/logger').Logger} deps.logger
   * @param {number} deps.intervalMs Derived from `REDIS_HZ`.
   * @param {number} deps.budgetMs
   * @param {number} deps.batchSize
   */
  constructor({ manager, logger, intervalMs, budgetMs, batchSize }) {
    this.#manager = manager;
    this.#logger = logger.child('expiration');
    this.#intervalMs = intervalMs;
    this.#budgetMs = budgetMs;
    this.#batchSize = batchSize;
  }

  get isStarted() {
    return this.#timer !== null;
  }

  get stats() {
    return this.#manager.stats;
  }

  start() {
    if (this.#timer !== null) return;

    this.#timer = setInterval(() => this.#tick(), this.#intervalMs);
    // Must not hold the process open; see the class note.
    this.#timer.unref?.();

    this.#logger.debug('active expiry cycle started', {
      intervalMs: this.#intervalMs,
      budgetMs: this.#budgetMs,
      batchSize: this.#batchSize,
    });
  }

  stop() {
    if (this.#timer === null) return;
    clearInterval(this.#timer);
    this.#timer = null;

    if (this.#logger.isLevelEnabled('debug')) {
      this.#logger.debug('active expiry cycle stopped', this.#manager.stats);
    }
  }

  /** Runs one cycle immediately. Used by tests and by the shutdown drain. */
  tickOnce() {
    return this.#tick();
  }

  #tick() {
    if (this.#running) return undefined;
    this.#running = true;

    try {
      const result = this.#manager.runCycle({
        budgetMs: this.#budgetMs,
        batchSize: this.#batchSize,
      });

      // Only speak up when something happened; an idle cycle every 100ms would
      // drown every other log line.
      if (result.expired > 0 && this.#logger.isLevelEnabled('debug')) {
        this.#logger.debug('expired keys', {
          expired: result.expired,
          examined: result.examined,
          durationMs: Number(result.durationMs.toFixed(3)),
          budgetExhausted: result.budgetExhausted,
        });
      }
      if (result.budgetExhausted) {
        // Worth a warning: it means expiries are arriving faster than the configured
        // budget can clear them, which shows up as memory that will not come down.
        this.#logger.warn('active expiry cycle hit its time budget', {
          budgetMs: this.#budgetMs,
          expired: result.expired,
        });
      }
      return result;
    } catch (err) {
      // A throw here would become an unhandled exception inside a timer and take the
      // process down. The cycle is best-effort; lazy expiration still guarantees
      // correctness, so logging and continuing is the right failure mode.
      this.#logger.error('active expiry cycle failed', { err });
      return undefined;
    } finally {
      this.#running = false;
    }
  }
}
