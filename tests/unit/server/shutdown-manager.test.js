import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { ShutdownManager, ShutdownOrder } from '@myredis/redis-server';
import { createLogger, MemoryDestination, nullLogger } from '@myredis/shared/logger';
import { sleep } from '@myredis/shared/util';

function makeManager(options = {}) {
  const exit = vi.fn();
  const manager = new ShutdownManager({ logger: nullLogger, exit, ...options });
  return { manager, exit };
}

describe('hook ordering', () => {
  it('runs hooks in ascending order regardless of registration order', async () => {
    const { manager } = makeManager();
    const calls = [];

    manager.register('close-sockets', () => calls.push('sockets'), {
      order: ShutdownOrder.CLOSE_SOCKETS,
    });
    manager.register('stop-accepting', () => calls.push('accept'), {
      order: ShutdownOrder.STOP_ACCEPTING,
    });
    manager.register('flush-aof', () => calls.push('aof'), { order: ShutdownOrder.FLUSH_AOF });

    await manager.shutdown('test');

    // The order that protects data: stop new work, flush durable state, then
    // tear down transport.
    expect(calls).toEqual(['accept', 'aof', 'sockets']);
  });

  it('keeps registration order for hooks sharing the same order value', async () => {
    const { manager } = makeManager();
    const calls = [];
    for (const name of ['a', 'b', 'c']) {
      manager.register(name, () => calls.push(name), { order: 50 });
    }
    await manager.shutdown('test');
    expect(calls).toEqual(['a', 'b', 'c']);
  });

  it('awaits each async hook before starting the next', async () => {
    const { manager } = makeManager();
    const calls = [];

    manager.register(
      'slow-snapshot',
      async () => {
        calls.push('snapshot:start');
        await sleep(30);
        calls.push('snapshot:end');
      },
      { order: ShutdownOrder.SNAPSHOT },
    );
    manager.register('close', () => calls.push('close'), { order: ShutdownOrder.CLOSE_SOCKETS });

    await manager.shutdown('test');

    expect(calls).toEqual(['snapshot:start', 'snapshot:end', 'close']);
  });
});

describe('failure isolation', () => {
  it('continues past a failing hook so durable state is still flushed', async () => {
    const destination = new MemoryDestination();
    const logger = createLogger({ level: 'error', destination });
    const { manager } = makeManager({ logger });
    const calls = [];

    manager.register(
      'notify',
      () => {
        throw new Error('client already gone');
      },
      { order: ShutdownOrder.NOTIFY_CLIENTS },
    );
    manager.register('flush-aof', () => calls.push('aof'), { order: ShutdownOrder.FLUSH_AOF });

    const code = await manager.shutdown('test');

    expect(calls).toEqual(['aof']);
    // A failed hook must be visible in the exit code, not silently swallowed.
    expect(code).toBe(1);
    expect(destination.lines.join('\n')).toContain('shutdown hook failed');
  });

  it('keeps an explicitly requested non-zero exit code', async () => {
    const { manager, exit } = makeManager();
    await manager.shutdown('uncaughtException', 1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('exits zero when every hook succeeds', async () => {
    const { manager, exit } = makeManager();
    manager.register('ok', () => {});
    await manager.shutdown('signal:SIGTERM');
    expect(exit).toHaveBeenCalledWith(0);
  });
});

describe('idempotence', () => {
  it('runs hooks only once even when called concurrently', async () => {
    const { manager } = makeManager();
    const hook = vi.fn();
    manager.register('once', hook);

    await Promise.all([manager.shutdown('a'), manager.shutdown('b'), manager.shutdown('c')]);

    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('reports that a shutdown is in progress', async () => {
    const { manager } = makeManager();
    expect(manager.isShuttingDown).toBe(false);
    const pending = manager.shutdown('test');
    expect(manager.isShuttingDown).toBe(true);
    await pending;
  });
});

describe('timeout', () => {
  it('forces an exit when hooks exceed the deadline', async () => {
    const { manager, exit } = makeManager({ timeoutMs: 40 });

    manager.register('hangs', () => new Promise(() => {}));

    manager.shutdown('test');
    await sleep(120);

    // A shutdown that can hang forever is not a graceful shutdown.
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('does not force an exit when hooks finish in time', async () => {
    const { manager, exit } = makeManager({ timeoutMs: 500 });
    manager.register('quick', () => sleep(10));

    await manager.shutdown('test');
    expect(exit).toHaveBeenCalledWith(0);
    expect(exit).toHaveBeenCalledTimes(1);
  });
});

describe('signal handling', () => {
  /** A stand-in for `process`, so tests never register real signal handlers. */
  function fakeProcess() {
    const emitter = new EventEmitter();
    emitter.removeListener = emitter.removeListener.bind(emitter);
    return emitter;
  }

  it('starts a shutdown on SIGTERM', async () => {
    const { manager, exit } = makeManager();
    const proc = fakeProcess();
    const hook = vi.fn();
    manager.register('close', hook);
    manager.install(proc);

    proc.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());

    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('starts a shutdown on SIGINT', async () => {
    const { manager, exit } = makeManager();
    const proc = fakeProcess();
    manager.install(proc);

    proc.emit('SIGINT');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });

  it('treats a second signal as a request to exit immediately', async () => {
    const { manager, exit } = makeManager({ timeoutMs: 5_000 });
    const proc = fakeProcess();
    manager.register('slow', () => sleep(1_000));
    manager.install(proc);

    proc.emit('SIGTERM');
    await sleep(10);
    proc.emit('SIGTERM');

    // 130 = the conventional code for termination by Ctrl-C.
    expect(exit).toHaveBeenCalledWith(130);
  });

  it('shuts down with code 1 on an uncaught exception', async () => {
    const { manager, exit } = makeManager();
    const proc = fakeProcess();
    manager.install(proc);

    proc.emit('uncaughtException', new Error('boom'));
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
  });

  it('shuts down with code 1 on an unhandled rejection, including a non-Error reason', async () => {
    const { manager, exit } = makeManager();
    const proc = fakeProcess();
    manager.install(proc);

    proc.emit('unhandledRejection', 'just a string');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
  });

  it('detaches every listener it installed, so tests do not leak handlers', () => {
    const { manager } = makeManager();
    const proc = fakeProcess();

    const detach = manager.install(proc);
    expect(proc.listenerCount('SIGTERM')).toBe(1);
    expect(proc.listenerCount('uncaughtException')).toBe(1);

    detach();
    expect(proc.listenerCount('SIGTERM')).toBe(0);
    expect(proc.listenerCount('SIGINT')).toBe(0);
    expect(proc.listenerCount('uncaughtException')).toBe(0);
    expect(proc.listenerCount('unhandledRejection')).toBe(0);
  });

  it('detaches automatically once the shutdown completes', async () => {
    const { manager } = makeManager();
    const proc = fakeProcess();
    manager.install(proc);

    await manager.shutdown('test');
    expect(proc.listenerCount('SIGTERM')).toBe(0);
  });
});

describe('ShutdownOrder', () => {
  it('places durability before transport teardown', () => {
    expect(ShutdownOrder.STOP_ACCEPTING).toBeLessThan(ShutdownOrder.FLUSH_AOF);
    expect(ShutdownOrder.FLUSH_AOF).toBeLessThan(ShutdownOrder.SNAPSHOT);
    expect(ShutdownOrder.SNAPSHOT).toBeLessThan(ShutdownOrder.CLOSE_SOCKETS);
    expect(ShutdownOrder.CLOSE_SOCKETS).toBeLessThan(ShutdownOrder.CLOSE_FILES);
  });
});
