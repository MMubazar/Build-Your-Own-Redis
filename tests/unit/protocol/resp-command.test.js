import { describe, it, expect } from 'vitest';
import { RespCommand } from '@myredis/protocol';

const command = (...args) => new RespCommand(args.map((a) => Buffer.from(a, 'latin1')));

describe('naming', () => {
  it('upper-cases the name for case-insensitive lookup', () => {
    expect(command('set', 'k', 'v').name).toBe('SET');
    expect(command('SeT', 'k', 'v').name).toBe('SET');
  });

  it('keeps the raw name for the unknown-command error', () => {
    // The reference server echoes the client's own spelling back:
    // "unknown command `bAdCmD`".
    expect(command('bAdCmD').rawName).toBe('bAdCmD');
  });

  it('computes the name once', () => {
    const cmd = command('get', 'k');
    expect(cmd.name).toBe('GET');
    expect(cmd.name).toBe('GET');
  });

  it('handles an empty command name', () => {
    expect(command('', 'x').name).toBe('');
    expect(command('', 'x').rawName).toBe('');
  });

  it('does not corrupt a non-ASCII name, since latin1 is lossless', () => {
    const raw = Buffer.from([0xff, 0xfe]);
    expect(new RespCommand([raw]).rawName.length).toBe(2);
  });
});

describe('arguments', () => {
  it('counts the command name in argc, matching a declared arity', () => {
    // `GET key` is arity 2 in Redis, not 1: argv[0] is the command.
    expect(command('GET', 'key').argc).toBe(2);
    expect(command('PING').argc).toBe(1);
  });

  it('exposes the full vector including the name', () => {
    expect(command('SET', 'k', 'v').args.map((a) => a.toString())).toEqual(['SET', 'k', 'v']);
  });

  it('exposes argv as the arguments after the name', () => {
    expect(command('SET', 'k', 'v').argv.map((a) => a.toString())).toEqual(['k', 'v']);
    expect(command('PING').argv).toEqual([]);
  });

  it('indexes absolutely, where 0 is the name', () => {
    const cmd = command('SET', 'k', 'v');
    expect(cmd.arg(0).toString()).toBe('SET');
    expect(cmd.arg(2).toString()).toBe('v');
    expect(cmd.arg(9)).toBeUndefined();
  });

  it('returns Buffers so values stay binary safe', () => {
    expect(Buffer.isBuffer(command('SET', 'k', 'v').arg(2))).toBe(true);
  });
});

describe('decoding helpers', () => {
  it('decodes an argument as UTF-8', () => {
    const cmd = new RespCommand([Buffer.from('SET'), Buffer.from('héllo', 'utf8')]);
    expect(cmd.argAsString(1)).toBe('héllo');
  });

  it('decodes an argument as latin1 without loss on arbitrary bytes', () => {
    const cmd = new RespCommand([Buffer.from('SET'), Buffer.from([0xff, 0x80])]);
    // utf8 would replace these with U+FFFD; latin1 round-trips every byte.
    expect(cmd.argAsLatin1(1).charCodeAt(0)).toBe(0xff);
    expect(cmd.argAsLatin1(1).charCodeAt(1)).toBe(0x80);
  });

  it('returns undefined past the end', () => {
    expect(command('PING').argAsString(3)).toBeUndefined();
  });
});

describe('metadata', () => {
  it('reports the total argument byte length', () => {
    expect(command('SET', 'key', 'value').byteLength).toBe(3 + 3 + 5);
  });

  it('records how the command was framed', () => {
    expect(new RespCommand([Buffer.from('PING')], true).inline).toBe(true);
    expect(new RespCommand([Buffer.from('PING')], false).inline).toBe(false);
    expect(new RespCommand([Buffer.from('PING')]).inline).toBe(false);
  });
});

describe('toDebugString', () => {
  it('renders a readable command', () => {
    expect(command('SET', 'user:1', 'Mubazar').toDebugString()).toBe('SET user:1 Mubazar');
  });

  it('escapes non-printable bytes so a binary value cannot corrupt a log line', () => {
    const cmd = new RespCommand([Buffer.from('SET'), Buffer.from('k'), Buffer.from([0x00, 0x1b])]);
    expect(cmd.toDebugString()).toBe('SET k \\x00\\x1b');
  });

  it('truncates a long argument', () => {
    const cmd = new RespCommand([Buffer.from('SET'), Buffer.from('k'), Buffer.alloc(500, 0x61)]);
    const rendered = cmd.toDebugString({ maxArgLength: 8 });

    expect(rendered).toBe('SET k aaaaaaaa…');
  });

  it('summarises a long argument list', () => {
    const cmd = new RespCommand(
      ['MSET', ...Array.from({ length: 20 }, (_, i) => `k${i}`)].map((a) => Buffer.from(a)),
    );
    expect(cmd.toDebugString({ maxArgs: 3 })).toBe('MSET k0 k1 …+18');
  });
});
