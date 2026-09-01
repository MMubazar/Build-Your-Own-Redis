/**
 * The ziplist, built just far enough to store a list.
 *
 * MyRedis would rather not know about ziplists at all — its lists are ring buffers and
 * the simple `RDB_TYPE_LIST` encoding would express them in three lines. But **Redis
 * 6.0 cannot read `RDB_TYPE_LIST`**: the case was removed from `rdbLoadObject` when
 * quicklists replaced linked lists, so a file using it loads as a corrupt snapshot.
 * The only list encoding 6.0 accepts is `LIST_QUICKLIST`, which is a sequence of
 * ziplists. So a ziplist writer it is.
 *
 * ## The layout
 *
 * ```
 * <zlbytes uint32 LE>  total size, this field included
 * <zltail  uint32 LE>  offset of the last entry, for O(1) tail access
 * <zllen   uint16 LE>  entry count, or 0xFFFF meaning "count them yourself"
 * <entry>...
 * <0xFF>               terminator
 * ```
 *
 * and each entry is
 *
 * ```
 * <prevlen> <encoding> <data>
 * ```
 *
 * `prevlen` is what makes a ziplist walkable backwards, and it is the field most
 * easily got wrong: one byte when the previous entry was shorter than 254 bytes, and
 * otherwise `0xFE` followed by a 32-bit little-endian length.
 *
 * ## Only string entries
 *
 * A real ziplist also has integer encodings — `"42"` can be stored as one byte plus a
 * two-byte int. This writer never uses them. Both forms are valid and a reader handles
 * either, so the difference is purely size: a list of numbers takes a few bytes more
 * than Redis would use. Choosing the smaller encoding would mean duplicating Redis'
 * integer-detection rules with no correctness gain, and every place those rules are
 * duplicated is a place they can drift.
 *
 * That is also why the goal here is "real Redis loads this file and the data is right",
 * not "the bytes match what Redis would have written". Byte identity would require
 * matching every encoding heuristic — ziplist thresholds, integer forms, LZF — and each
 * one is a thing that can silently diverge. Round-tripping the *data* is the property
 * worth having, and it is the one the differential harness checks.
 */

/** Above this, `prevlen` needs five bytes instead of one. */
const PREVLEN_LARGE = 254;
/** `zllen` saturates here; a reader then walks the entries to count them. */
const ZLLEN_MAX = 0xffff;

const ENCODING_6BIT = 0x00;
const ENCODING_14BIT = 0x40;
const ENCODING_32BIT = 0x80;
const ZIPLIST_END = 0xff;

/** Bytes an entry needs to record how long the previous one was. */
function prevlenSize(previousEntryBytes) {
  return previousEntryBytes < PREVLEN_LARGE ? 1 : 5;
}

/** Bytes the length prefix of a string entry needs. */
function encodingSize(length) {
  if (length < 64) return 1;
  if (length < 16384) return 2;
  return 5;
}

/**
 * Builds one ziplist holding the given elements.
 *
 * @param {Buffer[]} elements
 * @returns {Buffer}
 */
export function buildZiplist(elements) {
  // Sized exactly rather than grown, because the header has to be back-filled with the
  // total and the tail offset anyway — so the size has to be known regardless.
  let total = 4 + 4 + 2 + 1; // zlbytes + zltail + zllen + terminator
  let previousEntryBytes = 0;
  const entrySizes = new Array(elements.length);

  for (let i = 0; i < elements.length; i += 1) {
    const size =
      prevlenSize(previousEntryBytes) + encodingSize(elements[i].length) + elements[i].length;
    entrySizes[i] = size;
    total += size;
    previousEntryBytes = size;
  }

  const out = Buffer.allocUnsafe(total);
  let at = 10; // past the header
  let lastEntryOffset = 10;
  previousEntryBytes = 0;

  for (let i = 0; i < elements.length; i += 1) {
    lastEntryOffset = at;
    const element = elements[i];

    if (previousEntryBytes < PREVLEN_LARGE) {
      out[at] = previousEntryBytes;
      at += 1;
    } else {
      out[at] = PREVLEN_LARGE;
      out.writeUInt32LE(previousEntryBytes, at + 1);
      at += 5;
    }

    const length = element.length;
    if (length < 64) {
      out[at] = ENCODING_6BIT | length;
      at += 1;
    } else if (length < 16384) {
      // Big-endian, unlike the header fields around it.
      out[at] = ENCODING_14BIT | (length >> 8);
      out[at + 1] = length & 0xff;
      at += 2;
    } else {
      out[at] = ENCODING_32BIT;
      out.writeUInt32BE(length, at + 1);
      at += 5;
    }

    element.copy(out, at);
    at += length;
    previousEntryBytes = entrySizes[i];
  }

  out[at] = ZIPLIST_END;

  out.writeUInt32LE(total, 0);
  // The tail offset points at the *last entry*, and at the terminator when there is
  // none — which is what Redis writes for an empty ziplist.
  out.writeUInt32LE(elements.length === 0 ? 10 : lastEntryOffset, 4);
  out.writeUInt16LE(Math.min(elements.length, ZLLEN_MAX), 8);

  return out;
}
