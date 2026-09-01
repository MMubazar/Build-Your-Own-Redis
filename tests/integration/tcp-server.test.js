import { describe, it, expect, afterEach, vi } from 'vitest';
import net from 'node:net';
import { startTestServer } from '../helpers/test-server.js';
import { RawClient } from '../helpers/raw-client.js';
import { sleep } from '@myredis/shared/util';

/** @type {Array<{ stop: () => Promise<void> }>} */
const running = [];

async function start(options) {
  const harness = await startTestServer(options);
  running.push(harness);
  return harness;
}

afterEach(async () => {
  while (running.length > 0) await running.pop().stop();
});

describe('binding', () => {
  it('binds an ephemeral port and reports the real address', async () => {
    const { server } = await start();

    expect(server.state).toBe('ready');
    expect(server.port).toBeGreaterThan(0);
    expect(server.address).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
  });

  it('reports a helpful message when the port is already taken', async () => {
    const { server } = await start();
    const taken = server.port;

    // EADDRINUSE on 6379 is almost always "a real Redis is running"; the message
    // has to say so, because `Error: listen EADDRINUSE` sends people hunting.
    await expect(start({ overrides: { 'server.port': taken } })).rejects.toThrow(
      /address already in use/,
    );
    running.pop();
  });

  it('starts unready and only becomes ready after the listener is bound', async () => {
    const { server } = await start();
    const states = server.lifecycle.history.map((entry) => entry.to);
    expect(states).toEqual(['starting', 'ready']);
  });
});

describe('request/response over a real socket', () => {
  it('answers PING with a RESP simple string', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('PING\r\n');

    expect(await client.readUntil('\r\n')).toBe('+PONG\r\n');
  });

  it('answers PING with an argument as a bulk string whose length counts bytes', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('PING héllo\r\n');

    // 6 bytes, 5 characters. A `String#length` prefix here would say 5 and would
    // desynchronise every subsequent reply, so this is asserted on raw bytes.
    await client.readUntil((text) => text.length >= 12);
    expect(client.receivedBytes.toString('utf8')).toBe('$6\r\nhéllo\r\n');
  });

  it('accepts bare LF as well as CRLF, so `nc` works', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('PING\n');

    expect(await client.readUntil('+PONG')).toContain('+PONG\r\n');
  });

  it('ignores blank lines', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('\r\n\r\nPING\r\n');

    expect(await client.readUntil('+PONG')).toBe('+PONG\r\n');
  });
});

