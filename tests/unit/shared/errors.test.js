import { describe, it, expect } from 'vitest';
import {
  MyRedisError,
  InternalError,
  ProtocolError,
  RequestTooLargeError,
  UnknownCommandError,
  WrongArityError,
  WrongTypeError,
  CommandSyntaxError,
  NotAnIntegerError,
  NotAFloatError,
  InvalidExpireTimeError,
  IncrementOverflowError,
  HashValueNotIntegerError,
  HashValueNotFloatError,
  IndexOutOfRangeError,
  NoSuchKeyError,
  MinOrMaxNotFloatError,
  WrongPairCountError,
  DatabaseIndexError,
  InvalidDatabaseIndexError,
  OutOfMemoryError,
  AuthenticationRequiredError,
  InvalidPasswordError,
  AuthNotEnabledError,
  TransactionError,
  PersistenceError,
  LoadingError,
  ConfigError,
  ClientError,
  ErrorCode,
  ErrorKind,
} from '@myredis/shared/errors';

describe('MyRedisError', () => {
  it('renders a RESP error frame with a leading dash and CRLF', () => {
    const error = new MyRedisError('syntax error');
    expect(error.respMessage).toBe('ERR syntax error');
    expect(error.toWire().toString()).toBe('-ERR syntax error\r\n');
  });

  it('mirrors the wire payload in the JS message so stack traces are greppable', () => {
    expect(new MyRedisError('boom', { code: 'WRONGTYPE' }).message).toBe('WRONGTYPE boom');
  });

  it('names itself after the concrete subclass', () => {
    expect(new WrongTypeError().name).toBe('WrongTypeError');
    expect(new UnknownCommandError('FOO').name).toBe('UnknownCommandError');
  });

  it('defaults to operational and carries structured context', () => {
    const error = new MyRedisError('nope', { context: { key: 'user:1' } });
    expect(error.operational).toBe(true);
    expect(error.toJSON()).toMatchObject({
      name: 'MyRedisError',
      code: 'ERR',
      detail: 'nope',
      operational: true,
      context: { key: 'user:1' },
    });
  });

  it('excludes the stack from toJSON so log records stay one line by default', () => {
    expect(new MyRedisError('x').toJSON()).not.toHaveProperty('stack');
  });

  it('preserves the underlying cause', () => {
    const cause = new Error('socket gone');
    expect(new MyRedisError('wrapped', { cause }).cause).toBe(cause);
  });

  it('recognises its own instances via the static guard', () => {
    expect(MyRedisError.is(new WrongTypeError())).toBe(true);
    expect(MyRedisError.is(new Error('plain'))).toBe(false);
  });
});

describe('InternalError', () => {
  it('is non-operational, marking it a defect rather than bad user input', () => {
    const error = new InternalError('invariant violated');
    expect(error.operational).toBe(false);
    expect(error.kind).toBe(ErrorKind.INTERNAL);
  });
});

