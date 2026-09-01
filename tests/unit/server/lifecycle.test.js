import { describe, it, expect } from 'vitest';
import { ServerLifecycle, ServerState } from '@myredis/redis-server';
import { ManualClock } from '@myredis/shared/util';
import { InternalError } from '@myredis/shared/errors';

function makeLifecycle(startMs = 1_000_000) {
  const clock = new ManualClock(startMs);
  return { lifecycle: new ServerLifecycle({ clock }), clock };
}

describe('initial state', () => {
  it('starts in created, not ready', () => {
    const { lifecycle } = makeLifecycle();
    expect(lifecycle.state).toBe(ServerState.CREATED);
    expect(lifecycle.isReady).toBe(false);
    expect(lifecycle.isShuttingDown).toBe(false);
    expect(lifecycle.uptimeSeconds).toBe(0);
    expect(lifecycle.readyAt).toBeNull();
  });
});

describe('legal transitions', () => {
  it('walks the normal startup path', () => {
    const { lifecycle } = makeLifecycle();
    lifecycle.transitionTo(ServerState.STARTING);
    lifecycle.transitionTo(ServerState.READY);
    expect(lifecycle.isReady).toBe(true);
  });

  it('walks the startup path that includes recovery, as Phase 14 will', () => {
    const { lifecycle } = makeLifecycle();
    lifecycle.transitionTo(ServerState.STARTING);
    lifecycle.transitionTo(ServerState.RECOVERING);

    // The point of the state machine: a recovering server is not ready.
    expect(lifecycle.isReady).toBe(false);

    lifecycle.transitionTo(ServerState.READY);
    expect(lifecycle.isReady).toBe(true);
  });

  it('walks the shutdown path', () => {
    const { lifecycle } = makeLifecycle();
    lifecycle.transitionTo(ServerState.STARTING);
    lifecycle.transitionTo(ServerState.READY);
    lifecycle.transitionTo(ServerState.DRAINING);
    expect(lifecycle.isShuttingDown).toBe(true);

    lifecycle.transitionTo(ServerState.STOPPING);
    lifecycle.transitionTo(ServerState.STOPPED);
    expect(lifecycle.isReady).toBe(false);
  });

  it('treats a repeated transition to the current state as a no-op', () => {
    const { lifecycle } = makeLifecycle();
    lifecycle.transitionTo(ServerState.STARTING);
    expect(lifecycle.transitionTo(ServerState.STARTING)).toBe(ServerState.STARTING);
    expect(lifecycle.history).toHaveLength(1);
  });
});

describe('illegal transitions', () => {
  it('refuses to jump from created straight to ready', () => {
    const { lifecycle } = makeLifecycle();
    expect(() => lifecycle.transitionTo(ServerState.READY)).toThrow(InternalError);
    expect(lifecycle.state).toBe(ServerState.CREATED);
  });

  it('refuses to serve from a recovering state by skipping backwards', () => {
    const { lifecycle } = makeLifecycle();
    lifecycle.transitionTo(ServerState.STARTING);
    lifecycle.transitionTo(ServerState.RECOVERING);
    expect(() => lifecycle.transitionTo(ServerState.STARTING)).toThrow(/illegal state transition/);
  });

  it('makes stopped terminal', () => {
    const { lifecycle } = makeLifecycle();
    lifecycle.transitionTo(ServerState.STARTING);
    lifecycle.transitionTo(ServerState.READY);
    lifecycle.transitionTo(ServerState.STOPPING);
    lifecycle.transitionTo(ServerState.STOPPED);

    for (const state of Object.values(ServerState)) {
      if (state === ServerState.STOPPED) continue;
      expect(() => lifecycle.transitionTo(state)).toThrow(InternalError);
    }
  });

  it('rejects a state name that does not exist', () => {
    const { lifecycle } = makeLifecycle();
    expect(() => lifecycle.transitionTo('warming-up')).toThrow(/unknown server state/);
  });

  it('reports what was attempted, so the log identifies the bug', () => {
    const { lifecycle } = makeLifecycle();
    try {
      lifecycle.transitionTo(ServerState.DRAINING);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err.context).toMatchObject({ from: 'created', to: 'draining' });
    }
  });

  it('answers canTransitionTo without mutating anything', () => {
    const { lifecycle } = makeLifecycle();
    expect(lifecycle.canTransitionTo(ServerState.STARTING)).toBe(true);
    expect(lifecycle.canTransitionTo(ServerState.READY)).toBe(false);
    expect(lifecycle.state).toBe(ServerState.CREATED);
  });
});