describe('RESP array requests', () => {
  const multibulk = (...args) =>
    `*${args.length}\r\n${args
      .map((arg) => `$${Buffer.byteLength(arg, 'latin1')}\r\n${arg}\r\n`)
      .join('')}`;

  it('answers a multibulk PING, which is what every real client sends', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(multibulk('PING'));

    expect(await client.readUntil('+PONG')).toBe('+PONG\r\n');
  });

  it('answers a multibulk ECHO', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(multibulk('ECHO', 'hello world'));

    expect(await client.readUntil('world')).toBe('$11\r\nhello world\r\n');
  });

  it('treats command names case-insensitively', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(multibulk('ping'));

    expect(await client.readUntil('+PONG')).toBe('+PONG\r\n');
  });

  it('answers an empty bulk argument with an empty bulk reply, not a null', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(multibulk('ECHO', ''));

    expect(await client.readUntil('$0')).toBe('$0\r\n\r\n');
  });

  it('round-trips a binary value through the server unchanged', async () => {
    const { connect } = await start();
    const client = await connect();

    const payload = Buffer.from([0x00, 0xff, 0xfe, 0x0d, 0x0a, 0x24, 0x2a]);
    client.send(
      Buffer.concat([
        Buffer.from(`*2\r\n$4\r\nECHO\r\n$${payload.length}\r\n`, 'latin1'),
        payload,
        Buffer.from('\r\n', 'latin1'),
      ]),
    );

    // `$7\r\n` is a 4-byte header, then the body, then the terminator.
    const header = `$${payload.length}\r\n`.length;
    await client.readUntil((text) => text.length >= header + payload.length + 2);
    // CR and LF inside the body are data; the length prefix is what delimits it.
    expect([...client.receivedBytes.subarray(header, header + payload.length)]).toEqual([
      ...payload,
    ]);
  });

  it('round-trips a 1 MiB value', async () => {
    const { connect } = await start();
    const client = await connect();

    const size = 1024 * 1024;
    client.send(Buffer.from(`*2\r\n$4\r\nECHO\r\n$${size}\r\n`, 'latin1'));
    client.send(Buffer.alloc(size, 0x7a));
    client.send(Buffer.from('\r\n', 'latin1'));

    const expected = `$${size}\r\n`.length + size + 2;
    await client.readUntil((text) => text.length >= expected, { timeoutMs: 10_000 });
    expect(client.receivedBytes.length).toBe(expected);
  });

  it('ignores a zero or negative array count and keeps going', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(`*0\r\n*-1\r\n${multibulk('PING')}`);

    expect(await client.readUntil('+PONG')).toBe('+PONG\r\n');
  });

  it('mixes multibulk and inline commands on one connection', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(`${multibulk('PING')}PING\r\n${multibulk('ECHO', 'x')}`);

    expect(await client.readUntil('$1\r\nx')).toBe('+PONG\r\n+PONG\r\n$1\r\nx\r\n');
  });

  it('reassembles a multibulk command split across many packets', async () => {
    const { connect } = await start();
    const client = await connect();

    for (const byte of multibulk('ECHO', 'split')) {
      client.send(byte);
      await sleep(0);
    }

    expect(await client.readUntil('split')).toBe('$5\r\nsplit\r\n');
  });

  it('answers a pipeline of 100 multibulk commands in order', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(multibulk('PING').repeat(100));

    await client.readUntil((text) => (text.match(/\+PONG/g) ?? []).length === 100);
    expect(client.received).toBe('+PONG\r\n'.repeat(100));
  });

  it('enforces arity on multibulk commands', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(multibulk('ECHO', 'a', 'b') + multibulk('PING', 'a', 'b') + multibulk('PING'));

    const received = await client.readUntil('+PONG');
    expect(received).toBe(
      "-ERR wrong number of arguments for 'echo' command\r\n" +
        "-ERR wrong number of arguments for 'ping' command\r\n" +
        '+PONG\r\n',
    );
  });

  it('accepts QUIT with extra arguments, as the reference server does', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(multibulk('QUIT', 'extra'));

    await client.waitForClose();
    expect(client.received).toBe('+OK\r\n');
  });
});

