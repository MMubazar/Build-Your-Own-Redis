import { describe, it, expect } from 'vitest';
import {
  RespEncoder,
  resp2Encoder,
  Reply,
  SHARED,
  encodeSimpleString,
  encodeError,
  encodeInteger,
  encodeBulkString,
  encodeArrayOf,
  RESP2,
} from '@myredis/protocol';
import { WrongTypeError, InternalError, MyRedisError } from '@myredis/shared/errors';

const wire = (buffer) => buffer.toString('latin1');

describe('simple strings', () => {
  it('encodes +text', () => {
    expect(wire(encodeSimpleString('OK'))).toBe('+OK\r\n');
    expect(wire(encodeSimpleString('PONG'))).toBe('+PONG\r\n');
  });

  it('matches the reference reply for TYPE', () => {
    // Captured from a live reference server: `TYPE k` on a string key.
    expect(wire(encodeSimpleString('string'))).toBe('+string\r\n');
  });

  it('refuses embedded CR or LF', () => {
    // Simple strings carry no length prefix, so a newline would end the frame
    // early and desynchronise everything after it. That is a server bug, not
    // client input, hence an internal error rather than silent escaping.
    expect(() => encodeSimpleString('a\r\nb')).toThrow(InternalError);
    expect(() => encodeSimpleString('a\nb')).toThrow(/cannot contain CR or LF/);
  });
});

describe('errors', () => {
  it('encodes a MyRedis error using the class wording', () => {
    expect(wire(encodeError(new WrongTypeError()))).toBe(
      '-WRONGTYPE Operation against a key holding the wrong kind of value\r\n',
    );
  });

  it('accepts a raw payload string', () => {
    expect(wire(encodeError('ERR something specific'))).toBe('-ERR something specific\r\n');
  });

  it('refuses embedded CR or LF', () => {
    expect(() => encodeError('ERR a\r\nb')).toThrow(/cannot contain CR or LF/);
  });

  it('produces the same bytes as the error class itself', () => {
    const error = new MyRedisError('syntax error');
    expect(wire(encodeError(error))).toBe(wire(error.toWire()));
  });
});

describe('integers', () => {
  it('encodes :n', () => {
    expect(wire(encodeInteger(0))).toBe(':0\r\n');
    expect(wire(encodeInteger(1))).toBe(':1\r\n');
    expect(wire(encodeInteger(-1))).toBe(':-1\r\n');
  });

  it('matches reference replies captured from a live server', () => {
    // EXISTS, TTL without an expiry, INCRBY and INCR on a large value.
    expect(wire(encodeInteger(0))).toBe(':0\r\n');
    expect(wire(encodeInteger(-1))).toBe(':-1\r\n');
    expect(wire(encodeInteger(1001))).toBe(':1001\r\n');
    expect(wire(encodeInteger(1_234_567_891))).toBe(':1234567891\r\n');
  });

  it('reuses cached buffers for small non-negative integers', () => {
    // Redis keeps a shared table for exactly this reason: these dominate real
    // traffic and re-encoding them per reply is pure waste.
    expect(encodeInteger(7)).toBe(encodeInteger(7));
    expect(encodeInteger(0)).toBe(encodeInteger(0));
  });

  it('encodes values beyond the cache correctly', () => {
    expect(wire(encodeInteger(1024))).toBe(':1024\r\n');
    expect(wire(encodeInteger(-999_999))).toBe(':-999999\r\n');
    expect(wire(encodeInteger(Number.MAX_SAFE_INTEGER))).toBe(':9007199254740991\r\n');
  });

  it('refuses a non-integer', () => {
    for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => encodeInteger(bad)).toThrow(InternalError);
    }
  });
});

