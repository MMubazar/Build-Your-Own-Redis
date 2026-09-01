import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  serialiseKeyspace,
  crc64Trailer,
  writeSnapshotAtomically,
  writeSnapshotAtomicallySync,
  Opcode,
  RdbType,
} from '@myredis/persistence';
import { Keyspace, RedisType } from '@myredis/core';
import { ManualClock } from '@myredis/shared/util';

/**
 * The shape of a whole snapshot, and the way it reaches disk.
 *
 * Whether the *contents* are right is settled by `pnpm verify:rdb`, which has real Redis
 * read the file — no self-written reader can settle that. What is left for here is the
 * structure a reader would walk, and the file handling, which no round-trip test
 * exercises because a successful save looks the same however carelessly it was written.
 */

const NOW = 1_700_000_000_000;

/** @type {Keyspace} */
let keyspace;
/** @type {string} */
let directory;

beforeEach(() => {
  keyspace = new Keyspace({ count: 16, clock: new ManualClock(NOW) });
  directory = mkdtempSync(join(tmpdir(), 'myredis-snapshot-test-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const key = (name) => Buffer.from(name, 'latin1');

function putList(db, name, elements) {
  const { data, created } = db.getOrCreateTyped(key(name), RedisType.LIST);
  data.pushBack(elements.map((e) => Buffer.from(e, 'latin1')));
  db.commitCollection(key(name), created);
}

describe('the file a snapshot produces', () => {
  it('starts with the magic and a version a real loader accepts', () => {
    keyspace.get(0).setString(key('k'), Buffer.from('v'));
    const { bytes } = serialiseKeyspace(keyspace, { now: NOW });

    expect(bytes.subarray(0, 5).toString('latin1')).toBe('REDIS');
    // Four digits, and deliberately a version Redis knows rather than one MyRedis
    // invented — a loader refuses a version it has never heard of.
    expect(bytes.subarray(5, 9).toString('latin1')).toBe('0009');
  });

  it('ends with EOF and a checksum over everything before it', () => {
    keyspace.get(0).setString(key('k'), Buffer.from('v'));
    const { bytes } = serialiseKeyspace(keyspace, { now: NOW });

    const body = bytes.subarray(0, bytes.length - 8);
    expect(body[body.length - 1]).toBe(Opcode.EOF);
    expect(bytes.subarray(bytes.length - 8)).toEqual(crc64Trailer(body));
  });

  it('names itself in an aux field rather than claiming to be Redis', () => {
    const { bytes } = serialiseKeyspace(keyspace, { now: NOW });
    expect(bytes.toString('latin1')).toContain('myredis');
    expect(bytes.toString('latin1')).not.toContain('6.0.16');
  });

  it('skips a database with nothing in it', () => {
    keyspace.get(3).setString(key('only'), Buffer.from('here'));
    const { bytes, databases } = serialiseKeyspace(keyspace, { now: NOW });

    expect(databases).toBe(1);
    // One SELECTDB, and it selects 3.
    const selects = [...bytes].filter((b, i) => b === Opcode.SELECTDB && bytes[i + 1] === 3);
    expect(selects).toHaveLength(1);
  });

  it('reports what it wrote', () => {
    const db = keyspace.get(0);
    db.setString(key('a'), Buffer.from('1'));
    db.setString(key('b'), Buffer.from('2'));
    db.expireAt(key('b'), NOW + 60_000);
    keyspace.get(1).setString(key('c'), Buffer.from('3'));

    expect(serialiseKeyspace(keyspace, { now: NOW })).toMatchObject({
      keys: 3,
      expires: 1,
      databases: 2,
    });
  });

  it('uses the type byte each value calls for', () => {
    const db = keyspace.get(0);
    db.setString(key('s'), Buffer.from('v'));
    putList(db, 'l', ['a']);
    {
      const { data, created } = db.getOrCreateTyped(key('t'), RedisType.SET);
      data.add('m');
      db.commitCollection(key('t'), created);
    }
    {
      const { data, created } = db.getOrCreateTyped(key('h'), RedisType.HASH);
      data.set('f', Buffer.from('v'));
      db.commitCollection(key('h'), created);
    }
    {
      const { data, created } = db.getOrCreateTyped(key('z'), RedisType.ZSET);
      data.add('m', 1.5);
      db.commitCollection(key('z'), created);
    }

    const bytes = serialiseKeyspace(keyspace, { now: NOW }).bytes;
    // A list must go out as a quicklist: `RDB_TYPE_LIST` was dropped from Redis 6.0's
    // loader, so a file using it is rejected as corrupt.
    expect(bytes).toContain(RdbType.LIST_QUICKLIST);
    expect(bytes).toContain(RdbType.ZSET_2);
    expect(bytes).toContain(RdbType.HASH);
    expect(bytes).toContain(RdbType.SET);
  });

  it('writes an expiry before the type byte, in milliseconds', () => {
    const db = keyspace.get(0);
    db.setString(key('k'), Buffer.from('v'));
    db.expireAt(key('k'), NOW + 60_000);

    const bytes = serialiseKeyspace(keyspace, { now: NOW }).bytes;
    const at = bytes.indexOf(Opcode.EXPIRETIME_MS);
    expect(at).toBeGreaterThan(0);
    expect(Number(bytes.readBigUInt64LE(at + 1))).toBe(NOW + 60_000);
    // …and the value's type byte comes straight after the eight bytes of timestamp.
    expect(bytes[at + 9]).toBe(RdbType.STRING);
  });

  it('leaves out a key whose time has already passed', () => {
    const db = keyspace.get(0);
    db.setString(key('alive'), Buffer.from('v'));
    db.setString(key('dead'), Buffer.from('v'));
    db.expireAt(key('dead'), NOW - 1);

    const { bytes, keys, expires } = serialiseKeyspace(keyspace, { now: NOW });
    expect(keys).toBe(1);
    expect(expires).toBe(0);
    expect(bytes.toString('latin1')).toContain('alive');
    expect(bytes.toString('latin1')).not.toContain('dead');
  });

  it('splits a long list into several ziplist nodes', () => {
    const elements = [];
    for (let i = 0; i < 300; i += 1) elements.push(`e${i}`);
    putList(keyspace.get(0), 'big', elements);

    const bytes = serialiseKeyspace(keyspace, { now: NOW }).bytes;
    const at = bytes.indexOf(RdbType.LIST_QUICKLIST);
    // type, then the key (`03 big`), then the node count.
    expect(bytes[at + 1]).toBe(3);
    expect(bytes.subarray(at + 2, at + 5).toString('latin1')).toBe('big');
    expect(bytes[at + 5]).toBe(3); // ceil(300 / 128)
  });
});

describe('reaching disk without ever being half-written', () => {
  const bytes = Buffer.from('REDIS0009-pretend-this-is-a-snapshot', 'latin1');

  it('writes the file and leaves no temporary behind', async () => {
    await writeSnapshotAtomically({ directory, filename: 'dump.rdb', bytes });

    expect(readdirSync(directory)).toEqual(['dump.rdb']);
    expect(readFileSync(join(directory, 'dump.rdb'))).toEqual(bytes);
  });

  it('does the same synchronously, for SAVE', () => {
    writeSnapshotAtomicallySync({ directory, filename: 'dump.rdb', bytes });

    expect(readdirSync(directory)).toEqual(['dump.rdb']);
    expect(readFileSync(join(directory, 'dump.rdb'))).toEqual(bytes);
  });

  it('replaces an existing snapshot rather than appending to it', () => {
    writeFileSync(join(directory, 'dump.rdb'), 'an older and longer snapshot goes here');
    writeSnapshotAtomicallySync({ directory, filename: 'dump.rdb', bytes });

    expect(readFileSync(join(directory, 'dump.rdb'))).toEqual(bytes);
  });

  it('creates the data directory if it is missing', async () => {
    const nested = join(directory, 'a', 'b');
    await writeSnapshotAtomically({ directory: nested, filename: 'dump.rdb', bytes });
    expect(readFileSync(join(nested, 'dump.rdb'))).toEqual(bytes);
  });

  it('leaves the previous snapshot alone when the write fails', () => {
    const previous = Buffer.from('the snapshot that must survive', 'latin1');
    writeFileSync(join(directory, 'dump.rdb'), previous);
    // Read-only directory: the temporary file cannot be created.
    chmodSync(directory, 0o500);

    try {
      expect(() =>
        writeSnapshotAtomicallySync({ directory, filename: 'dump.rdb', bytes }),
      ).toThrow();
      // The whole point of the temp-then-rename dance: a failure cannot destroy what
      // was already there.
      expect(readFileSync(join(directory, 'dump.rdb'))).toEqual(previous);
      expect(readdirSync(directory)).toEqual(['dump.rdb']);
    } finally {
      chmodSync(directory, 0o700);
    }
  });

  it('gives two concurrent saves different temporary names', async () => {
    // `BGSAVE` can overlap a `SAVE`, and two writers sharing a temporary name would
    // corrupt each other's file.
    await Promise.all([
      writeSnapshotAtomically({ directory, filename: 'one.rdb', bytes }),
      writeSnapshotAtomically({ directory, filename: 'two.rdb', bytes }),
    ]);

    expect(readdirSync(directory).sort()).toEqual(['one.rdb', 'two.rdb']);
  });
});