describe('commands over a real connection', () => {
  const multibulk = (...args) =>
    `*${args.length}\r\n${args
      .map((arg) => `$${Buffer.byteLength(arg, 'latin1')}\r\n${arg}\r\n`)
      .join('')}`;

  it('stores and returns a value', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(multibulk('SET', 'user:1', 'Mubazar') + multibulk('GET', 'user:1'));

    expect(await client.readUntil('Mubazar')).toBe('+OK\r\n$7\r\nMubazar\r\n');
  });

  it('keeps data across commands on the same connection', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(multibulk('SET', 'k', 'v'));
    await client.readUntil('+OK');
    client.clear();

    client.send(multibulk('GET', 'k') + multibulk('EXISTS', 'k') + multibulk('DBSIZE'));

    expect(await client.readUntil(':1\r\n:1\r\n')).toBe('$1\r\nv\r\n:1\r\n:1\r\n');
  });

  it('shares the keyspace between connections', async () => {
    const { connect } = await start();
    const writer = await connect();
    const reader = await connect();

    writer.send(multibulk('SET', 'shared', 'yes'));
    await writer.readUntil('+OK');

    reader.send(multibulk('GET', 'shared'));
    expect(await reader.readUntil('yes')).toBe('$3\r\nyes\r\n');
  });

  it('keeps SELECT per connection, not per server', async () => {
    // The database index lives on the client, and the executor resolves it on every
    // call. If it were server state, this test would see cross-talk.
    const { connect } = await start();
    const first = await connect();
    const second = await connect();

    first.send(multibulk('SELECT', '3') + multibulk('SET', 'k', 'in-three'));
    await first.readUntil('+OK\r\n+OK\r\n');

    second.send(multibulk('GET', 'k') + multibulk('DBSIZE'));
    expect(await second.readUntil(':0\r\n')).toBe('$-1\r\n:0\r\n');

    first.clear();
    first.send(multibulk('GET', 'k'));
    expect(await first.readUntil('in-three')).toBe('$8\r\nin-three\r\n');
  });

  it('round-trips a binary key and value', async () => {
    const { connect } = await start();
    const client = await connect();

    const key = Buffer.from([0x00, 0xff, 0xfe, 0x80]);
    const value = Buffer.from([0x0d, 0x0a, 0x00, 0xff]);
    const request = Buffer.concat([
      Buffer.from(`*3\r\n$3\r\nSET\r\n$${key.length}\r\n`, 'latin1'),
      key,
      Buffer.from(`\r\n$${value.length}\r\n`, 'latin1'),
      value,
      Buffer.from('\r\n', 'latin1'),
      Buffer.from(`*2\r\n$3\r\nGET\r\n$${key.length}\r\n`, 'latin1'),
      key,
      Buffer.from('\r\n', 'latin1'),
    ]);
    client.send(request);

    await client.readUntil((text) => text.length >= 5 + 4 + value.length + 2);
    const reply = client.receivedBytes;
    expect(reply.subarray(0, 5).toString('latin1')).toBe('+OK\r\n');
    expect([...reply.subarray(9, 9 + value.length)]).toEqual([...value]);
  });

  it('answers an error and keeps serving the rest of the pipeline', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(multibulk('GET') + multibulk('SET', 'k', 'v') + multibulk('GET', 'k'));

    const received = await client.readUntil('$1\r\nv\r\n');
    expect(received).toBe("-ERR wrong number of arguments for 'get' command\r\n+OK\r\n$1\r\nv\r\n");
  });

  it('emits keyspace events the dashboard will consume', async () => {
    const { server, connect } = await start();
    const events = [];
    for (const name of ['key.created', 'key.updated', 'key.deleted', 'key.expired']) {
      server.on(name, (payload) => events.push([name, payload.key, payload.db]));
    }

    const client = await connect();
    client.send(multibulk('SET', 'k', 'a') + multibulk('SET', 'k', 'b') + multibulk('DEL', 'k'));
    await client.readUntil(':1\r\n');

    expect(events).toEqual([
      ['key.created', 'k', 0],
      ['key.updated', 'k', 0],
      ['key.deleted', 'k', 0],
    ]);
  });

  it('reports the keyspace and command statistics through info()', async () => {
    const { server, connect } = await start();
    const client = await connect();

    client.send(multibulk('SET', 'a', '1') + multibulk('SET', 'b', '2') + multibulk('PING'));
    await client.readUntil('+PONG');

    const info = server.info();
    expect(info.keyspace).toMatchObject({
      count: 16,
      totalKeys: 2,
      databases: [{ index: 0, keys: 2, expires: 0 }],
    });
    expect(info.commandStats.commandsProcessed).toBe(3);
    expect(info.commandStats.commands.SET).toMatchObject({ calls: 2, errors: 0 });
  });

  it('reports key count in the health payload', async () => {
    const { server, connect } = await start();
    const client = await connect();
    client.send(multibulk('SET', 'k', 'v'));
    await client.readUntil('+OK');

    expect(server.health().keys).toBe(1);
  });

  it('exposes the command table for COMMAND and the docs page', async () => {
    const { server } = await start();
    expect(server.commands.names()).toContain('SET');
    expect(server.commands.lookup('GET').complexity).toBe('O(1)');
  });

  it('answers QUIT with +OK before hanging up, even mid-pipeline', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send(multibulk('SET', 'k', 'v') + multibulk('QUIT') + multibulk('GET', 'k'));

    await client.waitForClose();
    // The +OK must arrive: a command that closed the socket itself would lose it.
    expect(client.received).toBe('+OK\r\n+OK\r\n');
  });
});

