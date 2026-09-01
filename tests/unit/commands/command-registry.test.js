import { describe, it, expect } from 'vitest';
import {
  CommandRegistry,
  defineCommand,
  CommandFlag,
  createDefaultRegistry,
} from '@myredis/commands';
import { InternalError, WrongArityError } from '@myredis/shared/errors';
import { SHARED } from '@myredis/protocol';

/** A minimal valid specification, to be spread and overridden per test. */
const validSpec = {
  name: 'TESTCMD',
  syntax: 'TESTCMD key',
  arity: 2,
  flags: [CommandFlag.READONLY],
  summary: 'A command that exists only in this test.',
  complexity: 'O(1)',
  execute: () => SHARED.ok,
};

describe('defineCommand validation', () => {
  it('accepts a well-formed specification', () => {
    const command = defineCommand(validSpec);
    expect(command.name).toBe('TESTCMD');
    expect(command.isReadonly).toBe(true);
    expect(command.isWrite).toBe(false);
  });

  it('freezes the command, since one instance is shared by every connection', () => {
    const command = defineCommand(validSpec);
    expect(Object.isFrozen(command)).toBe(true);
    expect(() => {
      command.arity = 9;
    }).toThrow(TypeError);
  });

  it('requires an upper-case name', () => {
    expect(() => defineCommand({ ...validSpec, name: 'get' })).toThrow(/must be upper case/);
    expect(() => defineCommand({ ...validSpec, name: '' })).toThrow(/non-empty string/);
  });

  it('requires a non-zero integer arity', () => {
    for (const arity of [0, 1.5, '2', undefined]) {
      expect(() => defineCommand({ ...validSpec, arity })).toThrow(/non-zero integer/);
    }
  });

  it('requires an execute function', () => {
    expect(() => defineCommand({ ...validSpec, execute: undefined })).toThrow(
      /execute must be a function/,
    );
  });

  it('requires a syntax string', () => {
    // Derived signatures read badly (`SELECT value`), and the command explorer
    // shows this verbatim, so each command spells its own out.
    expect(() => defineCommand({ ...validSpec, syntax: undefined })).toThrow(/syntax is required/);
  });

  it('requires a summary and a complexity', () => {
    // §55 asks that every command document its cost. Making it structural means it
    // cannot be forgotten, and the command explorer page gets the field for free.
    expect(() => defineCommand({ ...validSpec, summary: undefined })).toThrow(/summary/);
    expect(() => defineCommand({ ...validSpec, complexity: undefined })).toThrow(
      /complexity is required/,
    );
  });

  it('rejects an unknown flag', () => {
    expect(() => defineCommand({ ...validSpec, flags: ['sideways'] })).toThrow(
      /unknown flag 'sideways'/,
    );
  });

  it('requires exactly one read/write classification', () => {
    expect(() => defineCommand({ ...validSpec, flags: [] })).toThrow(/either write or readonly/);
    expect(() =>
      defineCommand({ ...validSpec, flags: [CommandFlag.READONLY, CommandFlag.WRITE] }),
    ).toThrow(/both write and readonly/);
  });

  it('requires a key step when the command has keys', () => {
    expect(() => defineCommand({ ...validSpec, firstKey: 1, keyStep: 0 })).toThrow(/keyStep >= 1/);
    expect(() => defineCommand({ ...validSpec, firstKey: -1 })).toThrow(/firstKey must be >= 0/);
  });

  it('names the offending command in the error, so boot failures are actionable', () => {
    expect(() => defineCommand({ ...validSpec, arity: 0 })).toThrow(/for TESTCMD/);
  });
});

describe('arity', () => {
  const withArity = (arity) => defineCommand({ ...validSpec, arity });

  it('treats a positive arity as exact', () => {
    const command = withArity(2);
    expect(command.matchesArity(1)).toBe(false);
    expect(command.matchesArity(2)).toBe(true);
    expect(command.matchesArity(3)).toBe(false);
  });

  it('treats a negative arity as a minimum, as Redis does', () => {
    const command = withArity(-3);
    expect(command.matchesArity(2)).toBe(false);
    expect(command.matchesArity(3)).toBe(true);
    expect(command.matchesArity(30)).toBe(true);
  });

  it('throws the reference arity message with a lower-cased name', () => {
    expect(() => withArity(2).assertArity(3)).toThrow(WrongArityError);
    expect(() => withArity(2).assertArity(3)).toThrow(
      "ERR wrong number of arguments for 'testcmd' command",
    );
  });
});

describe('key positions', () => {
  it('reports no keys when firstKey is 0', () => {
    expect(defineCommand(validSpec).keyPositions(3)).toEqual([]);
  });

  it('reports a single key', () => {
    const command = defineCommand({ ...validSpec, firstKey: 1, lastKey: 1, keyStep: 1 });
    expect(command.keyPositions(3)).toEqual([1]);
  });

  it('reports every argument as a key when lastKey is -1', () => {
    // The DEL/EXISTS shape. Phase 8's WATCH needs this to know which arguments
    // are keys without re-deriving it per command.
    const command = defineCommand({ ...validSpec, firstKey: 1, lastKey: -1, keyStep: 1 });
    expect(command.keyPositions(4)).toEqual([1, 2, 3]);
  });

  it('honours a step, for the MSET shape', () => {
    const command = defineCommand({ ...validSpec, firstKey: 1, lastKey: -1, keyStep: 2 });
    expect(command.keyPositions(5)).toEqual([1, 3]);
  });
});