// Every expectation below was captured from a live reference Redis 6.0.16 via a
// raw socket, not written from memory. See docs/protocol.md for the method.
describe('reference-verified wire formats', () => {
  const cases = [
    [
      'unknown command with arguments uses backticks and keeps the trailing comma',
      new UnknownCommandError('FOO', ['bar', 'baz']),
      '-ERR unknown command `FOO`, with args beginning with: `bar`, `baz`, \r\n',
    ],
    [
      'unknown command with no arguments still ends with the colon and a space',
      new UnknownCommandError('FOO', []),
      '-ERR unknown command `FOO`, with args beginning with: \r\n',
    ],
    [
      'wrong arity lowercases the command and uses single quotes',
      new WrongArityError('GET'),
      "-ERR wrong number of arguments for 'get' command\r\n",
    ],
    [
      'wrong type uses the WRONGTYPE code word, not ERR',
      new WrongTypeError(),
      '-WRONGTYPE Operation against a key holding the wrong kind of value\r\n',
    ],
    ['syntax error', new CommandSyntaxError(), '-ERR syntax error\r\n'],
    ['not an integer', new NotAnIntegerError(), '-ERR value is not an integer or out of range\r\n'],
    ['not a float', new NotAFloatError(), '-ERR value is not a valid float\r\n'],
    [
      // Corrected in Phase 4. This previously asserted the Redis 7 wording,
      // `invalid expire time in 'set' command`, and sat in this "verified" table
      // without ever having been produced by a server. The reference (6.0.16) has
      // no quotes and no trailing "command".
      'invalid expire time names the command, unquoted and without a suffix',
      new InvalidExpireTimeError('SET'),
      '-ERR invalid expire time in set\r\n',
    ],
    [
      'invalid expire time for SETEX',
      new InvalidExpireTimeError('SETEX'),
      '-ERR invalid expire time in setex\r\n',
    ],
    [
      'counter overflow past the signed 64-bit range',
      new IncrementOverflowError(),
      '-ERR increment or decrement would overflow\r\n',
    ],
    [
      'a hash field that is not an integer has its own message',
      new HashValueNotIntegerError(),
      '-ERR hash value is not an integer\r\n',
    ],
    [
      'a hash field that is not a float has its own message',
      new HashValueNotFloatError(),
      '-ERR hash value is not a float\r\n',
    ],
    ['LSET past the end', new IndexOutOfRangeError(), '-ERR index out of range\r\n'],
    ['LSET on a missing key', new NoSuchKeyError(), '-ERR no such key\r\n'],
    [
      'a score bound that is not a float',
      new MinOrMaxNotFloatError(),
      '-ERR min or max is not a float\r\n',
    ],
    [
      'MSET uses an upper-case, unquoted arity message',
      new WrongPairCountError('mset'),
      '-ERR wrong number of arguments for MSET\r\n',
    ],
    [
      'SELECT with a non-numeric index',
      new InvalidDatabaseIndexError(),
      '-ERR invalid DB index\r\n',
    ],
    ['db index out of range', new DatabaseIndexError(), '-ERR DB index is out of range\r\n'],
    [
      'out of memory',
      new OutOfMemoryError(),
      "-OOM command not allowed when used memory > 'maxmemory'.\r\n",
    ],
    [
      'auth required includes the trailing period',
      new AuthenticationRequiredError(),
      '-NOAUTH Authentication required.\r\n',
    ],
    ['wrong password', new InvalidPasswordError(), '-WRONGPASS invalid username-password pair\r\n'],
    [
      'auth without a configured password',
      new AuthNotEnabledError(),
      '-ERR AUTH <password> called without any password configured for the default user. Are you sure your configuration is correct?\r\n',
    ],
    [
      'invalid multibulk length',
      ProtocolError.invalidMultibulkLength(),
      '-ERR Protocol error: invalid multibulk length\r\n',
    ],
    [
      'invalid bulk length',
      ProtocolError.invalidBulkLength(),
      '-ERR Protocol error: invalid bulk length\r\n',
    ],
    [
      'unbalanced quotes',
      ProtocolError.unbalancedQuotes(),
      '-ERR Protocol error: unbalanced quotes in request\r\n',
    ],
    [
      'too big inline request',
      ProtocolError.tooBigInlineRequest(),
      '-ERR Protocol error: too big inline request\r\n',
    ],
    ['nested MULTI', TransactionError.nestedMulti(), '-ERR MULTI calls can not be nested\r\n'],
    ['EXEC without MULTI', TransactionError.execWithoutMulti(), '-ERR EXEC without MULTI\r\n'],
    [
      'DISCARD without MULTI',
      TransactionError.discardWithoutMulti(),
      '-ERR DISCARD without MULTI\r\n',
    ],
    [
      'aborted transaction uses EXECABORT',
      TransactionError.aborted(),
      '-EXECABORT Transaction discarded because of previous errors.\r\n',
    ],
    ['loading', new LoadingError(), '-LOADING MyRedis is loading the dataset in memory\r\n'],
    ['max clients', ClientError.maxClientsReached(), '-ERR max number of clients reached\r\n'],
  ];

  it.each(cases)('%s', (_name, error, expected) => {
    expect(error.toWire().toString()).toBe(expected);
  });
});

describe('ProtocolError', () => {
  it('is fatal to the connection, because framing cannot be resynchronised', () => {
    expect(ProtocolError.invalidBulkLength().fatalToConnection).toBe(true);
    expect(new RequestTooLargeError().fatalToConnection).toBe(true);
  });

  it('keeps the bare reason available for metrics labels', () => {
    expect(ProtocolError.invalidBulkLength().reason).toBe('invalid bulk length');
  });

  it('formats the expected-vs-actual variant', () => {
    expect(ProtocolError.expectedButGot('$', 'x').detail).toBe(
      "Protocol error: expected '$', got 'x'",
    );
  });

  it('classifies as a protocol error', () => {
    expect(ProtocolError.invalidBulkLength().kind).toBe(ErrorKind.PROTOCOL);
  });
});

describe('PersistenceError', () => {
  it('is non-operational: a failed snapshot is a server problem, not a client one', () => {
    const error = new PersistenceError('cannot write snapshot');
    expect(error.operational).toBe(false);
    expect(error.kind).toBe(ErrorKind.PERSISTENCE);
  });
});

describe('ConfigError', () => {
  it('aggregates every issue into one message so a restart reveals them all at once', () => {
    const error = new ConfigError([
      { key: 'REDIS_PORT', message: 'must be <= 65535, received 99999' },
      { key: 'REDIS_MAX_MEMORY', message: 'invalid byte size' },
    ]);

    expect(error.detail).toContain('REDIS_PORT: must be <= 65535, received 99999');
    expect(error.detail).toContain('REDIS_MAX_MEMORY: invalid byte size');
    expect(error.issues).toHaveLength(2);
    expect(error.operational).toBe(false);
  });
});

describe('error codes', () => {
  it('exposes the RESP code words as a frozen table', () => {
    expect(Object.isFrozen(ErrorCode)).toBe(true);
    expect(ErrorCode.WRONGTYPE).toBe('WRONGTYPE');
    expect(ErrorCode.EXECABORT).toBe('EXECABORT');
  });
});