describe('TCP framing', () => {
  it('handles several commands arriving in one packet', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('PING\r\nPING\r\nECHO hi\r\n');

    expect(await client.readUntil('hi\r\n')).toBe('+PONG\r\n+PONG\r\n$2\r\nhi\r\n');
  });

  it('handles one command split across many packets', async () => {
    const { connect } = await start();
    const client = await connect();

    // A TCP segment boundary has nothing to do with a protocol message boundary.
    for (const byte of 'ECHO split\r\n') {
      client.send(byte);
      await sleep(0);
    }

    expect(await client.readUntil('split')).toBe('$5\r\nsplit\r\n');
  });

  it('handles a packet boundary in the middle of the line terminator', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('PING\r');
    await sleep(20);
    expect(client.received).toBe('');

    client.send('\n');
    expect(await client.readUntil('+PONG')).toBe('+PONG\r\n');
  });

  it('handles a packet carrying one and a half commands', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('PING\r\nEC');
    expect(await client.readUntil('+PONG')).toBe('+PONG\r\n');

    client.send('HO tail\r\n');
    expect(await client.readUntil('tail')).toBe('+PONG\r\n$4\r\ntail\r\n');
  });

  it('answers a whole pipeline of 100 commands in order', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('PING\r\n'.repeat(100));

    const received = await client.readUntil((text) => (text.match(/\+PONG/g) ?? []).length === 100);
    expect(received).toBe('+PONG\r\n'.repeat(100));
  });
});

describe('error handling', () => {
  it('answers an unknown command and keeps the connection usable', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('NOSUCHCOMMAND arg\r\nPING\r\n');

    const received = await client.readUntil('+PONG');
    expect(received).toBe(
      '-ERR unknown command `NOSUCHCOMMAND`, with args beginning with: `arg`, \r\n+PONG\r\n',
    );
    expect(client.isClosed).toBe(false);
  });

  it('does not discard commands pipelined behind a failing one', async () => {
    const { connect } = await start();
    const client = await connect();

    // Regression: an error thrown out of the read loop used to drop the rest of
    // the buffer, leaving the client waiting forever for replies that were gone.
    client.send('ECHO\r\nPING\r\n');

    const received = await client.readUntil('+PONG');
    expect(received).toBe("-ERR wrong number of arguments for 'echo' command\r\n+PONG\r\n");
  });

  it('closes the connection on a protocol error, since framing cannot resynchronise', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('ECHO "unbalanced\r\n');

    await client.waitForClose();
    expect(client.received).toBe('-ERR Protocol error: unbalanced quotes in request\r\n');
  });

  it('closes the connection on a malformed multibulk count', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('*abc\r\n');

    await client.waitForClose();
    expect(client.received).toBe('-ERR Protocol error: invalid multibulk length\r\n');
  });

  it('closes the connection on a malformed bulk length', async () => {
    const { connect } = await start();
    const client = await connect();

    // A request cannot carry a null bulk string, so `$-1` is invalid here even
    // though it is a perfectly good *reply*.
    client.send('*1\r\n$-1\r\n');

    await client.waitForClose();
    expect(client.received).toBe('-ERR Protocol error: invalid bulk length\r\n');
  });

  it('closes the connection when an argument header has the wrong type marker', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('*1\r\n+PING\r\n');

    await client.waitForClose();
    expect(client.received).toBe("-ERR Protocol error: expected '$', got '+'\r\n");
  });

  it('reports an unterminated argument header with its own message', async () => {
    const { connect } = await start({ overrides: { 'limits.maxInlineRequestBytes': 1024 } });
    const client = await connect();

    // Three parser states share one size limit but have three different error
    // texts in the reference server. This is the one for an argument header.
    client.send(`*1\r\n$${'9'.repeat(4096)}`);

    await client.waitForClose();
    expect(client.received).toBe('-ERR Protocol error: too big bulk count string\r\n');
  });

  it('refuses an inline request larger than the configured limit', async () => {
    const { connect } = await start({
      overrides: { 'limits.maxInlineRequestBytes': 1024 },
    });
    const client = await connect();

    // Without this bound, `printf 'a'` in a loop is trivial memory exhaustion.
    client.send('ECHO '.concat('x'.repeat(4096)));

    await client.waitForClose();
    expect(client.received).toBe('-ERR Protocol error: too big inline request\r\n');
  });

  it('keeps serving other clients after one of them is closed for a protocol error', async () => {
    const { connect } = await start();
    const bad = await connect();
    const good = await connect();

    bad.send('ECHO "broken\r\n');
    await bad.waitForClose();

    good.send('PING\r\n');
    expect(await good.readUntil('+PONG')).toBe('+PONG\r\n');
  });
});

