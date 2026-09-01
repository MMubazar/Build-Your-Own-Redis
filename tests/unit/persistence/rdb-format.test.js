import { describe, it, expect } from 'vitest';
import { crc64, crc64Trailer, RdbByteWriter, buildZiplist } from '@myredis/persistence';

/**
 * The RDB encodings, one at a time.
 *
 * These are the tests that say *which* piece broke. `pnpm verify:rdb` proves the whole
 * file is right by having real Redis read it, but when that fails it fails as "the data
 * came back wrong" — with no clue whether the length prefix, the checksum or the ziplist
 * was at fault. Each of these pins one encoding to bytes taken from the format
 * definition or from a hex dump of a real snapshot.
 */

describe('crc64', () => {
  it('matches the published check value for crc-64-jones', () => {
    // The one number every implementation of this variant agrees on.
    const { high, low } = crc64(Buffer.from('123456789', 'latin1'));
    const hex = high.toString(16).padStart(8, '0') + low.toString(16).padStart(8, '0');
    expect(hex).toBe('e9c6d914c4b8d9ca');
  });

  it('starts at zero for no bytes', () => {
    expect(crc64(Buffer.alloc(0))).toEqual({ high: 0, low: 0 });
  });

  it('can be computed in pieces', () => {
    // Not just convenient: a large snapshot is checksummed as it is built.
    const whole = crc64(Buffer.from('the quick brown fox', 'latin1'));
    const first = crc64(Buffer.from('the quick ', 'latin1'));
    const both = crc64(Buffer.from('brown fox', 'latin1'), first);
    expect(both).toEqual(whole);
  });

  it('writes the trailer little-endian', () => {
    const trailer = crc64Trailer(Buffer.from('123456789', 'latin1'));
    // The same value as above, byte-reversed.
    expect(trailer.toString('hex')).toBe('cad9b8c414d9c6e9');
  });

  it('notices a single flipped bit', () => {
    const a = crc64(Buffer.from([0x00, 0x01, 0x02]));
    const b = crc64(Buffer.from([0x00, 0x01, 0x03]));
    expect(a).not.toEqual(b);
  });
});

describe('length prefixes', () => {
  const encoded = (value) => new RdbByteWriter().length(value).toBuffer().toString('hex');

  it('uses six bits up to 63', () => {
    expect(encoded(0)).toBe('00');
    expect(encoded(63)).toBe('3f');
  });

  it('uses fourteen big-endian bits up to 16383', () => {
    // `01` in the top two bits, then the value across the remaining fourteen.
    expect(encoded(64)).toBe('4040');
    expect(encoded(16383)).toBe('7fff');
  });

  it('uses a 32-bit big-endian form above that', () => {
    expect(encoded(16384)).toBe('8000004000');
    expect(encoded(0xffffffff)).toBe('80ffffffff');
  });

  it('uses the 64-bit form beyond a 32-bit length', () => {
    expect(encoded(0x1_0000_0000)).toBe('810000000100000000');
  });
});

describe('string encoding', () => {
  const encoded = (value) =>
    new RdbByteWriter().string(Buffer.from(value, 'latin1')).toBuffer().toString('hex');

  it('stores short integers as integers', () => {
    expect(encoded('0')).toBe('c000');
    expect(encoded('42')).toBe('c02a');
    expect(encoded('-1')).toBe('c0ff');
    expect(encoded('300')).toBe('c12c01'); // int16, little-endian
    expect(encoded('-30000')).toBe('c1d08a');
    expect(encoded('2000000000')).toBe('c200943577'); // int32
  });

  it('refuses to integer-encode anything that would not render back identically', () => {
    // The round-trip guard, and the reason it exists: `007` would come back as `7`,
    // which is a file that loads perfectly and holds the wrong value.
    for (const text of ['007', '+7', '-0', ' 7', '7 ', '', '1.0', '1e3', '0x10']) {
      const hex = encoded(text);
      expect(hex.startsWith('c0') || hex.startsWith('c1') || hex.startsWith('c2'), text).toBe(
        false,
      );
    }
  });

  it('leaves an integer too large for int32 as raw bytes', () => {
    // RDB has no int64 string encoding.
    expect(encoded('9223372036854775807')).toBe(
      `13${Buffer.from('9223372036854775807', 'latin1').toString('hex')}`,
    );
  });

  it('length-prefixes everything else', () => {
    expect(encoded('hi')).toBe(`02${Buffer.from('hi').toString('hex')}`);
    expect(encoded('')).toBe('00');
  });

  it('is binary safe', () => {
    const value = Buffer.from([0x00, 0xff, 0x80]);
    const bytes = new RdbByteWriter().string(value).toBuffer();
    expect(bytes.toString('hex')).toBe(`03${value.toString('hex')}`);
  });
});

