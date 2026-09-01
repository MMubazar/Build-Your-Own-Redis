import { describe, it, expect } from 'vitest';
import { RespRequestParser, ParserState, DEFAULT_LIMITS } from '@myredis/protocol';
import { ProtocolError } from '@myredis/shared/errors';

const bytes = (text) => Buffer.from(text, 'latin1');

/** Builds a RESP array request, the way every real client sends commands. */
function multibulk(...args) {
  return `*${args.length}\r\n${args
    .map((arg) => `$${Buffer.byteLength(arg, 'latin1')}\r\n${arg}\r\n`)
    .join('')}`;
}

function makeParser(limits = {}) {
  return new RespRequestParser({ limits: { ...DEFAULT_LIMITS, ...limits } });
}

/** Feeds everything at once and drains every command the parser yields. */
function parseAll(payload, limits) {
  const parser = makeParser(limits);
  parser.push(Buffer.isBuffer(payload) ? payload : bytes(payload));

  const commands = [];
  for (;;) {
    const command = parser.next();
    if (command === null) break;
    commands.push(command);
  }
  return { parser, commands };
}

/** Decodes a command to plain strings for readable assertions. */
const asStrings = (command) => command.args.map((arg) => arg.toString('latin1'));

describe('multibulk requests', () => {
  it('parses a single-argument command', () => {
    const { commands } = parseAll(multibulk('PING'));

    expect(commands).toHaveLength(1);
    expect(asStrings(commands[0])).toEqual(['PING']);
    expect(commands[0].name).toBe('PING');
    expect(commands[0].inline).toBe(false);
  });

  it('parses a multi-argument command', () => {
    const { commands } = parseAll(multibulk('SET', 'user:1', 'Mubazar'));
    expect(asStrings(commands[0])).toEqual(['SET', 'user:1', 'Mubazar']);
    expect(commands[0].argc).toBe(3);
  });

  it('upper-cases the command name while leaving arguments untouched', () => {
    const { commands } = parseAll(multibulk('set', 'MiXeD', 'CaSe'));

    expect(commands[0].name).toBe('SET');
    expect(commands[0].rawName).toBe('set');
    expect(asStrings(commands[0])).toEqual(['set', 'MiXeD', 'CaSe']);
  });

  it('parses an empty bulk argument', () => {
    const { commands } = parseAll(multibulk('ECHO', ''));

    expect(commands[0].argc).toBe(2);
    expect(commands[0].arg(1).length).toBe(0);
  });

  it('parses an empty command name', () => {
    // The reference server accepts this and answers "unknown command ``".
    const { commands } = parseAll(multibulk('', 'x'));
    expect(commands[0].rawName).toBe('');
  });

  it('returns null when nothing has been pushed', () => {
    expect(makeParser().next()).toBeNull();
  });

  it('returns to the between-commands state after a complete command', () => {
    const { parser } = parseAll(multibulk('PING'));
    expect(parser.state).toBe(ParserState.COMMAND_START);
    expect(parser.bufferedBytes).toBe(0);
  });
});

describe('inline requests', () => {
  it('parses an inline command', () => {
    const { commands } = parseAll('PING\r\n');

    expect(asStrings(commands[0])).toEqual(['PING']);
    expect(commands[0].inline).toBe(true);
  });

  it('accepts a bare LF, so nc and telnet work', () => {
    const { commands } = parseAll('PING\n');
    expect(asStrings(commands[0])).toEqual(['PING']);
  });

  it('applies inline quoting rules', () => {
    const { commands } = parseAll('ECHO "hello world"\r\n');
    expect(asStrings(commands[0])).toEqual(['ECHO', 'hello world']);
  });

  it('ignores blank lines', () => {
    const { commands } = parseAll('\r\n\n\r\nPING\r\n');
    expect(commands).toHaveLength(1);
  });

  it('treats every first byte except * as inline', () => {
    // Verified against the reference server: `$4\r\nPING\r\n` is the inline
    // command `$4`, not a bulk string. Only `*` opens array mode.
    for (const prefix of ['$4', '+OK', ':5', '-ERR']) {
      const { commands } = parseAll(`${prefix}\r\n`);
      expect(commands[0].rawName).toBe(prefix);
      expect(commands[0].inline).toBe(true);
    }
  });

  it('accepts a complete line that exceeds the unterminated-input limit', () => {
    // The limit bounds how much *unterminated* input may be buffered, not how
    // long a finished line may be. Confirmed against the reference server, which
    // echoed a 70 KB inline argument happily.
    const big = 'x'.repeat(70_000);
    const { commands } = parseAll(`ECHO ${big}\r\n`, { maxInlineRequestBytes: 1024 });

    expect(commands).toHaveLength(1);
    expect(commands[0].arg(1).length).toBe(70_000);
  });
});

