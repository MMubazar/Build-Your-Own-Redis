# Expiration

How a key with a TTL disappears, and why the design departs from Redis in one place.

---

## 1. Two mechanisms, both required

|                      | What it does                                                             | Cost                  | Without it                                        |
| -------------------- | ------------------------------------------------------------------------ | --------------------- | ------------------------------------------------- |
| **Lazy** (Phase 3)   | any read consults the expiry map and deletes a key whose time has passed | O(1) on the read path | a read could return dead data                     |
| **Active** (Phase 5) | a background cycle collects keys nobody reads                            | bounded per tick      | a key nobody reads again holds its memory forever |

Lazy expiration makes the _semantics_ correct. Active expiration makes the _memory_
correct, and §15 asks for both. The failure mode without the second is specific and
common: a rate limiter or a session store writes keys with a TTL and never reads them
back, so the keyspace grows without bound while every `GET` behaves perfectly.

## 2. Where each lives

```
EXPIRE / PEXPIRE / EXPIREAT / PEXPIREAT / TTL / PTTL / PERSIST   commands/expire.js
   │
Database.expireAt / persist / ttlMs / collectDueKeys              core/database.js
   │                                        ▲
StorageEngine  #expires (Map, authoritative)│  #expiryIndex (MinHeap, hint)
   │                                        │
ExpirationManager.runCycle(budget, batch) ──┘                     core/
   │                                                    pure logic, injected clock
ExpirationScheduler  setInterval at REDIS_HZ             apps/redis-server/
                                                         the only timer
```

The manager holds no timer on purpose. It takes a clock and does one pass when asked,
so the whole algorithm is testable with a `ManualClock` — no fake timers, no sleeps,
no flake. The `setInterval` lives one layer out, where it can be started by the
lifecycle and stopped by the shutdown sequence.

## 3. The expiry index, and why it is not Redis' algorithm

Redis samples **20 random keys** from its expiry dict per cycle and repeats while more
than a quarter of them turn out to be expired. That works because a Redis dict has
O(1) random access.

**A JavaScript `Map` does not.** Reaching a random entry means iterating to it, which
is O(n) — so a sampling cycle in JS would be _slower_ than the full scan §15 forbids.
Copying the algorithm would have been the wrong kind of faithfulness.

MyRedis keeps a **min-heap of `{ at, key }`** beside the expiry map instead, and the
cycle simply drains whatever is due:

|                               | Redis sampling                           | heap drain         |
| ----------------------------- | ---------------------------------------- | ------------------ |
| cost when nothing is due      | 20 dict lookups per database per tick    | **one comparison** |
| cost per expired key          | amortised, probabilistic                 | O(log n), exact    |
| keys that never get collected | possible — sampling can keep missing one | none               |
| cost per `EXPIRE`             | O(1)                                     | O(log n)           |

The trade is a slightly more expensive `EXPIRE` for a much cheaper idle cycle and no
probabilistic residue. Given the cycle runs ten times a second forever and `EXPIRE` is
called once per key, that is the right direction.

### The heap is a hint, not the truth

`#expires` (the `Map`) is authoritative. The heap only answers "what is due soonest?"

Entries are **never removed** when a TTL changes, because a binary heap cannot delete
an arbitrary item without an item-to-position index maintained on every sift — which
would make `EXPIRE` meaningfully slower to serve a case that has a cheaper answer.
Instead, entries go **stale** and are validated on the way out:

```js
const top = heap.pop();
if (expires.get(top.key) === top.at)
  collect(top.key); // genuinely due
else discard(); // stale, ignore
```

Four ways an entry goes stale, all covered by tests:

| Action                                  | What happens to the old entry                              |
| --------------------------------------- | ---------------------------------------------------------- |
| `PERSIST k`                             | key no longer in `#expires` → discarded                    |
| `DEL k`                                 | same                                                       |
| `EXPIRE k` with a **later** deadline    | `at` no longer matches → discarded; the new entry fires    |
| `EXPIRE k` with an **earlier** deadline | new entry fires first; the old one is discarded afterwards |

The last row is the one that would bite a careless implementation: trusting a stale
entry would delete a key whose TTL had been extended.

### Compaction

Stale entries accumulate. The pattern that matters is **session refresh** —
`EXPIRE session 3600` on every request — where each refresh leaves one behind. Without
a bound, a single long-lived, frequently-refreshed key would grow the index for the
life of the process.

After each cycle, an index holding more than twice as many entries as there are live
expiries (and at least 64 of them) is rebuilt from the map in O(n) via Floyd's method.

## 4. Bounded work

A cycle that ran unbounded would hold the event loop and stall every connected
client — the one thing a single-threaded server must never do. Two bounds:

- **`batchSize`** (20) keys per database per pass, so one busy database cannot starve
  the others. A round-robin cursor survives across cycles, so a database interrupted
  mid-drain is where the next cycle resumes.
- **`budgetMs`** for the whole cycle, checked between batches.

`budgetMs` is **derived**, not configured: it is `REDIS_ACTIVE_EXPIRE_PERCENT` (25%) of
the cycle interval, which is itself `1000 / REDIS_HZ`. Expressing it as a fraction
means `REDIS_HZ=100` needs no second adjustment and the two values cannot be
configured into contradiction. Redis computes its budget the same way.

