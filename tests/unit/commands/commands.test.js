import { describe, it, expect, beforeEach } from 'vitest';
import { createCommandHarness } from '../../helpers/command-harness.js';
import { RedisValue, RedisType } from '@myredis/core';

/** A non-string value, for the WRONGTYPE paths. Lists proper arrive in Phase 4. */
const listValue = () => new RedisValue(RedisType.LIST, ['a'], 0);

/**
 * Every expected reply below is the exact byte string a client receives, and every
 * one was checked against a live reference Redis. Asserting on wire bytes rather
 * than on a parsed value is deliberate: it is the only way a wrong length prefix or
 * a nil-versus-empty mix-up shows up as a failure.
 */

/** @type {ReturnType<typeof createCommandHarness>} */
let h;

beforeEach(() => {
  h = createCommandHarness();
});

describe('SET', () => {
  it('stores a value and answers +OK', () => {
    expect(h.run('SET', 'k', 'v')).toBe('+OK\r\n');
    expect(h.run('GET', 'k')).toBe('$1\r\nv\r\n');
  });

  it('overwrites an existing value', () => {
    h.run('SET', 'k', 'a');
    expect(h.run('SET', 'k', 'b')).toBe('+OK\r\n');
    expect(h.run('GET', 'k')).toBe('$1\r\nb\r\n');
  });

  it('stores an empty value', () => {
    expect(h.run('SET', 'k', '')).toBe('+OK\r\n');
    expect(h.run('GET', 'k')).toBe('$0\r\n\r\n');
  });

  it('is binary safe', () => {
    const value = Buffer.from([0x00, 0xff, 0x0d, 0x0a]);
    h.run('SET', 'k', value);
    // Built from bytes: CR and LF inside the value are data, and the length
    // prefix is what delimits it.
    const expected = Buffer.concat([
      Buffer.from('$4\r\n', 'latin1'),
      value,
      Buffer.from('\r\n', 'latin1'),
    ]).toString('latin1');
    expect(h.run('GET', 'k')).toBe(expected);
  });

  it('counts bytes, not characters, in the reply length', () => {
    h.run('SET', 'k', Buffer.from('héllo', 'utf8'));
    // 5 characters, 6 bytes. `$5` here would desynchronise the connection.
    expect(h.run('GET', 'k').startsWith('$6\r\n')).toBe(true);
  });

  it('replaces a value of another type without complaint', () => {
    // Verified on the reference server: `SET mylist v` answers +OK rather than
    // WRONGTYPE, even though the intuitive expectation is the opposite.
    h.db.engine.set('mylist', listValue());
    expect(h.run('SET', 'mylist', 'v')).toBe('+OK\r\n');
    expect(h.run('GET', 'mylist')).toBe('$1\r\nv\r\n');
  });

  it('rejects too few arguments', () => {
    expect(h.runExpectingError('SET', 'k')).toBe("ERR wrong number of arguments for 'set' command");
  });

  it('accepts NX, XX, EX, PX and KEEPTTL, and rejects anything else', () => {
    expect(h.run('SET', 'k', 'v', 'EX', '10')).toBe('+OK\r\n');
    expect(h.runExpectingError('SET', 'k', 'v', 'BOGUS')).toBe('ERR syntax error');
    expect(h.runExpectingError('SET', 'k', 'v', 'NX', 'XX')).toBe('ERR syntax error');
    expect(h.runExpectingError('SET', 'k', 'v', 'EX')).toBe('ERR syntax error');
    expect(h.runExpectingError('SET', 'k', 'v', 'EX', '10', 'PX', '10')).toBe('ERR syntax error');
  });

  it('refuses a zero or negative expiry with the reference wording', () => {
    // No quotes and no trailing "command": `ERR invalid expire time in set`.
    for (const bad of [
      ['EX', '0'],
      ['PX', '0'],
      ['EX', '-1'],
    ]) {
      expect(h.runExpectingError('SET', 'k', 'v', ...bad)).toBe('ERR invalid expire time in set');
    }
    expect(h.runExpectingError('SET', 'k', 'v', 'EX', 'abc')).toBe(
      'ERR value is not an integer or out of range',
    );
  });

  it('answers a null bulk when NX or XX is not satisfied', () => {
    expect(h.run('SET', 'k', 'first', 'NX')).toBe('+OK\r\n');
    // Not an error and not +OK — a nil.
    expect(h.run('SET', 'k', 'second', 'NX')).toBe('$-1\r\n');
    expect(h.run('GET', 'k')).toBe('$5\r\nfirst\r\n');
    expect(h.run('SET', 'absent', 'v', 'XX')).toBe('$-1\r\n');
  });

  it('sets an expiry that hides the key once it passes', () => {
    h.run('SET', 'k', 'v', 'EX', '10');
    h.clock.advance(9_999);
    expect(h.run('GET', 'k')).toBe('$1\r\nv\r\n');

    h.clock.advance(1);
    expect(h.run('GET', 'k')).toBe('$-1\r\n');
  });

  it('clears the expiry on a plain SET but keeps it with KEEPTTL', () => {
    h.run('SET', 'a', 'v', 'EX', '10');
    h.run('SET', 'a', 'v2');
    h.clock.advance(20_000);
    expect(h.run('GET', 'a')).toBe('$2\r\nv2\r\n');

    h.run('SET', 'b', 'v', 'EX', '10');
    h.run('SET', 'b', 'v2', 'KEEPTTL');
    h.clock.advance(20_000);
    expect(h.run('GET', 'b')).toBe('$-1\r\n');
  });
});