describe('mixed and pipelined input', () => {
  it('parses several multibulk commands from one packet', () => {
    const { commands } = parseAll(multibulk('PING') + multibulk('ECHO', 'hi'));

    expect(commands).toHaveLength(2);
    expect(asStrings(commands[1])).toEqual(['ECHO', 'hi']);
  });

  it('parses a multibulk command followed by an inline one', () => {
    const { commands } = parseAll(`${multibulk('PING')}PING\r\n`);

    expect(commands).toHaveLength(2);
    expect(commands[0].inline).toBe(false);
    expect(commands[1].inline).toBe(true);
  });

  it('parses an inline command followed by a multibulk one', () => {
    const { commands } = parseAll(`PING\r\n${multibulk('ECHO', 'x')}`);

    expect(commands).toHaveLength(2);
    expect(commands[0].inline).toBe(true);
    expect(commands[1].inline).toBe(false);
  });

  it('parses a pipeline of 1000 commands', () => {
    const { commands } = parseAll(multibulk('PING').repeat(1000));
    expect(commands).toHaveLength(1000);
  });
});

describe('fragmentation', () => {
  it('reassembles a command delivered one byte at a time', () => {
    const parser = makeParser();
    const payload = bytes(multibulk('SET', 'key', 'value'));

    for (let i = 0; i < payload.length - 1; i += 1) {
      parser.push(payload.subarray(i, i + 1));
      // Everything before the final byte must yield nothing at all.
      expect(parser.next(), `unexpected command after ${i + 1} bytes`).toBeNull();
    }

    parser.push(payload.subarray(payload.length - 1));
    const command = parser.next();

    expect(asStrings(command)).toEqual(['SET', 'key', 'value']);
    expect(parser.next()).toBeNull();
  });

  it('reassembles an inline command delivered one byte at a time', () => {
    const parser = makeParser();
    const payload = bytes('ECHO split\r\n');

    for (let i = 0; i < payload.length - 1; i += 1) {
      parser.push(payload.subarray(i, i + 1));
      expect(parser.next()).toBeNull();
    }
    parser.push(payload.subarray(payload.length - 1));

    expect(asStrings(parser.next())).toEqual(['ECHO', 'split']);
  });

  it('handles a split between CR and LF', () => {
    const parser = makeParser();
    parser.push(bytes('*1\r'));
    expect(parser.next()).toBeNull();

    parser.push(bytes('\n$4\r\nPING\r\n'));
    expect(asStrings(parser.next())).toEqual(['PING']);
  });

  it('handles a split inside a bulk body', () => {
    const parser = makeParser();
    parser.push(bytes('*2\r\n$4\r\nECHO\r\n$11\r\nhello'));
    expect(parser.next()).toBeNull();

    parser.push(bytes(' world\r\n'));
    expect(asStrings(parser.next())).toEqual(['ECHO', 'hello world']);
  });

  it('handles a split between the body and its terminator', () => {
    const parser = makeParser();
    parser.push(bytes('*1\r\n$4\r\nPING'));
    expect(parser.next()).toBeNull();

    parser.push(bytes('\r\n'));
    expect(asStrings(parser.next())).toEqual(['PING']);
  });

  it('preserves parser state across an empty push', () => {
    const parser = makeParser();
    parser.push(bytes('*1\r\n'));
    parser.next();
    expect(parser.state).toBe(ParserState.BULK_HEADER);

    parser.push(Buffer.alloc(0));
    expect(parser.next()).toBeNull();
    expect(parser.state).toBe(ParserState.BULK_HEADER);
  });

  it('reassembles a 4 MiB value from 64 KiB chunks', () => {
    const parser = makeParser();
    const size = 4 * 1024 * 1024;
    parser.push(bytes(`*2\r\n$3\r\nSET\r\n$${size}\r\n`));
    expect(parser.next()).toBeNull();

    const chunk = Buffer.alloc(64 * 1024, 0x7a);
    for (let sent = 0; sent < size; sent += chunk.length) {
      parser.push(chunk);
    }
    parser.push(bytes('\r\n'));

    const command = parser.next();
    expect(command.arg(1).length).toBe(size);
    expect(command.arg(1)[0]).toBe(0x7a);
    expect(command.arg(1)[size - 1]).toBe(0x7a);
  });
});

