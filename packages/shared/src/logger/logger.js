import { LogLevel, isValidLevel, EMITTABLE_LEVELS } from './levels.js';
import { resolveFormatter } from './formatters.js';
import { redact, serializeError } from './redact.js';

/**
 * Structured logger with zero runtime dependencies.
 *
 * Every record carries `time`, `level`, `component`, `msg` plus arbitrary
 * metadata (§58). Child loggers bind a component name and inherited fields, so a
 * connection can log with `{ clientId }` attached automatically instead of every
 * call site repeating it.
 *
 * Design constraints that shaped this class:
 *  - **Level check before object construction.** `logger.debug()` on a server
 *    running at `info` must cost a single integer comparison, not an allocation.
 *  - **Injectable sink and clock.** Tests capture output and freeze time without
 *    touching stdout or `Date.now`.
 *  - **Never throw.** A formatting failure degrades to a diagnostic line; it must
 *    not take down the database.
 */
export class Logger {
  /** @type {number} */
  #levelValue;
  /** @type {string} */
  #level;
  /** @type {(record: object) => string} */
  #format;
  /** @type {{ write(chunk: string): unknown }} */
  #destination;
  /** @type {string | undefined} */
  #component;
  /** @type {Record<string, unknown>} */
  #bindings;
  /** @type {() => number} */
  #now;

  /**
   * @param {object} [options]
   * @param {keyof typeof LogLevel} [options.level='info']
   * @param {'json'|'pretty'} [options.format='json']
   * @param {boolean} [options.color] Force colour on/off. Defaults to TTY detection.
   * @param {{ write(chunk: string): unknown }} [options.destination=process.stdout]
   * @param {string} [options.component]
   * @param {Record<string, unknown>} [options.bindings]
   * @param {() => number} [options.now=Date.now]
   */
  constructor(options = {}) {
    const {
      level = 'info',
      format = 'json',
      color,
      destination = process.stdout,
      component,
      bindings = {},
      now = Date.now,
    } = options;

    if (!isValidLevel(level)) {
      throw new TypeError(`invalid log level: ${level}`);
    }

    this.#level = level;
    this.#levelValue = LogLevel[level];
    this.#destination = destination;
    this.#component = component;
    this.#bindings = bindings;
    this.#now = now;
    this.#format = resolveFormatter(format, {
      color: color ?? Boolean(destination?.isTTY),
    });

    this.formatName = format;
    this.colorEnabled = color ?? Boolean(destination?.isTTY);
  }

  get level() {
    return this.#level;
  }

  get component() {
    return this.#component;
  }

  /**
   * Cheap guard for expensive log payloads:
   * `if (log.isLevelEnabled('debug')) log.debug('…', buildExpensiveMeta())`
   * @param {keyof typeof LogLevel} level
   */
  isLevelEnabled(level) {
    return (LogLevel[level] ?? Number.NEGATIVE_INFINITY) >= this.#levelValue;
  }

  /** Runtime level change (used by the management API in Phase 18). */
  setLevel(level) {
    if (!isValidLevel(level)) throw new TypeError(`invalid log level: ${level}`);
    this.#level = level;
    this.#levelValue = LogLevel[level];
  }

  /**
   * Derives a logger that inherits configuration and merges extra bindings.
   * @param {string} [component] Overrides the component tag.
   * @param {Record<string, unknown>} [bindings]
   * @returns {Logger}
   */
  child(component, bindings = {}) {
    const child = new Logger({
      level: this.#level,
      format: this.formatName,
      color: this.colorEnabled,
      destination: this.#destination,
      component: component ?? this.#component,
      bindings: { ...this.#bindings, ...bindings },
      now: this.#now,
    });
    return child;
  }

  /**
   * @param {keyof typeof LogLevel} level
   * @param {string} msg
   * @param {Record<string, unknown>} [meta]
   */
  log(level, msg, meta) {
    if (!this.isLevelEnabled(level)) return;
    this.#emit(level, msg, meta);
  }

  #emit(level, msg, meta) {
    let line;
    try {
      const record = {
        time: new Date(this.#now()).toISOString(),
        level,
        ...(this.#component ? { component: this.#component } : {}),
        msg: String(msg),
        ...normalizeMeta(this.#bindings, meta),
      };
      line = this.#format(record);
    } catch (formatError) {
      // Logging must never be the thing that crashes a database.
      line = JSON.stringify({
        time: new Date().toISOString(),
        level: 'error',
        component: 'logger',
        msg: 'failed to format log record',
        reason: formatError?.message ?? String(formatError),
        originalMsg: String(msg),
      });
    }

    try {
      this.#destination.write(`${line}\n`);
    } catch {
      // A closed or broken sink (EPIPE on a piped stdout) is not fatal either.
    }
  }
}

// Level shorthands are generated so a new level cannot be added to `levels.js`
// and silently lack a method.
for (const level of EMITTABLE_LEVELS) {
  Logger.prototype[level] = function levelMethod(msg, meta) {
    this.log(level, msg, meta);
  };
}

/**
 * Merges bound fields with per-call metadata and redacts secrets.
 * An `Error` passed as metadata (or under `err`) is flattened, never `{}`-stringified.
 */
function normalizeMeta(bindings, meta) {
  const hasBindings = Object.keys(bindings).length > 0;

  if (meta === undefined || meta === null) {
    return hasBindings ? redact(bindings) : {};
  }
  if (meta instanceof Error) {
    return { ...(hasBindings ? redact(bindings) : {}), err: serializeError(meta) };
  }
  if (typeof meta !== 'object') {
    return { ...(hasBindings ? redact(bindings) : {}), value: meta };
  }
  return redact({ ...bindings, ...meta });
}
