import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { startTestServer } from '../helpers/test-server.js';

const run = promisify(execFile);

/**
 * Pub/sub over real sockets.
 *
 * The unit suite covers the semantics and the differential harness compares 119
 * observations against a live Redis. What is left here is what only real connections
 * show:
 *
 *  - that a `message` frame genuinely **arrives unasked** on an idle socket, rather
 *    than merely being handed to a stubbed `write`;
 *  - that a **disconnect** releases channels and patterns, which is a leak rather than
 *    a wrong answer and so is invisible to every reply-based test;
 *  - that the real `redis-cli` can both subscribe and publish.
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

const registry = () => harness.server.executor.pubsub;

describe('over a socket', () => {
  it('delivers a message to an idle subscriber', async () => {
    const subscriber = await harness.connect();
    const publisher = await harness.connect();

    subscriber.send(multibulk('SUBSCRIBE', 'news'));
    expect(await subscriber.readUntil(':1')).toBe('*3\r\n$9\r\nsubscribe\r\n$4\r\nnews\r\n:1\r\n');
    subscriber.clear();

    publisher.send(multibulk('PUBLISH', 'news', 'hello'));
    await publisher.readUntil(':1');

    // The subscriber asked for nothing; this frame arrives on its own.
    expect(await subscriber.readUntil('hello')).toBe(
      '*3\r\n$7\r\nmessage\r\n$4\r\nnews\r\n$5\r\nhello\r\n',
    );
  });

  it('fans one publish out to many subscribers', async () => {
    const subscribers = await Promise.all([
      harness.connect(),
      harness.connect(),
      harness.connect(),
    ]);
    for (const subscriber of subscribers) {
      subscriber.send(multibulk('SUBSCRIBE', 'fanout'));
      await subscriber.readUntil('subscribe');
      subscriber.clear();
    }

    const publisher = await harness.connect();
    publisher.send(multibulk('PUBLISH', 'fanout', 'x'));
    expect(await publisher.readUntil(':')).toBe(':3\r\n');

    for (const subscriber of subscribers) {
      expect(await subscriber.readUntil('fanout')).toBe(
        '*3\r\n$7\r\nmessage\r\n$6\r\nfanout\r\n$1\r\nx\r\n',
      );
    }
  });

  it('refuses ordinary commands and keeps answering PING', async () => {
    const subscriber = await harness.connect();
    subscriber.send(multibulk('SUBSCRIBE', 'gate'));
    await subscriber.readUntil('subscribe');
    subscriber.clear();

    subscriber.send(multibulk('GET', 'k'));
    expect(await subscriber.readUntil('-ERR')).toContain("Can't execute 'get'");

    subscriber.clear();
    subscriber.send(multibulk('PING'));
    expect(await subscriber.readUntil('pong')).toBe('*2\r\n$4\r\npong\r\n$0\r\n\r\n');
  });

  it('keeps the connection usable after leaving subscriber mode', async () => {
    const client = await harness.connect();
    client.send(multibulk('SUBSCRIBE', 'temp') + multibulk('UNSUBSCRIBE', 'temp'));
    await client.readUntil('unsubscribe');

    client.clear();
    client.send(multibulk('SET', 'after', 'v') + multibulk('GET', 'after'));
    expect(await client.readUntil('$1')).toBe('+OK\r\n$1\r\nv\r\n');
  });
});

describe('disconnection', () => {
  // These tests share one server with the ones above, whose subscribers are still
  // connected. So they measure a *delta* rather than an absolute: what matters is that
  // this connection's subscriptions go, not that the whole registry empties.
  it('releases channels and patterns', async () => {
    const channelsBefore = registry().channelCount;
    const patternsBefore = registry().patternCount;

    const client = await harness.connect();
    client.send(multibulk('SUBSCRIBE', 'going', 'away') + multibulk('PSUBSCRIBE', 'go*'));
    await client.readUntil('psubscribe');

    expect(registry().channelCount).toBe(channelsBefore + 2);
    expect(registry().patternCount).toBe(patternsBefore + 1);

    client.close();
    await vi.waitFor(() => {
      expect(registry().channelCount).toBe(channelsBefore);
      expect(registry().patternCount).toBe(patternsBefore);
    });
  });

  it('leaves another subscriber of the same channel alone', async () => {
    const staying = await harness.connect();
    const leaving = await harness.connect();

    for (const client of [staying, leaving]) {
      client.send(multibulk('SUBSCRIBE', 'shared'));
      await client.readUntil('subscribe');
      client.clear();
    }
    expect(registry().subscriberCount(Buffer.from('shared', 'latin1'))).toBe(2);

    leaving.close();
    await vi.waitFor(() =>
      expect(registry().subscriberCount(Buffer.from('shared', 'latin1'))).toBe(1),
    );

    const publisher = await harness.connect();
    publisher.send(multibulk('PUBLISH', 'shared', 'still-here'));
    expect(await publisher.readUntil(':')).toBe(':1\r\n');
    expect(await staying.readUntil('still-here')).toContain('still-here');

    staying.close();
    await vi.waitFor(() =>
      expect(registry().subscriberCount(Buffer.from('shared', 'latin1'))).toBe(0),
    );
  });
});

/**
 * The real client. Everything above asserts on bytes MyRedis produced, which proves
 * self-consistency and not interoperability — `redis-cli` decides for itself when a
 * connection has entered subscriber mode and how to render a push frame.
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
  it('subscribes and prints a message published by another client', async () => {
    const child = spawn('redis-cli', ['-p', String(harness.port), 'SUBSCRIBE', 'cli-channel']);
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });

    // Wait for redis-cli to report its own subscription before publishing, or the
    // message goes out before it is listening.
    await vi.waitFor(() => expect(stdout).toContain('cli-channel'), { timeout: 5000 });

    const publisher = await harness.connect();
    publisher.send(multibulk('PUBLISH', 'cli-channel', 'from-a-raw-socket'));
    await publisher.readUntil(':1');

    await vi.waitFor(() => expect(stdout).toContain('from-a-raw-socket'), { timeout: 5000 });
    child.kill();
  });

  it('publishes to a raw-socket subscriber', async () => {
    const subscriber = await harness.connect();
    subscriber.send(multibulk('SUBSCRIBE', 'from-cli'));
    await subscriber.readUntil('subscribe');
    subscriber.clear();

    const { stdout } = await run('redis-cli', [
      '-p',
      String(harness.port),
      'PUBLISH',
      'from-cli',
      'hello',
    ]);
    expect(stdout.trim()).toBe('1');
    expect(await subscriber.readUntil('hello')).toBe(
      '*3\r\n$7\r\nmessage\r\n$8\r\nfrom-cli\r\n$5\r\nhello\r\n',
    );
  });

  it('reports the introspection commands', async () => {
    const cli = async (...argv) => {
      const { stdout } = await run('redis-cli', ['-p', String(harness.port), ...argv]);
      return stdout.trim();
    };

    // Measured as a delta, because other tests on this server still hold patterns.
    const patternsBefore = Number(await cli('PUBSUB', 'NUMPAT'));

    const subscriber = await harness.connect();
    subscriber.send(multibulk('SUBSCRIBE', 'introspect') + multibulk('PSUBSCRIBE', 'intro*'));
    await subscriber.readUntil('psubscribe');

    // redis-cli writes raw output when stdout is not a terminal: no numbering, no
    // quotes, one value per line.
    expect(await cli('PUBSUB', 'NUMSUB', 'introspect')).toBe('introspect\n1');
    expect(Number(await cli('PUBSUB', 'NUMPAT'))).toBe(patternsBefore + 1);
    expect(await cli('PUBSUB', 'CHANNELS', 'introspect')).toBe('introspect');

    subscriber.close();
  });
});