describe('GET', () => {
  it('answers a null bulk for a missing key', () => {
    expect(h.run('GET', 'nope')).toBe('$-1\r\n');
  });

  it('distinguishes a missing key from an empty value', () => {
    h.run('SET', 'empty', '');
    expect(h.run('GET', 'empty')).toBe('$0\r\n\r\n');
    expect(h.run('GET', 'missing')).toBe('$-1\r\n');
  });

  it('raises WRONGTYPE on a non-string key', () => {
    h.db.engine.set('mylist', listValue());
    expect(h.runExpectingError('GET', 'mylist')).toBe(
      'WRONGTYPE Operation against a key holding the wrong kind of value',
    );
  });

  it('has exact arity 2', () => {
    expect(h.runExpectingError('GET')).toBe("ERR wrong number of arguments for 'get' command");
    expect(h.runExpectingError('GET', 'a', 'b')).toBe(
      "ERR wrong number of arguments for 'get' command",
    );
  });

  it('hides a key whose expiry has passed', () => {
    h.run('SET', 'k', 'v');
    h.db.expireAt(Buffer.from('k'), h.clock.now() + 1000);

    h.clock.advance(999);
    expect(h.run('GET', 'k')).toBe('$1\r\nv\r\n');

    h.clock.advance(1);
    expect(h.run('GET', 'k')).toBe('$-1\r\n');
  });
});

describe('DEL', () => {
  it('returns how many keys were removed', () => {
    h.run('SET', 'a', '1');
    h.run('SET', 'b', '2');

    expect(h.run('DEL', 'a', 'b', 'missing')).toBe(':2\r\n');
    expect(h.run('DBSIZE')).toBe(':0\r\n');
  });

  it('returns zero for a key that never existed', () => {
    expect(h.run('DEL', 'nope')).toBe(':0\r\n');
  });

  it('deletes a key of any type', () => {
    h.db.engine.set('mylist', listValue());
    expect(h.run('DEL', 'mylist')).toBe(':1\r\n');
  });

  it('needs at least one key', () => {
    expect(h.runExpectingError('DEL')).toBe("ERR wrong number of arguments for 'del' command");
  });

  it('counts a duplicated key only once, because the second delete finds nothing', () => {
    h.run('SET', 'a', '1');
    expect(h.run('DEL', 'a', 'a')).toBe(':1\r\n');
  });
});

describe('EXISTS', () => {
  beforeEach(() => {
    h.run('SET', 'x', '1');
    h.run('SET', 'y', '2');
  });

  it('counts existing keys', () => {
    expect(h.run('EXISTS', 'x')).toBe(':1\r\n');
    expect(h.run('EXISTS', 'x', 'y')).toBe(':2\r\n');
    expect(h.run('EXISTS', 'nope')).toBe(':0\r\n');
  });

  it('counts duplicates separately', () => {
    // `EXISTS x x x` answers 3 on the reference server. The intuitive reading —
    // "how many of these distinct keys exist" — is wrong.
    expect(h.run('EXISTS', 'x', 'x', 'x')).toBe(':3\r\n');
  });

  it('mixes present and absent keys', () => {
    expect(h.run('EXISTS', 'x', 'nope', 'y', 'nope')).toBe(':2\r\n');
  });

  it('needs at least one key', () => {
    expect(h.runExpectingError('EXISTS')).toBe(
      "ERR wrong number of arguments for 'exists' command",
    );
  });
});

