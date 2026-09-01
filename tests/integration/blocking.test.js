import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startTestServer } from '../helpers/test-server.js';
import { sleep } from '@myredis/shared/util';

const run = promisify(execFile);

/**
 * Blocking commands over real sockets, with real timers.
 *
 * The unit suite proves the semantics with a fake clock, and the differential harness
 * compares 115 observations against a live Redis. What is left here is what only a real
 * server can show:
 *
 *  - that a parked connection genuinely receives **nothing** and stays open, rather
 *    than being answered by a stubbed `write`;
 *  - that a real timeout fires on a real timer;
 *  - that the process still exits after shutdown, which a ref'd timer would prevent;
 *  - that `redis-cli` can block and be woken.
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

const registry = () => harness.server.executor.blocking;

describe('over a socket', () => {
  it('leaves the connection silent and open until someone pushes', async () => {
    const waiter = await harness.connect();
    const pusher = await harness.connect();

    waiter.send(multibulk('BLPOP', 'q', '0'));
    await sleep(120);

    // Nothing at all: not an empty array, not an error.
    expect(waiter.received).toBe('');
    expect(waiter.isClosed).toBe(false);
    expect(registry().blockedCount).toBe(1);

    pusher.send(multibulk('LPUSH', 'q', 'hello'));
    await pusher.readUntil(':1');

    expect(await waiter.readUntil('hello')).toBe('*2\r\n$1\r\nq\r\n$5\r\nhello\r\n');
    expect(registry().blockedCount).toBe(0);
  });

  it('keeps the connection usable afterwards', async () => {
    const waiter = await harness.connect();
    waiter.send(multibulk('BLPOP', 'after', '0'));
    await sleep(60);

    const pusher = await harness.connect();
    pusher.send(multibulk('RPUSH', 'after', 'v'));
    await waiter.readUntil('after');

    waiter.clear();
    waiter.send(multibulk('SET', 'k', 'v') + multibulk('GET', 'k'));
    expect(await waiter.readUntil('$1')).toBe('+OK\r\n$1\r\nv\r\n');
  });

  it('serves three waiters from one three-element push', async () => {
    const waiters = [];
    for (let i = 0; i < 3; i += 1) {
      const client = await harness.connect();
      client.send(multibulk('BLPOP', 'fan', '0'));
      // Sequential, so the arrival order is unambiguous.
      await sleep(40);
      waiters.push(client);
    }

    const pusher = await harness.connect();
    pusher.send(multibulk('RPUSH', 'fan', 'one', 'two', 'three'));
    await pusher.readUntil(':3');

    expect(await waiters[0].readUntil('one')).toContain('one');
    expect(await waiters[1].readUntil('two')).toContain('two');
    expect(await waiters[2].readUntil('three')).toContain('three');
  });

  it('times out on a real timer', async () => {
    const waiter = await harness.connect();
    const startedAt = Date.now();
    waiter.send(multibulk('BLPOP', 'never', '0.25'));

    expect(await waiter.readUntil('*-1')).toBe('*-1\r\n');
    const elapsed = Date.now() - startedAt;

    // A timer per waiter rather than a poll, so this is tight rather than rounded up
    // to the cron interval the way the reference does it.
    expect(elapsed).toBeGreaterThanOrEqual(240);
    expect(elapsed).toBeLessThan(1500);
    expect(registry().blockedCount).toBe(0);
  });
});

describe('disconnection', () => {
  it('releases the waiter and leaves the element for someone else', async () => {
    const before = registry().blockedCount;

    const leaving = await harness.connect();
    leaving.send(multibulk('BLPOP', 'ghost', '0'));
    await vi.waitFor(() => expect(registry().blockedCount).toBe(before + 1));

    leaving.close();
    await vi.waitFor(() => expect(registry().blockedCount).toBe(before));

    const pusher = await harness.connect();
    pusher.send(multibulk('RPUSH', 'ghost', 'orphan') + multibulk('LRANGE', 'ghost', '0', '-1'));
    expect(await pusher.readUntil('orphan')).toContain('orphan');
  });

  it('does not leave a timer holding the process open', async () => {
    // A ref'd `setTimeout` would keep the event loop alive after shutdown closed every
    // socket, and the server would look hung. The unref plus `clear()` on shutdown is
    // what prevents it; this asserts the bookkeeping half.
    const waiter = await harness.connect();
    waiter.send(multibulk('BLPOP', 'unref-check', '3600'));
    await vi.waitFor(() => expect(registry().blockedCount).toBeGreaterThan(0));

    waiter.close();
    await vi.waitFor(() => expect(registry().blockedCount).toBe(0));
  });
});

describe('shutdown', () => {
  it('drops every waiter when the server stops', async () => {
    const own = await startTestServer();
    const waiter = await own.connect();
    waiter.send(multibulk('BLPOP', 'forever', '0'));
    await vi.waitFor(() => expect(own.server.executor.blocking.blockedCount).toBe(1));

    await own.stop();

    // Nothing left armed, and the waiter's socket was closed by the shutdown sequence.
    expect(own.server.executor.blocking.blockedCount).toBe(0);
  });
});

/**
 * The real client. Everything above asserts on bytes MyRedis produced; `redis-cli`
 * decides for itself how long to wait and how to render a late reply.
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
  it('blocks and is woken by a push from another connection', async () => {
    const pending = run('redis-cli', ['-p', String(harness.port), 'BLPOP', 'cli-q', '5']);
    await vi.waitFor(() => expect(registry().blockedCount).toBeGreaterThan(0), { timeout: 5000 });

    const pusher = await harness.connect();
    pusher.send(multibulk('RPUSH', 'cli-q', 'woken'));
    await pusher.readUntil(':1');

    const { stdout } = await pending;
    // Raw output when stdout is not a terminal: the key then the element, one per line.
    expect(stdout.trim()).toBe('cli-q\nwoken');
  });

  it('reports a timeout as an empty result', async () => {
    const { stdout } = await run('redis-cli', [
      '-p',
      String(harness.port),
      'BLPOP',
      'cli-never',
      '0.2',
    ]);
    expect(stdout.trim()).toBe('');
  });

  it('rejects a negative timeout', async () => {
    const { stdout } = await run('redis-cli', ['-p', String(harness.port), 'BLPOP', 'cli-q', '-1']);
    expect(stdout).toContain('timeout is negative');
  });
});
