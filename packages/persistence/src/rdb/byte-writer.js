import { LengthEncoding, StringEncoding } from './constants.js';

/** Doubling growth, so appending n bytes across many calls stays amortised O(n). */
const INITIAL_CAPACITY = 64 * 1024;

/**
 * A growable buffer that knows how RDB encodes its primitives.
 *
 * Deliberately separate from the thing that decides *what* to write. `serialise.js`
 * walks the keyspace and never touches a byte offset; this file moves bytes and never
 * knows what a key is. That split is what makes the encodings testable on their own —
 * and they need to be, because every one of them is a place where a wrong byte produces
 * a file that loads successfully and contains the wrong data.
 */
export class RdbByteWriter {
  #buffer = Buffer.allocUnsafe(INITIAL_CAPACITY);
  #length = 0;

  /**
   * Bytes written so far.
   *
   * Named `size` rather than `length` because {@link RdbByteWriter#length} is the method
   * that writes a length *prefix* — two very different things that cannot share a name.
   */
  get size() {
    return this.#length;
  }

  /** The bytes written so far. A view, not a copy — do not keep it across writes. */
  view() {
    return this.#buffer.subarray(0, this.#length);
  }

  /** A copy, safe to keep. */
  toBuffer() {
    return Buffer.from(this.#buffer.subarray(0, this.#length));
  }

  #reserve(extra) {
    if (this.#length + extra <= this.#buffer.length) return;
    let capacity = this.#buffer.length * 2;
    while (capacity < this.#length + extra) capacity *= 2;
    const grown = Buffer.allocUnsafe(capacity);
    this.#buffer.copy(grown, 0, 0, this.#length);
    this.#buffer = grown;
  }

  byte(value) {
    this.#reserve(1);
    this.#buffer[this.#length] = value;
    this.#length += 1;
    return this;
  }

  bytes(source) {
    this.#reserve(source.length);
    source.copy(this.#buffer, this.#length);
    this.#length += source.length;
    return this;
  }

  /** Raw ASCII, for the header. Not a length-prefixed string. */
  ascii(text) {
    return this.bytes(Buffer.from(text, 'latin1'));
  }

  uint32LE(value) {
    this.#reserve(4);
    this.#buffer.writeUInt32LE(value >>> 0, this.#length);
    this.#length += 4;
    return this;
  }

  /**
   * An expiry, or any other 64-bit little-endian value.
   *
   * `BigInt` because a millisecond timestamp past 2255 exceeds `Number`'s exact integer
   * range, and `EXPIREAT` accepts one.
   */
  uint64LE(value) {
    this.#reserve(8);
    this.#buffer.writeBigUInt64LE(BigInt(value), this.#length);
    this.#length += 8;
    return this;
  }

  /** A binary double, which is how `ZSET_2` stores a score. */
  doubleLE(value) {
    this.#reserve(8);
    this.#buffer.writeDoubleLE(value, this.#length);
    this.#length += 8;
    return this;
  }

  /**
   * A length prefix.
   *
   * Four widths, chosen by size, with the discriminator in the top two bits. The
   * 14-bit and 32-bit forms are **big-endian** while everything else in the format is
   * little-endian — an inconsistency in RDB itself, not a mistake here.
   *
   * @param {number} value
   */
  length(value) {
    if (value < 1 << 6) {
      return this.byte(LengthEncoding.SIX_BIT | value);
    }
    if (value < 1 << 14) {
      return this.byte(LengthEncoding.FOURTEEN_BIT | (value >> 8)).byte(value & 0xff);
    }
    if (value <= 0xffffffff) {
      this.byte(LengthEncoding.THIRTY_TWO_BIT);
      this.#reserve(4);
      this.#buffer.writeUInt32BE(value >>> 0, this.#length);
      this.#length += 4;
      return this;
    }
    this.byte(LengthEncoding.SIXTY_FOUR_BIT);
    this.#reserve(8);
    this.#buffer.writeBigUInt64BE(BigInt(value), this.#length);
    this.#length += 8;
    return this;
  }

  /**
   * A string: either an integer encoding, or a length followed by the bytes.
   *
   * MyRedis never writes the third possibility, LZF compression. Compression is
   * optional per string — the loader looks at the encoding byte and decompresses only
   * what says it is compressed — so omitting it produces a larger file and never an
   * invalid one. Phase 14's loader will still have to *read* LZF, because real Redis
   * writes it by default.
   *
   * @param {Buffer} value
   */
  string(value) {
    const encodedAsInteger = tryIntegerEncoding(value);
    if (encodedAsInteger !== null) return this.bytes(encodedAsInteger);

    return this.length(value.length).bytes(value);
  }
}

/**
 * Encodes a string as an integer when — and only when — the integer renders back to
 * exactly the same bytes.
 *
 * The round-trip check is the whole point, and Redis does the same one. `"7"` may be
 * stored as an integer; `"007"`, `"+7"` and `"7 "` may not, because the loader would
 * hand back `"7"` and the client would see a value it never wrote. Getting this wrong
 * produces a file that loads perfectly and is quietly incorrect, which is the worst
 * kind of bug this format can have.
 *
 * @param {Buffer} value
 * @returns {Buffer | null} the encoded bytes, or null to store it as raw bytes
 */
function tryIntegerEncoding(value) {
  // A 64-bit integer never renders longer than 20 characters, so anything longer
  // cannot be one and is not worth parsing.
  if (value.length === 0 || value.length > 20) return null;

  const text = value.toString('latin1');
  if (!/^-?\d+$/.test(text)) return null;

  let parsed;
  try {
    parsed = BigInt(text);
  } catch {
    return null;
  }
  // The round trip: `007` parses to 7 and renders as `7`, so it is not encodable.
  if (parsed.toString() !== text) return null;

  if (parsed >= -128n && parsed <= 127n) {
    const out = Buffer.allocUnsafe(2);
    out[0] = StringEncoding.INT8;
    out.writeInt8(Number(parsed), 1);
    return out;
  }
  if (parsed >= -32768n && parsed <= 32767n) {
    const out = Buffer.allocUnsafe(3);
    out[0] = StringEncoding.INT16;
    out.writeInt16LE(Number(parsed), 1);
    return out;
  }
  if (parsed >= -2147483648n && parsed <= 2147483647n) {
    const out = Buffer.allocUnsafe(5);
    out[0] = StringEncoding.INT32;
    out.writeInt32LE(Number(parsed), 1);
    return out;
  }
  // Larger than int32: RDB has no int64 string encoding, so it stays raw bytes.
  return null;
}
