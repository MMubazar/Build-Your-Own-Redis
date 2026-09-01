import { describe, it, expect } from 'vitest';
import { ClientConnection, ClientRegistry } from '@myredis/redis-server';
import { ManualClock } from '@myredis/shared/util';
import { WrongTypeError } from '@myredis/shared/errors';
import { nullLogger, createLogger, MemoryDestination } from '@myredis/shared/logger';

/**
 * A fake socket that records writes and lets a test decide when the kernel buffer
 * is "full". Using a real socket here would make backpressure untestable: you
 * cannot reliably force `write()` to return false over loopback.
 */
function fakeSocket(overrides = {}) {
  const socket = {
    remoteAddress: '127.0.0.1',
    remotePort: 52_140,
    localAddress: '127.0.0.1',
    localPort: 6379,
    writable: true,
    destroyed: false,
    writableLength: 0,
    writes: [],
    endCalls: 0,
    destroyCalls: 0,
    flushResult: true,
    write(chunk) {
      this.writes.push(Buffer.from(chunk));
      return this.flushResult;
    },
    end() {
      this.endCalls += 1;
    },
    destroy() {
      this.destroyCalls += 1;
      this.destroyed = true;
      this.writable = false;
    },
    ...overrides,
  };
  return socket;
}

function makeClient(options = {}) {
  const clock = new ManualClock(1_700_000_000_000);
  const socket = options.socket ?? fakeSocket();
  const client = new ClientConnection({
    id: options.id ?? 1,
    socket,
    clock,
    logger: options.logger ?? nullLogger,
    limits: { clientOutputBufferBytes: 1024, ...options.limits },
    ...(options.authenticated !== undefined ? { authenticated: options.authenticated } : {}),
  });
  return { client, socket, clock };
}

describe('identity', () => {
  it('captures the peer address in the CLIENT LIST format', () => {
    const { client } = makeClient();
    expect(client.addr).toBe('127.0.0.1:52140');
  });

  it('tolerates a socket with no address, which happens on an immediate reset', () => {
    const { client } = makeClient({
      socket: fakeSocket({ remoteAddress: undefined, remotePort: undefined }),
    });
    expect(client.addr).toBe('unknown:0');
  });

  it('starts on database 0 with no name', () => {
    const { client } = makeClient();
    expect(client.db).toBe(0);
    expect(client.name).toBe('');
  });

  it('speaks RESP2 until a later phase negotiates otherwise', () => {
    expect(makeClient().client.respVersion).toBe(2);
  });
});

describe('authentication state', () => {
  it('is pre-authenticated when the server has no password', () => {
    expect(makeClient({ authenticated: true }).client.authenticated).toBe(true);
  });

  it('starts unauthenticated when a password is configured', () => {
    expect(makeClient({ authenticated: false }).client.authenticated).toBe(false);
  });
});

describe('per-connection state containers', () => {
  it('provides empty containers for later phases rather than undefined', () => {
    const { client } = makeClient();
    expect(client.subscriptions.size).toBe(0);
    expect(client.patternSubscriptions.size).toBe(0);
    expect(client.watchedKeys.size).toBe(0);
    expect(client.transaction).toBeNull();
    expect(client.blocked).toBeNull();
    expect(client.isSubscribed).toBe(false);
  });

  it('reports subscription state from either channel or pattern subscriptions', () => {
    const { client } = makeClient();
    client.subscriptions.add('news');
    expect(client.isSubscribed).toBe(true);

    client.subscriptions.clear();
    client.patternSubscriptions.add('news.*');
    expect(client.isSubscribed).toBe(true);
  });
});

describe('activity tracking', () => {
  it('records the byte count and both clocks on touch', () => {
    const { client, clock } = makeClient();
    clock.advance(5_000);
    client.touch(128);

    expect(client.bytesRead).toBe(128);
    expect(client.lastActivityAt).toBe(1_700_000_005_000);
  });

  it('reports age and idle time in whole seconds', () => {
    const { client, clock } = makeClient();
    clock.advance(10_000);
    client.touch(1);
    clock.advance(3_500);

    expect(client.ageSeconds).toBe(13);
    expect(client.idleSeconds).toBe(3);
  });

  it('counts processed commands', () => {
    const { client } = makeClient();
    client.markCommandProcessed();
    client.markCommandProcessed();
    expect(client.commandsProcessed).toBe(2);
  });
});

