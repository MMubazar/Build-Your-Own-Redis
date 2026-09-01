import { EventEmitter } from 'node:events';
import { InternalError } from '@myredis/shared/errors';

/**
 * Server lifecycle states.
 *
 * §23 requires that the server must not be reachable as "ready" until RDB/AOF
 * recovery has finished. Expressing that as an explicit state machine — rather
 * than an `isReady` boolean someone forgets to flip — makes the requirement a
 * checked invariant: `RECOVERING` simply has no transition that serves commands.
 */
export const ServerState = Object.freeze({
  /** Constructed, nothing bound. */
  CREATED: 'created',
  /** Binding sockets, opening files. */
  STARTING: 'starting',
  /** Replaying RDB/AOF (Phase 14). Connections are refused with -LOADING. */
  RECOVERING: 'recovering',
  /** Accepting connections and serving commands. */
  READY: 'ready',
  /** Shutdown began: no new connections, existing ones finishing. */
  DRAINING: 'draining',
  /** Flushing persistence and closing handles. */
  STOPPING: 'stopping',
  /** Fully stopped. Terminal. */
  STOPPED: 'stopped',
  /** Startup or a fatal runtime error. Terminal apart from shutdown. */
  FAILED: 'failed',
});

/** Legal transitions. Anything absent here is a bug, not a runtime condition. */
const ALLOWED = Object.freeze({
  [ServerState.CREATED]: [ServerState.STARTING, ServerState.FAILED],
  [ServerState.STARTING]: [
    ServerState.RECOVERING,
    ServerState.READY,
    ServerState.FAILED,
    ServerState.STOPPING,
  ],
  [ServerState.RECOVERING]: [ServerState.READY, ServerState.FAILED, ServerState.STOPPING],
  [ServerState.READY]: [ServerState.DRAINING, ServerState.STOPPING, ServerState.FAILED],
  [ServerState.DRAINING]: [ServerState.STOPPING, ServerState.FAILED],
  [ServerState.STOPPING]: [ServerState.STOPPED, ServerState.FAILED],
  [ServerState.STOPPED]: [],
  [ServerState.FAILED]: [ServerState.STOPPING, ServerState.STOPPED],
});

/**
 * Observable state machine for the server process.
 *
 * Emits `state` with `{ from, to, at }` on every transition, which Phase 19 turns
 * into the `server.connected` / `server.shutdown` dashboard events (§76).
 */
export class ServerLifecycle extends EventEmitter {
  /** @type {string} */
  #state = ServerState.CREATED;
  /** @type {Array<{ from: string, to: string, at: number, monotonic: number }>} */
  #history = [];
  /** @type {import('@myredis/shared/util').SystemClock} */
  #clock;
  /** Monotonic timestamp of the transition into READY, for uptime. */
  #readyAtMonotonic = null;
  #readyAtWall = null;

  /**
   * @param {{ clock: { now(): number, monotonic(): number } }} deps
   */
  constructor({ clock }) {
    super();
    this.#clock = clock;
  }

  get state() {
    return this.#state;
  }

  /** Immutable transition log — surfaced on the System page (§35). */
  get history() {
    return [...this.#history];
  }

  /** True once startup and recovery are complete. */
  get isReady() {
    return this.#state === ServerState.READY;
  }

  /** True while shutting down; used to reject new work without racing on state. */
  get isShuttingDown() {
    return (
      this.#state === ServerState.DRAINING ||
      this.#state === ServerState.STOPPING ||
      this.#state === ServerState.STOPPED
    );
  }

  /** Seconds since the server became ready. 0 before that. Monotonic, so NTP-safe. */
  get uptimeSeconds() {
    if (this.#readyAtMonotonic === null) return 0;
    return (this.#clock.monotonic() - this.#readyAtMonotonic) / 1000;
  }

  /** Wall-clock instant the server became ready, or null. */
  get readyAt() {
    return this.#readyAtWall;
  }

  /** @param {string} next @returns {boolean} */
  canTransitionTo(next) {
    return (ALLOWED[this.#state] ?? []).includes(next);
  }

  /**
   * Moves to `next`, or throws if the transition is illegal.
   *
   * @param {string} next
   * @param {object} [context] Attached to the emitted event and to the error on failure.
   * @returns {string} the new state
   * @throws {InternalError}
   */
  transitionTo(next, context = undefined) {
    if (!Object.values(ServerState).includes(next)) {
      throw new InternalError(`unknown server state: ${next}`);
    }
    if (this.#state === next) return this.#state;
    if (!this.canTransitionTo(next)) {
      throw new InternalError(`illegal state transition ${this.#state} -> ${next}`, {
        context: { from: this.#state, to: next, ...context },
      });
    }

    const from = this.#state;
    this.#state = next;

    const entry = { from, to: next, at: this.#clock.now(), monotonic: this.#clock.monotonic() };
    this.#history.push(entry);

    if (next === ServerState.READY && this.#readyAtMonotonic === null) {
      this.#readyAtMonotonic = entry.monotonic;
      this.#readyAtWall = entry.at;
    }

    this.emit('state', { ...entry, context });
    return this.#state;
  }

  /** Guard for operations that require a running server. */
  assertReady(operation) {
    if (!this.isReady) {
      throw new InternalError(`${operation} requires state ready, current state is ${this.#state}`);
    }
  }
}
