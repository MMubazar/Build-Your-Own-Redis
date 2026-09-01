import { loadConfig } from '@myredis/config';

/**
 * Builds a config for tests.
 *
 * Two choices matter here:
 *
 *  - `env: {}` — the ambient environment is *not* inherited. A developer with
 *    `REDIS_PORT=6379` exported would otherwise see tests bind the wrong port,
 *    or fail against a real Redis running locally.
 *  - `dotEnvPath: false` — the repository `.env` is not read either, for the same
 *    reason. Tests must depend only on what they state.
 *
 * Port 0 is the default so every server gets an ephemeral port and the suite can
 * run fully parallel.
 *
 * @param {Record<string, unknown>} [overrides] Dotted config paths.
 * @returns {Readonly<object>}
 */
export function buildTestConfig(overrides = {}) {
  return loadConfig({
    env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' },
    dotEnvPath: false,
    overrides: { 'server.port': 0, ...overrides },
  });
}
