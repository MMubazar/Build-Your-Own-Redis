import { resolve as resolvePath } from 'node:path';
import { ConfigError } from '@myredis/shared/errors';
import { CONFIG_SCHEMA, KNOWN_ENV_VARS } from './schema.js';
import { coercers } from './coerce.js';
import { loadDotEnvFile } from './dotenv.js';

/**
 * Builds a validated, frozen configuration object.
 *
 * Fail-fast by design: a database that boots with `maxmemory` silently coerced to
 * `NaN` will corrupt behaviour hours later, in production, far from the cause.
 * Refusing to start — and reporting *every* bad value at once, not just the first —
 * is the cheaper failure.
 *
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env=process.env]
 * @param {string | false} [options.dotEnvPath] `.env` file to layer under `env`. `false` skips it.
 * @param {Record<string, unknown>} [options.overrides] Dotted-path overrides applied last (tests, CLI flags).
 * @param {boolean} [options.warnUnknown=true] Collect unrecognised `REDIS_*` / `API_*` vars.
 * @returns {Readonly<object>}
 * @throws {ConfigError} with an aggregated list of every problem found.
 */
export function loadConfig(options = {}) {
  const { env = process.env, dotEnvPath = undefined, overrides = {}, warnUnknown = true } = options;

  // Precedence: overrides > real environment > .env file > schema default.
  const fileEnv = dotEnvPath === false ? {} : loadDotEnvFile(dotEnvPath ?? '.env');
  const source = { ...fileEnv, ...stripUndefined(env) };

  /** @type {Array<{key: string, message: string}>} */
  const issues = [];
  const config = {};

  for (const spec of CONFIG_SCHEMA) {
    const raw = source[spec.env];
    const coerce = coercers[spec.type];

    if (!coerce) {
      issues.push({ key: spec.env, message: `schema bug: unknown type "${spec.type}"` });
      continue;
    }

    // An unset variable and an empty string are different things. Unset means
    // "use the default"; empty means "the operator explicitly chose empty",
    // which is how REDIS_PASSWORD= disables auth.
    if (raw === undefined) {
      setPath(config, spec.path, spec.default);
      continue;
    }

    // `allowEmpty` is for settings where empty is a *choice* rather than an omission.
    // `REDIS_SAVE=` is how Redis' `--save ''` turns automatic snapshots off, and
    // without this it would silently fall back to the defaults instead.
    if (
      raw === '' &&
      spec.default !== '' &&
      spec.allowEmpty !== true &&
      spec.type !== 'secret' &&
      spec.type !== 'enum'
    ) {
      setPath(config, spec.path, spec.default);
      continue;
    }

    try {
      setPath(config, spec.path, coerce(raw, spec));
    } catch (err) {
      issues.push({ key: spec.env, message: err.message });
    }
  }

  applyOverrides(config, overrides, issues);
  const unknownEnvVars = warnUnknown ? findUnknownEnvVars(source) : [];

  if (issues.length > 0) throw new ConfigError(issues);

  deriveComputedValues(config, issues);
  crossValidate(config, issues);
  if (issues.length > 0) throw new ConfigError(issues);

  Object.defineProperty(config, 'unknownEnvVars', {
    value: Object.freeze(unknownEnvVars),
    enumerable: false,
  });
  attachHelpers(config);

  return deepFreeze(config);
}

/**
 * Values that are *computed* rather than configured. Kept separate from the
 * schema so there is exactly one place that answers "is auth on?" — otherwise
 * every call site reinvents `config.auth.password !== ''` and one of them gets
 * the empty-string check wrong.
 */
function deriveComputedValues(config, issues) {
  config.auth.enabled = config.auth.password.length > 0;

  config.runtime.isProduction = config.runtime.env === 'production';
  config.runtime.isTest = config.runtime.env === 'test';
  config.runtime.isDevelopment = config.runtime.env === 'development';

  // Humans read logs locally; machines read them everywhere else.
  if (config.runtime.logFormat === '') {
    config.runtime.logFormat = config.runtime.isDevelopment ? 'pretty' : 'json';
  }

  // Milliseconds between background cycles. Derived rather than configured so `hz`
  // stays the single knob, as it is in Redis.
  config.server.cronIntervalMs = Math.max(1, Math.round(1000 / config.server.hz));

  // The expiry budget is a fraction of the interval, exactly as Redis computes it
  // from `hz`. Deriving it means `REDIS_HZ=100` needs no second adjustment, and the
  // two values cannot be configured into contradiction.
  // `save 3600 1 300 100` means "after 3600s if 1 key changed, or after 300s if 100
  // did". Parsed once, here, so nothing downstream has to re-split a string — and so a
  // malformed value fails at boot rather than the first time the cron looks at it.
  config.persistence.savePointsParsed = parseSavePoints(config.persistence.savePoints, issues);

  config.expiration.budgetMs = Math.max(
    1,
    (config.server.cronIntervalMs * config.expiration.cyclePercent) / 100,
  );

  // Resolve the data directory once, at boot, so no later code path can be
  // tricked into writing an RDB/AOF outside it via a relative path (§56).
  config.persistence.dataDirResolved = resolvePath(process.cwd(), config.persistence.dataDir);
}

