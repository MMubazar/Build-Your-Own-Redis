import { InternalError } from '@myredis/shared/errors';
import { defineCommand } from './command.js';

/**
 * The command table.
 *
 * §27's requirement, and the reason it matters: a growing `if (name === 'GET') …
 * else if (name === 'SET') …` chain is O(n) per request, impossible to enumerate
 * for `COMMAND` or a docs page, and offers nowhere to hang arity, flags or key
 * positions. A registry makes lookup a single `Map.get`, makes the table
 * introspectable, and means adding a command touches exactly one file plus one
 * registration line.
 *
 * Lookup is case-insensitive because Redis command names are — `ping` and `PING`
 * are the same command. Names are stored upper case and callers pass an upper-cased
 * name, which `RespCommand#name` already provides.
 */
export class CommandRegistry {
  /** @type {Map<string, import('./command.js').Command>} */
  #commands = new Map();

  get size() {
    return this.#commands.size;
  }

  /**
   * Registers one command. Rejects a duplicate rather than silently overwriting:
   * two definitions of the same name is a bug, and the last-one-wins behaviour
   * would depend on import order.
   *
   * @param {object} spec Passed to {@link defineCommand}.
   * @returns {import('./command.js').Command}
   */
  register(spec) {
    const command = defineCommand(spec);
    if (this.#commands.has(command.name)) {
      throw new InternalError(`command ${command.name} is already registered`);
    }
    this.#commands.set(command.name, command);
    return command;
  }

  /**
   * @param {Iterable<object>} specs
   * @returns {this}
   */
  registerAll(specs) {
    for (const spec of specs) this.register(spec);
    return this;
  }

  /**
   * @param {string} name Upper case.
   * @returns {import('./command.js').Command | undefined}
   */
  lookup(name) {
    return this.#commands.get(name);
  }

  /** @param {string} name */
  has(name) {
    return this.#commands.has(name);
  }

  /** Sorted command names. Sorted so output and docs are stable. */
  names() {
    return [...this.#commands.keys()].sort();
  }

  /** Every command, in name order. */
  all() {
    return this.names().map((name) => this.#commands.get(name));
  }

  /**
   * Full table for `COMMAND`, `docs/commands.md` and the command explorer (§42).
   * @returns {object[]}
   */
  describe() {
    return this.all().map((command) => command.describe());
  }

  /** Commands that modify the keyspace — the set the AOF logs (Phase 13). */
  writeCommands() {
    return this.all().filter((command) => command.isWrite);
  }
}
