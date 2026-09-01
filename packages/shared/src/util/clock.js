/**
 * Time is injected everywhere rather than read from `Date.now()` at call sites.
 *
 * This is not test cosmetics: TTL correctness (§15) and latency metrics (§26) both
 * depend on time, and both are impossible to test deterministically if the code
 * reaches for the global clock. `ManualClock` lets Phase 5 assert expiry
 * behaviour without `setTimeout` races.
 */
export class SystemClock {
  /** Wall-clock milliseconds since epoch. Used for TTL absolute deadlines. */
  now() {
    return Date.now();
  }

  /**
   * Monotonic milliseconds (fractional). Immune to NTP steps and DST, so this —
   * never `now()` — is what latency and uptime measurements must use.
   */
  monotonic() {
    return Number(process.hrtime.bigint() / 1000n) / 1000;
  }

  /** Monotonic nanoseconds as BigInt, for sub-microsecond command latency. */
  monotonicNs() {
    return process.hrtime.bigint();
  }
}

/** Deterministic clock for tests. Both clocks advance together. */
export class ManualClock {
  /**
   * @param {number} [startMs=0] Initial wall-clock value.
   */
  constructor(startMs = 0) {
    this.wall = startMs;
    this.mono = 0;
  }

  now() {
    return this.wall;
  }

  monotonic() {
    return this.mono;
  }

  monotonicNs() {
    return BigInt(Math.round(this.mono * 1e6));
  }

  /** @param {number} ms */
  advance(ms) {
    this.wall += ms;
    this.mono += ms;
    return this;
  }

  /** Simulates a wall-clock jump (NTP correction) without advancing monotonic time. */
  jumpWallClock(ms) {
    this.wall += ms;
    return this;
  }
}

export const systemClock = new SystemClock();