describe('CommandRegistry', () => {
  it('registers and looks up by name', () => {
    const registry = new CommandRegistry();
    registry.register(validSpec);

    expect(registry.size).toBe(1);
    expect(registry.has('TESTCMD')).toBe(true);
    expect(registry.lookup('TESTCMD').name).toBe('TESTCMD');
    expect(registry.lookup('NOPE')).toBeUndefined();
  });

  it('rejects a duplicate rather than silently overwriting', () => {
    // Last-one-wins would make behaviour depend on import order.
    const registry = new CommandRegistry();
    registry.register(validSpec);
    expect(() => registry.register(validSpec)).toThrow(InternalError);
    expect(() => registry.register(validSpec)).toThrow(/already registered/);
  });

  it('registers a batch', () => {
    const registry = new CommandRegistry();
    registry.registerAll([validSpec, { ...validSpec, name: 'OTHER' }]);
    expect(registry.size).toBe(2);
  });

  it('lists names in sorted order, so output and docs are stable', () => {
    const registry = new CommandRegistry();
    registry.registerAll([
      { ...validSpec, name: 'ZED' },
      { ...validSpec, name: 'ALPHA' },
      { ...validSpec, name: 'MID' },
    ]);
    expect(registry.names()).toEqual(['ALPHA', 'MID', 'ZED']);
  });

  it('separates write commands, which the AOF will need', () => {
    const registry = new CommandRegistry();
    registry.registerAll([
      { ...validSpec, name: 'READER' },
      { ...validSpec, name: 'WRITER', flags: [CommandFlag.WRITE] },
    ]);
    expect(registry.writeCommands().map((c) => c.name)).toEqual(['WRITER']);
  });
});

describe('the default registry', () => {
  const registry = createDefaultRegistry();

  it('contains exactly the commands implemented so far', () => {
    // An explicit list rather than a count: adding or removing a command should
    // require a deliberate edit here, and the list doubles as a summary of what
    // exists. Kept in sync with docs/commands.md, which is generated.
    expect(registry.names()).toEqual([
      'APPEND',
      'AUTH',
      'BGSAVE',
      'BLPOP',
      'BRPOP',
      'DBSIZE',
      'DECR',
      'DECRBY',
      'DEL',
      'DISCARD',
      'ECHO',
      'EXEC',
      'EXISTS',
      'EXPIRE',
      'EXPIREAT',
      'FLUSHALL',
      'FLUSHDB',
      'GET',
      'GETSET',
      'HDEL',
      'HEXISTS',
      'HGET',
      'HGETALL',
      'HINCRBY',
      'HINCRBYFLOAT',
      'HKEYS',
      'HLEN',
      'HSCAN',
      'HSET',
      'HVALS',
      'INCR',
      'INCRBY',
      'INCRBYFLOAT',
      'LASTSAVE',
      'LINDEX',
      'LINSERT',
      'LLEN',
      'LPOP',
      'LPUSH',
      'LRANGE',
      'LREM',
      'LSET',
      'LTRIM',
      'MGET',
      'MSET',
      'MULTI',
      'PERSIST',
      'PEXPIRE',
      'PEXPIREAT',
      'PING',
      'PSETEX',
      'PSUBSCRIBE',
      'PTTL',
      'PUBLISH',
      'PUBSUB',
      'PUNSUBSCRIBE',
      'RPOP',
      'RPUSH',
      'SADD',
      'SAVE',
      'SCAN',
      'SCARD',
      'SDIFF',
      'SELECT',
      'SET',
      'SETEX',
      'SETNX',
      'SINTER',
      'SISMEMBER',
      'SMEMBERS',
      'SPOP',
      'SRANDMEMBER',
      'SREM',
      'SSCAN',
      'STRLEN',
      'SUBSCRIBE',
      'SUNION',
      'TTL',
      'TYPE',
      'UNSUBSCRIBE',
      'UNWATCH',
      'WATCH',
      'ZADD',
      'ZCARD',
      'ZCOUNT',
      'ZRANGE',
      'ZRANK',
      'ZREM',
      'ZREVRANGE',
      'ZREVRANK',
      'ZSCAN',
      'ZSCORE',
    ]);
    expect(registry.size).toBe(92);
  });

  it('documents a syntax, summary and complexity for every command', () => {
    for (const command of registry.all()) {
      expect(command.syntax, `${command.name} needs a syntax`).toBeTruthy();
      expect(command.syntax.startsWith(command.name)).toBe(true);
      expect(command.summary, `${command.name} needs a summary`).toBeTruthy();
      expect(command.complexity, `${command.name} needs a complexity`).toBeTruthy();
    }
  });

  it('produces a describable table for COMMAND and the docs page', () => {
    const table = registry.describe();
    expect(table).toHaveLength(registry.size);
    expect(table[0]).toHaveProperty('complexity');
    expect(() => JSON.stringify(table)).not.toThrow();
  });
});