describe('QUIT', () => {
  it('replies +OK and then closes gracefully', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('QUIT\r\n');

    await client.waitForClose();
    // `end()` rather than `destroy()`, so the +OK is guaranteed to arrive.
    expect(client.received).toBe('+OK\r\n');
  });

  it('does not execute commands pipelined after QUIT', async () => {
    const { connect } = await start();
    const client = await connect();

    client.send('QUIT\r\nPING\r\n');

    await client.waitForClose();
    expect(client.received).toBe('+OK\r\n');
  });

  it('removes the client from the registry', async () => {
    const { connect, server } = await start();
    const client = await connect();

    client.send('PING\r\n');
    await client.readUntil('+PONG');
    expect(server.clients.size).toBe(1);

    client.send('QUIT\r\n');
    await client.waitForClose();
    await vi.waitFor(() => expect(server.clients.size).toBe(0));
  });
});

describe('concurrency', () => {
  it('serves 50 simultaneous clients', async () => {
    const { server, port } = await start();

    const clients = await Promise.all(Array.from({ length: 50 }, () => RawClient.connect(port)));
    await vi.waitFor(() => expect(server.clients.size).toBe(50));

    await Promise.all(
      clients.map(async (client, index) => {
        client.send(`ECHO client-${index}\r\n`);
        const reply = await client.readUntil(`client-${index}`);
        // Each client must receive its own reply, not another client's.
        expect(reply).toBe(`$${`client-${index}`.length}\r\nclient-${index}\r\n`);
      }),
    );

    await Promise.all(clients.map((client) => client.close().waitForClose()));
    await vi.waitFor(() => expect(server.clients.size).toBe(0));
  });

  it('assigns monotonically increasing client ids', async () => {
    const { connect, server } = await start();
    await connect();
    await connect();
    await connect();

    await vi.waitFor(() => expect(server.clients.size).toBe(3));
    expect(server.clients.list().map((c) => c.id)).toEqual([1, 2, 3]);
  });

  it('tracks lifetime connection stats', async () => {
    const { connect, server } = await start();
    const first = await connect();
    await connect();
    first.close();

    await vi.waitFor(() => expect(server.clients.size).toBe(1));
    expect(server.clients.stats).toMatchObject({
      connectedClients: 1,
      peakConnections: 2,
      totalConnectionsReceived: 2,
      totalConnectionsRejected: 0,
    });
  });
});