describe('ziplist', () => {
  it('matches the bytes real Redis writes for a two-element list', () => {
    // Taken from a hex dump of a reference snapshot of `RPUSH L a b`.
    const built = buildZiplist([Buffer.from('a'), Buffer.from('b')]);
    expect(built.toString('hex')).toBe('110000000d0000000200000161030162ff');
  });

  it('has a coherent header', () => {
    const built = buildZiplist([Buffer.from('alpha'), Buffer.from('beta')]);
    expect(built.readUInt32LE(0)).toBe(built.length); // zlbytes counts itself
    expect(built.readUInt16LE(8)).toBe(2); // zllen
    expect(built[built.length - 1]).toBe(0xff); // terminator
    // zltail points at the last entry, which must start with its prevlen.
    const tail = built.readUInt32LE(4);
    expect(tail).toBeLessThan(built.length - 1);
    expect(built[tail]).toBe(1 + 1 + 5); // the previous entry was prevlen+encoding+"alpha"
  });

  it('encodes an empty ziplist the way Redis does', () => {
    // 11 bytes, tail pointing at the terminator.
    const built = buildZiplist([]);
    expect(built.toString('hex')).toBe('0b0000000a0000000000ff');
  });

  it('switches to the five-byte prevlen after a long entry', () => {
    const built = buildZiplist([Buffer.alloc(300, 0x61), Buffer.from('x')]);
    // header 10 + (1 + 2 + 300) + (5 + 1 + 1) + terminator 1
    expect(built.length).toBe(321);
    expect(built.readUInt32LE(0)).toBe(321);
    expect(built.readUInt32LE(4)).toBe(313);
    // The second entry begins with 0xFE, the marker for a 32-bit prevlen.
    expect(built[313]).toBe(0xfe);
    expect(built.readUInt32LE(314)).toBe(303);
  });

  it('uses the fourteen-bit length form for a medium entry', () => {
    const built = buildZiplist([Buffer.alloc(200, 0x62)]);
    // prevlen 0, then `01` in the top bits with 200 across fourteen bits.
    expect(built[10]).toBe(0);
    expect(built[11]).toBe(0x40 | (200 >> 8));
    expect(built[12]).toBe(200 & 0xff);
  });

  it('uses the 32-bit length form for a large entry', () => {
    const built = buildZiplist([Buffer.alloc(20000, 0x63)]);
    expect(built[11]).toBe(0x80);
    expect(built.readUInt32BE(12)).toBe(20000);
  });

  it('is binary safe', () => {
    const element = Buffer.from([0x00, 0xff]);
    const built = buildZiplist([element]);
    expect(built.subarray(12, 14)).toEqual(element);
  });
});

describe('the byte writer', () => {
  it('grows past its initial capacity without losing anything', () => {
    const writer = new RdbByteWriter();
    const chunk = Buffer.alloc(1024, 0x5a);
    for (let i = 0; i < 200; i += 1) writer.bytes(chunk);

    const out = writer.toBuffer();
    expect(out.length).toBe(200 * 1024);
    expect(out.every((b) => b === 0x5a)).toBe(true);
  });

  it('writes a double the way ZSET_2 stores a score', () => {
    const bytes = new RdbByteWriter().doubleLE(1.5).toBuffer();
    expect(bytes.readDoubleLE(0)).toBe(1.5);

    for (const score of [0, -0, Infinity, -Infinity, Math.PI, 1e-300, Number.MAX_VALUE]) {
      const round = new RdbByteWriter().doubleLE(score).toBuffer().readDoubleLE(0);
      expect(Object.is(round, score)).toBe(true);
    }
  });

  it('writes a 64-bit expiry beyond the safe integer range', () => {
    const far = 2n ** 53n + 7n;
    const bytes = new RdbByteWriter().uint64LE(far).toBuffer();
    expect(bytes.readBigUInt64LE(0)).toBe(far);
  });

  it('gives a view without copying and a buffer that is safe to keep', () => {
    const writer = new RdbByteWriter().ascii('REDIS');
    const view = writer.view();
    const copy = writer.toBuffer();

    writer.ascii('0009');
    // The view tracked the writer; the copy did not.
    expect(copy.toString('latin1')).toBe('REDIS');
    expect(view.length).toBe(5);
    expect(writer.view().toString('latin1')).toBe('REDIS0009');
  });
});
