import { RedisType, decodeKey } from '@myredis/core';
import { RdbByteWriter } from './byte-writer.js';
import { buildZiplist } from './ziplist.js';
import { crc64Trailer } from './crc64.js';
import { Opcode, RdbType, RDB_MAGIC, RDB_VERSION, ZIPLIST_ENTRIES_PER_NODE } from './constants.js';

/**
 * A whole keyspace, as the bytes of an RDB file.
 *
 * ## The goal, stated precisely
 *
 * **A real Redis 6.0 loads this file and every key comes back exactly as it went in.**
 * Not "the bytes match what Redis would have written" — that would additionally require
 * matching every encoding heuristic Redis applies (when a hash becomes a ziplist, when
 * a set becomes an intset, when a string is worth compressing), and each of those is a
 * place where two implementations can silently drift while both remain correct.
 *
 * Round-tripping the *data* is the property that matters, and it is the one
 * `verify-rdb.mjs` checks: MyRedis writes, real Redis loads, and every key is compared.
 *
 * ## What that requires
 *
 * Four of the five types have a plain encoding that 6.0 reads directly:
 *
 * | Type | Encoding | Shape |
 * | --- | --- | --- |
 * | string | `STRING` | one string |
 * | set | `SET` | count, then members |
 * | hash | `HASH` | count, then field/value pairs |
 * | sorted set | `ZSET_2` | count, then member and a **binary** double |
 *
 * Lists are the exception and the reason `ziplist.js` exists: `RDB_TYPE_LIST`, the
 * obvious encoding, was dropped from `rdbLoadObject` when quicklists arrived, so 6.0
 * treats a file using it as corrupt. Lists go out as `LIST_QUICKLIST` — a count of
 * nodes, each node a ziplist held as a string.
 *
 * ## File layout
 *
 * ```
 * REDIS0009
 * FA redis-ver 6.0.16        aux fields
 * FA redis-bits 64
 * FE <db>                    for each non-empty database
 * FB <keys> <expires>          a sizing hint for the loader
 * [FC <expiry ms>]             per key, only when it has one
 * <type> <key> <value>
 * ...
 * FF                         end of keyspace
 * <crc64>                    eight bytes, little-endian
 * ```
 */

/**
 * `redis-ver` is a claim about which server wrote the file, and some tools branch on
 * it. Claiming `6.0.16` would be a lie; claiming something a loader does not recognise
 * risks a refusal. Redis itself only ever reads this field back out for `INFO`, so a
 * distinct value is both honest and safe — and it makes a MyRedis snapshot identifiable
 * in a directory full of them.
 */
const WRITER_VERSION = 'myredis-6.0';

/**
 * @param {import('@myredis/core').Keyspace} keyspace
 * @param {object} [options]
 * @param {number} [options.now] Milliseconds, for deciding what has already expired.
 * @returns {{ bytes: Buffer, keys: number, expires: number, databases: number }}
 */
export function serialiseKeyspace(keyspace, { now = Date.now() } = {}) {
  const writer = new RdbByteWriter();

  writer.ascii(RDB_MAGIC).ascii(String(RDB_VERSION).padStart(4, '0'));
  writeAux(writer, 'redis-ver', WRITER_VERSION);
  writeAux(writer, 'redis-bits', '64');

  let keys = 0;
  let expires = 0;
  let databases = 0;

  for (const database of keyspace.databases()) {
    const engine = database.engine;
    if (engine.size === 0) continue;
    databases += 1;

    writer.byte(Opcode.SELECTDB).length(database.index);
    // A hint, not a contract: the loader presizes its dictionary from it. Counting
    // logically-expired keys here is harmless — a hint that is slightly too large costs
    // nothing, and skipping them would mean walking the keyspace twice.
    writer.byte(Opcode.RESIZEDB).length(engine.size).length(engine.expiresSize);

    for (const [key, value] of engine.entries()) {
      const expiresAt = engine.expiresAt(key);

      // A key whose time has passed is left out entirely. Redis writes it and lets the
      // loader drop it, which reaches the same place; not writing it makes the file
      // smaller and means a snapshot never contains something a client could not read
      // back a moment before it was taken.
      if (expiresAt !== undefined && now >= expiresAt) continue;

      if (expiresAt !== undefined) {
        writer.byte(Opcode.EXPIRETIME_MS).uint64LE(expiresAt);
        expires += 1;
      }

      writeValue(writer, decodeKey(key), value);
      keys += 1;
    }
  }

  writer.byte(Opcode.EOF);
  // Over everything including the EOF byte, and excluding the trailer itself.
  writer.bytes(crc64Trailer(writer.view()));

  return { bytes: writer.toBuffer(), keys, expires, databases };
}

/** `FA <name> <value>`, both length-prefixed strings. */
function writeAux(writer, name, value) {
  writer.byte(Opcode.AUX).string(Buffer.from(name, 'latin1')).string(Buffer.from(value, 'latin1'));
}

/**
 * @param {RdbByteWriter} writer
 * @param {Buffer} keyBuffer
 * @param {import('@myredis/core').RedisValue} value
 */
function writeValue(writer, keyBuffer, value) {
  switch (value.type) {
    case RedisType.STRING:
      writer.byte(RdbType.STRING).string(keyBuffer).string(value.data);
      return;

    case RedisType.LIST:
      writer.byte(RdbType.LIST_QUICKLIST).string(keyBuffer);
      writeQuicklist(writer, value.data);
      return;

    case RedisType.SET: {
      const members = value.data.members();
      writer.byte(RdbType.SET).string(keyBuffer).length(members.length);
      for (const member of members) writer.string(decodeKey(member));
      return;
    }

    case RedisType.HASH: {
      const entries = value.data.entries();
      writer.byte(RdbType.HASH).string(keyBuffer).length(entries.length);
      for (const [field, fieldValue] of entries) {
        writer.string(decodeKey(field)).string(fieldValue);
      }
      return;
    }

    case RedisType.ZSET: {
      writer.byte(RdbType.ZSET_2).string(keyBuffer).length(value.data.size);
      // `ZSET_2` stores the score as eight raw bytes rather than as text, which sidesteps
      // the `%.17g` formatting question entirely — and with it every rounding difference
      // between MyRedis' double and Redis' long double.
      for (const { member, score } of value.data) {
        writer.string(decodeKey(member)).doubleLE(score);
      }
      return;
    }

    /* c8 ignore next 2 -- unreachable: RedisValue rejects any other type at construction */
    default:
      throw new Error(`cannot serialise a value of type ${value.type}`);
  }
}

/**
 * A list, as a quicklist: a count of nodes, then each node as a ziplist wrapped in a
 * string.
 *
 * Chunked at `list-max-ziplist-size` entries rather than emitted as one giant node.
 * A single node holding a million elements is a valid file that hands the loader a
 * quicklist it immediately wants to split, so it is worth the two extra lines.
 */
function writeQuicklist(writer, list) {
  const elements = list.toArray();
  const nodeCount = Math.max(1, Math.ceil(elements.length / ZIPLIST_ENTRIES_PER_NODE));
  writer.length(nodeCount);

  for (let start = 0; start < elements.length; start += ZIPLIST_ENTRIES_PER_NODE) {
    writer.string(buildZiplist(elements.slice(start, start + ZIPLIST_ENTRIES_PER_NODE)));
  }

  // An empty list cannot occur — collections are deleted the moment they empty — but a
  // quicklist with zero nodes would be malformed, so the count above never goes below
  // one and this keeps that promise.
  if (elements.length === 0) writer.string(buildZiplist([]));
}
