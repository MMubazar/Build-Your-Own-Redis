/**
 * A promise with externally callable settle functions.
 *
 * This is the primitive behind blocking commands (§20): `BLPOP` parks a client by
 * storing a deferred, returns control to the event loop immediately, and a later
 * `LPUSH` resolves it. Without it, "blocking" would mean blocking Node's single
 * thread, which would freeze every other client.
 *
 * @template T
 * @returns {{ promise: Promise<T>, resolve: (value: T) => void, reject: (reason?: unknown) => void, settled: boolean }}
 */
export function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  const deferred = {
    promise,
    settled: false,
    resolve(value) {
      if (deferred.settled) return;
      deferred.settled = true;
      resolve(value);
    },
    reject(reason) {
      if (deferred.settled) return;
      deferred.settled = true;
      reject(reason);
    },
  };

  return deferred;
}

/**
 * Promise that settles after `ms`, with an unref'd timer so a pending sleep can
 * never keep the process alive during shutdown.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Resolves when `predicate()` is truthy, polling every `intervalMs`.
 * Test-support only — production code is event-driven, never polling.
 *
 * @param {() => boolean} predicate
 * @param {{ timeoutMs?: number, intervalMs?: number, message?: string }} [options]
 */
export async function waitFor(predicate, options = {}) {
  const { timeoutMs = 2000, intervalMs = 5, message = 'condition not met in time' } = options;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitFor: ${message}`);
}