describe('writing', () => {
  it('writes buffers and counts the bytes', () => {
    const { client, socket } = makeClient();
    expect(client.write(Buffer.from('+PONG\r\n'))).toBe(true);

    expect(socket.writes[0].toString()).toBe('+PONG\r\n');
    expect(client.bytesWritten).toBe(7);
  });

  it('encodes a string argument as UTF-8', () => {
    const { client, socket } = makeClient();
    client.write('+OK\r\n');
    expect(socket.writes[0].toString()).toBe('+OK\r\n');
  });

  it('counts bytes, not characters, for multi-byte payloads', () => {
    const { client } = makeClient();
    client.write('café');
    expect(client.bytesWritten).toBe(5);
  });

  it('serialises an error as a RESP error frame', () => {
    const { client, socket } = makeClient();
    client.writeError(new WrongTypeError());

    expect(socket.writes[0].toString()).toBe(
      '-WRONGTYPE Operation against a key holding the wrong kind of value\r\n',
    );
  });

  it('refuses to write to a closing connection', () => {
    const { client, socket } = makeClient();
    client.close('quit');
    expect(client.write('+OK\r\n')).toBe(false);
    expect(socket.writes).toHaveLength(0);
  });

  it('refuses to write to a destroyed socket', () => {
    const { client, socket } = makeClient();
    socket.destroy();
    expect(client.write('+OK\r\n')).toBe(false);
  });
});

describe('backpressure', () => {
  it('reports not-writable once the socket buffer refuses a write', () => {
    const { client, socket } = makeClient();
    socket.flushResult = false;

    expect(client.write('data')).toBe(false);
    expect(client.isWritable).toBe(false);
  });

  it('becomes writable again after a drain', () => {
    const { client, socket } = makeClient();
    socket.flushResult = false;
    client.write('data');

    socket.flushResult = true;
    client.markDrained();

    expect(client.isWritable).toBe(true);
    expect(client.write('more')).toBe(true);
  });

  it('drops a client whose output buffer exceeds the configured ceiling', () => {
    const { client, socket } = makeClient({ limits: { clientOutputBufferBytes: 100 } });
    socket.flushResult = false;
    socket.writableLength = 5_000;

    client.write('overflow');

    // One slow consumer must not be able to exhaust server memory.
    expect(socket.destroyCalls).toBe(1);
    expect(client.closeReason).toBe('output-buffer-limit');
  });

  it('keeps a client whose buffer is full but within the ceiling', () => {
    const { client, socket } = makeClient({ limits: { clientOutputBufferBytes: 10_000 } });
    socket.flushResult = false;
    socket.writableLength = 5_000;

    client.write('backpressured');

    expect(socket.destroyCalls).toBe(0);
    expect(client.isWritable).toBe(false);
  });
});

describe('closing', () => {
  it('close sends FIN so a queued reply is still delivered', () => {
    const { client, socket } = makeClient();
    client.close('quit');

    expect(socket.endCalls).toBe(1);
    expect(socket.destroyCalls).toBe(0);
    expect(client.closing).toBe(true);
    expect(client.closeReason).toBe('quit');
  });

  it('close is idempotent', () => {
    const { client, socket } = makeClient();
    client.close('quit');
    client.close('again');

    expect(socket.endCalls).toBe(1);
    expect(client.closeReason).toBe('quit');
  });

  it('destroy tears the socket down immediately', () => {
    const { client, socket } = makeClient();
    client.destroy('protocol-error');

    expect(socket.destroyCalls).toBe(1);
    expect(client.closeReason).toBe('protocol-error');
  });

  it('keeps the first close reason when a graceful close is later forced', () => {
    const { client } = makeClient();
    client.close('idle-timeout');
    client.destroy('shutdown-grace-expired');
    expect(client.closeReason).toBe('idle-timeout');
  });
});