describe('binary safety', () => {
  it('round-trips arbitrary bytes, including NUL and invalid UTF-8', () => {
    const parser = makeParser();
    const payload = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x0d, 0x0a, 0x24]);
    parser.push(
      Buffer.concat([bytes(`*2\r\n$3\r\nSET\r\n$${payload.length}\r\n`), payload, bytes('\r\n')]),
    );

    const command = parser.next();
    // CR and LF inside a bulk body are data, not framing — the length prefix is
    // what delimits the value.
    expect([...command.arg(1)]).toEqual([...payload]);
  });

  it('returns Buffers, never strings', () => {
    const { commands } = parseAll(multibulk('PING'));
    expect(Buffer.isBuffer(commands[0].arg(0))).toBe(true);
  });

  it('counts bytes rather than characters in the length prefix', () => {
    const value = 'héllo'; // 5 characters, 6 bytes
    const parser = makeParser();
    parser.push(Buffer.from(`*2\r\n$4\r\nECHO\r\n$6\r\n${value}\r\n`, 'utf8'));

    expect(parser.next().arg(1).toString('utf8')).toBe(value);
  });
});

describe('zero and negative multibulk counts', () => {
  it('ignores *0 and continues with the next command', () => {
    const { commands } = parseAll('*0\r\nPING\r\n');
    expect(asStrings(commands[0])).toEqual(['PING']);
  });

  it('ignores *-1 and continues, as the reference server does', () => {
    const { commands } = parseAll('*-1\r\nPING\r\n');
    expect(asStrings(commands[0])).toEqual(['PING']);
  });

  it('ignores any negative count', () => {
    const { commands } = parseAll('*-5\r\nPING\r\n');
    expect(asStrings(commands[0])).toEqual(['PING']);
  });
});

describe('protocol errors', () => {
  const expectError = (payload, message, limits) => {
    const parser = makeParser(limits);
    parser.push(bytes(payload));
    expect(() => {
      for (;;) if (parser.next() === null) break;
    }).toThrow(message);
  };

  it('rejects a non-numeric multibulk count', () => {
    expectError('*abc\r\n', 'ERR Protocol error: invalid multibulk length');
  });

  it('rejects an empty multibulk count', () => {
    expectError('*\r\n', 'ERR Protocol error: invalid multibulk length');
  });

  it('rejects a multibulk count above the limit', () => {
    expectError('*1048577\r\n', 'ERR Protocol error: invalid multibulk length');
  });

  it('accepts a multibulk count exactly at the limit', () => {
    const parser = makeParser();
    parser.push(bytes('*1048576\r\n$4\r\nPING\r\n'));
    // Waits for the remaining arguments rather than rejecting the count.
    expect(parser.next()).toBeNull();
    expect(parser.state).toBe(ParserState.BULK_HEADER);
  });

  it('rejects a non-numeric bulk length', () => {
    expectError('*1\r\n$abc\r\n', 'ERR Protocol error: invalid bulk length');
  });

  it('rejects an empty bulk length', () => {
    expectError('*1\r\n$\r\n', 'ERR Protocol error: invalid bulk length');
  });

  it('rejects a negative bulk length: a request cannot hold a null bulk', () => {
    expectError('*1\r\n$-1\r\n', 'ERR Protocol error: invalid bulk length');
  });

  it('rejects a bulk length above the limit', () => {
    expectError('*1\r\n$536870913\r\n', 'ERR Protocol error: invalid bulk length');
  });

  it('accepts a bulk length exactly at the limit', () => {
    const parser = makeParser();
    parser.push(bytes('*1\r\n$536870912\r\n'));
    expect(parser.next()).toBeNull();
    expect(parser.state).toBe('bulk-body');
  });

  it('rejects a wrong type marker where an argument header belongs', () => {
    expectError('*1\r\n+PING\r\n', "ERR Protocol error: expected '$', got '+'");
    expectError('*1\r\n:5\r\n', "ERR Protocol error: expected '$', got ':'");
    expectError('*1\r\n*1\r\n', "ERR Protocol error: expected '$', got '*'");
  });

  it('reports unterminated inline input distinctly', () => {
    expectError('x'.repeat(2000), 'ERR Protocol error: too big inline request', {
      maxInlineRequestBytes: 1024,
    });
  });

  it('reports an unterminated multibulk count line distinctly', () => {
    expectError(`*${'9'.repeat(2000)}`, 'ERR Protocol error: too big mbulk count string', {
      maxInlineRequestBytes: 1024,
    });
  });

  it('reports an unterminated argument header distinctly', () => {
    // Three different messages for the same 64 KiB constant, one per parser
    // state. These were captured from the reference server; no amount of
    // reasoning would have produced the exact wording.
    expectError(`*1\r\n$${'9'.repeat(2000)}`, 'ERR Protocol error: too big bulk count string', {
      maxInlineRequestBytes: 1024,
    });
  });

  it('checks for the line ending before the $ marker', () => {
    // Unterminated junk where an argument header belongs is "too big bulk count
    // string", not "expected '$'" — the reference server searches for the
    // terminator first.
    expectError(`*1\r\n${'x'.repeat(2000)}`, 'ERR Protocol error: too big bulk count string', {
      maxInlineRequestBytes: 1024,
    });
  });

  it('rejects unbalanced quotes in an inline command', () => {
    expectError('ECHO "unterminated\r\n', 'ERR Protocol error: unbalanced quotes in request');
  });

  it('raises ProtocolError instances that the connection layer treats as fatal', () => {
    const parser = makeParser();
    parser.push(bytes('*abc\r\n'));
    try {
      parser.next();
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ProtocolError);
      expect(err.fatalToConnection).toBe(true);
    }
  });

  it('discards buffered input on failure so a doomed connection pins no memory', () => {
    const parser = makeParser({ maxInlineRequestBytes: 1024 });
    parser.push(bytes('x'.repeat(4000)));

    expect(() => parser.next()).toThrow();
    expect(parser.bufferedBytes).toBe(0);
    expect(parser.state).toBe(ParserState.COMMAND_START);
  });
});

