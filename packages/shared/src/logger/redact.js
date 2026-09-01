/**
 * Keys whose values must never reach a log sink (§58: "avoid logging secrets").
 * Matched case-insensitively against the *key name*, so `REDIS_PASSWORD`,
 * `authToken` and `apiKey` are all caught.
 */
const SECRET_KEY_PATTERN = /pass|secret|token|credential|api[-_]?key|cookie|authorization/i;

export const REDACTED = '[REDACTED]';

const MAX_DEPTH = 6;

/**
 * Returns a copy of `value` with secret-looking fields masked.
 *
 * Depth-capped and cycle-safe: a logger that throws or hangs while formatting is
 * worse than no logging at all, so this never recurses without a bound.
 *
 * @param {unknown} value
 * @param {number} [depth]
 * @param {WeakSet<object>} [seen]
 * @returns {unknown}
 */
export function redact(value, depth = 0, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[Object]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redact(item, depth + 1, seen));
  }
  if (value instanceof Error) return serializeError(value);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Map) return redact(Object.fromEntries(value), depth + 1, seen);
  if (value instanceof Set) return redact([...value], depth + 1, seen);
  if (Buffer.isBuffer(value)) return `<Buffer ${value.length}B>`;

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = SECRET_KEY_PATTERN.test(key) ? REDACTED : redact(val, depth + 1, seen);
  }
  return out;
}

/**
 * Flattens an Error into a loggable object. MyRedis errors contribute their
 * `code`/`kind`/`context` via `toJSON()`, so a log line carries the same
 * classification the client saw.
 */
export function serializeError(err) {
  if (!(err instanceof Error)) return redact(err);

  const base = typeof err.toJSON === 'function' ? { ...err.toJSON() } : {};
  const out = {
    name: err.name,
    message: err.message,
    ...base,
    stack: err.stack,
  };
  if (err.cause !== undefined) out.cause = serializeError(err.cause);
  return out;
}
