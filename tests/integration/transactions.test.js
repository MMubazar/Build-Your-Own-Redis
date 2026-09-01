import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { startTestServer } from '../helpers/test-server.js';

const run = promisify(execFile);

/**
 * Transactions over real sockets.
 *
 * The unit suite covers the semantics and the differential harness compares 281
 * replies against a live Redis. What is left for this file is what only real
 * connections show:
 *
 *  - that a **disconnect** releases the watches, which is a leak rather than a wrong
 *    answer and so is invisible to every reply-based test;
 *  - that `MULTI` survives pipelining, where a whole transaction arrives in one packet;
 *  - that the real `redis-cli` can drive one.
 */

const multibulk = (...args) =>
  `*${args.length}\r\n${args
    .map((arg) => `$${Buffer.byteLength(arg, 'latin1')}\r\n${arg}\r\n`)
    .join('')}`;

/** @type {Awaited<ReturnType<typeof startTestServer>>} */
let harness;

beforeAll(async () => {
  harness = await startTestServer();
});

afterAll(async () => {
  await harness?.stop();
});

/** The registry the server actually uses, for the leak assertions. */
const watchRegistry = () => harness.server.executor.transactions.watchRegistry;

describe('over a socket', () => {
  it('queues and runs a pipelined transaction arriving in one packet', async () => {
    const client = await harness.connect();
    client.clear();

    // The entire transaction in a single write: the parser has to hand the executor
    // five separate commands out of one TCP segment, and the queue has to survive it.
    client.send(
      multibulk('MULTI') +
        multibulk('SET', 'p', '1') +
        multibulk('INCR', 'p') +
        multibulk('GET', 'p') +
        multibulk('EXEC'),
    );

    const reply = await client.readUntil((text) => text.includes('$1\r\n2\r\n'));
    expect(reply).toBe(
      '+OK\r\n' + // MULTI
        '+QUEUED\r\n+QUEUED\r\n+QUEUED\r\n' +
        '*3\r\n+OK\r\n:2\r\n$1\r\n2\r\n', // EXEC
    );
  });

  it('aborts when another connection writes a watched key', async () => {
    const watcher = await harness.connect();
    const writer = await harness.connect();

    watcher.send(multibulk('SET', 'k', 'v') + multibulk('WATCH', 'k') + multibulk('MULTI'));
    await watcher.readUntil('+OK\r\n+OK\r\n+OK');

    writer.send(multibulk('SET', 'k', 'theirs'));
    await writer.readUntil('+OK');

    watcher.clear();
    watcher.send(multibulk('SET', 'k', 'mine') + multibulk('EXEC'));
    expect(await watcher.readUntil('*-1')).toBe('+QUEUED\r\n*-1\r\n');

    // The transaction's own write never happened.
    watcher.clear();
    watcher.send(multibulk('GET', 'k'));
    expect(await watcher.readUntil('theirs')).toBe('$6\r\ntheirs\r\n');
  });
});

describe('disconnection', () => {
  it('releases every watch the connection held', async () => {
    // A leak, not a wrong answer: nothing a client can observe goes wrong, the
    // registry just grows for the life of the process. Only a real close shows it.
    const before = watchRegistry().size;

    const client = await harness.connect();
    client.send(multibulk('WATCH', 'a', 'b', 'c'));
    await client.readUntil('+OK');
    expect(watchRegistry().size).toBe(before + 3);

    client.close();
    await vi.waitFor(() => expect(watchRegistry().size).toBe(before));
  });

  it('leaves other clients watching the same key untouched', async () => {
    const staying = await harness.connect();
    const leaving = await harness.connect();

    staying.send(multibulk('SET', 'shared', 'v') + multibulk('WATCH', 'shared'));
    await staying.readUntil('+OK\r\n+OK');
    leaving.send(multibulk('WATCH', 'shared'));
    await leaving.readUntil('+OK');

    leaving.close();
    await vi.waitFor(() => expect(watchRegistry().size).toBe(1));

    // The survivor's watch still works.
    const writer = await harness.connect();
    writer.send(multibulk('SET', 'shared', 'changed'));
    await writer.readUntil('+OK');

    staying.clear();
    staying.send(multibulk('MULTI') + multibulk('PING') + multibulk('EXEC'));
    expect(await staying.readUntil('*-1')).toBe('+OK\r\n+QUEUED\r\n*-1\r\n');
  });

  it('releases a queued transaction too', async () => {
    const client = await harness.connect();
    client.send(multibulk('MULTI') + multibulk('SET', 'never', '1'));
    await client.readUntil('+OK\r\n+QUEUED');

    client.close();
    await vi.waitFor(() => expect(watchRegistry().isEmpty).toBe(true));

    // The queued write is gone with the connection.
    const other = await harness.connect();
    other.send(multibulk('EXISTS', 'never'));
    expect(await other.readUntil(':')).toBe(':0\r\n');
  });
});

/**
 * The real client. Every other test here asserts on bytes MyRedis produced, which
 * proves self-consistency and not interoperability — `redis-cli` parses `+QUEUED` and
 * the nested `EXEC` array its own way.
 *
 * Skipped when `redis-cli` is absent, which is a real gap when it happens rather than
 * a pass.
 */
async function hasRedisCli() {
  try {
    await run('redis-cli', ['--version']);
    return true;
  } catch {
    return false;
  }
}

const available = await hasRedisCli();

describe.skipIf(!available)('redis-cli', () => {
  /**
   * Feeds a script to `redis-cli` on stdin, so the whole transaction runs on **one**
   * connection — separate invocations would each get their own, and `MULTI` state
   * lives on the connection.
   *
   * `spawn` rather than `execFile`: only the *Sync* variants take an `input` option,
   * and without it redis-cli sits waiting on stdin until the test times out.
   */
  const cli = (script) =>
    new Promise((resolve, reject) => {
      const child = spawn('redis-cli', ['-p', String(harness.port)]);
      let stdout = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.on('error', reject);
      child.on('close', () => resolve(stdout.trim()));
      child.stdin.end(script);
    });

  it('runs a transaction typed as a script', async () => {
    const output = await cli('FLUSHDB\nMULTI\nSET cli 1\nINCR cli\nEXEC\nGET cli\n');

    // With stdin piped, redis-cli switches to raw output: no numbered list, no quotes,
    // and the EXEC array is flattened to one line per element. So the last three lines
    // are EXEC's two replies followed by the GET.
    expect(output.split('\n')).toEqual([
      'OK', //      FLUSHDB
      'OK', //      MULTI
      'QUEUED', //  SET
      'QUEUED', //  INCR
      'OK', //      EXEC[0]
      '2', //       EXEC[1]
      '2', //       GET
    ]);
  });

  it('reports a discarded transaction as an error', async () => {
    const output = await cli('MULTI\nNOSUCHCOMMAND\nEXEC\n');
    expect(output).toContain('EXECABORT');
  });
});
