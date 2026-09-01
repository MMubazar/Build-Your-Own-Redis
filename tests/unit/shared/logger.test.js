import { describe, it, expect } from 'vitest';
import {
  createLogger,
  MemoryDestination,
  LogLevel,
  EMITTABLE_LEVELS,
  redact,
  serializeError,
  REDACTED,
  prettyFormatter,
} from '@myredis/shared/logger';
import { WrongTypeError } from '@myredis/shared/errors';

const FIXED_TIME = 1_756_640_463_512; // 2025-08-31T11:41:03.512Z

function makeLogger(options = {}) {
  const destination = new MemoryDestination();
  const logger = createLogger({
    level: 'trace',
    format: 'json',
    destination,
    now: () => FIXED_TIME,
    ...options,
  });
  return { logger, destination };
}

describe('Logger record shape', () => {
  it('emits time, level and message on every record', () => {
    const { logger, destination } = makeLogger();
    logger.info('server listening');

    expect(destination.records()).toEqual([
      { time: '2025-08-31T11:41:03.512Z', level: 'info', msg: 'server listening' },
    ]);
  });

  it('includes the component tag when one is bound', () => {
    const { logger, destination } = makeLogger({ component: 'redis-server' });
    logger.info('ready');
    expect(destination.records()[0].component).toBe('redis-server');
  });

  it('merges metadata into the record body', () => {
    const { logger, destination } = makeLogger();
    logger.info('client connected', { clientId: 3, addr: '127.0.0.1:52140' });

    expect(destination.records()[0]).toMatchObject({ clientId: 3, addr: '127.0.0.1:52140' });
  });

  it('coerces a non-string message', () => {
    const { logger, destination } = makeLogger();
    logger.info(42);
    expect(destination.records()[0].msg).toBe('42');
  });

  it('provides a method for every emittable level and none for silent', () => {
    const { logger, destination } = makeLogger();
    for (const level of EMITTABLE_LEVELS) logger[level](`at ${level}`);

    expect(destination.records().map((r) => r.level)).toEqual([...EMITTABLE_LEVELS]);
    expect(logger.silent).toBeUndefined();
  });
});

describe('level filtering', () => {
  it('drops records below the configured level', () => {
    const { logger, destination } = makeLogger({ level: 'warn' });

    logger.trace('no');
    logger.debug('no');
    logger.info('no');
    logger.warn('yes');
    logger.error('yes');

    expect(destination.records().map((r) => r.msg)).toEqual(['yes', 'yes']);
  });

  it('emits nothing at all when silent', () => {
    const { logger, destination } = makeLogger({ level: 'silent' });
    for (const level of EMITTABLE_LEVELS) logger[level]('anything');
    expect(destination.lines).toEqual([]);
  });

  it('answers isLevelEnabled so hot paths can skip building metadata', () => {
    const { logger } = makeLogger({ level: 'info' });
    expect(logger.isLevelEnabled('debug')).toBe(false);
    expect(logger.isLevelEnabled('info')).toBe(true);
    expect(logger.isLevelEnabled('error')).toBe(true);
  });

  it('honours a level change at runtime', () => {
    const { logger, destination } = makeLogger({ level: 'error' });
    logger.info('dropped');
    logger.setLevel('info');
    logger.info('kept');

    expect(destination.records().map((r) => r.msg)).toEqual(['kept']);
  });

  it('rejects an unknown level rather than silently defaulting', () => {
    expect(() => createLogger({ level: 'verbose' })).toThrow(/invalid log level/);
    const { logger } = makeLogger();
    expect(() => logger.setLevel('loud')).toThrow(/invalid log level/);
  });

  it('orders levels so trace is the least severe and fatal the most', () => {
    expect(LogLevel.trace).toBeLessThan(LogLevel.debug);
    expect(LogLevel.error).toBeLessThan(LogLevel.fatal);
    expect(LogLevel.fatal).toBeLessThan(LogLevel.silent);
  });
});

describe('child loggers', () => {
  it('inherits the sink and level while overriding the component', () => {
    const { logger, destination } = makeLogger({ component: 'redis-server', level: 'info' });
    const child = logger.child('connections');

    child.info('client connected');

    expect(destination.records()[0].component).toBe('connections');
    expect(child.level).toBe('info');
  });

  it('accumulates bindings across generations', () => {
    const { logger, destination } = makeLogger({ component: 'server' });
    logger.child('connections', { connId: 7 }).child('client', { db: 2 }).info('hello');

    expect(destination.records()[0]).toMatchObject({
      component: 'client',
      connId: 7,
      db: 2,
    });
  });

  it('lets per-call metadata override a binding', () => {
    const { logger, destination } = makeLogger();
    logger.child('c', { db: 0 }).info('select', { db: 5 });
    expect(destination.records()[0].db).toBe(5);
  });

  it('does not leak a child level change back to the parent', () => {
    const { logger } = makeLogger({ level: 'info' });
    const child = logger.child('c');
    child.setLevel('error');

    expect(logger.level).toBe('info');
    expect(child.level).toBe('error');
  });
});

