import { CR, LF } from './constants.js';

const MINIMUM_CAPACITY = 1024;

/**
 * A growable byte queue: append at the tail, consume from the head.
 *
 * ## Why not `Buffer.concat`
 *
 * The obvious implementation — keep a `Buffer`, and on each socket chunk do
 * `buffer = Buffer.concat([leftover, chunk])` — is **O(n²)** for any value that
 * spans many packets. A 512 MiB bulk string arriving in 64 KiB chunks would copy
 * roughly 2 TiB of data before the value was complete. That is not a micro
 * optimisation; it is the difference between working and not.
 *
 * This class keeps one allocation with a read cursor and a write cursor, and grows
 * by doubling. Appending is amortised O(1) per byte. When the unread bytes already
 * fit in the existing allocation it compacts instead of growing, so a long-lived
 * connection pipelining small commands never reallocates at all.
 *
 * ```
 *   #buf   [ consumed          | unread            | free            ]
 *          0                 #start              #end          capacity
 * ```
 *
 * ## Views are transient
 *
 * {@link view} returns a zero-copy `subarray` for parsing headers without
 * allocating. It is invalidated by the next {@link append}, {@link read} or
 * {@link skip} — compaction and growth both move bytes. Anything that outlives the
 * current parse step must go through {@link read}, which copies.
 */
export class ByteBuffer {
  /** @type {Buffer} */
  #buf;
  #start = 0;
  #end = 0;
  #initialCapacity;

  /**
   * @param {object} [options]
   * @param {number} [options.initialCapacity=16384] Comfortably larger than a
   *   typical pipelined batch, so the common case never grows.
   */
  constructor({ initialCapacity = 16 * 1024 } = {}) {
    this.#initialCapacity = Math.max(initialCapacity, MINIMUM_CAPACITY);
    this.#buf = Buffer.allocUnsafe(this.#initialCapacity);
  }

  /** Unread bytes. */
  get length() {
    return this.#end - this.#start;
  }

  get capacity() {
    return this.#buf.length;
  }

  get isEmpty() {
    return this.#start === this.#end;
  }

