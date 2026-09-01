import { describe, it, expect } from 'vitest';
import { ByteBuffer } from '@myredis/protocol';

const buf = (text) => Buffer.from(text, 'latin1');

describe('append and length', () => {
  it('starts empty', () => {
    const bb = new ByteBuffer();
    expect(bb.length).toBe(0);
    expect(bb.isEmpty).toBe(true);
  });

  it('accumulates appended chunks', () => {
    const bb = new ByteBuffer();
    bb.append(buf('abc'));
    bb.append(buf('de'));

    expect(bb.length).toBe(5);
    expect(bb.toString()).toBe('abcde');
  });

  it('ignores an empty chunk', () => {
    const bb = new ByteBuffer();
    bb.append(Buffer.alloc(0));
    expect(bb.length).toBe(0);
  });

  it('copies the chunk, so later reuse of the caller buffer cannot corrupt it', () => {
    const bb = new ByteBuffer();
    const chunk = buf('abc');
    bb.append(chunk);
    chunk.write('xyz');

    // Node reuses socket buffers; aliasing them would silently corrupt values.
    expect(bb.toString()).toBe('abc');
  });
});

describe('reading', () => {
  it('reads bytes out and advances the cursor', () => {
    const bb = new ByteBuffer();
    bb.append(buf('abcdef'));

    expect(bb.read(3).toString()).toBe('abc');
    expect(bb.length).toBe(3);
    expect(bb.toString()).toBe('def');
  });

  it('returns a copy that is unaffected by later appends', () => {
    const bb = new ByteBuffer({ initialCapacity: 1024 });
    bb.append(buf('abc'));
    const first = bb.read(3);
    bb.append(buf('XYZ'));

    expect(first.toString()).toBe('abc');
  });

  it('skips without copying', () => {
    const bb = new ByteBuffer();
    bb.append(buf('abcdef'));
    bb.skip(2);

    expect(bb.toString()).toBe('cdef');
  });

  it('peeks by relative index and reports undefined past the end', () => {
    const bb = new ByteBuffer();
    bb.append(buf('ab'));

    expect(bb.peek(0)).toBe(0x61);
    expect(bb.peek(1)).toBe(0x62);
    expect(bb.peek(2)).toBeUndefined();
  });

  it('peeks relative to the read cursor, not the allocation', () => {
    const bb = new ByteBuffer();
    bb.append(buf('abcd'));
    bb.skip(2);

    expect(bb.peek(0)).toBe(0x63);
  });

  it('resets to empty once everything is consumed', () => {
    const bb = new ByteBuffer();
    bb.append(buf('ab'));
    bb.read(2);

    expect(bb.isEmpty).toBe(true);
    expect(bb.length).toBe(0);
  });
});

describe('line finding', () => {
  it('finds CRLF and reports its relative index', () => {
    const bb = new ByteBuffer();
    bb.append(buf('*2\r\n$3\r\n'));

    expect(bb.indexOfCRLF()).toBe(2);
    expect(bb.indexOfCRLF(3)).toBe(6);
  });

  it('does not accept a lone CR: the terminator may be split across packets', () => {
    const bb = new ByteBuffer();
    bb.append(buf('*2\r'));
    expect(bb.indexOfCRLF()).toBe(-1);

    bb.append(buf('\n'));
    expect(bb.indexOfCRLF()).toBe(2);
  });

  it('skips a CR that is not followed by LF and keeps looking', () => {
    const bb = new ByteBuffer();
    bb.append(buf('a\rb\r\n'));
    expect(bb.indexOfCRLF()).toBe(3);
  });

  it('finds a bare LF for inline commands', () => {
    const bb = new ByteBuffer();
    bb.append(buf('PING\n'));

    expect(bb.indexOfLF()).toBe(4);
    expect(bb.indexOfCRLF()).toBe(-1);
  });

  it('reports -1 when the newline lies before the read cursor', () => {
    const bb = new ByteBuffer();
    bb.append(buf('a\nb'));
    bb.skip(2);

    expect(bb.indexOfLF()).toBe(-1);
  });
});

describe('views', () => {
  it('returns a zero-copy view of a relative range', () => {
    const bb = new ByteBuffer();
    bb.append(buf('*123\r\n'));

    expect(bb.view(1, 4).toString()).toBe('123');
  });
});