describe('SELECT', () => {
  it('switches the connection to another database', () => {
    h.run('SET', 'k', 'in-zero');
    expect(h.run('SELECT', '3')).toBe('+OK\r\n');

    // The key is not visible from database 3.
    expect(h.run('GET', 'k')).toBe('$-1\r\n');

    h.run('SET', 'k', 'in-three');
    h.run('SELECT', '0');
    expect(h.run('GET', 'k')).toBe('$7\r\nin-zero\r\n');
  });

  it('accepts the highest configured index', () => {
    expect(h.run('SELECT', '15')).toBe('+OK\r\n');
  });

  it('rejects an index past the configured count', () => {
    expect(h.runExpectingError('SELECT', '16')).toBe('ERR DB index is out of range');
    expect(h.runExpectingError('SELECT', '-1')).toBe('ERR DB index is out of range');
  });

  it('rejects a non-numeric index with its own message', () => {
    // Three plausible errors and only one is right: the reference server answers
    // `ERR invalid DB index`, not `value is not an integer or out of range`.
    expect(h.runExpectingError('SELECT', 'abc')).toBe('ERR invalid DB index');
    expect(h.runExpectingError('SELECT', '1.5')).toBe('ERR invalid DB index');
    expect(h.runExpectingError('SELECT', '')).toBe('ERR invalid DB index');
  });

  it('leaves the selection unchanged when it fails', () => {
    h.run('SELECT', '4');
    h.runExpectingError('SELECT', '99');
    expect(h.client.db).toBe(4);
  });

  it('has exact arity 2', () => {
    expect(h.runExpectingError('SELECT', '1', '2')).toBe(
      "ERR wrong number of arguments for 'select' command",
    );
  });

  it('honours a smaller configured database count', () => {
    const small = createCommandHarness({ overrides: { 'server.databases': 2 } });
    expect(small.run('SELECT', '1')).toBe('+OK\r\n');
    expect(small.runExpectingError('SELECT', '2')).toBe('ERR DB index is out of range');
  });
});

describe('DBSIZE', () => {
  it('counts keys in the selected database only', () => {
    h.run('SET', 'a', '1');
    h.run('SET', 'b', '2');
    expect(h.run('DBSIZE')).toBe(':2\r\n');

    h.run('SELECT', '5');
    expect(h.run('DBSIZE')).toBe(':0\r\n');
  });

  it('still counts a key that has logically expired but not been collected', () => {
    // Matches Redis, whose dbsizeCommand is a plain dictSize(). DBSIZE reporting 1
    // while GET answers nil is correct behaviour.
    h.run('SET', 'k', 'v');
    h.db.expireAt(Buffer.from('k'), h.clock.now() + 10);
    h.clock.advance(50);

    expect(h.run('DBSIZE')).toBe(':1\r\n');
    expect(h.run('GET', 'k')).toBe('$-1\r\n');
    expect(h.run('DBSIZE')).toBe(':0\r\n');
  });

  it('has exact arity 1', () => {
    expect(h.runExpectingError('DBSIZE', 'x')).toBe(
      "ERR wrong number of arguments for 'dbsize' command",
    );
  });
});

describe('FLUSHDB', () => {
  it('empties the selected database only', () => {
    h.run('SET', 'a', '1');
    h.run('SELECT', '2');
    h.run('SET', 'b', '2');

    expect(h.run('FLUSHDB')).toBe('+OK\r\n');
    expect(h.run('DBSIZE')).toBe(':0\r\n');

    h.run('SELECT', '0');
    expect(h.run('DBSIZE')).toBe(':1\r\n');
  });

  it('accepts ASYNC', () => {
    expect(h.run('FLUSHDB', 'ASYNC')).toBe('+OK\r\n');
    expect(h.run('FLUSHDB', 'async')).toBe('+OK\r\n');
  });

  it('rejects SYNC, which the reference server did not accept until 6.2', () => {
    // Accepting it would be a silent incompatibility in the other direction.
    expect(h.runExpectingError('FLUSHDB', 'SYNC')).toBe('ERR syntax error');
  });

  it('rejects any other argument', () => {
    expect(h.runExpectingError('FLUSHDB', 'BOGUS')).toBe('ERR syntax error');
    expect(h.runExpectingError('FLUSHDB', 'ASYNC', 'ASYNC')).toBe('ERR syntax error');
  });
});

describe('FLUSHALL', () => {
  it('empties every database', () => {
    h.run('SET', 'a', '1');
    h.run('SELECT', '7');
    h.run('SET', 'b', '2');

    expect(h.run('FLUSHALL')).toBe('+OK\r\n');
    expect(h.keyspace.totalKeys).toBe(0);
  });

  it('accepts ASYNC and rejects SYNC', () => {
    expect(h.run('FLUSHALL', 'ASYNC')).toBe('+OK\r\n');
    expect(h.runExpectingError('FLUSHALL', 'SYNC')).toBe('ERR syntax error');
  });
});