describe('secret redaction', () => {
  it('masks secret-looking keys at any depth', () => {
    const { logger, destination } = makeLogger();
    logger.info('config', {
      password: 'hunter2',
      nested: { apiKey: 'k', api_key: 'k', authorization: 'Bearer x' },
      list: [{ token: 't' }],
      port: 6379,
    });

    const record = destination.records()[0];
    expect(record.password).toBe(REDACTED);
    expect(record.nested.apiKey).toBe(REDACTED);
    expect(record.nested.api_key).toBe(REDACTED);
    expect(record.nested.authorization).toBe(REDACTED);
    expect(record.list[0].token).toBe(REDACTED);
    expect(record.port).toBe(6379);
  });

  it('is case-insensitive, so REDIS_PASSWORD is caught too', () => {
    expect(redact({ REDIS_PASSWORD: 'x', Secret: 'y' })).toEqual({
      REDIS_PASSWORD: REDACTED,
      Secret: REDACTED,
    });
  });

  it('survives circular references instead of throwing', () => {
    const cyclic = { name: 'a' };
    cyclic.self = cyclic;
    expect(redact(cyclic)).toEqual({ name: 'a', self: '[Circular]' });
  });

  it('caps recursion depth', () => {
    let deep = { leaf: true };
    for (let i = 0; i < 12; i += 1) deep = { nested: deep };
    expect(JSON.stringify(redact(deep))).toContain('[Object]');
  });

  it('summarises buffers instead of dumping their bytes', () => {
    expect(redact({ payload: Buffer.alloc(2048) }).payload).toBe('<Buffer 2048B>');
  });

  it('normalises Map, Set and Date values', () => {
    expect(redact({ m: new Map([['a', 1]]) }).m).toEqual({ a: 1 });
    expect(redact({ s: new Set([1, 2]) }).s).toEqual([1, 2]);
    expect(redact({ d: new Date(0) }).d).toBe('1970-01-01T00:00:00.000Z');
  });
});

describe('error serialisation', () => {
  it('flattens an Error passed as metadata directly', () => {
    const { logger, destination } = makeLogger();
    logger.error('boom', new Error('kaboom'));

    const { err } = destination.records()[0];
    expect(err.name).toBe('Error');
    expect(err.message).toBe('kaboom');
    expect(typeof err.stack).toBe('string');
  });

  it('flattens an Error under the err key', () => {
    const { logger, destination } = makeLogger();
    logger.error('failed', { clientId: 1, err: new WrongTypeError() });

    const { err, clientId } = destination.records()[0];
    expect(clientId).toBe(1);
    expect(err.code).toBe('WRONGTYPE');
    expect(err.kind).toBe('command');
  });

  it('carries the MyRedis classification through, not just the message', () => {
    const serialised = serializeError(new WrongTypeError());
    expect(serialised).toMatchObject({
      name: 'WrongTypeError',
      code: 'WRONGTYPE',
      operational: true,
    });
  });

  it('includes a nested cause chain', () => {
    const root = new Error('EADDRINUSE');
    const wrapped = new Error('cannot bind', { cause: root });
    expect(serializeError(wrapped).cause.message).toBe('EADDRINUSE');
  });

  it('never renders an error as an empty object', () => {
    const { logger, destination } = makeLogger();
    logger.error('x', { err: new Error('real message') });
    expect(destination.lines[0]).toContain('real message');
  });
});

describe('resilience', () => {
  it('never throws when the sink is broken', () => {
    const logger = createLogger({
      level: 'info',
      destination: {
        write() {
          throw new Error('EPIPE');
        },
      },
    });
    expect(() => logger.info('still fine')).not.toThrow();
  });

  it('degrades to a diagnostic line when a record cannot be formatted', () => {
    const destination = new MemoryDestination();
    const logger = createLogger({ level: 'info', destination, now: () => FIXED_TIME });

    const hostile = {};
    Object.defineProperty(hostile, 'explode', {
      enumerable: true,
      get() {
        throw new Error('nope');
      },
    });

    expect(() => logger.info('tricky', hostile)).not.toThrow();
    expect(destination.lines[0]).toContain('failed to format log record');
    expect(destination.lines[0]).toContain('tricky');
  });
});

describe('pretty formatter', () => {
  const record = {
    time: '2025-08-31T11:41:03.512Z',
    level: 'info',
    component: 'redis-server',
    msg: 'Server listening',
    host: '127.0.0.1',
    port: 6379,
  };

  it('renders a scannable single line without colour', () => {
    expect(prettyFormatter(record)).toBe(
      '11:41:03.512 INFO  [redis-server] Server listening host=127.0.0.1 port=6379',
    );
  });

  it('emits no ANSI escapes when colour is off', () => {
    const escape = String.fromCharCode(27);
    expect(prettyFormatter(record, { color: false })).not.toContain(escape);
    expect(prettyFormatter(record, { color: true })).toContain(escape);
  });

  it('pads the level so columns line up across records', () => {
    expect(prettyFormatter({ ...record, level: 'warn' })).toContain('WARN  [');
    expect(prettyFormatter({ ...record, level: 'error' })).toContain('ERROR [');
  });

  it('renders an error with an indented stack at the end of the line', () => {
    const output = prettyFormatter({
      ...record,
      level: 'error',
      err: { name: 'Error', message: 'kaboom', stack: 'Error: kaboom\n    at somewhere' },
    });
    expect(output).toContain('Error: kaboom');
    expect(output.split('\n').length).toBeGreaterThan(1);
  });
});
