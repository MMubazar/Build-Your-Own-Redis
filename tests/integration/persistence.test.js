import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer } from '../helpers/test-server.js';
import { crc64Trailer } from '@myredis/persistence';

/**
 * `SAVE`, `BGSAVE` and `LASTSAVE` against a running server.
 *
 * The format itself is settled elsewhere: unit tests pin the encodings, and
 * `pnpm verify:rdb` has a real Redis 6.0 read the file back. What is left here is the
 * part that involves a filesystem and a socket — that a snapshot actually appears, that
 * a background one does not block the connection that asked for it, and that a data
 * directory is never left holding a temporary file.
 */

/** @type {Array<{ stop: () => Promise<void>, directory: string }>} */
const running = [];

async function startWithDataDir(overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'myredis-persistence-'));
  const harness = await startTestServer({
    overrides: { 'persistence.dataDir': directory, ...overrides },
  });
  running.push({ stop: harness.stop, directory });
  return { ...harness, directory };
}

afterEach(async () => {
  while (running.length > 0) {
    const entry = running.pop();
    await entry.stop();
    rmSync(entry.directory, { recursive: true, force: true });
  }
});

const multibulk = (...args) =>
  `*${args.length}\r\n${args
    .map((arg) => `$${Buffer.byteLength(arg, 'latin1')}\r\n${arg}\r\n`)
    .join('')}`;

describe('SAVE', () => {
  it('writes a snapshot and answers OK', async () => {
    const { connect, directory } = await startWithDataDir();
    const client = await connect();

    client.send(multibulk('SET', 'k', 'v') + multibulk('SAVE'));
    expect(await client.readUntil('+OK\r\n+OK')).toBe('+OK\r\n+OK\r\n');

    expect(readdirSync(directory)).toEqual(['dump.rdb']);
    const file = readFileSync(join(directory, 'dump.rdb'));
    expect(file.subarray(0, 9).toString('latin1')).toBe('REDIS0009');
    // The trailer is a checksum of everything before it, so a truncated write cannot
    // masquerade as a complete file.
    expect(file.subarray(file.length - 8)).toEqual(crc64Trailer(file.subarray(0, file.length - 8)));
  });

  it('leaves no temporary file behind', async () => {
    const { connect, directory } = await startWithDataDir();
    const client = await connect();

    for (let i = 0; i < 5; i += 1) {
      client.clear();
      client.send(multibulk('SET', `k${i}`, 'v') + multibulk('SAVE'));
      await client.readUntil('+OK\r\n+OK');
    }

    expect(readdirSync(directory)).toEqual(['dump.rdb']);
  });

  it('replaces the previous snapshot', async () => {
    const { connect, directory } = await startWithDataDir();
    const client = await connect();

    client.send(multibulk('SET', 'first', 'v') + multibulk('SAVE'));
    await client.readUntil('+OK\r\n+OK');
    const before = readFileSync(join(directory, 'dump.rdb'));

    client.clear();
    client.send(multibulk('SET', 'second', 'v') + multibulk('SAVE'));
    await client.readUntil('+OK\r\n+OK');
    const after = readFileSync(join(directory, 'dump.rdb'));

    expect(after.length).toBeGreaterThan(before.length);
    expect(after.toString('latin1')).toContain('second');
  });

  it('refuses an argument', async () => {
    const { connect } = await startWithDataDir();
    const client = await connect();
    client.send(multibulk('SAVE', 'extra'));
    expect(await client.readUntil('-ERR')).toBe(
      "-ERR wrong number of arguments for 'save' command\r\n",
    );
  });
});

