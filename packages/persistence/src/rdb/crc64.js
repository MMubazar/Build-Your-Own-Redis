/**
 * CRC-64/Jones, the checksum in an RDB trailer.
 *
 * Redis appends eight bytes to every snapshot and refuses a file whose checksum does
 * not match, so getting this exactly right is the difference between a snapshot real
 * Redis loads and one it rejects as corrupt.
 *
 * ```
 * Name           crc-64-jones
 * Polynomial     0xad93d23594c935a9
 * Reflected      in and out
 * Initial value  0
 * Final xor      0
 * ```
 *
 * ## Implementation
 *
 * A reflected CRC processes the low bit first, so the table-driven form is
 *
 * ```
 * crc = (crc >>> 8) ^ table[(crc ^ byte) & 0xff]
 * ```
 *
 * with a table built from the **bit-reversed** polynomial. JavaScript has no 64-bit
 * integer arithmetic outside `BigInt`, and a `BigInt` operation per byte would make
 * checksumming a large snapshot the slowest part of saving it. So the table is built
 * once with `BigInt` — 2048 operations at module load — and stored as two
 * `Uint32Array`s, after which the hot loop touches nothing but 32-bit integers.
 */

const POLYNOMIAL = 0xad93d23594c935a9n;
const MASK64 = (1n << 64n) - 1n;

/** Reverses the bit order of a 64-bit value, which is what "reflected" means. */
function reverse64(value) {
  let out = 0n;
  for (let i = 0n; i < 64n; i += 1n) {
    out = (out << 1n) | ((value >> i) & 1n);
  }
  return out;
}

const TABLE_HIGH = new Uint32Array(256);
const TABLE_LOW = new Uint32Array(256);

{
  const reflected = reverse64(POLYNOMIAL);
  for (let index = 0; index < 256; index += 1) {
    let crc = BigInt(index);
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1n) === 1n ? (crc >> 1n) ^ reflected : crc >> 1n;
      crc &= MASK64;
    }
    TABLE_HIGH[index] = Number(crc >> 32n);
    TABLE_LOW[index] = Number(crc & 0xffffffffn);
  }
}

/**
 * @param {Buffer} bytes
 * @param {{ high: number, low: number }} [seed] To checksum in chunks.
 * @returns {{ high: number, low: number }} the two halves, unsigned
 */
export function crc64(bytes, seed = { high: 0, low: 0 }) {
  let high = seed.high >>> 0;
  let low = seed.low >>> 0;

  for (let i = 0; i < bytes.length; i += 1) {
    const index = (low ^ bytes[i]) & 0xff;
    // A 64-bit right shift by 8, done on the halves: the low word takes the top 24
    // bits of itself plus the bottom 8 bits of the high word.
    const shiftedLow = ((low >>> 8) | (high << 24)) >>> 0;
    const shiftedHigh = high >>> 8;
    low = (shiftedLow ^ TABLE_LOW[index]) >>> 0;
    high = (shiftedHigh ^ TABLE_HIGH[index]) >>> 0;
  }

  return { high, low };
}

/**
 * The eight trailer bytes, little-endian as Redis writes them.
 *
 * @param {Buffer} bytes everything before the trailer
 * @returns {Buffer}
 */
export function crc64Trailer(bytes) {
  const { high, low } = crc64(bytes);
  const out = Buffer.allocUnsafe(8);
  out.writeUInt32LE(low, 0);
  out.writeUInt32LE(high, 4);
  return out;
}
