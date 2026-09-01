import { describe, it, expect, afterEach, vi } from 'vitest';
import { startTestServer } from '../helpers/test-server.js';
import { sleep } from '@myredis/shared/util';

/**
 * The active expiry cycle against a real server with real timers.
 *
 * The manager's *logic* is covered exhaustively by unit tests with a `ManualClock`.
 * What only an integration test can show is the part that involves the timer: that
 * the interval is actually installed, that it collects keys **nobody reads**, that
 * it does not keep the process alive, and that shutdown stops it.
 *
 * `hz` is raised well above the default so these tests finish in milliseconds
 * instead of tenths of a second.
 */

/** @type {Array<{ stop: () => Promise<void> }>} */
const running = [];

async function start(overrides = {}) {
  const harness = await startTestServer({
    overrides: { 'server.hz': 100, ...overrides },
  });
  running.push(harness);
  return harness;
}

afterEach(async () => {
  while (running.length > 0) await running.pop().stop();
});

const multibulk = (...args) =>
  `*${args.length}\r\n${args
    .map((arg) => `$${Buffer.byteLength(arg, 'latin1')}\r\n${arg}\r\n`)
    .join('')}`;

describe('collecting keys nobody reads', () => {
  it('removes an expired key without any client touching it', async () => {
    const { server, connect } = await start();
    const client = await connect();

    client.send(multibulk('SET', 'fade', 'v', 'PX', '30'));
    await client.readUntil('+OK');

    expect(server.keyspace.get(0).size).toBe(1);

    // This is the whole point of active expiration: lazy expiry alone would leave
    // the key in memory forever, because nothing ever reads it again.
    await vi.waitFor(() => expect(server.keyspace.get(0).size).toBe(0), { timeout: 3000 });
    expect(server.expiration.stats.keysExpired).toBeGreaterThanOrEqual(1);
  });

  it('collects a burst of keys across several databases', async () => {
    const { server, connect } = await start();
    const client = await connect();

    let payload = '';
    for (const db of ['0', '5', '11']) {
      payload += multibulk('SELECT', db);
      for (let i = 0; i < 40; i += 1) {
        // 500ms, not 30: the assertion below says all 120 keys are present *before*
        // the cycle collects any, and with a short TTL that races the write itself
        // whenever the machine is busy — it failed exactly once, under full-suite
        // load. The collection assertion that follows does not care how long the TTL
        // was, so the margin costs nothing.
        payload += multibulk('SET', `k${i}`, 'v', 'PX', '500');
      }
    }
    client.send(payload);
    await client.readUntil((text) => (text.match(/\+OK/g) ?? []).length === 123);

    expect(server.keyspace.totalKeys).toBe(120);
    await vi.waitFor(() => expect(server.keyspace.totalKeys).toBe(0), { timeout: 5000 });
  });

  it('leaves keys without a TTL alone', async () => {
    const { server, connect } = await start();
    const client = await connect();

    client.send(multibulk('SET', 'forever', 'v') + multibulk('SET', 'doomed', 'v', 'PX', '30'));
    await client.readUntil('+OK\r\n+OK');

    await vi.waitFor(() => expect(server.keyspace.get(0).size).toBe(1), { timeout: 3000 });
    client.clear();
    client.send(multibulk('GET', 'forever'));
    expect(await client.readUntil('$1')).toBe('$1\r\nv\r\n');
  });

  it('does nothing at all when there is nothing to expire', async () => {
    const { server, connect } = await start();
    const client = await connect();
    client.send(multibulk('SET', 'plain', 'v'));
    await client.readUntil('+OK');

    await sleep(120);

    const stats = server.expiration.stats;
    expect(stats.cycles).toBeGreaterThan(0);
    // Every cycle idle, and each one costs a single heap comparison per database.
    expect(stats.idleCycles).toBe(stats.cycles);
    expect(stats.entriesExamined).toBe(0);
  });
});