describe('bulk strings', () => {
  it('encodes $length then the bytes', () => {
    expect(wire(encodeBulkString('v'))).toBe('$1\r\nv\r\n');
    expect(wire(encodeBulkString('hello'))).toBe('$5\r\nhello\r\n');
  });

  it('counts bytes, not characters', () => {
    // 'héllo' is 5 characters and 6 bytes. A String#length prefix would emit $5
    // and corrupt every reply that followed on the connection.
    expect(encodeBulkString('héllo').toString('utf8')).toBe('$6\r\nhéllo\r\n');
  });

  it('encodes an empty string as $0, not as null', () => {
    // The reference server answers `GET` on a key holding "" with `$0\r\n\r\n`.
    expect(wire(encodeBulkString(''))).toBe('$0\r\n\r\n');
    expect(encodeBulkString('')).toBe(SHARED.emptyBulk);
  });

  it('is binary safe, including CR, LF and NUL', () => {
    const payload = Buffer.from([0x00, 0x0d, 0x0a, 0xff, 0x80]);
    const encoded = encodeBulkString(payload);

    expect(encoded.subarray(0, 4).toString('latin1')).toBe('$5\r\n');
    expect([...encoded.subarray(4, 9)]).toEqual([...payload]);
    expect([...encoded.subarray(9)]).toEqual([0x0d, 0x0a]);
  });

  it('handles a large payload', () => {
    const payload = Buffer.alloc(1_000_000, 0x61);
    const encoded = encodeBulkString(payload);

    expect(encoded.length).toBe(payload.length + `$${payload.length}\r\n`.length + 2);
    expect(encoded.subarray(0, 10).toString('latin1')).toBe('$1000000\r\n');
  });
});

describe('arrays', () => {
  it('encodes *count then each element', () => {
    const encoded = encodeArrayOf([encodeBulkString('a'), encodeBulkString('b')]);
    // Captured from `LRANGE l 0 -1` on the reference server.
    expect(wire(encoded)).toBe('*2\r\n$1\r\na\r\n$1\r\nb\r\n');
  });

  it('encodes an empty array as *0', () => {
    expect(wire(encodeArrayOf([]))).toBe('*0\r\n');
    expect(encodeArrayOf([])).toBe(SHARED.emptyArray);
  });

  it('accepts pre-encoded shared replies as elements', () => {
    expect(wire(encodeArrayOf([SHARED.ok, SHARED.one]))).toBe('*2\r\n+OK\r\n:1\r\n');
  });
});

describe('shared replies', () => {
  it('matches the reference bytes for every constant', () => {
    expect(wire(SHARED.ok)).toBe('+OK\r\n');
    expect(wire(SHARED.pong)).toBe('+PONG\r\n');
    expect(wire(SHARED.queued)).toBe('+QUEUED\r\n');
    expect(wire(SHARED.nilBulk)).toBe('$-1\r\n');
    expect(wire(SHARED.nilArray)).toBe('*-1\r\n');
    expect(wire(SHARED.emptyBulk)).toBe('$0\r\n\r\n');
    expect(wire(SHARED.emptyArray)).toBe('*0\r\n');
    expect(wire(SHARED.zero)).toBe(':0\r\n');
    expect(wire(SHARED.one)).toBe(':1\r\n');
    expect(wire(SHARED.negativeOne)).toBe(':-1\r\n');
  });

  it('distinguishes a null bulk from an empty bulk from a null array', () => {
    // Three different things that a careless implementation conflates: GET on a
    // missing key, GET on a key holding "", and EXEC after a broken WATCH.
    expect(wire(SHARED.nilBulk)).not.toBe(wire(SHARED.emptyBulk));
    expect(wire(SHARED.nilBulk)).not.toBe(wire(SHARED.nilArray));
    expect(wire(SHARED.emptyArray)).not.toBe(wire(SHARED.nilArray));
  });
});

describe('RespEncoder', () => {
  it('defaults to RESP2', () => {
    expect(new RespEncoder().protocolVersion).toBe(RESP2);
    expect(resp2Encoder.protocolVersion).toBe(2);
  });

  it('refuses a protocol version it does not implement', () => {
    // Declaring RESP3 support before it exists is exactly the overstatement the
    // project rules out; the version is threaded through so it can be added later.
    expect(() => new RespEncoder({ protocolVersion: 3 })).toThrow(/only RESP2 is implemented/);
    expect(() => new RespEncoder({ protocolVersion: 1 })).toThrow(InternalError);
  });

  it('exposes the same encodings through instance methods', () => {
    expect(wire(resp2Encoder.status('OK'))).toBe('+OK\r\n');
    expect(wire(resp2Encoder.integer(5))).toBe(':5\r\n');
    expect(wire(resp2Encoder.bulk('v'))).toBe('$1\r\nv\r\n');
    expect(wire(resp2Encoder.nil())).toBe('$-1\r\n');
    expect(wire(resp2Encoder.nilArray())).toBe('*-1\r\n');
  });

  it('encodes booleans as RESP2 integers', () => {
    expect(wire(resp2Encoder.boolean(true))).toBe(':1\r\n');
    expect(wire(resp2Encoder.boolean(false))).toBe(':0\r\n');
  });

  it('encodes doubles as bulk strings, matching ZSCORE on the reference server', () => {
    // A score of 1.5 comes back as "1.5" and a score of 1 as "1" — not "1.0".
    expect(wire(resp2Encoder.double(1.5))).toBe('$3\r\n1.5\r\n');
    expect(wire(resp2Encoder.double(1))).toBe('$1\r\n1\r\n');
    expect(wire(resp2Encoder.double(-0.25))).toBe('$5\r\n-0.25\r\n');
  });

  it('spells infinities the way Redis does', () => {
    expect(wire(resp2Encoder.double(Number.POSITIVE_INFINITY))).toBe('$3\r\ninf\r\n');
    expect(wire(resp2Encoder.double(Number.NEGATIVE_INFINITY))).toBe('$4\r\n-inf\r\n');
  });
});

