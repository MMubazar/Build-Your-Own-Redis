import { CommandRegistry } from './command-registry.js';
import { connectionCommands } from './commands/connection.js';
import { authCommands } from './commands/auth.js';
import { stringCommands } from './commands/string.js';
import { listCommands } from './commands/list.js';
import { setCommands } from './commands/set.js';
import { hashCommands } from './commands/hash.js';
import { zsetCommands } from './commands/zset.js';
import { expireCommands } from './commands/expire.js';
import { scanCommands } from './commands/scan.js';
import { transactionCommands } from './commands/transaction.js';
import { pubsubCommands } from './commands/pubsub.js';
import { blockingCommands } from './commands/blocking.js';
import { genericCommands } from './commands/generic.js';
import { serverCommands } from './commands/server.js';
import { persistenceCommands } from './commands/persistence.js';

/**
 * Every command MyRedis implements, grouped the way the docs and the command
 * explorer page group them.
 *
 * A later phase adds its module here and nowhere else — that single line is the
 * whole registration surface.
 */
export const COMMAND_GROUPS = Object.freeze({
  connection: connectionCommands,
  auth: authCommands,
  string: stringCommands,
  list: listCommands,
  set: setCommands,
  hash: hashCommands,
  zset: zsetCommands,
  expire: expireCommands,
  scan: scanCommands,
  transaction: transactionCommands,
  pubsub: pubsubCommands,
  blocking: blockingCommands,
  generic: genericCommands,
  server: serverCommands,
  persistence: persistenceCommands,
});

/**
 * Builds a registry containing every implemented command.
 *
 * A fresh registry per call rather than a shared singleton: tests build registries
 * with a subset of commands, and a module-level mutable registry is the kind of
 * hidden global state §69 rules out.
 *
 * @returns {CommandRegistry}
 */
export function createDefaultRegistry() {
  const registry = new CommandRegistry();
  for (const group of Object.values(COMMAND_GROUPS)) registry.registerAll(group);
  return registry;
}
