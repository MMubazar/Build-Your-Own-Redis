import { Logger } from './logger.js';
import { LogLevel, LOG_LEVEL_NAMES, EMITTABLE_LEVELS, isValidLevel } from './levels.js';
import { jsonFormatter, prettyFormatter, resolveFormatter } from './formatters.js';
import { redact, serializeError, REDACTED } from './redact.js';

/**
 * @param {object} [options] See {@link Logger}.
 * @returns {Logger}
 */
export function createLogger(options = {}) {
  return new Logger(options);
}

/**
 * A sink that keeps records in memory. Used by tests and, later, by the
 * management API's in-dashboard log tail.
 */
export class MemoryDestination {
  constructor() {
    /** @type {string[]} */
    this.lines = [];
  }

  write(chunk) {
    this.lines.push(String(chunk).replace(/\n$/, ''));
    return true;
  }

  /** Parses captured lines as JSON records. Only valid for the `json` formatter. */
  records() {
    return this.lines.map((line) => JSON.parse(line));
  }

  clear() {
    this.lines.length = 0;
  }
}

/** Discards everything. Keeps unit tests silent without special-casing call sites. */
export const nullLogger = new Logger({ level: 'silent', destination: { write: () => true } });

export {
  Logger,
  LogLevel,
  LOG_LEVEL_NAMES,
  EMITTABLE_LEVELS,
  isValidLevel,
  jsonFormatter,
  prettyFormatter,
  resolveFormatter,
  redact,
  serializeError,
  REDACTED,
};