describe('info()', () => {
  it('produces a serialisable snapshot with no socket handle', () => {
    const { client, clock } = makeClient({ id: 7 });
    client.db = 3;
    client.name = 'dashboard';
    client.subscriptions.add('news');
    // Watches are nested by database index, because they are per-database.
    client.watchedKeys.set(0, new Set(['user:1']));
    client.markCommandProcessed();
    clock.advance(2_000);

    const info = client.info();

    expect(info).toMatchObject({
      id: 7,
      name: 'dashboard',
      addr: '127.0.0.1:52140',
      laddr: '127.0.0.1:6379',
      db: 3,
      resp: 2,
      subscriptions: 1,
      watchedKeys: 1,
      inTransaction: false,
      blocked: false,
      commandsProcessed: 1,
      ageSeconds: 2,
    });
    expect(info).not.toHaveProperty('socket');
    expect(() => JSON.stringify(info)).not.toThrow();
  });
});

describe('ClientRegistry', () => {
  function makeRegistry(capacity = 3) {
    return new ClientRegistry({ capacity });
  }

  function addClient(registry, id = registry.nextId()) {
    const { client } = makeClient({ id });
    registry.add(client);
    return client;
  }

  it('issues monotonic ids starting at 1', () => {
    const registry = makeRegistry();
    expect([registry.nextId(), registry.nextId()]).toEqual([1, 2]);
  });

  it('adds, finds and removes in place', () => {
    const registry = makeRegistry();
    const client = addClient(registry);

    expect(registry.size).toBe(1);
    expect(registry.get(client.id)).toBe(client);
    expect(registry.has(client.id)).toBe(true);

    expect(registry.remove(client.id)).toBe(true);
    expect(registry.remove(client.id)).toBe(false);
    expect(registry.size).toBe(0);
  });

  it('reports capacity exhaustion before an id is issued', () => {
    const registry = makeRegistry(2);
    expect(registry.isFull).toBe(false);
    addClient(registry);
    addClient(registry);
    expect(registry.isFull).toBe(true);
  });

  it('tracks lifetime counters that INFO stats needs', () => {
    const registry = makeRegistry(5);
    const a = addClient(registry);
    addClient(registry);
    registry.remove(a.id);
    registry.recordRejection();

    expect(registry.stats).toEqual({
      connectedClients: 1,
      peakConnections: 2,
      totalConnectionsReceived: 2,
      totalConnectionsRejected: 1,
      maxClients: 5,
    });
  });

  it('never decreases the peak connection count', () => {
    const registry = makeRegistry(5);
    const a = addClient(registry);
    const b = addClient(registry);
    registry.remove(a.id);
    registry.remove(b.id);

    expect(registry.stats.peakConnections).toBe(2);
    expect(registry.stats.connectedClients).toBe(0);
  });

  it('returns a snapshot array that is safe to mutate while iterating', () => {
    const registry = makeRegistry(5);
    addClient(registry);
    addClient(registry);

    for (const client of registry.toArray()) registry.remove(client.id);

    expect(registry.size).toBe(0);
  });

  it('lists client info for CLIENT LIST and the management API', () => {
    const registry = makeRegistry();
    addClient(registry);

    const list = registry.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toHaveProperty('addr', '127.0.0.1:52140');
  });

  it('clears every entry', () => {
    const registry = makeRegistry();
    addClient(registry);
    registry.clear();
    expect(registry.size).toBe(0);
  });
});

describe('logger wiring', () => {
  it('binds the client id, so no call site has to repeat it', () => {
    const destination = new MemoryDestination();
    const logger = createLogger({ level: 'info', destination, component: 'connections' });
    const { client } = makeClient({ id: 42, logger });

    client.logger.info('probe');

    expect(destination.records()[0]).toMatchObject({ component: 'client', clientId: 42 });
  });
});
