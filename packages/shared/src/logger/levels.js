/**
 * Numeric severities. Comparing integers lets the hot path short-circuit a
 * disabled log call with one `<` instead of a string lookup — this matters when
 * the call site is inside per-command execution (§55).
 */
export const LogLevel = Object.freeze({
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: 100,
});

export const LOG_LEVEL_NAMES = Object.freeze(Object.keys(LogLevel));

/** Levels that are actually emittable (i.e. everything except the `silent` sentinel). */
export const EMITTABLE_LEVELS = Object.freeze(LOG_LEVEL_NAMES.filter((n) => n !== 'silent'));

export function isValidLevel(name) {
  return typeof name === 'string' && Object.hasOwn(LogLevel, name);
}

export function levelValue(name) {
  return LogLevel[name];
}