/**
 * Rules that involve more than one setting, and therefore cannot live in the
 * per-field schema.
 */
function crossValidate(config, issues) {
  if (config.runtime.isProduction && !config.auth.enabled && config.server.host !== '127.0.0.1') {
    issues.push({
      key: 'REDIS_PASSWORD',
      message: `refusing to start in production bound to ${config.server.host} without a password. Set REDIS_PASSWORD, or bind to 127.0.0.1.`,
    });
  }

  if (config.memory.maxMemory === 0 && config.memory.maxMemoryPolicy !== 'noeviction') {
    issues.push({
      key: 'REDIS_MAX_MEMORY_POLICY',
      message: `policy "${config.memory.maxMemoryPolicy}" has no effect while REDIS_MAX_MEMORY is 0 (unlimited). Set a memory ceiling or use noeviction.`,
    });
  }

  if (config.api.port !== 0 && config.api.port === config.server.port) {
    issues.push({
      key: 'API_PORT',
      message: `must differ from REDIS_PORT (${config.server.port}); the management API and the Redis TCP server are separate listeners.`,
    });
  }

  if (config.limits.maxInlineRequestBytes > config.limits.maxBulkBytes) {
    issues.push({
      key: 'REDIS_MAX_INLINE_REQUEST',
      message: 'must not exceed REDIS_MAX_BULK_BYTES.',
    });
  }
}

/** Adds non-enumerable helpers so they never leak into JSON dumps. */
function attachHelpers(config) {
  Object.defineProperty(config, 'get', {
    value: (path) => getPath(config, path),
    enumerable: false,
  });

  Object.defineProperty(config, 'describe', {
    value: () => describeConfig(config),
    enumerable: false,
  });
}

/**
 * Log/API-safe view of the configuration: every `secret: true` field is replaced
 * with a presence marker. This is what the boot banner and `GET /api/server`
 * print, so a password can never be leaked by an operator pasting a log (§56).
 *
 * @returns {object}
 */
export function describeConfig(config) {
  const clone = structuredCloneish(config);
  for (const spec of CONFIG_SCHEMA) {
    if (!spec.secret) continue;
    const current = getPath(clone, spec.path);
    setPath(clone, spec.path, current ? '[SET]' : '[UNSET]');
  }
  return clone;
}

// ── path helpers ─────────────────────────────────────────────────────────────

function setPath(target, path, value) {
  const parts = path.split('.');
  let node = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (typeof node[key] !== 'object' || node[key] === null) node[key] = {};
    node = node[key];
  }
  node[parts.at(-1)] = value;
}

function getPath(target, path) {
  return path.split('.').reduce((node, key) => (node == null ? undefined : node[key]), target);
}

function applyOverrides(config, overrides, issues) {
  for (const [path, value] of Object.entries(overrides)) {
    if (getPath(config, path) === undefined && !path.includes('.')) {
      issues.push({ key: path, message: 'unknown config path in overrides' });
      continue;
    }
    setPath(config, path, value);
  }
}

function stripUndefined(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Surfaces likely typos (`REDIS_PORTT`, `API_PROT`) instead of letting them be
 * ignored in silence — a mistyped variable that "works" until it doesn't is one
 * of the classic operator traps.
 */
function findUnknownEnvVars(source) {
  const known = new Set(KNOWN_ENV_VARS);
  return Object.keys(source)
    .filter((key) => /^(REDIS|MYREDIS|API)_/.test(key) && !known.has(key))
    .sort();
}

function structuredCloneish(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

/**
 * Parses Redis' `save` directive: pairs of "seconds changes".
 *
 * An empty string disables automatic snapshots entirely, which is what
 * `--save ''` means on the command line and what the reference server used for every
 * differential run in this project.
 *
 * @param {string} text
 * @returns {Array<{ seconds: number, changes: number }>}
 */
function parseSavePoints(text, issues) {
  const parts = text
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (parts.length === 0) return [];

  if (parts.length % 2 !== 0) {
    issues.push({
      key: 'REDIS_SAVE',
      message: `needs pairs of "seconds changes"; got ${parts.length} value(s): ${text}`,
    });
    return [];
  }

  const points = [];
  for (let i = 0; i < parts.length; i += 2) {
    const seconds = Number(parts[i]);
    const changes = Number(parts[i + 1]);
    if (!Number.isInteger(seconds) || seconds <= 0 || !Number.isInteger(changes) || changes <= 0) {
      issues.push({
        key: 'REDIS_SAVE',
        message: `expects positive integers; got "${parts[i]} ${parts[i + 1]}"`,
      });
      return [];
    }
    points.push({ seconds, changes });
  }
  return points;
}
