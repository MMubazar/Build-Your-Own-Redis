/**
 * `@myredis/config` — schema-driven configuration.
 *
 * Consumers call {@link loadConfig} exactly once, at process boot, and thread the
 * frozen result down through constructors. No module reads `process.env` directly;
 * that keeps every component testable with an explicit config object instead of
 * mutating global state between tests.
 */
export { loadConfig, describeConfig } from './load-config.js';
export { CONFIG_SCHEMA, SCHEMA_BY_ENV, SCHEMA_BY_PATH, KNOWN_ENV_VARS } from './schema.js';
export { coercers } from './coerce.js';
export { parseDotEnv, loadDotEnvFile } from './dotenv.js';
