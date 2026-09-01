import { MyRedisServer } from '@myredis/redis-server';
import { nullLogger } from '@myredis/shared/logger';
import { buildTestConfig } from './config.js';
import { RawClient } from './raw-client.js';

/**
 * Starts a MyRedis server on an ephemeral port for integration tests.
 *
 * `bootstrap()` is intentionally *not* used: it installs process-wide signal
 * handlers and can call `process.exit`, which would tear down the test runner.
 * Composing the server directly is what makes `MyRedisServer` free of global
 * state worth having.
 *
 * @param {object} [options]
 * @param {Record<string, unknown>} [options.overrides] Dotted config overrides.
 * @param {Function} [options.handlerFactory] Fake protocol handler, to test the
 *   networking layer without involving command parsing.
 * @param {object} [options.logger] Defaults to a silent logger.
 * @param {object} [options.clock]
 * @returns {Promise<{ server: MyRedisServer, port: number, connect: () => Promise<RawClient>, stop: () => Promise<void> }>}
 */
export async function startTestServer(options = {}) {
  const { overrides = {}, handlerFactory, logger = nullLogger, clock } = options;

  const config = buildTestConfig(overrides);
  const server = new MyRedisServer({
    config,
    logger,
    ...(clock ? { clock } : {}),
    ...(handlerFactory ? { handlerFactory } : {}),
  });

  await server.start();

  /** @type {RawClient[]} */
  const clients = [];

  return {
    server,
    config,
    get port() {
      return server.port;
    },

    /** Opens a tracked client; every one is destroyed by `stop()`. */
    async connect() {
      const client = await RawClient.connect(server.port);
      clients.push(client);
      return client;
    },

    async stop() {
      // Destroy, not close: a test that asserts on graceful shutdown does so
      // explicitly. Teardown must be unconditional so one failing test cannot
      // leave a socket open and hang the whole run.
      for (const client of clients) client.destroy();
      await server.stop('test-teardown');
    },
  };
}