describe('maxclients', () => {
  it('rejects a connection beyond the limit with a readable error', async () => {
    const { port, server } = await start({ overrides: { 'server.maxClients': 2 } });

    const accepted = await Promise.all([RawClient.connect(port), RawClient.connect(port)]);
    await vi.waitFor(() => expect(server.clients.size).toBe(2));

    const rejected = await RawClient.connect(port);
    await rejected.waitForClose();

    // A silent RST is indistinguishable from a network fault.
    expect(rejected.received).toBe('-ERR max number of clients reached\r\n');
    expect(server.clients.stats.totalConnectionsRejected).toBe(1);
    expect(server.clients.stats.totalConnectionsReceived).toBe(2);

    for (const client of accepted) client.destroy();
  });

  it('accepts a new connection once a slot frees up', async () => {
    const { port, server } = await start({ overrides: { 'server.maxClients': 1 } });

    const first = await RawClient.connect(port);
    await vi.waitFor(() => expect(server.clients.size).toBe(1));

    first.close();
    await vi.waitFor(() => expect(server.clients.size).toBe(0));

    const second = await RawClient.connect(port);
    second.send('PING\r\n');
    expect(await second.readUntil('+PONG')).toBe('+PONG\r\n');
    second.destroy();
  });

  it('does not consume a client id for a rejected connection', async () => {
    const { port, server } = await start({ overrides: { 'server.maxClients': 1 } });

    const first = await RawClient.connect(port);
    await vi.waitFor(() => expect(server.clients.size).toBe(1));

    const rejected = await RawClient.connect(port);
    await rejected.waitForClose();

    first.close();
    await vi.waitFor(() => expect(server.clients.size).toBe(0));

    const third = await RawClient.connect(port);
    await vi.waitFor(() => expect(server.clients.size).toBe(1));
    expect(server.clients.list()[0].id).toBe(2);
    third.destroy();
  });
});

describe('idle timeout', () => {
  it('closes a connection that has been idle too long', async () => {
    const { connect } = await start({ overrides: { 'server.connectionTimeoutMs': 120 } });
    const client = await connect();

    await client.waitForClose({ timeoutMs: 3000 });
    expect(client.isClosed).toBe(true);
  });

  it('keeps a connection alive while it is being used', async () => {
    const { connect } = await start({ overrides: { 'server.connectionTimeoutMs': 200 } });
    const client = await connect();

    for (let i = 0; i < 4; i += 1) {
      await sleep(80);
      client.clear().send('PING\r\n');
      expect(await client.readUntil('+PONG')).toBe('+PONG\r\n');
    }

    expect(client.isClosed).toBe(false);
  });

  it('never times out when the timeout is disabled, which is the default', async () => {
    const { connect, config } = await start();
    expect(config.server.connectionTimeoutMs).toBe(0);

    const client = await connect();
    await sleep(250);

    expect(client.isClosed).toBe(false);
  });
});

describe('lifecycle events', () => {
  it('emits client.connected and client.disconnected with client info', async () => {
    const { server, connect } = await start();
    const connected = [];
    const disconnected = [];
    server.on('client.connected', (info) => connected.push(info));
    server.on('client.disconnected', (info) => disconnected.push(info));

    const client = await connect();
    await vi.waitFor(() => expect(connected).toHaveLength(1));

    expect(connected[0]).toMatchObject({ id: 1, db: 0, commandsProcessed: 0 });
    expect(connected[0].addr).toMatch(/^127\.0\.0\.1:\d+$/);

    client.send('QUIT\r\n');
    await client.waitForClose();
    await vi.waitFor(() => expect(disconnected).toHaveLength(1));

    expect(disconnected[0]).toMatchObject({ id: 1, commandsProcessed: 1, reason: 'quit' });
  });

  it('emits server.state for every transition', async () => {
    const { server } = await start();
    const states = [];
    server.on('server.state', (event) => states.push(event.to));

    await server.stop('test');

    expect(states).toEqual(['draining', 'stopping', 'stopped']);
  });

  it('counts commands per client', async () => {
    const { server, connect } = await start();
    const client = await connect();

    client.send('PING\r\nPING\r\nECHO x\r\n');
    await client.readUntil('$1\r\nx\r\n');

    expect(server.clients.list()[0].commandsProcessed).toBe(3);
  });
});

