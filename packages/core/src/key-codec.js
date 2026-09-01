/**
 * Keys travel the wire as arbitrary bytes and must be usable as `Map` keys.
 *
 * A `Buffer` cannot be a `Map` key — lookup would compare by reference, so
 * `SET foo` followed by `GET foo` would miss. Something has to convert bytes to a
 * primitive, and the conversion has to be **lossless in both directions**, because
 * Redis keys are binary safe: `\x00\xff\xfe\x80` is a legal key, and so is the
 * empty string.
 *
 * `latin1` is that conversion. It maps each byte 0x00–0xff to the code point of
 * the same value and back, with no validation, no replacement characters and no
 * multi-byte sequences. `utf8` would be catastrophic here: `Buffer.from([0xff])`
 * decodes to `U+FFFD`, and every invalid sequence collapses onto the same key.
 *
 * Everything key-shaped goes through this module so the choice lives in one place
 * and cannot be made inconsistently somewhere else.
 *
 * Cost, stated honestly: a JavaScript string holds two bytes per code point, so a
 * key occupies roughly twice its wire size in memory, plus one decode per lookup.
 * Phase 15's memory accounting measures the stored form, not the wire form.
 */

/**
 * Wire bytes to the internal key string.
 *
 * @param {Buffer} buffer
 * @returns {string}
 */
export function encodeKey(buffer) {
  return buffer.toString('latin1');
}

/**
 * Internal key string back to wire bytes. Used whenever a key is *returned* to a
 * client, as `SCAN` and `KEYS` will do.
 *
 * @param {string} key
 * @returns {Buffer}
 */
export function decodeKey(key) {
  return Buffer.from(key, 'latin1');
}

/**
 * Byte length of a key. Because the encoding is one byte per code point, this is
 * exactly `key.length` — no re-encoding needed.
 *
 * @param {string} key
 * @returns {number}
 */
export function keyByteLength(key) {
  return key.length;
}