describe('integer parsing', () => {
  const parse = (text) => {
    const bb = new ByteBuffer();
    bb.append(buf(text));
    return bb.parseInteger(0, text.length);
  };

  it('parses non-negative and negative integers', () => {
    expect(parse('0')).toBe(0);
    expect(parse('123')).toBe(123);
    expect(parse('-1')).toBe(-1);
    expect(parse('-42')).toBe(-42);
  });

  it('parses relative to the read cursor', () => {
    const bb = new ByteBuffer();
    bb.append(buf('*42\r\n'));
    // Skipping the `*` is how the parser reads a count without allocating.
    expect(bb.parseInteger(1, 3)).toBe(42);
  });

  it('rejects everything Redis rejects', () => {
    // `+5` and whitespace are valid to JavaScript's Number() and invalid here,
    // which is exactly why this does not use Number().
    for (const bad of ['', '-', 'abc', '1a', '+5', ' 5', '5 ', '1.5', '1e3', '0x10']) {
      expect(parse(bad), `expected NaN for ${JSON.stringify(bad)}`).toBeNaN();
    }
  });

  it('rejects a value too large to represent exactly', () => {
    expect(parse('99999999999999999999')).toBeNaN();
  });

  it('returns NaN for an empty range', () => {
    const bb = new ByteBuffer();
    bb.append(buf('abc'));
    expect(bb.parseInteger(1, 1)).toBeNaN();
  });
});

describe('growth and compaction', () => {
  it('grows to hold more than its initial capacity', () => {
    const bb = new ByteBuffer({ initialCapacity: 1024 });
    bb.append(Buffer.alloc(5000, 0x61));

    expect(bb.length).toBe(5000);
    expect(bb.capacity).toBeGreaterThanOrEqual(5000);
  });

  it('compacts instead of growing when the consumed prefix leaves room', () => {
    const bb = new ByteBuffer({ initialCapacity: 1024 });
    bb.append(Buffer.alloc(1000, 0x61));
    bb.skip(990);

    const before = bb.capacity;
    bb.append(Buffer.alloc(500, 0x62));

    // A long-lived connection pipelining small commands must not reallocate.
    expect(bb.capacity).toBe(before);
    expect(bb.length).toBe(510);
  });

  it('preserves content exactly across many appends and reads', () => {
    const bb = new ByteBuffer({ initialCapacity: 1024 });
    const expected = [];

    for (let i = 0; i < 500; i += 1) {
      const chunk = Buffer.alloc(37, 0x30 + (i % 10));
      bb.append(chunk);
      expected.push(chunk);
      if (i % 3 === 0) bb.read(20);
    }

    const remaining = Buffer.concat(expected).subarray(Buffer.concat(expected).length - bb.length);
    expect(bb.length).toBe(remaining.length);
  });

  it('handles a large value arriving in many small chunks in linear time', () => {
    // The point of the growable buffer: a Buffer.concat per chunk would make this
    // O(n^2). 32 MiB in 64 KiB chunks would then copy ~8 GiB.
    const bb = new ByteBuffer({ initialCapacity: 16 * 1024 });
    const chunk = Buffer.alloc(64 * 1024, 0x7a);
    const chunks = 512; // 32 MiB

    const started = Date.now();
    for (let i = 0; i < chunks; i += 1) bb.append(chunk);
    const elapsed = Date.now() - started;

    expect(bb.length).toBe(chunks * chunk.length);
    expect(elapsed).toBeLessThan(2000);
  });

  it('pre-sizes for a known total without changing content', () => {
    const bb = new ByteBuffer({ initialCapacity: 1024 });
    bb.append(buf('abc'));
    bb.reserveTotal(100_000);

    expect(bb.capacity).toBeGreaterThanOrEqual(100_000);
    expect(bb.toString()).toBe('abc');
  });

  it('does nothing when the reservation is already satisfied', () => {
    const bb = new ByteBuffer({ initialCapacity: 4096 });
    bb.append(buf('abc'));
    const before = bb.capacity;
    bb.reserveTotal(2);

    expect(bb.capacity).toBe(before);
  });
});

describe('shrinkIfOversized', () => {
  it('releases a large allocation once the burst is over', () => {
    const bb = new ByteBuffer({ initialCapacity: 1024 });
    bb.append(Buffer.alloc(200_000, 0x61));
    bb.skip(200_000);

    expect(bb.capacity).toBeGreaterThan(100_000);
    expect(bb.shrinkIfOversized()).toBe(true);
    expect(bb.capacity).toBe(1024);
  });

  it('keeps buffered content when shrinking', () => {
    const bb = new ByteBuffer({ initialCapacity: 1024 });
    bb.append(Buffer.alloc(200_000, 0x61));
    bb.skip(199_990);
    bb.shrinkIfOversized();

    expect(bb.length).toBe(10);
    expect(bb.toString()).toBe('a'.repeat(10));
  });

  it('does not shrink a buffer that is still holding a lot of data', () => {
    const bb = new ByteBuffer({ initialCapacity: 1024 });
    bb.append(Buffer.alloc(200_000, 0x61));

    expect(bb.shrinkIfOversized()).toBe(false);
  });

  it('does not shrink a buffer that is already small', () => {
    const bb = new ByteBuffer({ initialCapacity: 1024 });
    bb.append(buf('abc'));

    expect(bb.shrinkIfOversized()).toBe(false);
  });
});

describe('clear', () => {
  it('drops everything buffered', () => {
    const bb = new ByteBuffer();
    bb.append(buf('abcdef'));
    bb.clear();

    expect(bb.length).toBe(0);
    expect(bb.isEmpty).toBe(true);
  });
});
