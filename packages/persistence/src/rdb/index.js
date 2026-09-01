/**
 * The RDB format: MyRedis' snapshots, in the shape real Redis reads.
 *
 * Split into four files that know as little about each other as possible — the byte
 * encodings, the ziplist, the checksum, and the walk over the keyspace — because each
 * one is a place a single wrong byte produces a file that loads happily and holds the
 * wrong data.
 */
export { serialiseKeyspace } from './serialise.js';
export { RdbByteWriter } from './byte-writer.js';
export { buildZiplist } from './ziplist.js';
export { crc64, crc64Trailer } from './crc64.js';
export { RDB_VERSION, RDB_MAGIC, Opcode, RdbType } from './constants.js';