describe('lenient body terminator', () => {
  // The reference server does not validate the two bytes after a bulk body; it
  // advances past them. MyRedis reproduces this rather than being stricter,
  // because a visible behavioural difference is worse than the leniency, and the
  // input is already bounded by the length limits.

  it('accepts a body followed by junk instead of CRLF', () => {
    const { commands } = parseAll('*1\r\n$4\r\nPINGXX\r\n');

    expect(asStrings(commands[0])).toEqual(['PING']);
    // The stray `\r\n` left behind is read as a blank inline line and ignored,
    // which is exactly what the reference server does.
    expect(commands).toHaveLength(1);
  });

  it('accepts a body followed by a doubled CR', () => {
    const { commands } = parseAll('*1\r\n$4\r\nPING\r\r\n');
    expect(commands).toHaveLength(1);
    expect(asStrings(commands[0])).toEqual(['PING']);
  });
});

describe('parser statistics', () => {
  it('counts parsed commands, split by framing', () => {
    const { parser } = parseAll(`${multibulk('PING')}PING\r\n${multibulk('ECHO', 'x')}`);

    expect(parser.stats).toMatchObject({
      commandsParsed: 3,
      inlineCommandsParsed: 1,
    });
  });

  it('counts every byte received, including bytes not yet parsed', () => {
    const parser = makeParser();
    parser.push(bytes('*1\r\n'));
    parser.push(bytes('$4\r\nPING\r\n'));

    expect(parser.stats.bytesReceived).toBe(14);
  });

  it('reports the current state and buffered size', () => {
    const parser = makeParser();
    parser.push(bytes('*2\r\n$4\r\nECHO\r\n$5\r\nab'));
    parser.next();

    expect(parser.stats).toMatchObject({ state: 'bulk-body', bufferedBytes: 2 });
  });
});

describe('reset and compact', () => {
  it('reset clears buffered input and partial state', () => {
    const parser = makeParser();
    parser.push(bytes('*2\r\n$4\r\nECHO\r\n$5\r\nab'));
    parser.next();
    parser.reset();

    expect(parser.bufferedBytes).toBe(0);
    expect(parser.state).toBe(ParserState.COMMAND_START);

    // A fresh command parses cleanly after a reset.
    parser.push(bytes(multibulk('PING')));
    expect(asStrings(parser.next())).toEqual(['PING']);
  });

  it('compact releases the buffer grown by one large request', () => {
    const parser = makeParser();
    const size = 1024 * 1024;
    parser.push(bytes(`*2\r\n$3\r\nSET\r\n$${size}\r\n`));
    parser.next();
    parser.push(Buffer.alloc(size, 0x61));
    parser.push(bytes('\r\n'));
    parser.next();

    expect(parser.bufferCapacity).toBeGreaterThan(size);
    expect(parser.compact()).toBe(true);
    expect(parser.bufferCapacity).toBeLessThan(size);
  });

  it('compact is a no-op for a normally sized buffer', () => {
    const { parser } = parseAll(multibulk('PING'));
    expect(parser.compact()).toBe(false);
  });
});