| `REDIS_HZ`   | interval | budget |
| ------------ | -------- | ------ |
| 1            | 1000ms   | 250ms  |
| 10 (default) | 100ms    | 25ms   |
| 100          | 10ms     | 2.5ms  |

A cycle that exhausts its budget logs a warning: it means expiries are arriving faster
than the budget can clear them, which shows up to an operator as memory that will not
come down.

### Why poll rather than one timer per key

A `setTimeout` per expiring key sounds precise and scales badly. A million keys with
TTLs would mean a million timers, and keys written together share a deadline, so the
timers fire as a thundering herd. Polling bounds the work per tick and costs one heap
comparison when nothing is due.

## 5. Command behaviour worth knowing

All verified against the reference server, and all in the differential harness
(`pnpm verify:commands --only expiry`, 83 cases).

| Behaviour                              | Result                                                                 |
| -------------------------------------- | ---------------------------------------------------------------------- |
| `TTL` / `PTTL` on a missing key        | `-2`                                                                   |
| `TTL` / `PTTL` on a key with no expiry | `-1`                                                                   |
| `TTL` rounding                         | **nearest** second, `(ms + 500) / 1000` — 1400ms is `1`, 1600ms is `2` |
| `EXPIRE k 0` or a negative timeout     | deletes the key, still answers `1`                                     |
| `EXPIRE` on a missing key              | `0`, and no expiry is recorded                                         |
| `PERSIST` on a key with no expiry      | `0` — same as on a missing key                                         |
| `EXPIREAT` with a past timestamp       | deletes the key, answers `1`                                           |
| `EXPIRE k 1.5`, `EXPIRE k abc`         | `ERR value is not an integer or out of range`                          |
| `EXPIRE k 1 NX`                        | arity error — the `NX`/`XX`/`GT`/`LT` options are Redis 7              |

### Which commands preserve a TTL

Also verified, and easy to get backwards:

| Preserves the TTL                                                            | Clears the TTL                                        |
| ---------------------------------------------------------------------------- | ----------------------------------------------------- |
| `APPEND`, `INCR`, `INCRBY`, `DECR`, `SETRANGE`-style in-place writes         | `SET` (without `KEEPTTL`)                             |
| `LPUSH`, `RPUSH`, `SADD`, `HSET`, `ZADD` and every other collection mutation | `GETSET`                                              |
| `SET … KEEPTTL`                                                              | `SETEX`, `PSETEX`, `SET … EX/PX` (they set a new one) |

The distinction is enforced structurally rather than remembered per command:
`Database#setString` clears the expiry and `Database#replaceStringKeepingTtl` does
not, so a command picks its semantics by choosing a method.

### The int64 overflow, reproduced deliberately

```
SET k v
EXPIRE k 9999999999999999   ->  :1
EXISTS k                    ->  :0
```

Redis 6.0 computes `when = seconds * 1000; when += now` in a `long long` with no
overflow check. An absurd argument wraps negative, so the deadline lands in the past
and the key is deleted immediately.

MyRedis reproduces this exactly, using `BigInt.asIntN(64, …)` to get the same
wraparound. Redis 7 added a check that rejects the argument instead. Deviating would
make MyRedis disagree with the server it is validated against, and the project's rule
throughout has been to match the reference and write the difference down — see
`docs/protocol.md` §11.

## 6. Statistics

§15 asks for expiry tracking; `INFO` (Phase 17) and the dashboard (Phase 25) read these
from `server.info().expiration`:

| Field                                          | Meaning                                                 |
| ---------------------------------------------- | ------------------------------------------------------- |
| `cycles`, `idleCycles`                         | how often the cycle ran, and how often it found nothing |
| `keysExpired`                                  | keys collected actively                                 |
| `entriesExamined`                              | heap entries popped, including stale ones               |
| `indexCompactions`                             | how often a stale-heavy index was rebuilt               |
| `cyclesBudgetExhausted`                        | cycles that hit the time bound — a pressure signal      |
| `lastCycleMs`, `meanCycleMs`, `maxCycleMs`     | expiration latency                                      |
| `expiryIndexSize`, `expiryIndexStaleDiscarded` | per-database, from `StorageEngine`                      |

`idleCycles` is the one to watch in a healthy server: it should be almost every cycle,
which is the evidence that the idle path really is free.

## 7. How this is tested

- **Unit, `ManualClock`** — 31 tests over the heap, the index's four staleness paths,
  compaction, the round-robin cursor, budget exhaustion and resumption, and a
  50,000-key burst drained in linear time.
- **Unit, commands** — 28 tests on exact wire bytes: sentinels, rounding at seven
  boundaries, the overflow cases, and every TTL-preservation rule above.
- **Integration, real timers** — 12 tests for what only a running server shows: that
  a key nobody reads is collected, that `expiration.active=false` leaves lazy expiry
  working, that the interval is unref'd and stops on shutdown, and that fifty TTL
  refreshes do not let a stale entry delete a live key.
- **Differential** — 83 expiry cases compared byte for byte against real Redis.