describe('failure path', () => {
  it('allows failure from startup and permits shutdown afterwards', () => {
    const { lifecycle } = makeLifecycle();
    lifecycle.transitionTo(ServerState.STARTING);
    lifecycle.transitionTo(ServerState.FAILED, { reason: 'EADDRINUSE' });

    expect(lifecycle.isReady).toBe(false);
    expect(() => lifecycle.transitionTo(ServerState.STOPPED)).not.toThrow();
  });
});

describe('uptime', () => {
  it('measures from the transition into ready, not from construction', () => {
    const { lifecycle, clock } = makeLifecycle();
    clock.advance(5_000);

    lifecycle.transitionTo(ServerState.STARTING);
    clock.advance(2_000);
    lifecycle.transitionTo(ServerState.READY);
    clock.advance(30_000);

    expect(lifecycle.uptimeSeconds).toBe(30);
  });

  it('uses monotonic time, so an NTP correction cannot make uptime jump', () => {
    const { lifecycle, clock } = makeLifecycle();
    lifecycle.transitionTo(ServerState.STARTING);
    lifecycle.transitionTo(ServerState.READY);
    clock.advance(10_000).jumpWallClock(-3_600_000);

    expect(lifecycle.uptimeSeconds).toBe(10);
  });

  it('keeps counting after a drain begins, so shutdown logs still show uptime', () => {
    const { lifecycle, clock } = makeLifecycle();
    lifecycle.transitionTo(ServerState.STARTING);
    lifecycle.transitionTo(ServerState.READY);
    clock.advance(1_000);
    lifecycle.transitionTo(ServerState.DRAINING);
    clock.advance(1_000);

    expect(lifecycle.uptimeSeconds).toBe(2);
  });

  it('records the wall-clock instant the server became ready', () => {
    const { lifecycle, clock } = makeLifecycle(1_700_000_000_000);
    lifecycle.transitionTo(ServerState.STARTING);
    clock.advance(100);
    lifecycle.transitionTo(ServerState.READY);

    expect(lifecycle.readyAt).toBe(1_700_000_000_100);
  });
});

describe('observability', () => {
  it('emits a state event carrying from, to and context', () => {
    const { lifecycle } = makeLifecycle();
    const events = [];
    lifecycle.on('state', (event) => events.push(event));

    lifecycle.transitionTo(ServerState.STARTING);
    lifecycle.transitionTo(ServerState.FAILED, { reason: 'bind failed' });

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ from: 'created', to: 'starting' });
    expect(events[1]).toMatchObject({ from: 'starting', to: 'failed' });
    expect(events[1].context).toEqual({ reason: 'bind failed' });
  });

  it('records an ordered, timestamped history', () => {
    const { lifecycle, clock } = makeLifecycle(1_000);
    lifecycle.transitionTo(ServerState.STARTING);
    clock.advance(10);
    lifecycle.transitionTo(ServerState.READY);

    expect(lifecycle.history).toEqual([
      { from: 'created', to: 'starting', at: 1_000, monotonic: 0 },
      { from: 'starting', to: 'ready', at: 1_010, monotonic: 10 },
    ]);
  });

  it('returns a history copy, so a caller cannot rewrite the record', () => {
    const { lifecycle } = makeLifecycle();
    lifecycle.transitionTo(ServerState.STARTING);
    lifecycle.history.push({ from: 'fake', to: 'fake', at: 0, monotonic: 0 });

    expect(lifecycle.history).toHaveLength(1);
  });
});

describe('assertReady', () => {
  it('throws with the current state when the server is not ready', () => {
    const { lifecycle } = makeLifecycle();
    expect(() => lifecycle.assertReady('SET')).toThrow(/SET requires state ready.*created/);
  });

  it('passes once ready', () => {
    const { lifecycle } = makeLifecycle();
    lifecycle.transitionTo(ServerState.STARTING);
    lifecycle.transitionTo(ServerState.READY);
    expect(() => lifecycle.assertReady('SET')).not.toThrow();
  });
});
