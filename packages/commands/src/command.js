import { InternalError, WrongArityError } from '@myredis/shared/errors';
import { CommandFlag, isKnownFlag } from './command-flags.js';

/**
 * @typedef {object} CommandContext
 * @property {object} client   The connection issuing the command.
 * @property {import('@myredis/core').Database} db The client's selected database.
 * @property {import('@myredis/core').Keyspace} keyspace All databases.
 * @property {object} config  Frozen server config.
 * @property {{ now(): number, monotonic(): number }} clock
 * @property {import('@myredis/protocol').RespEncoder} encoder
 * @property {CommandRegistry} registry
 * @property {object} server  Server-level facts and controls.
 */

/**
 * One command definition.
 *
 * Instances are frozen and shared across every connection — a command holds no
 * per-request state, so there is exactly one of each for the life of the process.
 */
/**
 * What a command returns when it has parked the connection instead of answering.
 *
 * A unique symbol rather than `null` or `undefined`, so that a command which simply
 * forgot to return something is still caught by the executor as a bug instead of
 * silently leaving its client hanging forever.
 *
 * Only the blocking commands produce it, and only `CommandExecutor` consumes it: it
 * turns into `null` at the executor boundary, which the connection handler reads as
 * "write nothing".
 */
export const BLOCKED = Symbol('myredis.blocked');

export class Command {
  /** @type {Set<string>} Membership test for {@link hasFlag}; `flags` stays an array for `COMMAND`. */
  #flagSet;

  constructor(spec) {
    this.name = spec.name;
    this.arity = spec.arity;
    this.syntax = spec.syntax;
    this.flags = Object.freeze([...spec.flags]);
    this.#flagSet = new Set(spec.flags);
    this.categories = Object.freeze([...spec.categories]);
    this.firstKey = spec.firstKey;
    this.lastKey = spec.lastKey;
    this.keyStep = spec.keyStep;
    this.summary = spec.summary;
    this.complexity = spec.complexity;
    this.since = spec.since;
    this.execute = spec.execute;

    this.isWrite = spec.flags.includes(CommandFlag.WRITE);
    this.isReadonly = spec.flags.includes(CommandFlag.READONLY);
    this.denyOom = spec.flags.includes(CommandFlag.DENYOOM);
    this.allowedWithoutAuth = spec.flags.includes(CommandFlag.NO_AUTH);
    this.allowedWhileLoading = spec.flags.includes(CommandFlag.LOADING);

    Object.freeze(this);
  }

  /**
   * Redis' arity convention: a positive value is exact, a negative value is a
   * minimum. `GET` is 2, `SET` is -3, `PING` is -1.
   *
   * @param {number} argc Argument count *including* the command name.
   */
  matchesArity(argc) {
    return this.arity >= 0 ? argc === this.arity : argc >= -this.arity;
  }

  /** @param {number} argc @throws {WrongArityError} */
  assertArity(argc) {
    if (!this.matchesArity(argc)) throw new WrongArityError(this.name);
  }

  /**
   * Key positions in an argument vector, using the same `firstKey`/`lastKey`/`step`
   * scheme the reference server reports.
   *
   * Unused by Phase 3's commands, and deliberately built now: `WATCH` (Phase 8)
   * needs to know which arguments are keys, and so does keyspace notification. A
   * command that declares its key positions once cannot be forgotten later.
   *
   * @param {number} argc
   * @returns {number[]} argument indices holding keys
   */
  keyPositions(argc) {
    if (this.firstKey === 0) return [];
    const last = this.lastKey < 0 ? argc + this.lastKey : this.lastKey;
    const positions = [];
    for (let i = this.firstKey; i <= last && i < argc; i += this.keyStep || 1) {
      positions.push(i);
    }
    return positions;
  }

  /** Serialisable form for `COMMAND`, the docs and the command explorer (§42). */

  /**
   * @param {string} flag One of {@link CommandFlag}.
   * @returns {boolean}
   */
  hasFlag(flag) {
    return this.#flagSet.has(flag);
  }

  describe() {
    return {
      name: this.name,
      syntax: this.syntax,
      arity: this.arity,
      flags: this.flags,
      categories: this.categories,
      firstKey: this.firstKey,
      lastKey: this.lastKey,
      keyStep: this.keyStep,
      summary: this.summary,
      complexity: this.complexity,
      since: this.since,
    };
  }
}

/**
 * Validates and normalises a command specification.
 *
 * Validation runs at module load, not at request time, so a malformed definition
 * fails the moment the process starts rather than the first time someone happens to
 * call that command.
 *
 * `summary` and `complexity` are **required**. §55 asks that every command document
 * its complexity; making it a structural requirement means it cannot be skipped,
 * and the command explorer page has the field it needs for free.
 *
 * @param {object} spec
 * @returns {Command}
 */
export function defineCommand(spec) {
  const {
    name,
    syntax,
    arity,
    flags = [],
    categories = [],
    firstKey = 0,
    lastKey = 0,
    keyStep = 0,
    summary,
    complexity,
    since = '0.1.0',
    execute,
  } = spec;

  const fail = (message) =>
    new InternalError(`invalid command definition${name ? ` for ${name}` : ''}: ${message}`);

  if (typeof name !== 'string' || name.length === 0) throw fail('name must be a non-empty string');
  if (name !== name.toUpperCase()) throw fail('name must be upper case');
  if (!Number.isInteger(arity) || arity === 0) throw fail('arity must be a non-zero integer');
  if (typeof execute !== 'function') throw fail('execute must be a function');
  if (typeof summary !== 'string' || summary.length === 0) throw fail('summary is required');
  if (typeof complexity !== 'string' || complexity.length === 0) {
    throw fail('complexity is required — every command documents its own cost');
  }
  // Derived signatures read badly (`SELECT value`, `FLUSHDB [options]`), so each
  // command spells its own out. The command explorer (§42) shows this verbatim.
  if (typeof syntax !== 'string' || syntax.length === 0) throw fail('syntax is required');

  for (const flag of flags) {
    if (!isKnownFlag(flag)) throw fail(`unknown flag '${flag}'`);
  }

  const isWrite = flags.includes(CommandFlag.WRITE);
  const isReadonly = flags.includes(CommandFlag.READONLY);
  if (isWrite && isReadonly) throw fail('cannot be both write and readonly');
  if (!isWrite && !isReadonly) {
    // The reference server leaves a few commands (SELECT, PING) with neither, but
    // MyRedis requires the classification: §27 lists read/write as part of a
    // command's definition, and the AOF (Phase 13) decides what to log from it.
    throw fail('must declare either write or readonly');
  }

  if (firstKey < 0) throw fail('firstKey must be >= 0');
  if (firstKey > 0 && keyStep < 1) throw fail('a command with keys needs keyStep >= 1');

  return new Command({
    name,
    syntax,
    arity,
    flags,
    categories,
    firstKey,
    lastKey,
    keyStep,
    summary,
    complexity,
    since,
    execute,
  });
}