describe('configuration', () => {
  it('can be switched off, leaving lazy expiry only', async () => {
    const { server, connect } = await start({ 'expiration.active': false });
    const client = await connect();

    client.send(multibulk('SET', 'fade', 'v', 'PX', '20'));
    await client.readUntil('+OK');
    await sleep(150);

    // Still in the dictionary, because nothing collected it…
    expect(server.keyspace.get(0).size).toBe(1);
    expect(server.expiration.stats.cycles).toBe(0);

    // …but a read still refuses to see it, so semantics stay correct.
    client.clear();
    client.send(multibulk('GET', 'fade'));
    expect(await client.readUntil('$-1')).toBe('$-1\r\n');
    expect(server.keyspace.get(0).size).toBe(0);
  });

  it('derives the cycle interval and budget from hz', async () => {
    const { server } = await start({ 'server.hz': 50 });
    const info = server.info();

    expect(info.expiration).toMatchObject({
      active: true,
      running: true,
      cycleIntervalMs: 20,
      budgetMs: 5, // 25% of 20ms
    });
  });

  it('reports the cycle statistics through info()', async () => {
    const { server, connect } = await start();
    const client = await connect();
    client.send(multibulk('SET', 'fade', 'v', 'PX', '20'));
    await client.readUntil('+OK');

    await vi.waitFor(() => expect(server.info().expiration.keysExpired).toBeGreaterThan(0), {
      timeout: 3000,
    });

    const stats = server.info().expiration;
    expect(stats).toHaveProperty('meanCycleMs');
    expect(stats).toHaveProperty('maxCycleMs');
    expect(stats.cyclesBudgetExhausted).toBe(0);
  });
});

describe('lifecycle', () => {
  it('starts only once the server is ready', async () => {
    const { server } = await start();
    expect(server.info().expiration.running).toBe(true);
  });

  it('stops on shutdown', async () => {
    const harness = await start();
    expect(harness.server.info().expiration.running).toBe(true);

    await harness.server.stop('test');
    expect(harness.server.info().expiration.running).toBe(false);
  });

  it('does not keep collecting after shutdown', async () => {
    const harness = await start();
    const client = await harness.connect();
    client.send(multibulk('SET', 'fade', 'v', 'PX', '5000'));
    await client.readUntil('+OK');

    await harness.server.stop('test');
    const cyclesAtStop = harness.server.expiration.stats.cycles;

    await sleep(120);
    // An interval that survived shutdown would keep incrementing this, and would
    // also hold the process open.
    expect(harness.server.expiration.stats.cycles).toBe(cyclesAtStop);
  });
});

describe('the expiry index under churn', () => {
  it('stays correct when TTLs are repeatedly refreshed', async () => {
    // The session pattern: EXPIRE the same key over and over. Each refresh leaves a
    // stale index entry, and a stale entry that were ever trusted would delete a
    // live key.
    const { server, connect } = await start();
    const client = await connect();

    client.send(multibulk('SET', 'session', 'v'));
    await client.readUntil('+OK');

    for (let i = 0; i < 50; i += 1) {
      client.clear();
      client.send(multibulk('PEXPIRE', 'session', '5000'));
      await client.readUntil(':1');
      await sleep(2);
    }

    // Still alive after fifty refreshes and many cycles in between.
    client.clear();
    client.send(multibulk('GET', 'session') + multibulk('TTL', 'session'));
    const reply = await client.readUntil((text) => text.includes(':'));
    expect(reply.startsWith('$1\r\nv\r\n')).toBe(true);
    expect(server.keyspace.get(0).size).toBe(1);
  });

  it('does not resurrect a key that reused a deleted name', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(
      multibulk('SET', 'k', 'first', 'PX', '20') +
        multibulk('DEL', 'k') +
        multibulk('SET', 'k', 'second'),
    );
    await client.readUntil('+OK\r\n:1\r\n+OK');
    await sleep(150);

    // The stale index entry for the first `k` must not take the second one with it.
    client.clear();
    client.send(multibulk('GET', 'k'));
    expect(await client.readUntil('second')).toBe('$6\r\nsecond\r\n');
  });
});