describe('encoding a reply value tree', () => {
  const encode = (value) => wire(resp2Encoder.encode(value));

  it('encodes each leaf kind', () => {
    expect(encode(Reply.status('OK'))).toBe('+OK\r\n');
    expect(encode(Reply.integer(42))).toBe(':42\r\n');
    expect(encode(Reply.bulk('v'))).toBe('$1\r\nv\r\n');
    expect(encode(Reply.nil())).toBe('$-1\r\n');
    expect(encode(Reply.nilArray())).toBe('*-1\r\n');
    expect(encode(Reply.error(new WrongTypeError()))).toBe(
      '-WRONGTYPE Operation against a key holding the wrong kind of value\r\n',
    );
  });

  it('encodes an array of bulk strings', () => {
    expect(encode(Reply.array([Reply.bulk('a'), Reply.bulk('b')]))).toBe(
      '*2\r\n$1\r\na\r\n$1\r\nb\r\n',
    );
  });

  it('encodes an empty array', () => {
    expect(encode(Reply.array([]))).toBe('*0\r\n');
  });

  it('encodes nested arrays', () => {
    expect(
      encode(Reply.array([Reply.array([Reply.integer(1), Reply.integer(2)]), Reply.bulk('x')])),
    ).toBe('*2\r\n*2\r\n:1\r\n:2\r\n$1\r\nx\r\n');
  });

  it('encodes mixed element kinds, as EXEC results do', () => {
    expect(encode(Reply.array([Reply.status('OK'), Reply.nil(), Reply.integer(3)]))).toBe(
      '*3\r\n+OK\r\n$-1\r\n:3\r\n',
    );
  });

  it('flattens a map into a 2n-element array, matching HGETALL', () => {
    // Captured from `HGETALL h` on the reference server: RESP2 has no map type,
    // so field/value pairs arrive flat.
    const reply = Reply.map([
      [Reply.bulk('f1'), Reply.bulk('v1')],
      [Reply.bulk('f2'), Reply.bulk('v2')],
    ]);
    expect(encode(reply)).toBe('*4\r\n$2\r\nf1\r\n$2\r\nv1\r\n$2\r\nf2\r\n$2\r\nv2\r\n');
  });

  it('encodes a set as an array, since RESP2 has no set type', () => {
    expect(encode(Reply.set([Reply.bulk('a')]))).toBe('*1\r\n$1\r\na\r\n');
    expect(encode(Reply.set([]))).toBe('*0\r\n');
  });

  it('encodes booleans and doubles through the tree', () => {
    expect(encode(Reply.boolean(true))).toBe(':1\r\n');
    expect(encode(Reply.double(1.5))).toBe('$3\r\n1.5\r\n');
  });

  it('rejects something that is not a reply value', () => {
    for (const bad of [null, 42, 'OK', {}, { kind: 'status' }]) {
      expect(() => resp2Encoder.encode(bad)).toThrow(InternalError);
    }
  });

  it('rejects an unrecognised reply kind', () => {
    expect(() => resp2Encoder.encode({ kind: 'quantum', value: 1 })).toThrow(/unknown reply kind/);
  });

  it('produces frozen values, so a shared reply cannot be mutated by accident', () => {
    expect(Object.isFrozen(Reply.status('OK'))).toBe(true);
    expect(Object.isFrozen(Reply.nil())).toBe(true);
  });

  it('returns the same object for nil and nilArray singletons', () => {
    expect(Reply.nil()).toBe(Reply.nil());
    expect(Reply.nilArray()).toBe(Reply.nilArray());
  });
});