describe('PING and ECHO', () => {
  it('answers PING', () => {
    expect(h.run('PING')).toBe('+PONG\r\n');
  });

  it('echoes a PING message as a bulk string', () => {
    expect(h.run('PING', 'hello')).toBe('$5\r\nhello\r\n');
  });

  it('rejects PING with more than one argument', () => {
    // Declared arity is -1, matching the reference server, so the check lives in
    // the command body.
    expect(h.runExpectingError('PING', 'a', 'b')).toBe(
      "ERR wrong number of arguments for 'ping' command",
    );
  });

  it('answers ECHO', () => {
    expect(h.run('ECHO', 'hello world')).toBe('$11\r\nhello world\r\n');
  });

  it('has exact arity 2 for ECHO', () => {
    expect(h.runExpectingError('ECHO')).toBe("ERR wrong number of arguments for 'echo' command");
    expect(h.runExpectingError('ECHO', 'a', 'b')).toBe(
      "ERR wrong number of arguments for 'echo' command",
    );
  });
});

describe('QUIT', () => {
  it('answers +OK and asks the connection layer to close after the reply', () => {
    expect(h.run('QUIT')).toBe('+OK\r\n');

    // The command must not close the socket itself: `close()` blocks writes, so
    // doing so would discard this very reply.
    expect(h.client.closeAfterReply).toBe(true);
    expect(h.client.closing).toBe(false);
  });

  it('ignores extra arguments, as the reference server does', () => {
    expect(h.run('QUIT', 'extra')).toBe('+OK\r\n');
  });

  it('is absent from the command table, matching COMMAND INFO', () => {
    expect(h.registry.has('QUIT')).toBe(false);
  });
});

describe('unknown commands', () => {
  it('reports the client spelling with backticks', () => {
    expect(h.runExpectingError('NoSuchCmd', 'a', 'b')).toBe(
      'ERR unknown command `NoSuchCmd`, with args beginning with: `a`, `b`, ',
    );
  });

  it('reports an empty command name', () => {
    expect(h.runExpectingError('', 'x')).toBe(
      'ERR unknown command ``, with args beginning with: `x`, ',
    );
  });
});

describe('keyspace events', () => {
  it('emits created, updated, deleted and the aggregate flush', () => {
    h.run('SET', 'k', 'a');
    h.run('SET', 'k', 'b');
    h.run('DEL', 'k');
    h.run('SET', 'x', '1');
    h.run('FLUSHDB');

    expect(h.keyEvents.map(([event]) => event)).toEqual([
      'key.created',
      'key.updated',
      'key.deleted',
      'key.created',
      'key.deleted',
    ]);
    expect(h.keyEvents.at(-1)[3]).toEqual({ flushed: 1 });
  });

  it('emits expired when a lookup collects a dead key', () => {
    h.run('SET', 'k', 'v');
    h.db.expireAt(Buffer.from('k'), h.clock.now() + 10);
    h.clock.advance(50);
    h.keyEvents.length = 0;

    h.run('GET', 'k');
    expect(h.keyEvents.map(([event]) => event)).toEqual(['key.expired']);
  });
});

describe('executor statistics', () => {
  it('counts processed commands and errors', () => {
    h.run('PING');
    h.run('SET', 'k', 'v');
    h.runExpectingError('GET');
    h.runExpectingError('NOPE');

    const stats = h.executor.stats;
    // Two, not four: an arity error and an unknown command are both *rejected* rather
    // than run, and the reference excludes both from total_commands_processed.
    expect(stats.commandsProcessed).toBe(2);
    expect(stats.unknownCommands).toBe(1);
    expect(stats.errorsTotal).toBe(2);
  });

  it('does not count an unknown command as processed, matching the reference', () => {
    // Measured: sending an unknown command and an arity error between two INFO
    // calls moved total_commands_processed by 1 — the INFO itself. Redis increments
    // inside call(), which rejected commands never reach.
    h.runExpectingError('NOPE');
    expect(h.executor.stats.commandsProcessed).toBe(0);
  });

  it('records per-command call and error counts', () => {
    h.run('PING');
    h.run('PING');
    h.run('SET', 'str', 'v');
    h.runExpectingError('INCR', 'str');

    expect(h.executor.stats.commands.PING).toMatchObject({ calls: 2, errors: 0 });
    // A command that ran and failed is counted, errors and all.
    expect(h.executor.stats.commands.INCR).toMatchObject({ calls: 1, errors: 1 });
  });

  it('gives a command rejected on arity no entry at all', () => {
    // Verified on the reference: after two `GET` arity errors there is no
    // `cmdstat_get` line in INFO commandstats, because the rejection happens in
    // processCommand and `call()` — which owns the counters — is never reached.
    h.runExpectingError('GET');
    h.runExpectingError('GET', 'a', 'b', 'c');

    expect(h.executor.stats.commands.GET).toBeUndefined();
    expect(h.executor.stats.commandsProcessed).toBe(0);
    expect(h.executor.stats.errorsTotal).toBe(2);
  });
});
