import { loadConfig } from '@myredis/config';
import { createLogger } from '@myredis/shared/logger';
import { ConfigError, MyRedisError } from '@myredis/shared/errors';
import { MyRedisServer } from './server.js';
import { ShutdownManager } from './lifecycle/shutdown-manager.js';
import { MYREDIS_VERSION, RUNTIME_INFO } from './version.js';

/**
 * Process entry point: load config, build a logger, start the server, arm signal
 * handling.
 *
 * Everything here is *composition*, not behaviour. `MyRedisServer` never reads
 * `process.env`, never touches `process.on`, and never calls `process.exit` — so
 * the integration suite can start dozens of servers in one process without any of
 * them fighting over global state.
 *
 * @param {object} [options]
 * @param {Record<string, string|undefined>} [options.env=process.env]
 * @param {Record<string, unknown>} [options.overrides] Dotted config overrides.
 * @param {boolean} [options.installSignalHandlers=true]
 * @returns {Promise<{ server: MyRedisServer, config: object, logger: object, shutdown: ShutdownManager }>}
 */
export async function bootstrap(options = {}) {
  const { env = process.env, overrides = {}, installSignalHandlers = true } = options;

  const config = loadConfig({ env, overrides });

  const logger = createLogger({
    level: config.runtime.logLevel,
    format: config.runtime.logFormat,
    destination: process.stdout,
  });

  logger.info('starting MyRedis', {
    version: MYREDIS_VERSION,
    node: RUNTIME_INFO.nodeVersion,
    env: config.runtime.env,
    pid: RUNTIME_INFO.pid,
  });

  // A mistyped variable that is silently ignored is a trap; name it at boot.
  if (config.unknownEnvVars.length > 0) {
    logger.warn('ignoring unrecognised environment variables (possible typos)', {
      vars: config.unknownEnvVars,
    });
  }

  if (logger.isLevelEnabled('debug')) {
    // `describe()` masks every `secret: true` field, so an operator can paste a
    // debug log without leaking REDIS_PASSWORD (§56).
    logger.debug('effective configuration', { config: config.describe() });
  }

  if (!config.auth.enabled) {
    logger.warn('authentication is disabled: any client that can reach the port has full access', {
      host: config.server.host,
      hint: 'set REDIS_PASSWORD to require AUTH',
    });
  }

  const server = new MyRedisServer({ config, logger });

  const shutdown = new ShutdownManager({
    logger,
    // Slightly above the socket grace period so hooks get a chance to finish
    // before the hard deadline fires.
    timeoutMs: config.server.shutdownGraceMs + 5_000,
  });
  server.registerShutdownHooks(shutdown);
  shutdown.register('flush-logs', () => flushStdout(), { order: 90 });

  if (installSignalHandlers) shutdown.install();

  try {
    await server.start();
  } catch (err) {
    logger.fatal('failed to start server', { err });
    shutdown.detach();
    throw err;
  }

  return { server, config, logger, shutdown };
}

/**
 * CLI wrapper. Turns configuration and bind failures into a readable message and
 * a non-zero exit code, instead of an unhandled rejection stack.
 */
export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`myredis ${MYREDIS_VERSION}\n`);
    return 0;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(usage());
    return 0;
  }

  try {
    await bootstrap();
    return 0;
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(
        `\nMyRedis cannot start.\n\n${err.detail}\n\nSee .env.example for the full list of settings.\n\n`,
      );
      return 78; // EX_CONFIG
    }
    if (err instanceof MyRedisError) {
      process.stderr.write(`\nMyRedis cannot start: ${err.detail}\n\n`);
      return 1;
    }
    process.stderr.write(`\nMyRedis crashed during startup:\n${err?.stack ?? String(err)}\n\n`);
    return 1;
  }
}

function usage() {
  return [
    `myredis ${MYREDIS_VERSION} — a Redis-compatible in-memory database built from scratch in JavaScript`,
    '',
    'Usage: myredis-server [options]',
    '',
    'Options:',
    '  -v, --version   print the version and exit',
    '  -h, --help      print this help and exit',
    '',
    'Configuration is environment-driven. Copy .env.example to .env, or export the',
    'variables directly. Common settings:',
    '',
    '  REDIS_HOST=127.0.0.1      interface to bind',
    '  REDIS_PORT=6379           TCP port (0 = ephemeral)',
    '  REDIS_PASSWORD=           require AUTH when non-empty',
    '  LOG_LEVEL=info            trace|debug|info|warn|error|fatal|silent',
    '  LOG_FORMAT=               json|pretty (default: pretty in development)',
    '',
  ].join('\n');
}

/**
 * Waits for stdout to drain so the final log lines are not lost when the process
 * exits — a piped stdout is asynchronous, and `process.exit` does not wait.
 */
function flushStdout() {
  return new Promise((resolve) => {
    if (process.stdout.writableLength === 0) {
      resolve();
      return;
    }
    process.stdout.write('', () => resolve());
  });
}
