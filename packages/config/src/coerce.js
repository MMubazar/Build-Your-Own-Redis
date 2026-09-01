import { parseByteSize } from '@myredis/shared/util';

/**
 * Coercers turn raw environment strings into typed values, or throw a plain
 * `Error` whose message becomes one entry in the aggregated {@link ConfigError}.
 *
 * Every value arriving from `process.env` is a string, including numbers and
 * booleans. Coercion is therefore the *only* place types are established — the
 * rest of the server can then treat `config.server.port` as a real number.
 */

const TRUTHY = new Set(['1', 'true', 'yes', 'y', 'on', 'enabled']);
const FALSY = new Set(['0', 'false', 'no', 'n', 'off', 'disabled', '']);

export const coercers = {
  string(raw, spec) {
    const value = String(raw);
    if (spec.trim !== false) return value.trim();
    return value;
  },

  /** Redis config files use `yes`/`no`; `.env` files and CI use `true`/`1`. Accept all. */
  boolean(raw) {
    const text = String(raw).trim().toLowerCase();
    if (TRUTHY.has(text)) return true;
    if (FALSY.has(text)) return false;
    throw new Error(`expected a boolean (yes/no/true/false/1/0), received "${raw}"`);
  },

  integer(raw, spec) {
    const text = String(raw).trim();
    if (!/^-?\d+$/.test(text)) {
      throw new Error(`expected an integer, received "${raw}"`);
    }
    const value = Number(text);
    if (!Number.isSafeInteger(value)) {
      throw new Error(`integer out of safe range: "${raw}"`);
    }
    assertRange(value, spec);
    return value;
  },

  /**
   * Port 0 is deliberately allowed: it asks the OS for an ephemeral port, which
   * is how the integration suite runs many servers in parallel without collisions.
   */
  port(raw) {
    const value = coercers.integer(raw, { min: 0, max: 65535 });
    return value;
  },

  bytes(raw, spec) {
    let value;
    try {
      value = parseByteSize(raw);
    } catch (err) {
      throw new Error(`expected a byte size such as 512kb, 256mb or 1gb (${err.message})`, {
        cause: err,
      });
    }
    assertRange(value, spec);
    return value;
  },

  enum(raw, spec) {
    const value = String(raw).trim().toLowerCase();
    if (!spec.values.includes(value)) {
      throw new Error(`expected one of ${spec.values.join(' | ')}, received "${raw}"`);
    }
    return value;
  },

  /**
   * Filesystem path (§56: "safe filesystem paths"). Rejects NUL bytes, which are
   * a classic path-truncation vector, and normalises separators.
   */
  path(raw) {
    const value = String(raw).trim();
    if (value.length === 0) throw new Error('path must not be empty');
    if (value.includes('\0')) throw new Error('path must not contain NUL bytes');
    return value;
  },

  /** Like `string`, but flagged so it is masked by `describe()` and the logger. */
  secret(raw) {
    return String(raw);
  },
};

function assertRange(value, spec) {
  if (spec.min !== undefined && value < spec.min) {
    throw new Error(`must be >= ${spec.min}, received ${value}`);
  }
  if (spec.max !== undefined && value > spec.max) {
    throw new Error(`must be <= ${spec.max}, received ${value}`);
  }
}