describe('BGSAVE', () => {
  it('answers immediately and produces the file shortly after', async () => {
    const { connect, directory } = await startWithDataDir();
    const client = await connect();

    client.send(multibulk('SET', 'k', 'v') + multibulk('BGSAVE'));
    expect(await client.readUntil('Background')).toBe('+OK\r\n+Background saving started\r\n');

    await vi.waitFor(() => expect(existsSync(join(directory, 'dump.rdb'))).toBe(true));
  });

  it('keeps serving other commands while the file is being written', async () => {
    const { connect, server } = await startWithDataDir();
    const client = await connect();

    client.send(multibulk('SET', 'k', 'v') + multibulk('BGSAVE') + multibulk('PING'));
    // The `PING` behind it is answered without waiting for any disk I/O.
    expect(await client.readUntil('+PONG')).toBe('+OK\r\n+Background saving started\r\n+PONG\r\n');
    await vi.waitFor(() => expect(server.snapshotter.isSaving).toBe(false));
  });

  it('accepts SCHEDULE and rejects anything else', async () => {
    const { connect } = await startWithDataDir();
    const client = await connect();

    client.send(multibulk('BGSAVE', 'SCHEDULE'));
    expect(await client.readUntil('Background')).toBe('+Background saving started\r\n');

    client.clear();
    client.send(multibulk('BGSAVE', 'BOGUS') + multibulk('BGSAVE', 'a', 'b'));
    expect(await client.readUntil((t) => (t.match(/syntax/g) ?? []).length === 2)).toBe(
      '-ERR syntax error\r\n-ERR syntax error\r\n',
    );
  });

  it('takes its image before returning, so a later write is not in it', async () => {
    // The consistency property. Serialisation is synchronous, so anything the client
    // does after `BGSAVE` replies cannot appear in that snapshot.
    const { connect, directory, server } = await startWithDataDir();
    const client = await connect();

    client.send(multibulk('SET', 'before', 'yes') + multibulk('BGSAVE'));
    await client.readUntil('Background');

    client.clear();
    client.send(multibulk('SET', 'after', 'yes'));
    await client.readUntil('+OK');

    await vi.waitFor(() => expect(server.snapshotter.isSaving).toBe(false));
    const file = readFileSync(join(directory, 'dump.rdb')).toString('latin1');
    expect(file).toContain('before');
    expect(file).not.toContain('after');
  });
});

describe('LASTSAVE', () => {
  it('answers a plausible unix time in seconds before anything is saved', async () => {
    const { connect } = await startWithDataDir();
    const client = await connect();

    client.send(multibulk('LASTSAVE'));
    const reply = await client.readUntil(':');
    const seconds = Number(reply.slice(1, reply.indexOf('\r')));

    // Seconds, not milliseconds — the one timestamp in the protocol that is not.
    expect(seconds).toBeGreaterThan(1_600_000_000);
    expect(seconds).toBeLessThan(4_000_000_000);
  });

  it('moves forward after a save', async () => {
    const { connect, server } = await startWithDataDir();
    const client = await connect();

    const before = server.snapshotter.lastSaveTime;
    server.snapshotter.stats; // no side effect; just proving the accessor is live

    client.send(multibulk('SAVE'));
    await client.readUntil('+OK');

    expect(server.snapshotter.lastSaveTime).toBeGreaterThanOrEqual(before);
    expect(server.snapshotter.stats.saves).toBe(1);
  });
});

describe('bookkeeping', () => {
  it('counts unsaved changes and clears them on a save', async () => {
    const { connect, server } = await startWithDataDir();
    const client = await connect();

    client.send(multibulk('SET', 'a', '1') + multibulk('SET', 'b', '2') + multibulk('GET', 'a'));
    await client.readUntil('$1');
    // Reads do not count.
    expect(server.snapshotter.stats.changesSinceLastSave).toBe(2);

    client.clear();
    client.send(multibulk('SAVE'));
    await client.readUntil('+OK');
    expect(server.snapshotter.stats.changesSinceLastSave).toBe(0);
  });

  it('reports itself through info()', async () => {
    const { server } = await startWithDataDir();
    expect(server.info().persistence).toMatchObject({
      bgsaveInProgress: false,
      lastStatus: 'ok',
      saves: 0,
      failures: 0,
    });
    expect(server.info().persistence.path).toContain('dump.rdb');
  });

  it('honours a different filename', async () => {
    const { connect, directory } = await startWithDataDir({
      'persistence.dbFilename': 'snapshot.rdb',
    });
    const client = await connect();
    client.send(multibulk('SAVE'));
    await client.readUntil('+OK');

    expect(readdirSync(directory)).toEqual(['snapshot.rdb']);
  });
});