describe('graceful shutdown', () => {
  it('notifies connected clients and then closes their sockets', async () => {
    const harness = await start();
    const client = await harness.connect();
    client.send('PING\r\n');
    await client.readUntil('+PONG');
    client.clear();

    await harness.server.stop('test-shutdown');

    expect(client.received).toContain('-ERR server is shutting down\r\n');
    await client.waitForClose();
    expect(harness.server.state).toBe('stopped');
  });

  it('stops accepting new connections', async () => {
    const harness = await start();
    const port = harness.port;

    await harness.server.stop('test-shutdown');

    await expect(RawClient.connect(port)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('is idempotent', async () => {
    const harness = await start();
    await harness.server.stop('first');
    await expect(harness.server.stop('second')).resolves.toBeUndefined();
    expect(harness.server.state).toBe('stopped');
  });

  it('forces sockets closed when the grace period expires', async () => {
    // A client that never reads must not be able to stall shutdown forever.
    const harness = await start({ overrides: { 'server.shutdownGraceMs': 60 } });
    const socket = net.connect({ port: harness.port, host: '127.0.0.1' });
    await new Promise((resolve) => {
      socket.once('connect', resolve);
    });
    socket.pause();

    const startedAt = Date.now();
    await harness.server.stop('test-shutdown');

    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(harness.server.state).toBe('stopped');
    socket.destroy();
  });

  it('completes immediately when no clients are connected', async () => {
    const harness = await start({ overrides: { 'server.shutdownGraceMs': 5000 } });

    const startedAt = Date.now();
    await harness.server.stop('test-shutdown');

    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});

describe('info and health', () => {
  it('reports server facts for INFO and the dashboard', async () => {
    const { server } = await start();
    const info = server.info();

    expect(info.server).toMatchObject({
      state: 'ready',
      ready: true,
      respVersion: 2,
      databases: 16,
      authEnabled: false,
      tcpHost: '127.0.0.1',
    });
    expect(info.server.runId).toMatch(/^[0-9a-f]{40}$/);
    expect(info.server.myredisVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(info.clients).toMatchObject({ connectedClients: 0, maxClients: 10_000 });
  });

  it('reports ok health only while ready', async () => {
    const harness = await start();
    expect(harness.server.health().status).toBe('ok');

    await harness.server.stop('test');
    expect(harness.server.health().status).toBe('unavailable');
    expect(harness.server.health().state).toBe('stopped');
  });

  it('reflects connected clients in health output', async () => {
    const { server, connect } = await start();
    await connect();
    await vi.waitFor(() => expect(server.health().clients).toBe(1));
  });
});

describe('the Phase 2 protocol seam', () => {
  it('delivers inbound bytes to an injected handler in order', async () => {
    /** @type {Buffer[]} */
    const seen = [];
    let closed = 0;

    const { connect } = await start({
      handlerFactory: ({ client }) => ({
        onData(chunk) {
          seen.push(chunk);
          client.write(`received:${chunk.length}\n`);
        },
        onClose() {
          closed += 1;
        },
      }),
    });

    const client = await connect();
    client.send('abc');
    await client.readUntil('received:3');
    client.send('de');
    await client.readUntil('received:2');

    expect(Buffer.concat(seen).toString()).toBe('abcde');

    client.close();
    await client.waitForClose();
    await vi.waitFor(() => expect(closed).toBe(1));
  });

  it('answers and closes when the handler throws a fatal error', async () => {
    const { connect } = await start({
      handlerFactory: () => ({
        onData() {
          const error = new Error('desynchronised');
          error.fatalToConnection = true;
          throw error;
        },
      }),
    });

    const client = await connect();
    client.send('anything\r\n');

    await client.waitForClose();
    // A non-MyRedis error is a defect: answer generically, never leaking the
    // internal message or a stack to the client.
    expect(client.received).toBe('-ERR unhandled error while processing input\r\n');
    expect(client.received).not.toContain('desynchronised');
  });

  it('drops the connection when the handler cannot be constructed', async () => {
    const { connect, server } = await start({
      handlerFactory: () => {
        throw new Error('handler unavailable');
      },
    });

    const client = await connect();
    await client.waitForClose();
    await vi.waitFor(() => expect(server.clients.size).toBe(0));
  });
});