  /**
   * Copies `chunk` onto the tail.
   *
   * The copy is deliberate. Handing out subarrays of a socket chunk would alias
   * memory Node may reuse, and every parsed value ends up in the database, so it
   * has to be owned. Redis makes the same trade with its per-client query buffer.
   *
   * @param {Buffer} chunk
   */
  append(chunk) {
    if (chunk.length === 0) return;
    this.#reserve(chunk.length);
    chunk.copy(this.#buf, this.#end);
    this.#end += chunk.length;
  }

  #reserve(extra) {
    // Fits in the free tail: nothing to do.
    if (this.#end + extra <= this.#buf.length) return;

    const used = this.length;

    // Fits once the consumed prefix is reclaimed: slide instead of allocating.
    if (used + extra <= this.#buf.length) {
      if (used > 0) this.#buf.copy(this.#buf, 0, this.#start, this.#end);
      this.#start = 0;
      this.#end = used;
      return;
    }

    let capacity = Math.max(this.#buf.length, MINIMUM_CAPACITY);
    while (capacity < used + extra) capacity *= 2;

    const next = Buffer.allocUnsafe(capacity);
    if (used > 0) this.#buf.copy(next, 0, this.#start, this.#end);
    this.#buf = next;
    this.#start = 0;
    this.#end = used;
  }

  /**
   * Pre-sizes the allocation for a value whose length is already known from its
   * header, avoiding a doubling sequence for one large bulk string.
   *
   * @param {number} bytes
   */
  reserveTotal(bytes) {
    if (bytes > this.length) this.#reserve(bytes - this.length);
  }

  /**
   * Byte at a relative index. Returns `undefined` past the end.
   * @param {number} index
   */
  peek(index) {
    const at = this.#start + index;
    return at < this.#end ? this.#buf[at] : undefined;
  }

  /**
   * Relative index of the first `\r` that is followed by `\n`, or -1.
   *
   * Both bytes must be present: a lone trailing `\r` means the terminator is
   * split across packets and the line is not yet complete.
   *
   * @param {number} [from=0]
   * @returns {number}
   */
  indexOfCRLF(from = 0) {
    let at = this.#buf.indexOf(CR, this.#start + from);
    while (at !== -1 && at + 1 < this.#end) {
      if (this.#buf[at + 1] === LF) return at - this.#start;
      at = this.#buf.indexOf(CR, at + 1);
    }
    return -1;
  }

  /**
   * Relative index of the first `\n`, or -1.
   *
   * Inline commands accept a bare LF as well as CRLF, because `nc` and `telnet`
   * send LF while most clients send CRLF, and Redis accepts both.
   *
   * @param {number} [from=0]
   * @returns {number}
   */
  indexOfLF(from = 0) {
    const at = this.#buf.indexOf(LF, this.#start + from);
    return at === -1 || at >= this.#end ? -1 : at - this.#start;
  }

  /**
   * Zero-copy view of a relative range. **Invalidated by the next mutation.**
   * @param {number} from
   * @param {number} to
   * @returns {Buffer}
   */
  view(from, to) {
    return this.#buf.subarray(this.#start + from, this.#start + to);
  }

  /**
   * Copies `n` bytes out and advances the read cursor.
   * @param {number} n
   * @returns {Buffer}
   */
  read(n) {
    const out = Buffer.allocUnsafe(n);
    this.#buf.copy(out, 0, this.#start, this.#start + n);
    this.#start += n;
    if (this.#start === this.#end) this.clear();
    return out;
  }

  /**
   * Advances the read cursor without copying.
   * @param {number} n
   */
  skip(n) {
    this.#start += n;
    if (this.#start >= this.#end) this.clear();
  }

  /** Drops all buffered bytes. Used after a protocol error, and on close. */
  clear() {
    this.#start = 0;
    this.#end = 0;
  }

  /**
   * Parses a decimal integer from a relative range, with Redis' strictness:
   * an optional leading `-`, then digits only. No `+`, no whitespace, no
   * exponent, no decimal point, and an empty range is invalid.
   *
   * Returns `NaN` for anything invalid — including a value too large to represent
   * exactly — so the caller can raise the protocol error appropriate to its state
   * (`invalid multibulk length` vs `invalid bulk length`).
   *
   * @param {number} from
   * @param {number} to
   * @returns {number}
   */
  parseInteger(from, to) {
    let at = this.#start + from;
    const end = this.#start + to;
    if (at >= end) return Number.NaN;

    let negative = false;
    if (this.#buf[at] === 0x2d) {
      negative = true;
      at += 1;
      if (at >= end) return Number.NaN;
    }

    let value = 0;
    while (at < end) {
      const digit = this.#buf[at] - 0x30;
      if (digit < 0 || digit > 9) return Number.NaN;
      value = value * 10 + digit;
      // Bail out before precision is silently lost. Redis rejects on 64-bit
      // overflow; JavaScript's exact-integer range is smaller, and both ends up
      // far beyond any legal length, so the stricter bound is harmless.
      if (value > Number.MAX_SAFE_INTEGER) return Number.NaN;
      at += 1;
    }

    return negative ? -value : value;
  }

  /**
   * Releases an oversized allocation once the burst that caused it is over, so a
   * single large request does not permanently pin memory per connection. Redis
   * does the equivalent in its client cron.
   *
   * @param {number} [threshold] Capacity above which shrinking is considered.
   * @returns {boolean} whether the buffer was reallocated
   */
  shrinkIfOversized(threshold = this.#initialCapacity * 4) {
    if (this.#buf.length <= threshold) return false;
    if (this.length > this.#initialCapacity) return false;

    const used = this.length;
    const next = Buffer.allocUnsafe(this.#initialCapacity);
    if (used > 0) this.#buf.copy(next, 0, this.#start, this.#end);
    this.#buf = next;
    this.#start = 0;
    this.#end = used;
    return true;
  }

  /** Debug helper. Copies, so never use it on a hot path. */
  toString(encoding = 'latin1') {
    return this.#buf.toString(encoding, this.#start, this.#end);
  }
}
